// 原生 Responses 第三方上游排雷層：MiniMax 遲到參數、MiMo 空身分回填、
// 平行工具輸出重排、Kimi／DeepSeek 助手訊息修復，以及 xAI 嚴格清洗與還原。

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { loadPayloads, loadRouterWith } from "./helpers/payloads.mjs";

const { router } = await loadPayloads();

const parseSse = (text) => text.split(/\r?\n\r?\n/)
  .map((block) => /^data:\s*(.*)$/m.exec(block)?.[1])
  .filter((data) => data && data !== "[DONE]")
  .map((data) => JSON.parse(data));

test("MiniMax 遲到參數：先收空 arguments 結束事件、後收 delta 時補齊並正常輸出", () => {
  const repair = router.createResponsesStreamRepair();
  const out = [
    ...repair.push('event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","name":"shell","call_id":"c1","arguments":""}}'),
    ...repair.push('event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":""}'),
    ...repair.push('event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"fc_1","type":"function_call","name":"shell","call_id":"c1","arguments":""}}'),
    ...repair.push('event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"cmd\\":\\"ls\\"}"}'),
    ...repair.push('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"id":"fc_1","type":"function_call","name":"shell","call_id":"c1","arguments":"{\\"cmd\\":\\"ls\\"}"}]}}'),
    ...repair.finish(),
  ].join("");
  const events = parseSse(out);
  const argDone = events.find((e) => e.type === "response.function_call_arguments.done");
  const itemDone = events.find((e) => e.type === "response.output_item.done");
  assert.equal(argDone.arguments, '{"cmd":"ls"}');
  assert.equal(itemDone.item.arguments, '{"cmd":"ls"}');
});

test("Xiaomi MiMo 空身分回填：從 output_item.added 依非空 id 回填 name 與 call_id；空 id 不亂配對", () => {
  const repair = router.createResponsesStreamRepair();
  const out = [
    ...repair.push('data: {"type":"response.output_item.added","item":{"id":"fc_mimo","type":"function_call","name":"exec_command","call_id":"call_42","arguments":""}}'),
    ...repair.push('data: {"type":"response.output_item.done","item":{"id":"fc_mimo","type":"function_call","name":"","call_id":"","arguments":"{\\"cmd\\":\\"pwd\\"}"}}'),
    ...repair.push('data: {"type":"response.output_item.done","item":{"id":"","type":"function_call","name":"","call_id":"","arguments":"{}"}}'),
    ...repair.push('data: {"type":"response.completed","response":{"status":"completed","output":[{"id":"fc_mimo","type":"function_call","name":"","call_id":"","arguments":"{\\"cmd\\":\\"pwd\\"}"}]}}'),
    ...repair.finish(),
  ].join("");
  const events = parseSse(out);
  const dones = events.filter((e) => e.type === "response.output_item.done");
  assert.equal(dones[0].item.name, "exec_command");
  assert.equal(dones[0].item.call_id, "call_42");
  assert.equal(dones[1].item.name, "", "空 id 絕不從別的呼叫借用名稱");
  const completed = events.find((e) => e.type === "response.completed");
  assert.equal(completed.response.output[0].name, "exec_command");
  assert.equal(completed.response.output[0].call_id, "call_42");
});

test("平行工具輸出間的 developer 通知延後到整批輸出後，Kimi／DeepSeek 夾心助手訊息挪前、空訊息刪除", () => {
  const user = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const notice = (text) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
  const say = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const call = (id) => ({ type: "function_call", name: "view_image", arguments: "{}", call_id: id });
  const output = (id) => ({ type: "function_call_output", call_id: id, output: "ok" });

  const body = {
    input: [
      user("look"),
      call("c1"), call("c2"),
      say("Checking both"),
      say(""),
      output("c1"), notice("<image_resize_notice>1</image_resize_notice>"), output("c2"),
      say(""),
    ],
  };
  const normalized = router.normalizeNativeResponsesHistory(body);
  assert.deepEqual(
    normalized.input.map((item) => item.call_id || `${item.role}:${item.content[0].text}`),
    ["user:look", "assistant:Checking both", "c1", "c2", "c1", "c2", "developer:<image_resize_notice>1</image_resize_notice>"],
  );
  // 沒有異常排列時原樣回傳同一個物件參考。
  assert.equal(router.normalizeNativeResponsesHistory(normalized), normalized);
});

test("xAI 清洗：攤平 namespace、提升 additional_tools、清掉私有欄位與 oneOf、還原回應與整數浮點", () => {
  assert.equal(router.isXaiResponsesHost("https://api.x.ai/v1"), true);
  assert.equal(router.isXaiResponsesHost("https://gateway.example/v1"), false);

  const req = {
    model: "xai/grok-4.5",
    prompt_cache_retention: "24h",
    safety_identifier: "u1",
    presence_penalty: 0.2,
    stop: ["END"],
    include: ["reasoning.encrypted_content", "output.encrypted_content"],
    tools: [
      { type: "namespace", name: "mcp__codex", tools: [
        { type: "function", name: "automation_update", parameters: {
          oneOf: [{ type: "null" }, { type: "object", properties: { id: { type: "string" } }, required: ["id"] }],
        }, external_web_access: true },
      ] },
      { type: "tool_search" },
    ],
    input: [
      { type: "additional_tools", tools: [{ type: "function", name: "extra_fn", parameters: { type: "object", properties: {} } }] },
      { type: "reasoning", summary: [], content: null },
      { type: "function_call", name: "automation_update", namespace: "mcp__codex", call_id: "c1", arguments: "{}" },
      { type: "function_call_output", output: "orphan receipt" },
    ],
  };
  const { body, restoreMap, changed } = router.sanitizeXaiResponsesRequest(req);
  assert.equal(changed, true);
  assert.equal("prompt_cache_retention" in body, false);
  assert.equal("safety_identifier" in body, false);
  assert.equal("presence_penalty" in body, false);
  assert.equal("stop" in body, false);
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
  assert.deepEqual(body.tools.map((t) => t.name), ["mcp__codex__automation_update", "extra_fn"]);
  assert.equal("external_web_access" in body.tools[0], false);
  assert.equal(body.tools[0].parameters.type, "object");
  assert.deepEqual(body.tools[0].parameters.required, ["id"]);
  assert.equal(body.input.some((i) => i.type === "additional_tools"), false);
  assert.equal("content" in body.input[0], false);
  assert.equal(body.input[1].name, "mcp__codex__automation_update");
  assert.equal("namespace" in body.input[1], false);
  assert.equal(body.input[2].role, "user");

  const restored = router.restoreXaiResponsesEvent({
    type: "response.output_item.done",
    item: { type: "function_call", name: "mcp__codex__automation_update", call_id: "c1", arguments: '{"limit":5.0}' },
  }, restoreMap);
  assert.equal(restored.changed, true);
  assert.equal(restored.event.item.name, "automation_update");
  assert.equal(restored.event.item.namespace, "mcp__codex");
  assert.equal(restored.event.item.arguments, '{"limit":5}');
});

test("端到端：api.x.ai 原生 Responses 清洗請求並還原串流事件與遲到參數", async (t) => {
  const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => {
    if (previousKey === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
  });
  const route = {
    pickerSlug: "custom/xai-grok-4", upstreamModel: "grok-4", displayName: "xai/grok-4",
    providerHost: "api.x.ai", providerId: "xai", efforts: ["low", "high"], stripReasoning: false, contextWindow: null,
  };
  const instance = await loadRouterWith({
    upstreamWebSocket: false,
    providers: [{ id: "xai", apiRoot: "https://api.x.ai/v1", keychainService: "xai" }],
    routes: [route],
  });
  instance.routerServer.listen(0, "127.0.0.1");
  await once(instance.routerServer, "listening");
  t.after(() => new Promise((resolve) => instance.routerServer.close(resolve)));
  const origin = `http://127.0.0.1:${instance.routerServer.address().port}`;
  const originalFetch = globalThis.fetch;
  let seenUpstreamBody = null;
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const href = String(url);
    if (href.endsWith("/models")) return new Response("missing client_version", { status: 400 });
    seenUpstreamBody = JSON.parse(options.body);
    const sse = [
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_x","type":"function_call","name":"mcp__codex__ping","call_id":"cx","arguments":""}}',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"fc_x","type":"function_call","name":"","call_id":"","arguments":""}}',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_x","delta":"{\\"count\\":3.0}"}',
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"id":"fc_x","type":"function_call","name":"","call_id":"","arguments":"{\\"count\\":3.0}"}]}}',
    ].join("\n\n") + "\n\n";
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const res = await originalFetch(`${origin}/v1/responses`, {
    method: "POST",
    headers: { authorization: "Bearer fixture", "chatgpt-account-id": "acc", "content-type": "application/json" },
    body: JSON.stringify({
      model: route.pickerSlug, stream: true, prompt_cache_retention: "24h",
      tools: [{ type: "namespace", name: "mcp__codex", tools: [{ type: "function", name: "ping", parameters: { type: "object", properties: {} } }] }],
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal("prompt_cache_retention" in seenUpstreamBody, false);
  assert.equal(seenUpstreamBody.tools[0].name, "mcp__codex__ping");
  const events = parseSse(await res.text());
  const done = events.find((e) => e.type === "response.output_item.done");
  assert.equal(done.item.name, "ping");
  assert.equal(done.item.namespace, "mcp__codex");
  assert.equal(done.item.call_id, "cx");
  assert.equal(done.item.arguments, '{"count":3}');
});
