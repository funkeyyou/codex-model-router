import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadPayloads, loadRouterInDir, loadRouterWith } from "./helpers/payloads.mjs";

const { installer, router } = await loadPayloads();
const base = {
  pickerSlug: "custom/test", displayName: "api/test", upstreamModel: "gateway/gpt-6.2-sol",
  providerHost: "gateway.example", efforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 200000,
};
const official = { slug: "gpt-6.3-astra", visibility: "list", display_name: "Astra", supported_reasoning_levels: [],
  multi_agent_reasoning_effort: "max", priority: 1 };
const fixture = (route = base) => ({
  manifest: { routes: [route] }, settings: { routes: [route], port: 1234, apiRoot: "https://gateway.example/v1" },
  catalog: { models: [official, installer.customCatalogEntry([official], route, 0)] },
});
const edit = ({ manifest, settings, catalog }, patch) =>
  installer.planEditModel(manifest, settings, catalog, base.pickerSlug, patch);
const levels = entry => entry.supported_reasoning_levels.map(item => item.effort);
const choices = { ultra: "medium", persistent: "low" };

test("工作模式與一般檔位分開，Claude、Gemini 及無 max 的模型都有可用的預設值", () => {
  for (const [extra, ultra, persistent] of [
    [{}, "xhigh", "high"],
    [{ translate: "anthropic", upstreamModel: "claude-opus" }, "max", "high"],
    [{ translate: "chat", transport: "antigravity-cli", upstreamModel: "gemini-4-neon", efforts: base.efforts.slice(0, 4) }, "xhigh", "high"],
    [{ efforts: ["low", "medium"] }, "medium", "medium"],
    [{ efforts: ["xhigh", "max"] }, "xhigh", "xhigh"],
  ]) {
    const route = { ...base, ...extra };
    const state = fixture(route);
    const entry = state.catalog.models[1];
    assert.deepEqual(installer.modeEffortsFor(route), { ultra, persistent });
    assert.deepEqual(levels(entry), [...route.efforts, "ultra", "persistent"]);
    assert.equal(entry.multi_agent_reasoning_effort, ultra);
    assert.ok(route.efforts.includes(entry.default_reasoning_level));
    assert.deepEqual(installer.apiKeyCatalog(state.catalog).models, [entry]);
  }
  for (const extra of [{ efforts: [] }, { stripReasoning: true }, { upstreamModel: "gemini-high" }, { transport: "combo" }]) {
    const route = { ...base, ...extra };
    assert.equal(installer.modeEffortsFor(route), null);
    assert.equal(levels(fixture(route).catalog.models[1]).includes("persistent"), false);
  }
});

test("單獨修改模式、跨升級和重新探測保留設定，不覆寫一般對話或官方目錄", () => {
  const state = fixture();
  const original = structuredClone(state);
  const first = edit(state, { modeEfforts: { ultra: choices.ultra } });
  assert.deepEqual(first.settings.routes[0].modeEfforts, { ...choices, persistent: "high" });
  const plan = edit(first, { modeEfforts: { persistent: choices.persistent } });
  assert.deepEqual(state, original);
  assert.equal(first.restartDesktop, true);
  assert.equal(plan.restartRouter, true);
  assert.equal(plan.restartDesktop, false);
  const [route] = plan.settings.routes;
  assert.deepEqual(route, { ...base, modeEfforts: choices });
  assert.deepEqual(plan.manifest.routes, [route]);
  assert.equal(plan.catalog.models[0], official);
  assert.equal(plan.catalog.models[1].multi_agent_reasoning_effort, "medium");
  assert.equal(plan.catalog.models[1].default_reasoning_level, "medium");
  assert.equal(edit(plan, { modeEfforts: choices }).changed, false);
  assert.deepEqual(installer.resolveRouteWithPrevious({ route: base }, route).route, route);
  const update = installer.planUpdate(plan.manifest, plan.settings);
  assert.deepEqual(update.routes, [route]);
  const refreshed = installer.refreshCustomCatalogCapabilities(original.catalog, update.routes);
  assert.equal(refreshed.models[1].multi_agent_reasoning_effort, "medium");
  assert.equal(installer.refreshCustomCatalogCapabilities(refreshed, update.routes), refreshed);
  assert.deepEqual(router.syncCustomInstructions(refreshed, [route]).models[1].supported_reasoning_levels,
    plan.catalog.models[1].supported_reasoning_levels);
  const reduced = installer.resolveRouteWithPrevious({ route: { ...base, efforts: ["high", "low"] } }, route).route;
  assert.deepEqual(reduced.modeEfforts, { ultra: "high", persistent: "low" });
});

test("選項依修改後的檔位驗證，CLI 可調整模式而不改動 CLI 原生的檔位清單", () => {
  const state = fixture();
  for (const modeEfforts of [null, "low", {}, [], { ultra: "persistent" }, { persistent: "disabled" }, { test: "high" },
    { ultra: 1 }, { persistent: ["high"] }]) {
    assert.throws(() => edit(state, { modeEfforts }), /Ultra.*Persistent/);
  }
  assert.throws(() => edit(state, { efforts: ["high"], modeEfforts: choices }), /Ultra.*Persistent/);
  assert.throws(() => edit(fixture({ ...base, upstreamModel: "gemini-high" }), { modeEfforts: choices }), /Ultra.*Persistent/);
  const plan = edit(state, { efforts: ["low", "medium"], modeEfforts: choices });
  assert.deepEqual(plan.settings.routes[0].modeEfforts, choices);
  assert.deepEqual(levels(plan.catalog.models[1]), ["low", "medium", "ultra", "persistent"]);
  for (const transport of ["antigravity-cli", "claude-cli"]) {
    const route = { ...base, transport };
    assert.equal(installer.effortsConfigurable(route), false);
    assert.deepEqual(edit(fixture(route), { modeEfforts: choices }).settings.routes[0], { ...route, modeEfforts: choices });
  }
});

test("Responses 同時處理頂層和中途的工作模式，保留一般檔位、摘要和原始歷史", () => {
  const route = { ...base, modeEfforts: choices };
  const update = effort => ({ type: "configuration_update", id: "upd", reasoning: { effort, summary: "auto" } });
  const input = [update("ultra"), update("disabled"), update("high"), { type: "message", role: "user", content: "disabled" }];
  const before = structuredClone(input);
  for (const [requested, forwarded] of [["disabled", "low"], ["persistent", "low"], ["ultra", "medium"],
    ...base.efforts.map(value => [value, value])]) {
    const result = router.rewriteCustomBody({ input, reasoning: { effort: requested, summary: "auto" } }, route);
    assert.deepEqual(result.reasoning, { effort: forwarded, summary: "auto" });
    assert.deepEqual(result.input, [update("medium"), update("low"), before[2], before[3]]);
    assert.deepEqual(input, before);
  }
  assert.deepEqual(router.rewriteCustomBody({ input }, route).reasoning, undefined);
});

test("實際轉送到 Responses、Chat、Claude 新舊介面時，模式先轉換成選定的強度", async t => {
  const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture";
  t.after(() => {
    if (previousKey == null) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/models")) return new Response("{}");
    requests.push(JSON.parse(init.body));
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  const routes = [{}, { translate: "chat", chatTools: true },
    { translate: "anthropic", effortControl: "output_config" },
    { translate: "anthropic", effortControl: "thinking_budget" }].map((extra, index) =>
    ({ ...base, ...extra, pickerSlug: "custom/model" + index, modeEfforts: choices }));
  const instance = await loadRouterWith({ routes, upstreamWebSocket: false });
  for (const route of routes) {
    for (const [effort, expected] of [["disabled", "low"], ["ultra", "medium"], ["high", "high"]]) {
      const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] }];
      const body = { model: route.pickerSlug, stream: true, input };
      if (route.translate && effort === "disabled") input.unshift({ type: "configuration_update", reasoning: { effort } });
      else body.reasoning = { effort };
      const request = await instance.fetchModelUpstream({ authorization: "Bearer fixture", "chatgpt-account-id": "test" },
        new URL("http://127.0.0.1/v1/responses"), body, Buffer.from(JSON.stringify(body)), new AbortController().signal);
      assert.equal(request.status, 200);
      const sent = requests.pop();
      if (route.effortControl === "thinking_budget") {
        assert.equal(sent.thinking.budget_tokens, { low: 2048, medium: 8192, high: 16384 }[expected]);
      } else {
        assert.equal(sent.reasoning?.effort ?? sent.reasoning_effort ?? sent.output_config?.effort, expected, route.pickerSlug);
      }
    }
  }
});

const ark = { ...base, upstreamModel: "ark/gpt-6.3-astra" };

test("ARK Astra 可直通 Codex Persistent，手動選擇和一般檔位仍然有效", () => {
  const state = fixture(ark);
  const update = installer.planUpdate(state.manifest, state.settings);
  const route = update.routes[0];
  assert.deepEqual(route.modeEfforts, { ultra: "xhigh", persistent: "native" });
  assert.deepEqual(levels(state.catalog.models[1]), [...base.efforts, "ultra", "persistent"]);
  const manual = edit(state, { modeEfforts: { persistent: "high" } });
  assert.equal(installer.planUpdate(manual.manifest, manual.settings).routes[0].modeEfforts.persistent, "high");
  const native = edit(manual, { modeEfforts: { persistent: "native" } });
  assert.equal(native.settings.routes[0].modeEfforts.persistent, "native");
  assert.equal(native.restartDesktop, false);
  for (const effort of ["disabled", "persistent", "max", "xhigh", "high"]) {
    const input = [{ type: "configuration_update", reasoning: { effort } }];
    const next = router.rewriteCustomBody({ input, reasoning: { effort, context: "all_turns" } }, route);
    const expected = effort === "persistent" ? "disabled" : effort;
    assert.deepEqual(next.reasoning, { effort: expected, context: "all_turns" });
    assert.equal(next.input[0].reasoning.effort, expected);
    assert.equal(input[0].reasoning.effort, effort);
  }
  assert.throws(() => edit(state, { modeEfforts: { ultra: "native" } }), /Ultra.*Persistent/);
  for (const other of [base, { ...ark, translate: "chat" }, { ...ark, translate: "anthropic" }]) {
    assert.throws(() => edit(fixture(other), { modeEfforts: { persistent: "native" } }), /Ultra.*Persistent/);
    assert.equal(installer.modeEffortsFor(other).persistent, other.translate ? "max" : "high");
  }
});

test("ARK 確認拒絕原生參數才改用最高檔一次，併發限流及一般請求不重試", async t => {
  const old = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture";
  t.after(() => {
    if (old == null) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = old;
  });
  const requests = [];
  const unsupported = JSON.stringify({ error: { code: "invalid_value", param: "reasoning.effort", message: "Invalid value: 'disabled'." } });
  let status, message;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/models")) return new Response("{}");
    requests.push(JSON.parse(init.body));
    if (requests.length > 1) return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    return new Response(message, { status, headers: { "content-type": "application/json" } });
  });
  const route = { ...ark, modeEfforts: installer.modeEffortsFor(ark) };
  for (const [code, reason, effort, expected] of [
    [400, unsupported, "disabled", ["disabled", "max"]],
    [422, "Unsupported reasoning_effort: disabled", "persistent", ["disabled", "max"]],
    [400, "Unsupported tool type: clock", "disabled", ["disabled"]],
    [400, unsupported, "high", ["high"]],
    [429, "gateway_concurrency_limit", "disabled", ["disabled"]],
    [503, unsupported, "disabled", ["disabled"]],
  ]) {
    const instance = await loadRouterWith({ routes: [route], upstreamWebSocket: false });
    requests.length = 0;
    status = code;
    message = reason;
    const input = [{ type: "configuration_update", reasoning: { effort } }, { type: "message", role: "user", content: "test" }];
    const body = { input, reasoning: { effort, summary: "auto" }, model: route.pickerSlug, stream: true };
    const res = await instance.fetchModelUpstream({ authorization: "Bearer local", "chatgpt-account-id": "local" },
      new URL("http://127.0.0.1/v1/responses"), body, Buffer.from(JSON.stringify(body)), new AbortController().signal);
    assert.equal(res.status, expected.length === 2 ? 200 : code);
    assert.deepEqual(requests.map(r => r.reasoning.effort), expected);
    assert.deepEqual(requests.map(r => r.input[0].reasoning.effort), expected);
    assert.ok(requests.every(r => r.reasoning.summary === "auto"));
  }
});

test("所有供應商的 Astra 6.3 Responses 預設原生優先，模型名稱、普通檔位及手選值不變", () => {
  for (const upstreamModel of ["gpt-6.3-astra", "gateway/gpt-6.3-astra", "other/openai/GPT-6.3-Astra", "vendor:gpt-6.3-astra-2026-12-10"]) {
    const model = { ...base, upstreamModel };
    const state = fixture(model);
    const { routes } = installer.planUpdate(state.manifest, state.settings);
    assert.deepEqual(routes[0].modeEfforts, { ultra: "xhigh", persistent: "native" });
    assert.deepEqual(levels(state.catalog.models[1]), [...base.efforts, "ultra", "persistent"]);
    const fixed = edit(state, { modeEfforts: { persistent: "medium" } });
    const override = installer.planUpdate(fixed.manifest, fixed.settings).routes[0];
    assert.equal(override.modeEfforts.persistent, "medium");
    assert.equal(router.rewriteCustomBody({ reasoning: { effort: "disabled" } }, override).reasoning.effort, "medium");
    assert.equal(edit(fixed, { modeEfforts: { persistent: "native" } }).settings.routes[0].modeEfforts.persistent, "native");
    assert.equal(installer.modeEffortsFor({ ...model, efforts: ["xhigh", "low"], translate: "chat" }).persistent, "xhigh");
  }
  for (const upstreamModel of ["gpt-6.3-sol", "gpt-6.3-astra-mini", "vendor/not-gpt-6.3-astra", "other/gpt-6.2-astra"]) {
    assert.equal(installer.modeEffortsFor({ ...base, upstreamModel, displayName: "gpt-6.3-astra" }).persistent, "high");
  }
});

test("非 ARK 的 Persistent 直接送實際請求，只有明確拒絕才重送一次，不重播已開始的輸出", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const old = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture";
  t.after(() => {
    if (old == null) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = old;
  });
  const model = { ...base, upstreamModel: "another/gpt-6.3-astra", efforts: ["xhigh", "low", "medium"] };
  const route = { ...model, modeEfforts: installer.modeEffortsFor(model) };
  const instance = await loadRouterWith({ routes: [route], upstreamWebSocket: false });
  const requests = [];
  let respond;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/models")) return new Response("{}");
    assert.ok(String(url).endsWith("/responses"));
    requests.push(JSON.parse(init.body));
    assert.ok(requests.length <= 2, "不能無限重試");
    return respond(requests.length);
  });
  const input = [{ type: "message", role: "user", content: "real request" }];
  const body = { input, reasoning: { effort: "disabled", context: "all_turns" }, model: route.pickerSlug, stream: true };
  async function run(reply, expected) {
    requests.length = 0;
    respond = reply;
    const res = await instance.fetchModelUpstream({ authorization: "Bearer local", "chatgpt-account-id": "local" },
      new URL("http://127.0.0.1/v1/responses"), body, Buffer.from(JSON.stringify(body)), new AbortController().signal);
    assert.deepEqual(requests, expected.map(effort => ({ ...body, model: route.upstreamModel, reasoning: { ...body.reasoning, effort } })));
    return res;
  }
  const error = { param: "reasoning.effort", code: "unsupported_value", message: "Unsupported value: disabled" };
  const sse = text => new Response(text, { headers: { "content-type": "text/event-stream" } });
  const reject = "data: " + JSON.stringify({ type: "response.failed", response: { error } }) + "\n\n";
  const created = 'data: {"type":"response.created","response":{"id":"r1"}}\n\n';
  const success = () => sse(created + 'data: {"type":"response.completed","response":{"id":"r1"}}\n\n');
  assert.match(await (await run(success, ["disabled"])).text(), /response.completed/);
  for (const fail of [
    () => Response.json({ error }, { status: 400 }),
    () => Response.json({ detail: [{ type: "literal_error", loc: ["body", "reasoning", "effort"], input: "disabled" }] }, { status: 422 }),
    () => Response.json({ error }),
    () => sse(reject),
  ]) {
    const res = await run(n => n === 1 ? fail() : success(), ["disabled", "xhigh"]);
    assert.match(await res.text(), /response.completed/);
    assert.match(await (await run(success, ["xhigh"])).text(), /response.completed/);
    now += 24 * 60 * 60 * 1000;
  }
  assert.equal((await run(() => Response.json({ error }, { status: 422 }), ["disabled", "xhigh"])).status, 422);
  assert.match(await (await run(() => sse(created + reject), ["disabled"])).text(), /response.failed/);
  await run(() => sse('data: {"type":"error","error":{"code":"gateway_concurrency_limit"}}\n\n'), ["disabled"]);
  await run(() => Response.json({ error: { ...error, param: "tools" } }, { status: 400 }), ["disabled"]);
  await run(success, ["disabled"]);
});

async function persistentGateway(t, routes) {
  const previous = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-secret";
  t.after(() => {
    if (previous == null) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previous;
  });
  const { dir, router } = await loadRouterInDir({
    routes, upstreamWebSocket: false,
    providers: ["default", "other"].map(id => ({ id, apiRoot: "https://gateway.example/v1" })),
  });
  const requests = [];
  let reply;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/models")) return new Response("{}");
    const body = JSON.parse(init.body);
    const request = { key: init.headers.get("authorization"), body };
    requests.push(request);
    return reply(request);
  });
  const completed = () => Response.json({ status: "completed", output: [] });
  const rejected = () => Response.json({ error: { param: "reasoning.effort", code: "unsupported_value",
    message: "Unsupported value: disabled" } }, { status: 400 });
  const send = async (respond, { instance = router, model = routes[0].pickerSlug, effort = "disabled", path = "responses" } = {}) => {
    requests.length = 0;
    reply = respond;
    const body = { model, input: [{ type: "configuration_update", reasoning: { effort } },
      { type: "message", role: "user", content: "private prompt" }], reasoning: { effort, summary: "auto" } };
    const res = await instance.fetchModelUpstream({ authorization: "Bearer local", "chatgpt-account-id": "local" },
      new URL("http://127.0.0.1/v1/" + path), body, Buffer.from(JSON.stringify(body)), new AbortController().signal);
    await res.text();
    for (const { body: sent } of requests) {
      assert.equal(sent.input[0].reasoning.effort, sent.reasoning.effort);
      assert.equal(sent.reasoning.summary, "auto");
    }
    assert.equal(body.input[0].reasoning.effort, effort);
    return requests.map(r => r.body.reasoning.effort);
  };
  return { dir, router, requests, send, completed, rejected, cache: join(dir, "persistent-fallback.json") };
}

const nativeRoute = { ...ark, modeEfforts: installer.modeEffortsFor(ark) };
test("Persistent 快取在重啟後仍有效，用現在的最高檔，命中不延長 24 小時期限", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { send, cache, dir, completed, rejected } = await persistentGateway(t, [nativeRoute]);
  const unsupported = ({ body }) => body.reasoning.effort === "disabled" ? rejected() : completed();
  assert.deepEqual(await send(unsupported), ["disabled", "max"]);
  const saved = JSON.parse(readFileSync(cache, "utf8"));
  assert.deepEqual(Object.values(saved), [now + 86400000]);
  assert.match(Object.keys(saved)[0], /^[a-f0-9]{64}$/);
  assert.deepEqual(await send(unsupported, { effort: "persistent" }), ["max"]);
  const settings = join(dir, "settings.json");
  const next = JSON.parse(readFileSync(settings, "utf8"));
  next.routes[0].efforts = ["xhigh", "low"];
  writeFileSync(settings, JSON.stringify(next));
  const instance = await import(pathToFileURL(join(dir, "router.mjs")).href + "?restart");
  now += 86400000 - 1;
  assert.deepEqual(await send(completed, { instance }), ["xhigh"]);
  now += 1;
  assert.deepEqual(await send(completed, { instance }), ["disabled"]);
  assert.deepEqual(await send(completed, { instance }), ["disabled"]);
});

test("快取依供應商、端點、上游模型與實際 Key 分開，手選值、Ultra 和一般檔位不受影響", async t => {
  const routes = [nativeRoute, { ...nativeRoute, pickerSlug: "custom/other", providerId: "other" },
    { ...nativeRoute, pickerSlug: "custom/version", upstreamModel: "ark/gpt-6.3-astra-2026-12-10" },
    { ...nativeRoute, pickerSlug: "custom/manual", modeEfforts: choices }];
  const { send, completed, rejected, router, requests } = await persistentGateway(t, routes);
  assert.deepEqual(await send(({ body }) => body.reasoning.effort === "disabled" ? rejected() : completed()), ["disabled", "max"]);
  assert.deepEqual(await send(completed, { model: routes[1].pickerSlug }), ["disabled"]);
  assert.deepEqual(await send(completed, { model: routes[2].pickerSlug }), ["disabled"]);
  assert.deepEqual(await send(completed, { path: "responses/compact" }), ["disabled"]);
  assert.deepEqual(await send(completed, { model: routes[3].pickerSlug }), ["low"]);
  assert.deepEqual(await send(completed, { effort: "ultra" }), ["xhigh"]);
  assert.deepEqual(await send(completed, { effort: "medium" }), ["medium"]);
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "replacement";
  assert.deepEqual(await send(completed), ["disabled"]);
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-secret";
  writeFileSync(router.KEY_POOL_FILE, JSON.stringify({ providers: { default: [{ id: "backup", keychainService: "test" }] } }));
  const rotate = ({ key }) => key.endsWith("-backup") ? completed() : new Response("busy", { status: 429 });
  assert.deepEqual(await send(rotate), ["max", "disabled"]);
  assert.deepEqual(requests.map(r => r.key), ["Bearer fixture-secret", "Bearer fixture-secret-backup"]);
  assert.deepEqual(await send(completed), ["disabled"]);
});

test("Persistent 最高檔也失敗、限流、串流中斷或回傳錯誤時不快取", async t => {
  const { send, cache, completed, rejected } = await persistentGateway(t, [nativeRoute]);
  const sse = data => new Response(data, { headers: { "content-type": "text/event-stream" } });
  const started = 'data: {"type":"response.created","response":{"id":"r1"}}\n\n';
  const failed = 'data: {"type":"response.failed","response":{"error":{"code":"busy"}}}\n\n';
  for (const fail of [rejected, () => new Response("busy", { status: 429 }), () => Response.json({ error: { code: "busy" } }),
    () => sse(failed), () => sse(started), () => sse(started + failed)]) {
    assert.deepEqual(await send(({ body }) => body.reasoning.effort === "disabled" ? rejected() : fail()), ["disabled", "max"]);
    assert.equal(existsSync(cache), false);
  }
  assert.deepEqual(await send(completed), ["disabled"]);
  assert.equal(existsSync(cache), false);
});
