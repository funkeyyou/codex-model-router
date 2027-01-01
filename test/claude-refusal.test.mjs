import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { loadPayloads } from "./helpers/payloads.mjs";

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

test("舊版續寫 callback 不再執行，Claude 拒答保持可見", async () => {
  assert.equal(bridge.buildClaudeRefusalContinueRequest, undefined);
  const events = [];
  await bridge.bridgeAnthropicStream(sse([
    { type: "message_start", message: { id: "m" } },
    { type: "message_delta", delta: { stop_reason: "refusal" } },
    { type: "message_stop" },
  ]), event => events.push(event), { retryOnRefusal: () => assert.fail("must not retry") });
  assert.equal(events.at(-1).type, "response.failed");
});
