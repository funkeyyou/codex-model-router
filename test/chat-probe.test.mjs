// 安裝器探測只有 /chat/completions 的模型。
//
// /responses 探測不通時改探 /chat/completions，並記下上游收不收 tools、reasoning_effort
// 與 stream_options；這些結果決定路由器怎麼轉譯。目錄項目改用一般函式工具，不用 Code Mode。

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { loadPayloads } from "./helpers/payloads.mjs";

const { installer, router, bridge, chat } = await loadPayloads();
const delta = (value, finish = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
const chatRoute = {
  pickerSlug: "custom/deepseek-chat", upstreamModel: "deepseek-chat", displayName: "api/deepseek-chat",
  providerHost: "gateway.example", efforts: ["low", "medium", "high"], stripReasoning: false, contextWindow: null,
  translate: "chat", chatTools: true, chatStreamOptions: true,
};

const silent = { write() {}, line() {} };

// 假的 Chat Completions 上游。behavior 決定哪些參數會被拒收。
async function fakeGateway(t, behavior = {}) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    requests.push({ path: request.url, body });
    const reject = (status) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "rejected" } })); };
    if (request.url.endsWith("/responses")) return reject(404);
    if (!request.url.endsWith("/chat/completions")) return reject(404);
    if (behavior.status) return reject(behavior.status);
    if (behavior.rejectStreamOptions && body.stream_options) return reject(400);
    if (behavior.rejectTools && body.tools) return reject(400);
    if (behavior.reject?.includes(body.reasoning_effort)) return reject(422);
    if (behavior.rejectEffort && body.reasoning_effort) return reject(400);
    if (behavior.rejectInvalidTier && body.service_tier && body.service_tier !== "priority") return reject(400);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(delta({ content: "OK" }, "stop"))}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, apiRoot: `http://127.0.0.1:${server.address().port}/v1` };
}

test("探測：支援工具與推理強度時全部記下；不收 stream_options 的閘道改成不要求用量", async (t) => {
  const full = await fakeGateway(t);
  assert.deepEqual(await installer.probeChatModel(full.apiRoot, "key", "deepseek-chat", silent),
    { supported: true, transient: false, tools: true, streamOptions: true, efforts: ["low", "medium", "high"], fastProbe: "unvalidated" });

  const strict = await fakeGateway(t, { rejectStreamOptions: true, rejectTools: true, rejectEffort: true, rejectInvalidTier: true });
  assert.deepEqual(await installer.probeChatModel(strict.apiRoot, "key", "qwen-local", silent),
    { supported: true, transient: false, tools: false, streamOptions: false, efforts: [], fastProbe: "supported" });
  assert.ok(strict.requests.filter((request) => request.body?.tools || request.body?.reasoning_effort)
    .every((request) => !request.body.stream_options), "拿掉 stream_options 之後的探測都不能再帶它");
  assert.ok(strict.requests.filter((request) => request.body?.service_tier)
    .every((request) => !request.body.stream_options), "Fast 探測沿用不帶 stream_options 的設定");
});

test("探測：已知支援 xhigh 的模型（gemini-4-hydrogen）額外加入，其他模型維持 low／medium／high", async (t) => {
  const gateway = await fakeGateway(t);
  assert.deepEqual((await installer.probeChatModel(gateway.apiRoot, "key", "gemini-4-hydrogen", silent)).efforts,
    ["low", "medium", "high", "xhigh"]);
  assert.deepEqual((await installer.probeChatModel(gateway.apiRoot, "key", "gemini-4-helium", silent)).efforts,
    ["low", "medium", "high"]);
  assert.deepEqual(installer.knownChatExtraEfforts("google/Gemini-4-Hydrogen"), ["xhigh"]);
  assert.ok(gateway.requests.some(({ body }) => body.reasoning_effort === "invalid_control"));
});

test("Chat 五檔獨立探測：拒絕 low 仍可啟用 max，無效對照被拒才信任額外檔位", async t => {
  const server = await fakeGateway(t, { reject: ["invalid_control", "low"] });
  const result = await installer.probeChatModel(server.apiRoot, "key", "deepseek/test", silent);
  assert.deepEqual(result.efforts, ["medium", "high", "xhigh", "max"]);
  assert.deepEqual(server.requests.map(r => r.body.reasoning_effort).filter(Boolean).sort(),
    ["high", "invalid_control", "low", "max", "medium", "xhigh"]);
});

test("模型名稱含獨立檔位時，新增及更新時隱藏檔位，轉送時保留摘要設定", async (t) => {
  for (const upstreamModel of ["high/base", "highway", "minimax-m2", "flashlight"]) {
    assert.equal(installer.effortsConfigurable({ upstreamModel }), true);
  }
  const gateway = await fakeGateway(t);
  for (const model of ["ark/gemini-4-neon-high", "gemini-4-neon-xhigh", "demo_LOW", "m.medium.preview", "other/model:MAX", "demo-extra-high"]) {
    const { route } = await installer.buildRouteForModel({ apiRoot: gateway.apiRoot }, "key", model, silent);
    assert.deepEqual(route.efforts, []);
    assert.equal(route.fixedReasoning, true);
    assert.equal(route.chatTools, true);
    assert.ok(gateway.requests.filter(({ body }) => body?.model === model).every(
      ({ body }) => !("reasoning" in body) && !("reasoning_effort" in body)));

    const entry = installer.customCatalogEntry([], { ...route, contextWindow: 1000000 }, 0);
    const oldRoute = { ...route, efforts: ["low", "medium", "high"], stripReasoning: false, effortsManual: true };
    delete oldRoute.fixedReasoning;
    const { settings, manifest } = installer.planUpdate({ routes: [oldRoute] }, {
      port: 48953, routes: [oldRoute], apiRoot: gateway.apiRoot,
    });
    assert.deepEqual(settings.routes, [route]);
    assert.deepEqual(manifest.routes, [route]);
    const oldCatalog = { models: [{ ...entry, default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "medium" }] }] };
    const catalog = installer.refreshCustomCatalogCapabilities(oldCatalog, settings.routes);
    assert.deepEqual(catalog.models, [entry]);
    assert.equal(entry.default_reasoning_level, "none");
    assert.deepEqual(entry.supported_reasoning_levels, []);
    assert.equal(installer.effortsConfigurable(route), false);
    assert.throws(() => installer.planEditModel(manifest, settings, catalog, route.pickerSlug, { efforts: ["low"] }), /不支援/);
    assert.deepEqual(router.rewriteCustomBody({ reasoning: { effort: "low", summary: "auto" } }, route), {
      model, reasoning: { summary: "auto" },
    });
    assert.deepEqual(router.rewriteCustomBody({ reasoning: { effort: "xhigh" } }, route), { model });
  }
});

test("修改模型：手動調整推理強度會寫進路由與目錄，重新探測時沿用", () => {
  const route = { ...chatRoute, pickerSlug: "custom/m" };
  const settings = { routes: [route] };
  const catalog = { models: [{ slug: "custom/m", display_name: route.displayName, default_reasoning_level: "medium",
    supported_reasoning_levels: ["low", "medium", "high"].map((effort) => ({ effort })) }] };
  const plan = installer.planEditModel({ routes: [route] }, settings, catalog, "custom/m", { efforts: ["max", "low", "xhigh"] });
  assert.equal(plan.changed, true);
  assert.equal(plan.restartRouter, true);
  assert.equal(plan.restartDesktop, true);
  const edited = plan.settings.routes[0];
  assert.deepEqual(edited.efforts, ["low", "xhigh", "max"], "依標準順序排列");
  assert.equal(edited.effortsManual, true);
  assert.deepEqual(plan.catalog.models[0].supported_reasoning_levels.map((level) => level.effort), ["low", "xhigh", "max", "ultra", "persistent"]);
  assert.equal(plan.catalog.models[0].multi_agent_reasoning_effort, "xhigh");
  assert.equal(plan.catalog.models[0].default_reasoning_level, "low");

  assert.equal(installer.planEditModel({ routes: [route] }, settings, catalog, "custom/m", { efforts: ["low", "medium", "high"] }).changed, false);
  assert.throws(() => installer.planEditModel({ routes: [route] }, settings, catalog, "custom/m", { efforts: [] }), /至少要保留/);
  assert.throws(() => installer.planEditModel({ routes: [route] }, settings, catalog, "custom/m", { efforts: ["ultra"] }), /推理強度只能是/);
  const cli = { ...route, transport: "claude-cli" };
  assert.throws(() => installer.planEditModel({ routes: [cli] }, { routes: [cli] }, catalog, "custom/m", { efforts: ["low"] }), /Claude CLI/);

  const reprobed = installer.resolveRouteWithPrevious({ route: { ...route }, transient: false }, edited).route;
  assert.deepEqual(reprobed.efforts, ["low", "xhigh", "max"]);
  assert.equal(reprobed.effortsManual, true);
  assert.deepEqual(installer.resolveRouteWithPrevious({ route: { ...route }, transient: false }, route).route.efforts,
    ["low", "medium", "high"], "沒有手動設定的照新探測結果");
});

test("探測：404 代表不支援，5xx 代表暫時問不到", async (t) => {
  const missing = await fakeGateway(t, { status: 404 });
  assert.deepEqual(await installer.probeChatModel(missing.apiRoot, "key", "m", silent), { supported: false, transient: false });
  const busy = await fakeGateway(t, { status: 503 });
  assert.deepEqual(await installer.probeChatModel(busy.apiRoot, "key", "m", silent), { supported: false, transient: true });
});

test("/responses 不通時改走 Chat Completions，路由標上 translate:chat 與探測結果", async (t) => {
  const gateway = await fakeGateway(t, { rejectEffort: true });
  const outcome = await installer.buildRouteForModel({ apiRoot: gateway.apiRoot, models: ["deepseek-chat"] },
    "key", "deepseek-chat", silent, "deepseek");
  assert.equal(outcome.transient, false);
  assert.deepEqual(outcome.route, {
    pickerSlug: installer.pickerSlug("deepseek-chat", "deepseek"),
    upstreamModel: "deepseek-chat",
    displayName: "deepseek/deepseek-chat",
    providerHost: new URL(gateway.apiRoot).host,
    providerId: "deepseek",
    efforts: [],
    stripReasoning: true,
    contextWindow: null,
    translate: "chat",
    chatTools: true,
    chatStreamOptions: true,
    webSocket: false,
    webSocketProbe: "unsupported",
    fast: false,
    fastProbe: "unvalidated",
  });
  assert.ok(gateway.requests.some((request) => request.path.endsWith("/responses")), "先探 /responses");
});

test("目錄項目：Chat Completions 路由用一般函式工具，其他路由沿用模板的工具模式", () => {
  const templates = [{ slug: "gpt-5.6-sol", visibility: "list", tool_mode: "code_mode_only", priority: 1, context_window: 272000 }];
  const chatEntry = installer.customCatalogEntry(templates, { ...chatRoute, contextWindow: 65536 }, 0);
  assert.equal("tool_mode" in chatEntry, false);
  const plainEntry = installer.customCatalogEntry(templates, { ...chatRoute, translate: undefined, contextWindow: 65536 }, 0);
  assert.equal(plainEntry.tool_mode, "code_mode_only");
});

test("Chat max 原樣送出，快取缺值不等於零", () => {
  const route = { ...chatRoute, efforts: ["high", "max"] };
  assert.equal(chat.toChatRequest({ input: "hi", reasoning: { effort: "max" } }, route).request.reasoning_effort, "max");
  const read = usage => router.usageRecord({ startedAt: 0 }, { type: "response.completed", response: { usage } }).cached;
  assert.deepEqual(JSON.parse(JSON.stringify(chat.mapChatUsage({}))).input_tokens_details, { cached_tokens: 0 });
  for (const count of [undefined, null, 0, 123]) {
    assert.equal(read(chat.mapChatUsage({ prompt_cache_hit_tokens: count })), count ?? null);
    assert.equal(read(chat.mapChatUsage({ prompt_tokens_details: { cached_tokens: count } })), count ?? null);
    assert.equal(read(bridge.mapUsage({ cache_read_input_tokens: count })), count ?? null);
    assert.equal(read({ input_tokens_details: { cached_tokens: count } }), count ?? null);
  }
});

test("快取前綴只與同對話成功請求比較，忽略背景與失敗，記錄不含原文", () => {
  const body = { model: "test", messages: ["secret"], tools: ["lookup"], system: "private" };
  function trace(extra = {}, overrides = {}) {
    const ctx = { thread: "t1", provider: "a", ...overrides };
    router.traceCache(ctx, "chat", { ...body, ...extra });
    return ctx;
  }
  const first = trace();
  assert.equal(first.cacheTrace.baseline, false);
  first.commitCache();
  assert.deepEqual(trace({ messages: ["secret", "b"] }).cacheTrace.changes, []);
  assert.deepEqual(trace({ messages: ["b"] }).cacheTrace.changes, ["history"]);
  assert.deepEqual(trace({ tools: [], system: "new" }, { provider: "b" }).cacheTrace.changes, ["route", "system", "tools"]);
  assert.equal(trace({}, { thread: "t2" }).cacheTrace.baseline, false);
  assert.equal(trace({}, { backgroundKind: "prediction" }).cacheTrace, undefined);
  assert.deepEqual(trace().cacheTrace.changes, []);
  assert.doesNotMatch(JSON.stringify(trace().cacheTrace), /secret|private|lookup|[a-f0-9]{32}/);
});
