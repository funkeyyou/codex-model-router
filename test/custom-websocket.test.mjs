// 自訂 Responses 路由的上游 WebSocket：增量接續、完整重送、錯誤與 HTTP 回退，以及新增模型時的探測與開關。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { loadPayloads, loadRouterWith } from "./helpers/payloads.mjs";

const { installer, router: codec } = await loadPayloads();
const silent = { write() {}, line() {} };
const inputUrl = new URL("http://127.0.0.1/v1/responses");
const slug = "custom/ws-test";
const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "ws-account", "session-id": "ws-session" };
const user = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const answer = (text, id = "msg_" + text) => ({ type: "message", id, role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }] });
const events = (id, output = [answer(id)]) => [
  { type: "codex.rate_limits", rate_limits: { primary: { used_percent: 99 } } },
  { type: "response.created", response: { id, status: "in_progress" } },
  { type: "response.in_progress", response: { id, status: "in_progress" } },
  ...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
  { type: "response.completed", response: { id, status: "completed", output, usage: { input_tokens: 9, output_tokens: 2 } } },
];

// 真的 WebSocket 上游。onRequest(payload, connection, index) 決定每一輪怎麼回。
async function gateway(t, { onRequest = (_payload, connection, index) => connection.send(...events("resp_" + index)), reject = 0 } = {}) {
  const state = { requests: [], connections: [], http: [], paths: [], upgrades: [], handshakes: 0 };
  const sockets = new Set();
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    state.paths.push(request.url);
    state.http.push(text ? JSON.parse(text) : null);
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (request.url === "/v1/messages") {
      const messages = [
        { type: "message_start", message: { id: "m", usage: { input_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "http-claude" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ];
      response.end(messages.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
      return;
    }
    if (request.url === "/v1/chat/completions") {
      response.end('data: {"choices":[{"index":0,"delta":{"content":"http-chat"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      return;
    }
    response.end(events("http_" + state.http.length).map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("upgrade", (request, socket) => {
    state.upgrades.push(request.url);
    state.handshakes += 1;
    socket.on("error", () => {});
    if (reject) { socket.end("HTTP/1.1 " + reject + " No\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return; }
    const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    const connection = {
      headers: request.headers, closed: false, messages: [],
      send: (...items) => { for (const item of items) socket.write(codec.encodeWebSocketFrame(1, JSON.stringify(item))); },
      drop: () => socket.destroy(),
    };
    socket.on("close", () => { connection.closed = true; });
    state.connections.push(connection);
    const reader = codec.createWebSocketFrameReader();
    socket.on("data", (chunk) => {
      for (const frame of reader.push(chunk)) {
        if (frame.opcode === 8) { socket.end(codec.encodeWebSocketFrame(8, frame.payload)); return; }
        if (frame.opcode !== 1) continue;
        const payload = JSON.parse(frame.payload);
        connection.messages.push(payload);
        if (payload.type !== "response.create") continue;
        state.requests.push(payload);
        onRequest(payload, connection, state.requests.length);
      }
    });
  });
  // Windows 可能分配到 Fetch/WebSocket 禁用的埠（例如 6669），與握手或路由能力無關。
  const blocked = new Set([1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000,
    6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
  for (let attempt = 0; ; attempt++) {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    if (!blocked.has(server.address().port)) break;
    await new Promise(resolve => server.close(resolve));
    assert.ok(attempt < 16, "無法分配可用的測試埠");
  }
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise((resolve) => server.close(resolve)); });
  state.apiRoot = "http://127.0.0.1:" + server.address().port + "/v1";
  return state;
}

async function setup(t, upstream, route = {}, settings = {}) {
  const router = await loadRouterWith({ apiRoot: upstream.apiRoot, baseUrl: upstream.apiRoot, usageLog: false, routes: [{
    pickerSlug: slug, upstreamModel: "gpt-test", displayName: "gpt-test", providerHost: "127.0.0.1",
    efforts: ["low", "high"], stripReasoning: false, webSocket: true, webSocketProbe: "supported", ...route,
  }], ...settings });
  router.markAuthValidated(headers);
  const previous = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previous;
  });
  const newState = () => {
    const state = { session: null, upstreamRetryAt: 0, connectionNamespace: "ws-" + Math.random() };
    t.after(() => state.customSession?.destroy());
    return state;
  };
  const shared = newState();
  const run = async (body, { state = shared, signal = new AbortController().signal } = {}) => {
    const chunks = [];
    const socket = { destroyed: false, writable: true, write(chunk) { chunks.push(Buffer.from(chunk)); return true; }, end() { this.writable = false; } };
    const received = () => router.parseWebSocketFrames(Buffer.concat(chunks)).frames
      .filter((frame) => frame.opcode === 1).map((frame) => JSON.parse(frame.payload));
    try {
      await router.handleWebSocketResponseInner({ headers }, socket, inputUrl,
        { type: "response.create", model: slug, stream: true, store: false, ...body }, { signal, abort() {} }, state);
    } catch (error) {
      throw Object.assign(new Error(error.message), { name: error.name, received: received() });
    }
    return received();
  };
  return { router, run, newState, shared };
}

test("同一對話沿用一條上游連線，後續只送新增項目；協定事件不轉給 Codex", async (t) => {
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAAAcipher" };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"q": "x"}', status: "completed" };
  const upstream = await gateway(t, { onRequest: (_p, connection, index) =>
    connection.send(...events("resp_" + index, index === 1 ? [reasoning, call] : [answer("done")])) });
  const { run } = await setup(t, upstream);
  const first = await run({ input: [user("a")] });
  assert.deepEqual(first.map((event) => event.type), ["response.created", "response.in_progress",
    "response.output_item.done", "response.output_item.done", "response.completed"]);
  await run({ previous_response_id: "resp_1", input: [{ type: "function_call_output", call_id: "call_1", output: "ok" }] });
  await run({ previous_response_id: "resp_2", input: [user("b")] });
  assert.equal(upstream.connections.length, 1);
  assert.equal(upstream.http.length, 0);
  assert.equal(upstream.connections[0].headers.authorization, "Bearer fixture-key");
  assert.match(upstream.connections[0].headers["openai-beta"], /responses_websockets/);
  assert.deepEqual(upstream.requests.map((request) => request.previous_response_id), [undefined, "resp_1", "resp_2"]);
  assert.deepEqual(upstream.requests.map((request) => request.model), ["gpt-test", "gpt-test", "gpt-test"]);
  assert.deepEqual(upstream.requests[1].input, [{ type: "function_call_output", call_id: "call_1", output: "ok" }]);
  assert.deepEqual(upstream.requests[2].input, [user("b")]);
});

test("Codex 送完整歷史時同樣只傳新增項目；前文被改過就送完整內容", async (t) => {
  const upstream = await gateway(t);
  const { run } = await setup(t, upstream);
  await run({ input: [user("a")] });
  const replay = { type: "message", role: "assistant", content: [{ type: "output_text", text: "resp_1" }] };
  await run({ input: [user("a"), replay, user("b")] });
  assert.equal(upstream.requests[1].previous_response_id, "resp_1");
  assert.deepEqual(upstream.requests[1].input, [user("b")]);
  const edited = [user("a 改過"), replay, user("c")];
  await run({ input: edited });
  assert.equal(upstream.requests[2].previous_response_id, undefined);
  assert.deepEqual(upstream.requests[2].input, edited);
  assert.equal(upstream.connections.length, 1);
});

test("自動探測僅支援完整歷史的路由不嘗試增量", async (t) => {
  const upstream = await gateway(t);
  const { run } = await setup(t, upstream, { webSocketProbe: "full" });
  await run({ input: [user("a")] });
  await run({ previous_response_id: "resp_1", input: [user("b")] });
  assert.equal(upstream.requests[1].previous_response_id, undefined);
  assert.deepEqual(upstream.requests[1].input.map((item) => item.role), ["user", "assistant", "user"]);
});

test("固定 Responses 介面的工具名稱轉換後仍能只送新增項目", async (t) => {
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "files__edit", arguments: '{ "input": "hello" }' };
  const upstream = await gateway(t, { onRequest: (_p, connection, index) =>
    connection.send(...events("resp_" + index, index === 1 ? [call] : [answer("done")])) });
  const { run } = await setup(t, upstream, { protocol: "responses" });
  const tools = [{ type: "namespace", name: "files", tools: [{ type: "custom", name: "edit" }] }];
  const received = await run({ input: [user("a")], tools });
  assert.equal(received.at(-1).response.output[0].type, "custom_tool_call");
  await run({ previous_response_id: "resp_1", tools, input: [{ type: "custom_tool_call_output", call_id: "call_1", output: "ok" }] });
  assert.equal(upstream.requests[1].previous_response_id, "resp_1");
  assert.deepEqual(upstream.requests[1].input, [{ type: "function_call_output", call_id: "call_1", output: "ok" }]);
});

test("上游忘記前一輪時在同一條連線重送完整歷史，Codex 看不到錯誤", async (t) => {
  const upstream = await gateway(t, { onRequest(payload, connection, index) {
    if (payload.previous_response_id) connection.send({ type: "error", status: 400, error: { code: "previous_response_not_found", message: "gone" } });
    else connection.send(...events("resp_" + index));
  } });
  const { run } = await setup(t, upstream);
  await run({ input: [user("a")] });
  const received = await run({ previous_response_id: "resp_1", input: [user("b")] });
  assert.equal(received.at(-1).type, "response.completed");
  assert.ok(received.every((event) => event.type !== "error"));
  assert.equal(upstream.requests.length, 3);
  assert.equal(upstream.requests[2].input.length, 3);
  assert.equal(upstream.connections.length, 1);
  assert.equal(upstream.http.length, 0);
});

test("閒置連線被關閉後重連並送完整歷史", async (t) => {
  const upstream = await gateway(t);
  const { run } = await setup(t, upstream);
  await run({ input: [user("a")] });
  upstream.connections[0].drop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  await run({ previous_response_id: "resp_1", input: [user("b")] });
  assert.equal(upstream.connections.length, 2);
  assert.equal(upstream.requests[1].previous_response_id, undefined);
  assert.equal(upstream.requests[1].input.length, 3);
  assert.equal(upstream.http.length, 0);
});

test("握手失敗改用 HTTP；連續失敗後整個供應商冷卻，官方連線不受影響", async (t) => {
  const upstream = await gateway(t, { reject: 404 });
  const { router, run, newState } = await setup(t, upstream);
  const received = await run({ input: [user("a")] });
  assert.equal(received.at(-1).type, "response.completed");
  await run({ previous_response_id: "http_1", input: [user("b")] });
  assert.equal(upstream.handshakes, 1, "同一條連線在重試時間內不再握手");
  assert.equal(upstream.http.length, 2);
  assert.equal(Object.hasOwn(upstream.http[1], "previous_response_id"), false);
  assert.equal(Object.hasOwn(upstream.http[1], "type"), false);
  assert.equal(upstream.http[1].input.length, 3);
  await run({ input: [user("c")] }, { state: newState() });
  assert.equal(upstream.handshakes, 2);
  await run({ input: [user("d")] }, { state: newState() });
  assert.equal(upstream.handshakes, 2, "達到門檻後新對話也直接走 HTTP");
  assert.equal(router.upstreamWebSocketInCooldown(), false);
});

test("帶狀態碼的錯誤當成 HTTP 錯誤處理，之後的回合仍可使用", async (t) => {
  const upstream = await gateway(t, { onRequest(_payload, connection, index) {
    if (index === 1) connection.send({ type: "error", status: 429, error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "slow down" } });
    else connection.send(...events("resp_" + index));
  } });
  const { run } = await setup(t, upstream);
  const failed = await run({ input: [user("a")] });
  assert.deepEqual(failed.map((event) => event.type), ["error", "response.failed"]);
  assert.equal(failed[1].response.error.code, "rate_limit_exceeded");
  assert.equal(upstream.http.length, 0, "上游已明確回覆，不再用 HTTP 重送");
  assert.equal((await run({ input: [user("a")] })).at(-1).type, "response.completed");
});

test("已輸出內容後斷線不重送；開始前斷線才改用 HTTP", async (t) => {
  let partial = true;
  const upstream = await gateway(t, { onRequest(_payload, connection) {
    if (partial) connection.send(...events("resp_x").slice(0, 3), { type: "response.output_text.delta", delta: "部分" });
    setTimeout(connection.drop, 20);
  } });
  const { run, newState } = await setup(t, upstream);
  await assert.rejects(run({ input: [user("a")] }), (error) => error.received.some((event) => event.delta === "部分"));
  assert.equal(upstream.http.length, 0);
  partial = false;
  assert.equal((await run({ input: [user("a")] }, { state: newState() })).at(-1).type, "response.completed");
  assert.equal(upstream.http.length, 1);
});

test("取消時通知上游並關閉連線，不改走 HTTP", async (t) => {
  const controller = new AbortController();
  const upstream = await gateway(t, { onRequest(_payload, connection) {
    connection.send(...events("resp_x").slice(0, 3));
    setTimeout(() => controller.abort(), 20);
  } });
  const { run, shared } = await setup(t, upstream);
  await assert.rejects(run({ input: [user("a")] }, { signal: controller.signal }), { name: "AbortError" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(shared.customSession.closed, true);
  assert.equal(upstream.connections[0].messages.at(-1).type, "response.cancel");
  assert.equal(upstream.connections[0].closed, true);
  assert.equal(upstream.http.length, 0);
});

test("模型開關或全域開關關閉時維持 HTTP", async (t) => {
  const upstream = await gateway(t);
  for (const [route, settings] of [[{ webSocket: false }, {}], [{}, { upstreamWebSocket: false }]]) {
    const { run } = await setup(t, upstream, route, settings);
    await run({ input: [user("a")] });
  }
  assert.equal(upstream.handshakes, 0);
  assert.equal(upstream.http.length, 2);
});

// 探測用的上游：recall 決定第二輪答不答得出第一輪的代碼。
const probeGateway = (t, recall = true) => {
  let code = null;
  return gateway(t, { onRequest(payload, connection, index) {
    if (!payload.previous_response_id) code = /\d{6}/.exec(JSON.stringify(payload.input))[0];
    const ack = /OK-[a-f0-9]{6}/.exec(JSON.stringify(payload.input))?.[0] || "OK";
    connection.send(...events("resp_" + index, [answer(payload.previous_response_id && recall ? code : ack)]));
  } });
};

test("探測要實際接續前文才算支援；忽略前文、握手失敗與限流分別處理", async (t) => {
  const good = await probeGateway(t);
  assert.equal(await installer.probeWebSocket(good.apiRoot, "key", "m", silent), "supported");
  assert.equal(good.requests[1].previous_response_id, "resp_1");
  assert.equal(good.connections[0].headers.authorization, "Bearer key");
  assert.equal(await installer.probeWebSocket((await probeGateway(t, false)).apiRoot, "key", "m", silent), "unsupported");
  assert.equal(await installer.probeWebSocket((await gateway(t, { reject: 404 })).apiRoot, "key", "m", silent), "unsupported");
  const busy = await gateway(t, { onRequest: (_p, connection) => connection.send({ type: "error", status: 429, error: { message: "busy" } }) });
  assert.equal(await installer.probeWebSocket(busy.apiRoot, "key", "m", silent), "unknown");
  const stuck = await gateway(t, { onRequest() {} });
  assert.equal(await installer.probeWebSocket(stuck.apiRoot, "key", "m", silent, { turnMs: 50 }), "unknown");
});

test("新增 Responses、Claude 和 Gemini 模型探測閘道前端，固定 Chat / Anthropic 除外", async (t) => {
  const upstream = await probeGateway(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [], output: [
    { type: "function_call", name: "report_status", arguments: "{}", call_id: "1" },
    { type: "custom_tool_call", name: "exec", input: "1+1", call_id: "2" }] }));
  const lines = [];
  const log = { write: (text) => lines.push(text), line: (text) => lines.push(text) };
  for (const protocol of ["auto", "responses"]) {
    const { route } = await installer.buildRouteForModel({ apiRoot: upstream.apiRoot }, "key", "gpt-6.1-sol", log, "default", { protocol });
    assert.equal(route.webSocket, true, protocol);
    assert.equal(route.webSocketProbe, "supported", protocol);
  }
  assert.match(lines[1], /WebSocket/);
  assert.equal(upstream.handshakes, 2);
  for (const [model, protocol, translate] of [["gemini-test", "responses", undefined], ["claude-sonnet-5", "auto", "anthropic"], ["pj-claude-sonnet-v4", "responses", undefined], ["pj-claude-opus-v5", "responses", undefined]]) {
    const { route } = await installer.buildRouteForModel({ apiRoot: upstream.apiRoot }, "key", model, silent, "default",
      { protocol, modelsDevCap: { contextWindow: 200000 } });
    assert.equal(route.translate, translate);
    assert.equal(route.webSocketProbe, "supported");
    assert.equal(route.webSocket, true);
  }
  for (const protocol of ["chat", "anthropic"]) {
    const { route } = await installer.buildRouteForModel({ apiRoot: upstream.apiRoot }, "key", "pj-claude-test", silent,
      "default", { protocol, modelsDevCap: { contextWindow: 200000 } });
    assert.equal(route.translate, protocol);
    assert.equal(route.protocol, protocol);
    assert.equal(installer.webSocketConfigurable(route), false);
    assert.equal(route.webSocketProbe, undefined);
  }
  assert.deepEqual(upstream.upgrades, Array(6).fill("/v1/responses"));
});

test("管理頁開關、重新偵測與重新探測", () => {
  const route = { pickerSlug: slug, upstreamModel: "gpt-6.1-sol", displayName: "gpt", efforts: ["low"], contextWindow: 1000000 };
  const state = (item) => [{ routes: [item] }, { routes: [item] }, { models: [{ slug, display_name: "gpt", context_window: 1000000 }] }];
  const edit = (item, change) => installer.planEditModel(...state(item), slug, change);
  const on = edit(route, { webSocket: true });
  assert.equal(on.restartRouter, true);
  assert.equal(on.restartDesktop, false);
  assert.equal(on.settings.routes[0].webSocket, true);
  assert.equal(on.settings.routes[0].webSocketManual, true);
  assert.deepEqual(on.manifest.routes, on.settings.routes);
  assert.equal(edit(on.settings.routes[0], { webSocket: true }).changed, false);
  assert.throws(() => edit(route, { webSocket: "yes" }));
  for (const translate of ["chat", "anthropic"]) {
    const item = { ...route, translate };
    assert.equal(installer.webSocketConfigurable(item), true);
    assert.equal(edit(item, { webSocket: true }).settings.routes[0].webSocket, true);
    assert.equal(installer.planDetectedWebSocket(...state(item), slug, "full").webSocket, true);
  }
  for (const transport of ["claude-cli", "combo", "antigravity-cli"]) {
    const other = { transport };
    assert.equal(installer.webSocketConfigurable({ ...route, ...other }), false);
    assert.throws(() => edit({ ...route, ...other }, { webSocket: true }));
  }
  const detect = (item, probe) => installer.planDetectedWebSocket(...state(item), slug, probe);
  const claude = { ...route, upstreamModel: "pj-claude-opus-v5", translate: "anthropic", maxOutputTokens: 64000 };
  const pinned = edit(claude, { protocol: "responses" }).settings.routes[0];
  assert.equal(pinned.protocol, "responses");
  assert.equal(pinned.translate, undefined);
  assert.equal(pinned.autoProtocol, "anthropic");
  assert.equal(detect(pinned, "supported").webSocket, true);
  assert.equal(edit(pinned, { protocol: "auto" }).settings.routes[0].translate, "anthropic");
  assert.equal(edit(pinned, { protocol: "auto" }).settings.routes[0].maxOutputTokens, 64000);
  const quick = installer.buildQuickRouteForModel({ apiRoot: "https://gateway.example/v1" }, claude.upstreamModel,
    "default", null, { protocol: "responses" });
  assert.equal(quick.translate, undefined);
  assert.equal(quick.autoProtocol, "anthropic");
  for (const protocol of ["anthropic", "chat"]) {
    const forced = edit(pinned, { protocol }).settings.routes[0];
    assert.equal(installer.webSocketConfigurable(forced), false);
    assert.throws(() => detect(forced, "supported"));
  }
  const switched = edit({ ...route, webSocket: true, webSocketProbe: "supported" }, { protocol: "chat" });
  assert.equal(switched.settings.routes[0].webSocketProbe, undefined);
  assert.equal(switched.settings.routes[0].webSocket, undefined);
  const detected = detect(on.settings.routes[0], "supported");
  assert.equal(detected.changed, true);
  assert.equal("webSocketManual" in detected.settings.routes[0], false);
  assert.equal(detect(detected.settings.routes[0], "unknown").changed, false);
  assert.equal(detect(detected.settings.routes[0], "unsupported").webSocket, false);

  const again = (probe, previous) => installer.resolveRouteWithPrevious(
    { route: { ...route, ...installer.webSocketFieldsFromProbe(probe) } }, { ...route, ...previous }).route;
  const manualOff = again("supported", { webSocket: false, webSocketManual: true });
  assert.deepEqual([manualOff.webSocket, manualOff.webSocketManual, manualOff.webSocketProbe], [false, true, "supported"]);
  assert.equal(again("unknown", { webSocket: true, webSocketProbe: "supported" }).webSocket, true);
  assert.equal(again("unsupported", { webSocket: true, webSocketProbe: "supported" }).webSocket, false);
});

test("只有首輪正確的轉譯路由可用完整歷史，不把單純握手當成支援", async (t) => {
  const upstream = await probeGateway(t, false);
  assert.equal(await installer.probeWebSocket(upstream.apiRoot, "key", "m", silent, { allowFull: true }), "full");
  const wrong = await gateway(t);
  assert.equal(await installer.probeWebSocket(wrong.apiRoot, "key", "m", silent, { allowFull: true }), "unsupported");
});

for (const [translate, upstreamModel, path] of [
  ["chat", "gemini-test", "/v1/chat/completions"], ["anthropic", "claude-sonnet-5", "/v1/messages"],
]) {
  test(translate + " 閘道前段走 Responses WS，依探測結果傳增量或完整歷史", async (t) => {
    for (const webSocketProbe of ["supported", "full"]) {
      const upstream = await gateway(t);
      const { run } = await setup(t, upstream, { translate, upstreamModel, webSocketProbe });
      assert.equal((await run({ input: [user("a")] })).at(-1).type, "response.completed");
      assert.equal((await run({ input: [user("b")], previous_response_id: "resp_1" })).at(-1).type, "response.completed");
      assert.deepEqual(upstream.upgrades, ["/v1/responses"]);
      assert.equal(upstream.http.length, 0);
      assert.equal(upstream.requests[0].model, upstreamModel);
      assert.equal(upstream.requests[0].messages, undefined);
      assert.equal(upstream.requests[1].previous_response_id, webSocketProbe === "supported" ? "resp_1" : undefined);
      assert.equal(upstream.requests[1].input.length, webSocketProbe === "supported" ? 1 : 3);
    }
  });
  test(translate + " 握手失敗回原本的 HTTP 轉譯，已輸出不重送", async (t) => {
    const upstream = await gateway(t, { reject: 404 });
    const { run } = await setup(t, upstream, { translate, upstreamModel });
    const received = await run({ input: [user("hello")] });
    assert.equal(received.at(-1).type, "response.completed");
    assert.deepEqual(upstream.paths, [path]);
    assert.ok(upstream.http[0].messages.length);
    assert.equal(upstream.http[0].input, undefined);
    const partial = await gateway(t, { onRequest(_payload, connection) {
      connection.send(...events("resp_x").slice(0, 3), { type: "response.output_text.delta", delta: "partial" });
      setTimeout(connection.drop, 25);
    } });
    const relay = await setup(t, partial, { translate, upstreamModel });
    await assert.rejects(relay.run({ input: [user("a")] }), error => error.received.some(event => event.delta === "partial"));
    assert.equal(partial.http.length, 0);
    assert.equal(partial.requests.length, 1);
  });
}

test("自動切換 Chat 沿用同模型的閘道探測，只探測一次", async t => {
  const upstream = await probeGateway(t, false);
  t.mock.method(globalThis, "fetch", async target => String(target).endsWith("/responses")
    ? new Response("missing", { status: 404 }) : Response.json({ choices: [] }));
  const { route } = await installer.buildRouteForModel({ apiRoot: upstream.apiRoot }, "key", "gemini-test", silent);
  assert.equal(route.translate, "chat");
  assert.equal(route.webSocketProbe, "full");
  assert.equal(route.webSocket, true);
  assert.deepEqual(upstream.upgrades, ["/v1/responses"]);
});

test("轉譯 WebSocket 遇到 429 不轉 HTTP，關閉全域開關時直接走原協定", async t => {
  const upstream = await gateway(t, { onRequest: (_, connection) =>
    connection.send({ type: "error", status: 429, error: { code: "rate_limit_exceeded", message: "slow down" } }) });
  const route = { translate: "chat", upstreamModel: "gemini-test" };
  const { run } = await setup(t, upstream, route);
  assert.equal((await run({ input: [user("a")] })).at(-1).type, "response.failed");
  assert.equal(upstream.http.length, 0);
  const disabled = await setup(t, upstream, route, { upstreamWebSocket: false });
  await disabled.run({ input: [user("b")] });
  assert.equal(upstream.handshakes, 1);
  assert.deepEqual(upstream.paths, ["/v1/chat/completions"]);
});

test("固定 Chat / Anthropic 即使舊設定留有 WebSocket 也只使用 HTTP", async t => {
  for (const [protocol, path] of [["chat", "/v1/chat/completions"], ["anthropic", "/v1/messages"]]) {
    const upstream = await gateway(t);
    const { run } = await setup(t, upstream, { protocol, translate: protocol, webSocket: true });
    assert.equal((await run({ input: [user("a")] })).at(-1).type, "response.completed");
    assert.equal(upstream.handshakes, 0);
    assert.deepEqual(upstream.paths, [path]);
  }
});

test("固定 Responses：PJ Claude、Gemini 與閘道 AGY 別名保留原模型名並接續兩輪", async t => {
  for (const upstreamModel of ["pj-claude-sonnet-v4", "pj-claude-opus-v5", "pj-gemini-test", "agy-cli-test"]) {
    const upstream = await gateway(t);
    const { run } = await setup(t, upstream, { protocol: "responses", upstreamModel });
    await run({ input: [user("a")] });
    await run({ input: [user("b")], previous_response_id: "resp_1" });
    assert.deepEqual(upstream.upgrades, ["/v1/responses"]);
    assert.deepEqual(upstream.requests.map(request => request.model), [upstreamModel, upstreamModel]);
    assert.equal(upstream.requests[1].previous_response_id, "resp_1");
    assert.equal(upstream.http.length, 0);
  }
});

test("手動開啟不用先探測，原生與固定 Responses 及自動轉譯都接續；歷史變更仍傳完整", async t => {
  for (const route of [
    { protocol: "responses", webSocketProbe: undefined },
    { webSocketProbe: "unsupported" },
    { translate: "chat", webSocketProbe: "unknown" },
    { translate: "anthropic", webSocketProbe: undefined },
  ]) {
    const upstream = await gateway(t);
    const { run } = await setup(t, upstream, { ...route, webSocketManual: true });
    await run({ input: [user("a")] });
    await run({ previous_response_id: "resp_1", input: [user("b")] });
    await run({ input: [user("edited"), answer("resp_1"), user("c")] });
    assert.deepEqual(upstream.requests.map(req => req.previous_response_id), [undefined, "resp_1", undefined]);
    assert.deepEqual(upstream.requests.map(req => req.input.length), [1, 1, 3]);
    assert.equal(upstream.http.length, 0);
  }
});

test("手動增量明確被拒時只重播一次，同一模型跨連線暫記失敗，冷卻後再嘗試", async t => {
  const upstream = await gateway(t, { onRequest(payload, connection, index) {
    if (payload.previous_response_id && index === 2) {
      connection.send({ type: "response.created", response: { id: "discard" } }, { type: "response.in_progress" },
        { type: "response.failed", response: { error: { code: "unsupported_parameter", param: "previous_response_id" } } });
    } else connection.send(...events("resp_" + index));
  } });
  const { run, newState } = await setup(t, upstream, { webSocketManual: true, webSocketProbe: undefined },
    { upstreamWebSocketCooldownMs: 10000 });
  await run({ input: [user("a")] });
  const replay = await run({ input: [user("b")], previous_response_id: "resp_1" });
  assert.equal(replay.at(-1).response.id, "resp_3");
  assert.ok(!JSON.stringify(replay).includes("discard"));
  assert.deepEqual(upstream.requests[2].input.map(item => item.role), ["user", "assistant", "user"]);
  const state = newState();
  await run({ input: [user("x")] }, { state });
  await run({ input: [user("y")], previous_response_id: "resp_4" }, { state });
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 11000);
  await run({ input: [user("z")], previous_response_id: "resp_5" }, { state });
  assert.deepEqual(upstream.requests.map(req => req.previous_response_id), [undefined, "resp_1", undefined, undefined, undefined, "resp_5"]);
  assert.equal(upstream.http.length, 0);
});

test("增量請求限流與已經開始輸出的錯誤不得重送", async t => {
  for (const partial of [false, true]) {
    const upstream = await gateway(t, { onRequest(_payload, conn, i) {
      if (i === 1) return conn.send(...events("resp_1"));
      if (partial) conn.send({ type: "response.output_text.delta", delta: "partial" });
      conn.send({ type: "error", status: partial ? 400 : 429, error: { code: partial ? "invalid_request" : "rate_limit_exceeded", message: "previous_response_id" } });
    } });
    const { run } = await setup(t, upstream, { webSocketProbe: undefined, webSocketManual: true });
    await run({ input: [user("first")] });
    const received = await run({ input: [user("next")], previous_response_id: "resp_1" });
    assert.equal(upstream.requests[1].previous_response_id, "resp_1");
    assert.equal(upstream.requests.length, 2);
    assert.ok(received.some(event => event.type === "error" || event.type === "response.failed"));
    assert.equal(upstream.http.length, 0);
  }
});
