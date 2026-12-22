import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPayloads, loadRouterWith } from "./helpers/payloads.mjs";

const { installer, router, chat, bridge } = await loadPayloads();
const prepare = chat.prepareFunctionResponses;
const discovery = { apiRoot: "https://gateway.example/v1" };
const model = "gemini-4-neon";
const route = installer.buildQuickRouteForModel(discovery, model, "default", null, { protocol: "responses" });
const fn = { type: "function", name: "lookup", parameters: { type: "object", properties: {} } };
const tools = [{ type: "tool_search", execution: "client" }, { type: "namespace", name: "files", tools: [
  { type: "custom", name: "edit" }, fn,
] }, { type: "web_search" }];
const input = [{ type: "additional_tools", tools }, { role: "user", content: "find" }];
const call = (name, args, id = "1") => ({ type: "function_call", id: "fc_" + id, call_id: "call_" + id, name, arguments: args });
const completed = output => ({ type: "response.completed", response: { id: "resp_test", output, status: "completed",
  usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 12 } } } });

test("explicit protocols persist through creation, edit, reload and refresh without changing Auto or CLI", () => {
  const auto = installer.buildQuickRouteForModel(discovery, model);
  assert.equal(auto.translate, "chat");
  assert.equal(route.protocol, "responses");
  assert.equal(route.translate, undefined);
  assert.equal(router.needsDeepseekChat({ input }, route), false);
  const official = { slug: "gpt-5.6-sol", visibility: "list", tool_mode: "code_mode_only", supports_search_tool: true };
  const entry = installer.customCatalogEntry([official], route, 0);
  assert.equal(entry.tool_mode, undefined);
  assert.equal(entry.supports_search_tool, true);
  const edit = (r, protocol) => installer.planEditModel({ routes: [r] }, { routes: [r] },
    { models: [official, entry] }, route.pickerSlug, { protocol });
  const plan = edit(auto, "responses");
  assert.equal(plan.restartDesktop, true);
  assert.deepEqual(plan.settings.routes, plan.manifest.routes);
  const saved = JSON.parse(JSON.stringify(plan.settings.routes[0]));
  assert.equal(saved.protocol, "responses");
  assert.equal(edit(saved, "auto").settings.routes[0].translate, "chat");
  assert.equal(edit(saved, "chat").settings.routes[0].protocol, "chat");
  assert.equal(installer.resolveRouteWithPrevious({ route: auto, transientEfforts: [] }, saved).route.protocol, "responses");
  assert.throws(() => edit(auto, "invalid"));
  assert.throws(() => edit({ ...auto, transport: "antigravity-cli" }, "responses"));
  for (const sync of [router.syncCustomInstructions, installer.refreshCustomCatalogCapabilities]) {
    const catalog = { models: [official, { ...entry, supports_search_tool: false }] };
    assert.equal(sync(catalog, [saved]).models[1].supports_search_tool, true);
    assert.equal(sync(catalog, [{ ...saved, deferTools: false }]).models[1].supports_search_tool, false);
  }
});

test("manual Responses probes only standard functions and never probes Chat after failure", async t => {
  let accept = true;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ output: accept ? [call("report_status", "{}")] : [] });
  });
  const probe = () => installer.buildRouteForModel(discovery, "fake", model, { line() {}, write() {} }, "default", { protocol: "responses" });
  assert.equal((await probe()).route.protocol, "responses");
  accept = false;
  assert.equal((await probe()).route, null);
  assert.equal(requests.filter(r => r.body.tools?.[0]?.type === "function").length, 2);
  assert.ok(requests.every(r => r.url === discovery.apiRoot + "/responses"));
});

test("stable definitions, plain string input, search round trip, hosted tools, custom history and tool choices", () => {
  const initial = { input, reasoning: { effort: "high" }, instructions: "keep", prompt_cache_key: "key", stream: true };
  const original = structuredClone(initial);
  const context = prepare(initial);
  const first = context.request;
  assert.equal(prepare({ input: "hi", tools }).request.input, "hi");
  assert.deepEqual(first.tools.map(t => t.name ?? t.type), ["tool_search", "files__edit", "files__lookup", "web_search"]);
  assert.deepEqual(first.input, [input[1]]);
  const search = chat.functionResponsesEvents(context)(completed([call("tool_search", '{"query":"find"}')]))[0].response.output[0];
  assert.equal(search.type, "tool_search_call");
  assert.deepEqual(search.arguments, { query: "find" });
  const loaded = { type: "tool_search_output", execution: "client", call_id: search.call_id,
    tools: [{ type: "namespace", name: "docs", tools: [fn] }] };
  const next = prepare({ ...initial, input: [...input, search, loaded, ...input.slice(0, 1),
    { type: "custom_tool_call", name: "edit", namespace: "files", call_id: "p", input: "hello" },
    { type: "custom_tool_call_output", call_id: "p", output: "ok" }],
  tool_choice: { type: "custom", namespace: "files", name: "edit" } }).request;
  assert.deepEqual(next.tools.slice(0, -1), first.tools);
  assert.equal(next.tools.at(-1).name, "docs__lookup");
  assert.equal(next.input[1].name, "tool_search");
  assert.equal(next.input[2].call_id, search.call_id);
  assert.match(next.input[2].output, /docs__lookup/);
  assert.deepEqual(next.input[3], { type: "function_call", name: "files__edit", call_id: "p", arguments: '{"input":"hello"}' });
  assert.deepEqual(next.input[4], { type: "function_call_output", call_id: "p", output: "ok" });
  assert.deepEqual(next.tool_choice, { type: "function", name: "files__edit" });
  for (const key of ["instructions", "prompt_cache_key", "reasoning", "stream"]) assert.deepEqual(next[key], initial[key]);
  assert.deepEqual(initial, original);
});

test("parallel nameless argument deltas become consistent custom and client-search events", () => {
  const stream = router.createResponsesStreamRepair({ functions: prepare({ input }) });
  const calls = [call("files__edit", JSON.stringify({ input: 'edit\n"文"' })), call("tool_search", '{"query":"abc"}', "2")];
  const events = calls.map((item, output_index) => ({ type: "response.output_item.added", output_index, item: { ...item, arguments: "" } }));
  for (const part of [0, 1]) calls.forEach((item, output_index) => events.push({
    type: "response.function_call_arguments.delta", item_id: item.id, output_index,
    delta: part ? item.arguments.slice(5) : item.arguments.slice(0, 5),
  }));
  calls.forEach((item, output_index) => events.push({ type: "response.function_call_arguments.done", item_id: item.id, output_index, arguments: item.arguments },
    { type: "response.output_item.done", item, output_index }));
  events.push(completed(calls));
  const raw = events.flatMap(e => stream.push("event: " + e.type + "\ndata: " + JSON.stringify(e))).join("");
  assert.doesNotMatch(raw, /function_call_arguments/);
  const result = raw.trim().split("\n\n").map(block => {
    const [name, data] = block.split("\n");
    const event = JSON.parse(data.slice(6));
    assert.equal(name, "event: " + event.type);
    return event;
  });
  const final = result.at(-1).response;
  assert.equal(final.usage.input_tokens_details.cached_tokens, 12);
  assert.deepEqual(final.output.map(i => i.type), ["custom_tool_call", "tool_search_call"]);
  assert.equal(result.find(e => e.delta).delta, 'edit\n"文"');
  assert.equal(result.find(e => e.delta).item_id, final.output[0].id);
  assert.deepEqual(result.filter(e => e.type === "response.output_item.done").map(e => e.item), final.output);
  assert.equal(chat.functionResponsesEvents(prepare({ input }))(completed([call("files__edit", "{}")]))[0].type, "response.failed");
});

test("pinned requests propagate shape rejection, compact via Responses and replay the checkpoint", async t => {
  const instance = await loadRouterWith({ routes: [{ ...route, translate: "chat" }] });
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture", "session-id": "pinned" };
  instance.markAuthValidated(headers);
  const old = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture";
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = old;
  });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    sent.push([String(url), JSON.parse(options.body)]);
    if (sent.length === 1) return new Response("unsupported namespace", { status: 422 });
    return Response.json(completed([{ type: "message", content: [{ type: "output_text", text: "remember me" }] }]).response);
  });
  const send = (items, path = "") => instance.fetchModelUpstream(headers, new URL("http://localhost/v1/responses" + path),
    { input: items, model: route.pickerSlug, reasoning: { effort: "high" } }, null, undefined, {});
  assert.equal((await send(input)).status, 422);
  const summary = await (await send(input, "/compact")).json();
  assert.equal(summary.object, "response.compaction");
  assert.equal(bridge.decodeCompaction(summary.output[0].encrypted_content), "remember me");
  await send(summary.output);
  assert.match(JSON.stringify(sent[2][1].input), /remember me/);
  assert.equal(sent.length, 3);
  assert.ok(sent.every(([url, body]) => url === discovery.apiRoot + "/responses" && body.reasoning.effort === "high"));
  const invalid = chat.functionResponsesEvents(prepare({ input: [{ type: "compaction_trigger" }] }));
  assert.equal(invalid(completed([]))[0].type, "response.failed");
});
