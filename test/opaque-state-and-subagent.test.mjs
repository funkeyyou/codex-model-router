// Responses 密文整流器、跨供應商子 Agent 加密任務保護、經典子 Agent 目錄標記與 multi_agent_v2 覆蓋偵測。

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { loadPayloads, loadRouterWith } from "./helpers/payloads.mjs";

const { router, installer } = await loadPayloads();
// 真實格式的 Fernet 密文前綴（gAAAAA...）
const FERNET_BLOB = "gAAAAABn" + "A".repeat(80);

test("辨識各家密文／壓縮／跨資源拒絕錯誤，不誤判一般 400", () => {
  assert.ok(router.detectOpaqueStateRejection(400, JSON.stringify({ error: { code: "invalid_encrypted_content", message: "bad" } }), {}, true));
  assert.ok(router.detectOpaqueStateRejection(400, JSON.stringify({ code: "invalid-argument", error: "Could not decrypt the provided encrypted_content" }), {}, true));
  assert.ok(router.detectOpaqueStateRejection(502, "Encrypted function output content could not be decrypted or decoded.", {}, false));
  const azure = router.detectOpaqueStateRejection(400, JSON.stringify({ error: { message: "The requested item was created under a different Azure OpenAI resource." } }), {}, true);
  assert.equal(azure.itemIds, true);
  assert.equal(router.detectOpaqueStateRejection(400, JSON.stringify({ error: { message: "context length exceeded" } }), {}, true), null);
  // 第三方 422 且請求含陌生壓縮條目時，僅換掉壓縮條目重試。
  const foreignCompact = router.detectOpaqueStateRejection(422, "unknown item type compaction", {
    input: [{ type: "compaction", encrypted_content: FERNET_BLOB }],
  }, true);
  assert.deepEqual(foreignCompact, { reasoning: false, compaction: true, itemIds: false });
});

test("rectifyOpaqueState 剝離異家推理與陌生壓縮，但絕不刪掉末尾的加密 agent_message", () => {
  const body = {
    input: [
      { id: "abc_rs_1", type: "reasoning", encrypted_content: FERNET_BLOB },
      { id: "abc_msg_1", type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      { type: "compaction", encrypted_content: FERNET_BLOB },
      { type: "function_call_output", call_id: "c1", output: [{ type: "encrypted_content", encrypted_content: FERNET_BLOB }] },
      { type: "agent_message", content: [{ type: "encrypted_content", encrypted_content: FERNET_BLOB }] },
    ],
  };
  assert.equal(router.carriesEncryptedAgentTask(body), true);
  const res = router.rectifyOpaqueState(body, { reasoning: true, compaction: true, itemIds: false });
  assert.equal(res.applied, true);
  assert.equal(res.removedReasoning, 1);
  assert.equal(res.replacedCompaction, 1);
  assert.equal(res.replacedEncryptedParts, 1);
  assert.equal(res.removedForeignIds, 1);
  const tail = res.body.input.at(-1);
  assert.equal(tail.type, "agent_message", "末尾的子 Agent 加密任務必須原樣保留");
  assert.equal(tail.content[0].encrypted_content, FERNET_BLOB);
});

test("端到端：第三方原生 Responses 拒絕異家密文時自動整流並重試一次", async (t) => {
  const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => {
    if (previousKey === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
  });
  const route = {
    pickerSlug: "custom/relay-gpt", upstreamModel: "gpt-relay", displayName: "relay/gpt-relay",
    providerHost: "gateway.example", efforts: ["low", "high"], stripReasoning: false, contextWindow: null,
  };
  const instance = await loadRouterWith({ upstreamWebSocket: false, routes: [route] });
  instance.routerServer.listen(0, "127.0.0.1");
  await once(instance.routerServer, "listening");
  t.after(() => new Promise((resolve) => instance.routerServer.close(resolve)));
  const origin = `http://127.0.0.1:${instance.routerServer.address().port}`;
  const originalFetch = globalThis.fetch;
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const href = String(url);
    if (href.endsWith("/models")) return new Response("missing client_version", { status: 400 });
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (bodies.length === 1) {
      return new Response(JSON.stringify({ error: { code: "invalid_encrypted_content", message: "The encrypted content could not be verified." } }), {
        status: 400, headers: { "content-type": "application/json" },
      });
    }
    return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
      status: 200, headers: { "content-type": "text/event-stream" },
    });
  });
  const res = await originalFetch(`${origin}/v1/responses`, {
    method: "POST",
    headers: { authorization: "Bearer fixture", "chatgpt-account-id": "acc", "content-type": "application/json" },
    body: JSON.stringify({
      model: route.pickerSlug, stream: true,
      input: [
        { type: "reasoning", encrypted_content: FERNET_BLOB },
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].input.some((i) => i.type === "reasoning"), false);
});

test("端到端：只有末尾加密子 Agent 任務被拒時回傳 unreadable_encrypted_agent_task，不空轉", async (t) => {
  const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => {
    if (previousKey === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
  });
  const route = {
    pickerSlug: "custom/relay-gpt", upstreamModel: "gpt-relay", displayName: "relay/gpt-relay",
    providerHost: "gateway.example", efforts: ["low", "high"], stripReasoning: false, contextWindow: null,
  };
  const instance = await loadRouterWith({ upstreamWebSocket: false, routes: [route] });
  instance.routerServer.listen(0, "127.0.0.1");
  await once(instance.routerServer, "listening");
  t.after(() => new Promise((resolve) => instance.routerServer.close(resolve)));
  const origin = `http://127.0.0.1:${instance.routerServer.address().port}`;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/models")) return new Response("missing client_version", { status: 400 });
    return new Response(JSON.stringify({ error: { code: "invalid_encrypted_content", message: "Cannot decrypt" } }), {
      status: 400, headers: { "content-type": "application/json" },
    });
  });
  const res = await originalFetch(`${origin}/v1/responses`, {
    method: "POST",
    headers: { authorization: "Bearer fixture", "chatgpt-account-id": "acc", "content-type": "application/json" },
    body: JSON.stringify({
      model: route.pickerSlug, stream: true,
      input: [{ type: "agent_message", content: [{ type: "encrypted_content", encrypted_content: FERNET_BLOB }] }],
    }),
  });
  assert.equal(res.status, 400);
  const payload = await res.json();
  assert.equal(payload.error.code, "unreadable_encrypted_agent_task");
  assert.equal(router.codexFailureCode("unreadable_encrypted_agent_task"), "invalid_prompt");
});

test("經典子 Agent 標記寫入 /models 與 apiKeyCatalog，並正確偵測 config.toml 的 multi_agent_v2", () => {
  const catalog = { models: [{ slug: "gpt-6", visibility: "list", multi_agent_version: "v2" }, { slug: "custom/a", visibility: "list" }] };
  const stamped = router.applyClassicSubagents(catalog, true);
  assert.deepEqual(stamped.models.map((m) => m.multi_agent_version), ["v1", "v1"]);
  assert.equal(router.applyClassicSubagents(catalog, false), catalog);
  const apiCat = installer.apiKeyCatalog(catalog, true);
  assert.equal(apiCat.models[0].multi_agent_version, "v1");

  assert.equal(installer.codexConfigForcesMultiAgentV2("[features]\nmulti_agent_v2 = true\n"), true);
  assert.equal(installer.codexConfigForcesMultiAgentV2("[features.multi_agent_v2]\nenabled = true\n"), true);
  assert.equal(installer.codexConfigForcesMultiAgentV2("features = { multi_agent_v2 = { enabled = true } }\n"), true);
  assert.equal(installer.codexConfigForcesMultiAgentV2("[features]\nmulti_agent_v2 = false\n"), false);
  assert.equal(installer.codexConfigForcesMultiAgentV2("[features]\nmulti_agent = true\n"), false);
});

// Codex 新版多代理工具的格式：message 參數帶 "encrypted": true，OpenAI 依此加密主 Agent 寫的任務。
const ENCRYPTED_MESSAGE = /"description":"Initial plain-text task for the new agent\.","encrypted":true/;
const spawnTool = () => ({
  type: "function", name: "spawn_agent", strict: false,
  parameters: { type: "object", additionalProperties: false, required: ["task_name", "message"], properties: {
    task_name: { type: "string" },
    message: { type: "string", description: "Initial plain-text task for the new agent.", encrypted: true },
    options: { type: "object", default: { encrypted: true }, properties: { encrypted: { type: "boolean" } } },
  } },
});

test("經典工具模式移除多代理工具的加密標註（頂層、additional_tools 與 namespace），其餘工具定義不動", () => {
  const shell = { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } };
  const body = { model: "custom/relay-gpt", tools: [spawnTool(), shell], input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    { type: "additional_tools", tools: [{ type: "namespace", name: "agents", tools: [spawnTool()] }] },
  ] };
  const before = structuredClone(body);
  const next = router.plaintextAgentTaskTools(body);
  assert.match(JSON.stringify(body), ENCRYPTED_MESSAGE);
  assert.doesNotMatch(JSON.stringify(next), ENCRYPTED_MESSAGE);
  const message = next.tools[0].parameters.properties.message;
  assert.deepEqual(message, { type: "string", description: "Initial plain-text task for the new agent." });
  assert.deepEqual(next.input[1].tools[0].tools[0].parameters.properties.message, message);
  // 名為 encrypted 的屬性與預設值是資料，不是標註。
  const options = before.tools[0].parameters.properties.options;
  next.tools[0].parameters.properties.options.default.encrypted = true;
  assert.deepEqual(next.tools[0].parameters.properties.options, options);
  assert.equal(next.tools[1], body.tools[1]);
  assert.equal(next.input[0], body.input[0]);
  assert.deepEqual(body, before, "不就地改動請求");
  const plain = { tools: [shell], input: [{ type: "additional_tools", tools: [shell] }] };
  assert.equal(router.plaintextAgentTaskTools(plain), plain);
});

test("端到端：開啟經典工具時，送往第三方 Responses 的派工工具不再要求加密；關閉時原樣轉送", async (t) => {
  const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => {
    if (previousKey === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
  });
  const route = {
    pickerSlug: "custom/relay-gpt", upstreamModel: "gpt-relay", displayName: "relay/gpt-relay",
    providerHost: "gateway.example", efforts: ["low", "high"], stripReasoning: false, contextWindow: null,
  };
  const originalFetch = globalThis.fetch;
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    if (String(url).endsWith("/models")) return new Response("missing client_version", { status: 400 });
    bodies.push(JSON.parse(options.body));
    return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
      status: 200, headers: { "content-type": "text/event-stream" },
    });
  });
  for (const classicSubagents of [true, false]) {
    const instance = await loadRouterWith({ upstreamWebSocket: false, classicSubagents, routes: [route] });
    instance.routerServer.listen(0, "127.0.0.1");
    await once(instance.routerServer, "listening");
    t.after(() => new Promise((resolve) => instance.routerServer.close(resolve)));
    const res = await originalFetch(`http://127.0.0.1:${instance.routerServer.address().port}/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer fixture", "chatgpt-account-id": "acc", "content-type": "application/json" },
      body: JSON.stringify({ model: route.pickerSlug, stream: true, input: [
        { type: "additional_tools", tools: [{ type: "namespace", name: "agents", tools: [spawnTool()] }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "delegate" }] },
      ] }),
    });
    assert.equal(res.status, 200);
    await res.text();
    const forwarded = JSON.stringify(bodies.at(-1));
    assert.match(forwarded, /Initial plain-text task for the new agent/);
    assert.equal(ENCRYPTED_MESSAGE.test(forwarded), !classicSubagents);
  }
});
