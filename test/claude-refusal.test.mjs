import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPayloads, loadRouterInDir } from "./helpers/payloads.mjs";

const { bridge, router } = await loadPayloads();

const sse = (events) => new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    ));
    controller.close();
  },
});

const meta = (compaction = false) => ({
  translate: "anthropic",
  model: "custom/claude-test",
  requestBody: {},
  freeform: new Set(),
  compaction,
});

const opening = { type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 0 } } };
const ending = (reason) => [
  { type: "message_delta", delta: { stop_reason: reason } },
  { type: "message_stop" },
];
const refusal = [
  opening,
  {
    type: "message_delta",
    delta: { stop_reason: "refusal" },
    stop_details: { type: "refusal", category: "cyber", explanation: "This request was declined." },
  },
  { type: "message_stop" },
];

async function translate(events, compaction = false) {
  const output = [];
  const context = meta(compaction);
  await bridge.bridgeAnthropicStream(sse(events), (event) => output.push(event), context);
  return { output, context };
}

test("Claude 拒答轉成可見失敗，並保留上游類別與原因", async () => {
  const { output, context } = await translate(refusal);
  assert.deepEqual(output.slice(-1).map((event) => event.type), ["response.failed"]);
  assert.equal(output.filter((event) => event.type === "response.failed").length, 1);
  assert.equal(output.some((event) => event.type === "response.completed"), false);
  assert.equal(output.at(-1).response.error.code, "invalid_prompt");
  assert.match(output.at(-1).response.error.message, /cyber.*This request was declined/);
  assert.equal(context.claudeFailureKind, "refusal");
});

test("拒答發生在壓縮回合時，不生成假的 compaction 項目", async () => {
  const { output, context } = await translate(refusal, true);
  assert.equal(output.at(-1).type, "response.failed");
  assert.equal(output.some((event) => event.type === "response.output_item.done"), false);
  assert.equal(context.claudeCompactionFailed, true);
});

test("摘要為空或輸出截斷時，壓縮回合失敗且不替換歷史", async () => {
  for (const [content, reason] of [["", "end_turn"], ["部分摘要", "max_tokens"]]) {
    const events = [opening];
    if (content) events.push(
      { type: "content_block_start", content_block: { type: "text", text: "" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: content } },
      { type: "content_block_stop" },
    );
    events.push(...ending(reason));
    const { output, context } = await translate(events, true);
    assert.equal(output.at(-1).type, "response.failed", reason);
    assert.equal(output.at(-1).response.error.code, "invalid_prompt", reason);
    assert.equal(output.some((event) => event.type === "response.output_item.done"), false, reason);
    assert.equal(context.claudeCompactionFailed, true, reason);
  }
});

test("有內容的壓縮仍生成可還原的摘要", async () => {
  const { output } = await translate([
    opening,
    { type: "content_block_start", content_block: { type: "text", text: "" } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "保留的摘要" } },
    { type: "content_block_stop" },
    ...ending("end_turn"),
  ], true);
  assert.equal(output.at(-1).type, "response.completed");
  assert.equal(bridge.decodeCompaction(output.at(-1).response.output[0].encrypted_content), "保留的摘要");
});

test("上游未標拒答卻回空內容時，也不再靜默完成", async () => {
  const { output, context } = await translate([opening, ...ending("end_turn")]);
  assert.equal(output.at(-1).type, "response.failed");
  assert.equal(output.at(-1).response.error.code, "invalid_prompt");
  assert.match(output.at(-1).response.error.message, /沒有產生可顯示的回答/);
  assert.equal(context.claudeFailureKind, "empty_response");
  assert.equal(context.claudeFailureDiagnostic.stop_reason, "end_turn");
});

test("只思考就耗盡輸出時送出 incomplete 並保留用量，診斷只記數字", async () => {
  const context = { ...meta(), anthropicRequest: { max_tokens: 32000, system: "private prompt" } };
  const output = [];
  await bridge.bridgeAnthropicStream(sse([
    opening,
    { type: "content_block_start", content_block: { type: "thinking" } },
    { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private thinking" } },
    { type: "content_block_delta", delta: { type: "signature_delta", signature: "private signature" } },
    { type: "content_block_stop" },
    { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {
      output_tokens: 32000, output_tokens_details: { thinking_tokens: 32000 },
      unexpected_secret: "private usage data",
    } },
    { type: "message_stop" },
  ]), (event) => output.push(event), context);
  const terminal = output.at(-1);
  assert.equal(terminal.type, "response.incomplete");
  assert.equal(terminal.response.status, "incomplete");
  assert.deepEqual(terminal.response.incomplete_details, { reason: "max_output_tokens" });
  assert.equal(terminal.response.error, null);
  assert.equal(terminal.response.usage.output_tokens, 32000);
  assert.equal(terminal.response.usage.output_tokens_details.reasoning_tokens, 32000);
  assert.deepEqual(terminal.response.output.map((item) => item.type), ["reasoning"]);
  assert.equal(context.claudeFailureKind, "output_limit");
  assert.deepEqual(context.claudeFailureDiagnostic, {
    stop_reason: "max_tokens", max_tokens: 32000, input_tokens: 12, output_tokens: 32000,
    thinking_tokens: 32000, cache_read_input_tokens: null, cache_creation_input_tokens: null,
    reasoning_items: 1, text_items: 0, tool_calls: 0,
  });
  assert.doesNotMatch(JSON.stringify(context.claudeFailureDiagnostic), /private/);
  assert.equal(output.some((event) => ["response.completed", "response.failed"].includes(event.type)), false);
});

test("已有可見文字的 max_tokens 仍為 incomplete；未知停止原因不寫入原文", async () => {
  const result = await translate([
    opening,
    { type: "content_block_start", content_block: { type: "text", text: "" } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "partial answer" } },
    { type: "content_block_stop" }, ...ending("max_tokens"),
  ]);
  assert.equal(result.output.at(-1).type, "response.incomplete");
  assert.equal(result.output.at(-1).response.incomplete_details.reason, "max_output_tokens");
  assert.equal(result.context.claudeFailureDiagnostic, undefined);
  const unknown = await translate([opening, ...ending("private unexpected reason")]);
  assert.equal(unknown.context.claudeFailureDiagnostic.stop_reason, "unknown");
  assert.doesNotMatch(JSON.stringify(unknown.context.claudeFailureDiagnostic), /private/);
});

test("HTTP 和 WebSocket 轉譯都送出失敗，健康檢查計入拒答、空回覆及壓縮失敗", async (t) => {
  const server = router.routerServer;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const health = async () => (await fetch(`http://127.0.0.1:${server.address().port}/healthz`)).json();
  const before = (await health()).stats;

  const chunks = [];
  const response = {
    writeHead() {},
    write(value) { chunks.push(String(value)); return true; },
    end() {},
  };
  await router.bridgeTranslatedToHttp({ status: 200, body: sse(refusal) }, response, meta());
  assert.match(chunks.join(""), /"type":"response.failed"/);

  const frames = [];
  const socket = { destroyed: false, writable: true, write(value) { frames.push(Buffer.from(value)); } };
  await router.bridgeTranslatedToWebSocket({ status: 200, body: sse(refusal) }, socket, meta(true));
  const events = router.parseWebSocketFrames(Buffer.concat(frames)).frames
    .filter((frame) => frame.opcode === 1)
    .map((frame) => JSON.parse(frame.payload.toString("utf8")));
  assert.equal(events.at(-1).type, "response.failed");
  assert.equal(events.some((event) => event.type === "response.completed"), false);

  await router.bridgeTranslatedToHttp({ status: 200, body: sse([opening, ...ending("end_turn")]) }, response, meta());
  await router.bridgeTranslatedToWebSocket({ status: 200, body: sse([opening, ...ending("end_turn")]) }, socket, meta(true));

  const after = (await health()).stats;
  assert.equal(after.claudeRefusals - before.claudeRefusals, 2);
  assert.equal(after.claudeEmptyResponses - before.claudeEmptyResponses, 1);
  assert.equal(after.claudeCompactionFailures - before.claudeCompactionFailures, 2);
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => { logs.push(String(line)); return true; });
  const exhausted = [opening, { type: "message_delta", delta: { stop_reason: "max_tokens" },
    usage: { output_tokens: 32000, output_tokens_details: { thinking_tokens: 32000 } } }, { type: "message_stop" }];
  for (const transport of ["http", "websocket"]) {
    chunks.length = 0;
    frames.length = 0;
    const context = { ...meta(), transport, anthropicRequest: { max_tokens: 32000, messages: ["private prompt"] } };
    if (transport === "http") await router.bridgeTranslatedToHttp({ status: 200, body: sse(exhausted) }, response, context);
    else await router.bridgeTranslatedToWebSocket({ status: 200, body: sse(exhausted) }, socket, context);
    const wire = transport === "http" ? chunks.join("") : router.parseWebSocketFrames(Buffer.concat(frames)).frames
      .map((frame) => frame.payload.toString("utf8")).join("\n");
    assert.match(wire, /"type":"response\.incomplete"/);
    assert.match(wire, /"reason":"max_output_tokens"/);
    assert.doesNotMatch(wire, /"type":"response\.(failed|completed)"/);
    const stats = (await health()).stats;
    assert.equal(stats.lastClaudeFailure.transport, transport);
    assert.equal(stats.lastClaudeFailure.stop_reason, "max_tokens");
    assert.equal(stats.lastClaudeFailure.output_tokens, 32000);
    assert.equal(stats.lastClaudeFailure.max_tokens, 32000);
    assert.equal(stats.lastClaudeFailure.kind, "output_limit");
  }
  assert.equal((await health()).stats.claudeOutputLimitFailures - after.claudeOutputLimitFailures, 2);
  assert.equal(logs.filter((line) => line.startsWith("model-router-claude-failure:")).length, 2);
  assert.doesNotMatch(logs.join(""), /private prompt/);
});

test("buildClaudeRefusalContinueRequest：無正文接在最後 user 尾端，有正文補 assistant 與 user 繼續", () => {
  const base = {
    model: "claude-test",
    messages: [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ],
  };
  const appended = bridge.buildClaudeRefusalContinueRequest(base, "");
  assert.deepEqual(appended.messages, [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "繼續" }] },
  ]);
  assert.equal(base.messages[0].content.length, 1, "不改動原請求物件");

  const withPartial = bridge.buildClaudeRefusalContinueRequest(base, "前半段內容");
  assert.deepEqual(withPartial.messages, [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    { role: "assistant", content: [{ type: "text", text: "前半段內容" }] },
    { role: "user", content: [{ type: "text", text: "繼續" }] },
  ]);
});

test("bridgeAnthropicStream 拒答自動續寫：重試成功、保留前段正文、再拒答停止、空回覆不偽造成功", async () => {
  const textEvents = (text) => [
    opening,
    { type: "content_block_start", content_block: { type: "text", text: "" } },
    { type: "content_block_delta", delta: { type: "text_delta", text } },
    { type: "content_block_stop" },
    ...ending("end_turn"),
  ];
  // 1) 直接拒答 -> 重試一次成功
  const calls = [];
  const out1 = [];
  const ctx1 = {
    ...meta(),
    retryOnRefusal: async (info) => { calls.push(info); return { body: sse(textEvents("已續寫完成")) }; },
  };
  await bridge.bridgeAnthropicStream(sse(refusal), (event) => out1.push(event), ctx1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].partialText, "");
  assert.equal(out1.filter((e) => e.type === "response.created").length, 1);
  assert.equal(out1.filter((e) => e.type === "response.failed").length, 0);
  assert.equal(out1.at(-1).type, "response.completed");
  assert.equal(out1.at(-1).response.output[0].content[0].text, "已續寫完成");
  assert.equal(out1.at(-1).response.output[0].phase, "final_answer");
  assert.deepEqual(out1.map((e) => e.sequence_number), out1.map((_, index) => index));

  // 2) 吐出部分正文後拒答 -> 傳遞 partialText，兩段合併進同一回合
  const partialRefusal = [
    opening,
    { type: "content_block_start", content_block: { type: "text", text: "" } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "第一段" } },
    { type: "content_block_stop" },
    refusal[1],
    refusal[2],
  ];
  const calls2 = [];
  const out2 = [];
  await bridge.bridgeAnthropicStream(sse(partialRefusal), (event) => out2.push(event), {
    ...meta(),
    retryOnRefusal: async (info) => { calls2.push(info); return { body: sse(textEvents("第二段")) }; },
  });
  assert.equal(calls2[0].partialText, "第一段");
  assert.equal(out2.at(-1).type, "response.completed");
  assert.deepEqual(out2.at(-1).response.output.map((item) => [item.phase, item.content[0].text]), [
    ["commentary", "第一段"],
    ["final_answer", "第二段"],
  ]);

  // 3) 重試後仍然拒答 -> 只重試一次即停止並回報 response.failed
  let count3 = 0;
  const out3 = [];
  const ctx3 = {
    ...meta(),
    retryOnRefusal: async () => { count3 += 1; return { body: sse(refusal) }; },
  };
  await bridge.bridgeAnthropicStream(sse(refusal), (event) => out3.push(event), ctx3);
  assert.equal(count3, 1);
  assert.equal(out3.at(-1).type, "response.failed");
  assert.equal(ctx3.claudeFailureKind, "refusal");

  // 4) 前段有文字但重試回空 end_turn -> 不可把被拒前段當作成功
  const out4 = [];
  const ctx4 = {
    ...meta(),
    retryOnRefusal: async () => ({ body: sse([opening, ...ending("end_turn")]) }),
  };
  await bridge.bridgeAnthropicStream(sse(partialRefusal), (event) => out4.push(event), ctx4);
  assert.equal(out4.at(-1).type, "response.failed");
  assert.equal(ctx4.claudeFailureKind, "empty_response");

  // 5) 非串流 JSON 拒答也會重試且不外送被拒的工具呼叫
  const jsonRefusal = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({
        type: "message",
        role: "assistant",
        stop_reason: "refusal",
        content: [{ type: "tool_use", id: "call_1", name: "lookup", input: {} }],
      })));
      controller.close();
    },
  });
  const out5 = [];
  await bridge.bridgeAnthropicStream(jsonRefusal, (event) => out5.push(event), {
    ...meta(),
    retryOnRefusal: async () => ({ body: sse(textEvents("JSON 重試成功")) }),
  });
  assert.equal(out5.at(-1).type, "response.completed");
  assert.equal(out5.some((event) => event.item?.type === "function_call"), false);
});

test("真實 HTTP：關閉時拒答不重試；熱開啟後自動補送「繼續」重試一次，再失敗才停止", async (t) => {
  const seen = [];
  let outcomes = [];
  const sseBody = (events) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const next = outcomes.shift() || "refusal";
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (next === "answer") {
      res.end(sseBody([
        opening,
        { type: "content_block_start", content_block: { type: "text", text: "" } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "續寫後的答案" } },
        { type: "content_block_stop" },
        ...ending("end_turn"),
      ]));
    } else {
      res.end(sseBody(refusal));
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });

  const { dir, router: instance } = await loadRouterInDir({
    apiRoot: `http://127.0.0.1:${upstream.address().port}/v1`,
  });
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture", "session-id": "refusal-continue" };
  instance.markAuthValidated(headers);
  const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-local-only";
  t.after(() => {
    if (previousKey === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
  });
  const server = instance.routerServer;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (text) => fetch(`${base}/v1/responses`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "custom/claude-test", stream: true, input: [{ role: "user", content: text }] }),
    signal: AbortSignal.timeout(3000),
  });
  const parseSse = (raw) => raw.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));

  // 預設關閉：拒答直接失敗，不重送。
  outcomes = ["refusal", "answer"];
  const offEvents = parseSse(await (await post("hello")).text());
  assert.equal(offEvents.at(-1).type, "response.failed");
  assert.equal(seen.length, 1);
  assert.equal((await (await fetch(`${base}/healthz`)).json()).claudeRefusalAutoContinue, false);

  // 熱更新開啟：拒答後自動補「繼續」重試一次並成功。
  const settingsPath = join(dir, "settings.json");
  const saved = JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ ...saved, claudeRefusalAutoContinue: true }));
  seen.length = 0;
  outcomes = ["refusal", "answer"];
  const onEvents = parseSse(await (await post("hello again")).text());
  assert.equal(onEvents.at(-1).type, "response.completed");
  assert.equal(onEvents.at(-1).response.output[0].content[0].text, "續寫後的答案");
  assert.equal(seen.length, 2);
  assert.equal(seen[1].messages.at(-1).content.at(-1).text, "繼續");
  const healthAfterRecover = await (await fetch(`${base}/healthz`)).json();
  assert.equal(healthAfterRecover.claudeRefusalAutoContinue, true);
  assert.equal(healthAfterRecover.stats.claudeRefusalRetries, 1);
  assert.equal(healthAfterRecover.stats.claudeRefusalRecovered, 1);

  // 重試後還是拒答：總共只送兩次即停止並回報 response.failed。
  seen.length = 0;
  outcomes = ["refusal", "refusal", "answer"];
  const stillFailed = parseSse(await (await post("always refuse")).text());
  assert.equal(stillFailed.at(-1).type, "response.failed");
  assert.equal(seen.length, 2);
  const healthAfterFail = await (await fetch(`${base}/healthz`)).json();
  assert.equal(healthAfterFail.stats.claudeRefusalRetries, 2);
  assert.equal(healthAfterFail.stats.claudeRefusalRecovered, 1);
});
