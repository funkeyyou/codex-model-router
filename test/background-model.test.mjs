// 背景任務選模與使用記錄。標題等用固定提示詞，Tab 預測用本輪 metadata。
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { loadPayloads, loadRouterInDir } from "./helpers/payloads.mjs";

const customRoute = {
  pickerSlug: "custom/owo-gpt", upstreamModel: "gpt-6.1-sol", displayName: "owo/gpt-6.1-sol",
  providerHost: "gateway.example", efforts: ["low", "medium", "high"], stripReasoning: false, contextWindow: null,
};
const userText = (text) => [{ type: "message", role: "user", content: [{ type: "input_text", text }] }];
const titlePrompt = "You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task that will be created from that prompt.";

async function setup(t) {
  const { dir, router } = await loadRouterInDir({ upstreamWebSocket: false, routes: [customRoute] });
  const path = join(dir, "background-model.json");
  t.after(() => rmSync(path, { force: true }));
  return { router, choose: (model) => writeFileSync(path, JSON.stringify({ model })), clear: () => rmSync(path, { force: true }), dir };
}

test("辨認 Codex 固定的背景任務提示詞（含自訂模型與預測分支），一般對話不算", async (t) => {
  const { router } = await setup(t);
  const kind = (body) => router.backgroundTaskKind(body);
  assert.equal(kind({ model: "gpt-6-luna", input: userText(titlePrompt) }), "title");
  assert.equal(kind({ model: "gpt-6-luna", input: userText("# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for what this user can do") }), "suggestions");
  assert.equal(kind({ model: "gpt-6-luna", input: userText("You are in a fork of an existing Codex thread.\nFill the structured description field") }), "fork-description");
  assert.equal(kind({ model: "gpt-5.6-terra", input: userText("## Memory Writing Agent: Phase 2 (Consolidation)") }), "memory");
  assert.equal(kind({ model: "gpt-5.6-terra", instructions: "Consolidate the supplied rollout summaries into `memory_summary.md` so another" }), "memory");
  assert.equal(kind({ model: "gpt-6-luna", input: userText("幫我取個標題") }), null);
  assert.equal(kind({ model: "gpt-6.1-sol", input: userText("hello " + titlePrompt) }), null);
  assert.equal(kind({ model: "custom/owo-gpt", input: userText(titlePrompt) }), "title");
  // 預測分支：Codex Desktop 用聊天目前的模型複製整段聊天，標題提示詞是最後一則使用者訊息。
  const chat = [...userText("<environment_context>cwd</environment_context>"), ...userText("這作品還有哪些角色？"),
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "芙莉蓮…" }] },
    { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "ok" }];
  assert.equal(kind({ model: "custom/antigravity-neon", input: [...chat, ...userText(titlePrompt)] }), "title");
  assert.equal(kind({ model: "custom/antigravity-neon", input: [...chat,
    ...userText("You are in a fork of an existing Codex thread.\nFill the structured description field")] }), "fork-description");
  assert.equal(kind({ model: "custom/antigravity-neon", input: chat }), null);
  assert.equal(kind({ model: "custom/antigravity-neon", input: [...chat, ...userText("請幫我" + titlePrompt)] }), null);
});

const stageOne = "Analyze this rollout and produce JSON with `raw_memory`, `rollout_summary`, and `rollout_slug` (use empty string when unknown).\n\nrollout_context:\n- rollout_path: fixture";
const stageOneV2 = "Analyze this rollout and produce JSON with `rollout_summary` and `rollout_slug`.\n\nrollout_context:\n\n- rollout_path: fixture";

test("第一階段摘要只標記使用記錄，保留原模型，普通 Luna 和歷史提示詞不算", async t => {
  const { router, dir } = await setup(t);
  writeFileSync(join(dir, "background-model.json"), JSON.stringify({ memory: customRoute.pickerSlug }));
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture" };
  t.mock.method(globalThis, "fetch", async (_, opts) => {
    assert.equal(JSON.parse(opts.body).model, "gpt-6-luna");
    return Response.json({ status: "completed", output: [] });
  });
  for (const [input, expected] of [[userText(stageOne), "memory"], [stageOneV2, "memory"],
    [userText("請解釋 " + stageOne), null], [[...userText(stageOneV2), ...userText("hello")], null]]) {
    const meta = {};
    const body = { model: "gpt-6-luna", input };
    await router.fetchModelUpstream(headers, new URL("http://localhost/v1/responses"), body, Buffer.from(JSON.stringify(body)), undefined, meta);
    assert.equal(meta.history.usage.backgroundKind, expected);
  }
});

test("選了代答模型才改送；模型已刪除或未設定時維持原樣", async (t) => {
  const { router, choose, clear } = await setup(t);
  const body = { model: "gpt-6-luna", input: userText(titlePrompt) };
  assert.equal(router.applyBackgroundModel(body), body);
  choose("custom/owo-gpt");
  assert.equal(router.applyBackgroundModel(body).model, "custom/owo-gpt");
  const normal = { model: "gpt-6.1-sol", input: userText("hi") };
  assert.equal(router.applyBackgroundModel(normal), normal);
  const customTitle = { model: "custom/other", input: [...userText("聊天內容"), ...userText(titlePrompt)] };
  assert.equal(router.applyBackgroundModel(customTitle).model, "custom/owo-gpt", "custom-model chats reroute background tasks too");
  const sameModel = { model: "custom/owo-gpt", input: userText(titlePrompt) };
  assert.equal(router.applyBackgroundModel(sameModel), sameModel);
  choose("custom/deleted-model");
  assert.equal(router.applyBackgroundModel(body), body);
  clear();
  assert.equal(router.applyBackgroundModel(body), body);
});

test("記憶整理與其他背景任務分開設定", async (t) => {
  const { router, dir } = await setup(t);
  const twoRoutes = [customRoute, { ...customRoute, pickerSlug: "custom/cheap", upstreamModel: "cheap" }];
  // 路由表在載入時建立；這裡用只有一條路由的實例驗證「沒設定的種類維持官方」。
  writeFileSync(join(dir, "background-model.json"), JSON.stringify({ light: null, memory: "custom/owo-gpt" }));
  const title = { model: "gpt-6-luna", input: userText(titlePrompt) };
  const memory = { model: "gpt-5.6-terra", input: userText("## Memory Writing Agent: Phase 2") };
  assert.equal(router.applyBackgroundModel(title), title);
  assert.equal(router.applyBackgroundModel(memory).model, "custom/owo-gpt");
  writeFileSync(join(dir, "background-model.json"), JSON.stringify({ light: "custom/owo-gpt", memory: null }));
  assert.equal(router.applyBackgroundModel(title).model, "custom/owo-gpt");
  assert.equal(router.applyBackgroundModel(memory), memory);
  assert.equal(twoRoutes.length, 2);
});

test("大小相同、修改時間也相同的改寫一樣會生效（Windows 同一時間刻度內的連續寫入）", async (t) => {
  const { router, dir } = await setup(t);
  const path = join(dir, "background-model.json");
  const before = JSON.stringify({ light: null, memory: "custom/owo-gpt" });
  const after = JSON.stringify({ light: "custom/owo-gpt", memory: null });
  assert.equal(before.length, after.length);
  const title = { model: "gpt-6-luna", input: userText(titlePrompt) };
  writeFileSync(path, before);
  const { atime, mtime } = statSync(path);
  assert.equal(router.applyBackgroundModel(title), title);
  writeFileSync(path, after);
  utimesSync(path, atime, mtime);
  assert.equal(router.applyBackgroundModel(title).model, "custom/owo-gpt");
});

test("使用記錄：完成、失敗與沒有用量的終止事件都記成一筆，非終止事件不記", async (t) => {
  const { router } = await setup(t);
  const context = { startedAt: 1000, firstTextAt: 1500, lastOutputAt: 2950, outputChunks: 12, model: "custom/owo-gpt", route: "custom",
    provider: "owo", transport: "websocket", backgroundKind: "title", thread: "th-1" };
  const done = router.usageRecord(context, { type: "response.completed", response: { model: "gpt-6.1-sol",
    usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 900, cache_write_tokens: 100 }, output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 20 } } } }, 3500);
  // 推理沒有串流出來：視窗內只有 30 個 tokens，(30 − 1) ÷ 1.45 秒 = 20 tok/s。
  assert.deepEqual({ ...done, at: undefined }, { at: undefined, model: "custom/owo-gpt", upstreamModel: "gpt-6.1-sol", route: "custom",
    provider: "owo", transport: "websocket", background: "title", thread: "th-1", status: "completed", durationMs: 2500,
    firstTextMs: 500, firstOutputMs: 500, generationMs: 1450, hasText: true, outputTps: 20, input: 1200, cached: 900, cacheWrite: 100,
    output: 50, reasoning: 20, hasUsage: true });
  const failed = router.usageRecord(context, { type: "response.failed", response: { error: { code: "rate_limit_exceeded" } } }, 2000);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "rate_limit_exceeded");
  assert.equal(failed.hasUsage, false);
  assert.equal(failed.outputTps, null);
  assert.equal(router.usageRecord({ ...context, bufferedOutput: true }, {
    type: "response.completed", response: { usage: { output_tokens: 50 } },
  }, 3500).outputTps, null, "buffered CLI replies must not report a fabricated generation speed");
  assert.equal(router.usageRecord({ ...context, firstTextAt: 3500 }, { type: "response.completed", response: { usage: { output_tokens: 50 } } }, 3500).outputTps, null);
  const completed = { type: "response.completed", response: { usage: { output_tokens: 400 } } };
  assert.equal(router.usageRecord({ ...context, outputChunks: 1 }, completed, 3500).outputTps, null,
    "a single streamed chunk carries no generation timing");
  const burst = router.usageRecord({ ...context, firstTextAt: 3300, lastOutputAt: 3303 }, completed, 3500);
  assert.equal(burst.generationMs, 3);
  assert.equal(burst.outputTps, null, "a relay that flushes the whole reply at once must not report thousands of tokens per second");
  assert.equal(router.usageRecord(context, { type: "response.output_text.delta" }), null);
});

test("使用記錄：串流的思考算首次輸出，TPS 從第一段到最後一段串流輸出，隱藏的推理不計入", async (t) => {
  const { router } = await setup(t);
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  const context = { startedAt: 0, model: "custom/agy", route: "custom", provider: "antigravity-cli", transport: "websocket" };
  const at = (ms, event) => { Date.now = () => ms; router.recordUsageEvent(context, event); };
  at(6000, { type: "response.reasoning_summary_text.delta", delta: "thinking" });
  at(22000, { type: "response.output_text.delta", delta: "answer" });
  at(23000, { type: "response.completed", response: { usage: { output_tokens: 2550, output_tokens_details: { reasoning_tokens: 2500 } } } });
  assert.equal(context.firstOutputAt, 6000);
  assert.equal(context.firstTextAt, 22000);
  assert.equal(context.lastOutputAt, 22000);
  assert.equal(context.outputChunks, 2);
  const record = router.usageRecord(context, { type: "response.completed", response: { usage: { output_tokens: 2550 } } }, 23000);
  assert.equal(record.firstOutputMs, 6000);
  assert.equal(record.firstTextMs, 22000);
  assert.equal(record.generationMs, 16000);
  assert.equal(record.outputTps, 2549 / 16);

  // 推理只回報數量、沒有串流：那些 tokens 在首次輸出前就生成了，不能擠進正文的 1 秒。
  const hidden = { startedAt: 0, model: "custom/gpt", route: "custom", provider: "owo", transport: "websocket" };
  const send = (ms, event) => { Date.now = () => ms; router.recordUsageEvent(hidden, event); };
  send(20000, { type: "response.output_text.delta", delta: "a" });
  send(20500, { type: "response.function_call_arguments.delta", delta: "{" });
  send(21000, { type: "response.output_text.delta", delta: "b" });
  const answer = router.usageRecord(hidden, { type: "response.completed",
    response: { usage: { output_tokens: 2101, output_tokens_details: { reasoning_tokens: 2000 } } } }, 21200);
  assert.equal(answer.generationMs, 1000);
  assert.equal(answer.outputTps, 100);
});

test("背景任務經過路由器時改送第三方上游，API Key 模式下也不被擋", async (t) => {
  const previous = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-provider-key";
  t.after(() => { if (previous === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY; else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previous; });
  const { router, choose, dir } = await setup(t);
  choose("custom/owo-gpt");
  const { createHash } = await import("node:crypto");
  const key = "sk-codex-router-quota-" + "cd".repeat(24);
  const quotaPath = join(dir, "quota-mode.json");
  writeFileSync(quotaPath, JSON.stringify({ enabled: true, keySha256: createHash("sha256").update(key).digest("hex") }));
  t.after(() => rmSync(quotaPath, { force: true }));
  router.routerServer.listen(0, "127.0.0.1");
  await once(router.routerServer, "listening");
  t.after(() => new Promise((resolve) => router.routerServer.close(resolve)));
  const origin = `http://127.0.0.1:${router.routerServer.address().port}`;
  const realFetch = globalThis.fetch;
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    sent.push({ href: String(url), body: options.body ? JSON.parse(options.body) : null });
    return new Response(JSON.stringify({ id: "resp_1", object: "response", status: "completed", output: [], model: "gpt-6.1-sol" }),
      { headers: { "content-type": "application/json" } });
  });
  const response = await realFetch(origin + "/v1/responses", {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6-luna", input: userText(titlePrompt), stream: false }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const upstream = sent.filter((call) => call.href.startsWith("https://gateway.example"));
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0].body.model, "gpt-6.1-sol");
});

function editFixtureRoute(dir, patch) {
  const path = join(dir, "settings.json");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(settings.routes[0], patch);
  writeFileSync(path, JSON.stringify(settings));
}

const prediction = {
  model: customRoute.pickerSlug,
  input: [...userText("test"), { type: "message", role: "assistant", content: "ok" }, ...userText("sample")],
  client_metadata: { "x-codex-turn-metadata": JSON.stringify({
    thread_source: "composer_predictions", turn_trigger: "composer_predictions",
    history_initialization: "warm_fork", prediction_trigger: "live",
  }) },
};

test("Tab 預測按本輪來源辨認，不把一般對話、歷史標記與其他分支當成預測", async (t) => {
  const { router, choose, dir } = await setup(t);
  assert.equal(router.backgroundTaskKind(prediction), "prediction");
  assert.equal(router.applyBackgroundModel(prediction), prediction);
  choose(customRoute.pickerSlug);
  assert.equal(router.applyBackgroundModel({ ...prediction, model: "gpt-test" }).model, customRoute.pickerSlug);
  writeFileSync(join(dir, "background-model.json"), JSON.stringify({ light: "official" }));
  assert.equal(router.applyBackgroundModel(prediction), prediction, "自訂模型的預測獨立於全域設定");
  editFixtureRoute(dir, { predictionModel: "official" });
  for (const body of [
    prediction,
    { ...prediction, input: userText(titlePrompt) },
    { model: "gpt-other", input: userText(titlePrompt) },
    { ...prediction, client_metadata: { turn_trigger: "composer_predictions" } },
    { ...prediction, client_metadata: { "x-codex-turn-metadata": { thread_source: "composer_predictions" } } },
  ]) {
    assert.equal(router.applyBackgroundModel(body).model, "gpt-6-luna");
  }
  for (const other of ["{broken", "null", '{"history_initialization":"warm_fork"}', '{"thread_source":"user"}']) {
    const body = { model: customRoute.pickerSlug, input: userText(JSON.stringify(prediction.client_metadata)),
      client_metadata: { "x-codex-turn-metadata": other } };
    assert.equal(router.applyBackgroundModel(body), body);
  }
  const memory = { model: "gpt-other", input: userText("## Memory Writing Agent: Phase 2") };
  assert.equal(router.applyBackgroundModel(memory), memory);
});

test("HTTP 強制官方時丟棄原始自訂模型封包，保留歷史，API Key 模式不外送", async (t) => {
  const { router, dir } = await setup(t);
  editFixtureRoute(dir, { predictionModel: "official" });
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture", ...prediction.client_metadata };
  const url = new URL("http://localhost/v1/responses");
  const sent = [];
  t.mock.method(globalThis, "fetch", async (target, opts) => {
    sent.push([String(target), JSON.parse(opts.body)]);
    return Response.json({ status: "completed", output: [] });
  });
  const body = { model: customRoute.pickerSlug, input: prediction.input };
  const meta = {};
  await router.fetchModelUpstream(headers, url, body, Buffer.from(JSON.stringify(body)), undefined, meta);
  assert.deepEqual(sent, [["https://chatgpt.example/backend-api/codex/responses", { ...body, model: "gpt-6-luna" }]]);
  assert.equal(meta.history.usage.backgroundKind, "prediction");
  const { createHash } = await import("node:crypto");
  writeFileSync(join(dir, "quota-mode.json"), JSON.stringify({
    enabled: true, keySha256: createHash("sha256").update("fixture").digest("hex"),
  }));
  await assert.rejects(router.fetchModelUpstream(headers, url, body), { code: "quota_mode_official_unavailable" });
  assert.equal(sent.length, 1);
});

test("官方 WebSocket 同時記錄強制改送和跟隨 Codex 的 Tab 預測", async () => {
  const { router, dir } = await loadRouterInDir({ routes: [customRoute] });
  const path = join(dir, "background-model.json");
  writeFileSync(path, JSON.stringify({ light: "official" }));
  editFixtureRoute(dir, { predictionModel: "official" });
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture" };
  const sent = [];
  const session = { closed: false, responseIds: new Set(), destroy() { this.closed = true; },
    send(payload) {
      sent.push(payload.model);
      queueMicrotask(() => this.onEvent({ type: "response.completed",
        response: { id: "r" + sent.length, status: "completed", output: [] } }));
    } };
  const state = { session, connectionNamespace: "predictions", upstreamRetryAt: 0 };
  const socket = { destroyed: false, writable: true, write() { return true; } };
  const send = (body) => router.handleWebSocketResponseInner({ headers }, socket, new URL("http://localhost/v1/responses"),
    { type: "response.create", ...body }, new AbortController(), state);
  await send(prediction);
  rmSync(path);
  await send({ ...prediction, model: "gpt-test" });
  await send({ model: "gpt-test", input: userText("normal") });
  await send({ model: "gpt-6-luna", input: userText(stageOne) });
  await send({ model: "gpt-6-luna", input: userText(stageOneV2) });
  await send({ model: "gpt-6-luna", input: userText("fixture"), text: { format: {
    type: "json_schema", schema: { properties: { raw_memory: {}, rollout_summary: {}, rollout_slug: {} } },
  } } });
  assert.deepEqual(sent, ["gpt-6-luna", "gpt-test", "gpt-test", "gpt-6-luna", "gpt-6-luna", "gpt-6-luna"]);
  const records = readFileSync(join(dir, "usage.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(records.map(record => record.background), ["prediction", "prediction", null, "memory", "memory", "memory"]);
  assert.ok(records.every(record => record.transport === "upstream-websocket"));
});

test("第三方 Tab 預測保留 x-client-request-id 與含 codex 的 User-Agent", async (t) => {
  const { router, choose } = await setup(t);
  choose(customRoute.pickerSlug);
  const previous = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture";
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previous;
  });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const headers = new Headers(opts.headers);
    assert.match(headers.get("user-agent"), /codex/i);
    assert.equal(JSON.parse(opts.body).model, customRoute.upstreamModel);
    sent.push(headers.get("x-client-request-id"));
    return Response.json({ status: "completed", output: [] });
  });
  const ids = ["thread-A", "thread-B", "thread-A"];
  for (const id of ids) {
    const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture", "x-client-request-id": id, "thread-id": id };
    router.markAuthValidated(headers);
    const meta = {};
    const body = id === "thread-B" ? { ...prediction, model: "gpt-test" } : { model: customRoute.pickerSlug, input: userText("normal") };
    await router.fetchModelUpstream(headers, new URL("http://localhost/v1/responses"), body, null, undefined, meta);
    assert.equal(meta.history.usage.backgroundKind, id === "thread-B" ? "prediction" : null);
  }
  assert.deepEqual(sent, ids);
});

const suggestionPrompt = "# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for the user.";
const gemini = { ...customRoute, pickerSlug: "custom/gemini", upstreamModel: "google/gemini-4-neon" };

test("Gemini 的 Tab 預測預設 Luna，明確選擇、一般對話、後續建議和其他路由各自獨立", async () => {
  const cli = { ...gemini, pickerSlug: "custom/cli", transport: "antigravity-cli", upstreamModel: "Gemini-4-Neon" };
  const { router, dir } = await loadRouterInDir({ routes: [gemini, customRoute, cli] });
  const predict = (route) => router.applyBackgroundModel({ ...prediction, model: route.pickerSlug }).model;
  const suggest = (route) => router.applyBackgroundModel({ model: route.pickerSlug, input: userText(suggestionPrompt) }).model;
  assert.equal(predict(gemini), "gpt-6-luna");
  assert.equal(predict(cli), "gpt-6-luna");
  assert.equal(predict(customRoute), customRoute.pickerSlug);
  assert.equal(suggest(gemini), gemini.pickerSlug);
  editFixtureRoute(dir, { predictionModel: "codex", suggestionsModel: customRoute.pickerSlug });
  assert.equal(predict(gemini), gemini.pickerSlug);
  assert.equal(suggest(gemini), customRoute.pickerSlug);
  assert.equal(predict(cli), "gpt-6-luna");
  editFixtureRoute(dir, { predictionModel: customRoute.pickerSlug, suggestionsModel: "official" });
  assert.equal(predict(gemini), customRoute.pickerSlug);
  assert.equal(suggest(gemini), "gpt-6-luna");
  const normal = { model: gemini.pickerSlug, input: [...userText(suggestionPrompt), ...userText("new question")] };
  assert.equal(router.applyBackgroundModel(normal), normal);
  editFixtureRoute(dir, { predictionModel: null, suggestionsModel: null });
  assert.equal(predict(gemini), "gpt-6-luna");
  assert.equal(suggest(gemini), gemini.pickerSlug);
});

test("個別模型的預測與建議設定保留於安裝紀錄與重新探測結果", async () => {
  const { installer } = await loadPayloads();
  const routes = [gemini, customRoute];
  const catalog = { models: [{ slug: gemini.pickerSlug, display_name: gemini.displayName, context_window: 200000 }] };
  const edit = patch => installer.planEditModel({ routes }, { routes }, catalog, gemini.pickerSlug, patch);
  const result = edit({ predictionModel: "codex", suggestionsModel: customRoute.pickerSlug });
  assert.equal(result.changed, true);
  assert.equal(result.restartRouter, false);
  assert.equal(result.restartDesktop, false);
  assert.deepEqual(result.settings.routes, result.manifest.routes);
  const refreshed = installer.resolveRouteWithPrevious({ route: gemini, transientEfforts: [] }, result.settings.routes[0]).route;
  assert.equal(refreshed.predictionModel, "codex");
  assert.equal(refreshed.suggestionsModel, customRoute.pickerSlug);
  assert.throws(() => edit({ predictionModel: gemini.pickerSlug }), /背景任務/);
  assert.throws(() => edit({ suggestionsModel: "custom/absent" }), /背景任務/);
});

const turnHeaders = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture", "thread-id": "thread-a" };
const endpoint = new URL("http://localhost/v1/responses");
const call = (id, type = "function_call") => ({ type, call_id: id, name: "lookup", arguments: "{}" });
const result = (id, type = "function_call_output") => ({ type, call_id: id, output: "ok" });

test("官方 WebSocket 的後續建議 8 次工具往返不漏標、不受中途改設定影響，新提問解除綁定", async () => {
  const { router, dir } = await loadRouterInDir({ routes: [] });
  const path = join(dir, "background-model.json");
  writeFileSync(path, JSON.stringify({ light: "official" }));
  const sent = [];
  const session = { closed: false, responseIds: new Set(), destroy() { this.closed = true; },
    send(payload) {
      const n = sent.push(payload);
      const output = n < 9 ? [call("c" + n)] : [];
      queueMicrotask(() => this.onEvent({ type: "response.completed",
        response: { id: "r" + n, status: "completed", output } }));
    } };
  const state = { session, connectionNamespace: "suggest", upstreamRetryAt: 0 };
  const socket = { destroyed: false, writable: true, write() { return true; } };
  const send = (input, previous_response_id, turn_id = "a") =>
    router.handleWebSocketResponseInner({ headers: turnHeaders }, socket, endpoint,
      { type: "response.create", model: "gpt-test", client_metadata: { turn_id }, input, previous_response_id },
      new AbortController(), state);
  await send(userText(suggestionPrompt));
  rmSync(path);
  for (let n = 1; n <= 8; n++) await send([result("c" + n)], "r" + n);
  await send(userText("new request"), "r9", "b");
  const rows = readFileSync(join(dir, "usage.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.background), [...Array(9).fill("suggestions"), null]);
  assert.deepEqual(sent.map(b => b.model), [...Array(9).fill("gpt-6-luna"), "gpt-test"]);
  assert.equal(sent[8].previous_response_id, "r8");
  assert.deepEqual(sent[8].input, [result("c8")]);
});

test("HTTP 續接綁定實際第三方模型，完整重播與並行工具可沿用，其他來源不繼承", async t => {
  const old = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture";
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = old;
  });
  const { router, dir } = await loadRouterInDir({ routes: [customRoute] });
  router.markAuthValidated(turnHeaders);
  const path = join(dir, "background-model.json");
  writeFileSync(path, JSON.stringify({ light: customRoute.pickerSlug }));
  const sent = [];
  const calls = [call("a"), call("b", "custom_tool_call")];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    sent.push([String(url), JSON.parse(opts.body).model]);
    return Response.json({ id: "r1", status: "completed", output: calls });
  });
  const send = async (input, prev, turn = "t1", headers = turnHeaders, save = false) => {
    const meta = {};
    const body = { model: "gpt-source", input, previous_response_id: prev, client_metadata: { turn_id: turn, session_id: "shared" } };
    const upstream = await router.fetchModelUpstream(headers, endpoint, body, Buffer.from(JSON.stringify(body)), undefined, meta);
    if (save) await router.streamUpstream(upstream, { writeHead() {}, write() { return true; }, end() {} }, meta.history, true);
    return meta.backgroundKind;
  };
  assert.equal(await send(userText(suggestionPrompt), null, "t1", turnHeaders, true), "suggestions");
  rmSync(path);
  const outputs = [result("a"), { role: "developer", content: "note" }, result("b", "custom_tool_call_output")];
  assert.equal(await send(outputs, "r1"), "suggestions");
  assert.equal(await send([...userText(suggestionPrompt), ...calls, ...outputs]), "suggestions");
  assert.ok(sent.every(([url, model]) => url.startsWith("https://gateway.example/") && model === customRoute.upstreamModel));
  assert.equal(await send([result("unknown")], "r1"), null);
  assert.equal(await send(outputs, "r1", "t2"), null);
  assert.equal(await send(outputs, "r1", "t1", { ...turnHeaders, "thread-id": "thread-b" }), null);
  assert.equal(await send([...outputs, ...userText("new user request")], "r1"), null);
  assert.ok(sent.slice(3).every(([, model]) => model === "gpt-source"));
});
