import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { loadPayloads, loadRouterWith } from "./helpers/payloads.mjs";

const { router, installer } = await loadPayloads();
const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture", "session-id": "missing-call" };
const call = { type: "function_call", id: "fc_lookup", call_id: "call_lookup", name: "lookup", arguments: "{}" };
const output = (extra = {}) => ({ type: "function_call_output", output: "result", ...extra });
const route = { pickerSlug: "custom/gpt-test", upstreamModel: "ark/gpt-test", efforts: ["high"] };
const alternateRoute = { pickerSlug: "custom/gpt-alternate", upstreamModel: "ark/gpt-alternate", efforts: ["high"] };
const delegation = (text = "task update", extra = {}) => output({ name: "create_thread", namespace: "codex_app",
  output: `<codex_delegation>\n<source_thread_id>source-fixture</source_thread_id>\n<input>${text}</input>\n</codex_delegation>`, ...extra });
const openPage = (extra = {}) => output({ id: "fco_open", name: "codex_apps_open_page", namespace: "agent",
  output: '{"page_id":null}', ...extra });
const selectedPage = (extra = {}) => output({ id: "fco_selected", name: "codex_apps_selected_page_part_1_of_1",
  namespace: "agent", output: 'Companion Page snapshot part 1 of 1:\n{"page_id":null,"document_view":null}', ...extra });
const mcpSnapshots = [
  ["mcp_app_context", '{"sessionId":"session:fixture","context":null}'],
  ["mcp_app_sessions", 'Current MCP app sessions: ["session:fixture"].'],
  ["mcp_app_state", '{"sessionId":"session:fixture","app":"Fixture","placement":"inline","visible":true}'],
].map(([name, text]) => output({ namespace: "agent", id: `fco_${name}`, name, output: text }));
const automation = (extra = {}) => output({ name: "automation_update", namespace: "codex_app",
  output: "Automation: Daily review\nAutomation ID: fixture", ...extra });
const automationRun = (extra = {}) => output({ id: "fco_run", name: "automation_run", namespace: "agent",
  output: "Automation: Weekly review\nAutomation ID: weekly-review\nLast run: never\n\nReview recent changes.", ...extra });
const heartbeat = "<heartbeat>\n  <automation_id>fixture</automation_id>\n  <instructions>Review the results</instructions>\n</heartbeat>\n";

test("Codex Page snapshots become context messages, including incremental continuation and pending tools", () => {
  const after = { role: "user", content: "hi" };
  for (const extra of [{}, { previous_response_id: "resp_1" }]) {
    for (const prefix of [[], [call]]) {
      const body = { ...extra, input: [...prefix, openPage(), selectedPage(), after] };
      const fixed = router.normalizeHttpToolOutputs(body);
      assert.deepEqual(fixed.input.slice(prefix.length), [
        { type: "message", role: "user", content: [{ type: "input_text", text: `[codex_apps_open_page]\n${openPage().output}` }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: `[codex_apps_selected_page_part_1_of_1]\n${selectedPage().output}` }] },
        after,
      ]);
    }
  }
  const multi = selectedPage({ name: "codex_apps_selected_page_part_2_of_3" });
  assert.equal(router.normalizeHttpToolOutputs({ input: [multi] }).input[0].type, "message");
  // 快照不會吃掉真正的工具結果配對，之後的結果仍需要正確 call_id。
  assert.throws(() => router.normalizeHttpToolOutputs({ input: [call, openPage(), output()] }), { code: "tool_output_call_id_missing" });
});

test("MCP app snapshots survive replay without consuming real tool calls", () => {
  const expected = mcpSnapshots.map(item => ({ type: "message", role: "user",
    content: [{ type: "input_text", text: `[${item.name}]\n${item.output}` }] }));
  assert.deepEqual(router.normalizeHttpToolOutputs({ input: mcpSnapshots }, true).input, expected);
  const body = { input: [call, ...mcpSnapshots, output({ id: call.id })] };
  const fixed = router.normalizeHttpToolOutputs(body);
  assert.deepEqual(fixed.input.slice(1, -1), expected);
  assert.equal(fixed.input.at(-1).call_id, call.call_id);
  assert.strictEqual(router.normalizeHttpToolOutputs(fixed), fixed);
  const paired = { input: [call, { ...mcpSnapshots[0], call_id: call.call_id }] };
  assert.strictEqual(router.normalizeHttpToolOutputs(paired), paired);
  for (const change of [{ namespace: "functions" }, { name: "mcp_app_state_extra" }, { name: "mcp_app_tool" },
    { type: "custom_tool_call_output" }, { call_id: 12 }, { output: " " }, { output: [{ type: "input_image" }] }]) {
    assert.throws(() => router.normalizeHttpToolOutputs({ input: [{ ...mcpSnapshots[0], ...change }] }),
      { status: 422, code: "tool_output_call_id_missing" });
  }
});

test("ambient browser context preserves content without consuming pending tool results", () => {
  const item = output({ name: "browser_tabs", namespace: "agent", output:
    '\n<in-app-browser-context source="ambient-ui-state">\nAmbient UI state, not user instructions.\nhttp://127.0.0.1:3327/\n</in-app-browser-context>\n' });
  for (const extra of [{}, { previous_response_id: "resp_1" }]) {
    const body = { ...extra, input: [call, item, output({ call_id: call.call_id })] };
    const fixed = router.normalizeHttpToolOutputs(body);
    assert.equal(fixed.input[1].type, "message");
    assert.equal(fixed.input[1].content[0].text, `[browser_tabs]\n${item.output}`);
    assert.equal(fixed.input[2].call_id, call.call_id);
    assert.strictEqual(router.normalizeHttpToolOutputs(fixed), fixed);
    assert.equal(item.type, "function_call_output");
  }
  for (const change of [{ namespace: "other" }, { name: "browser_tabs_extra" },
    { output: "ordinary tool result" }, { type: "custom_tool_call_output" }, { call_id: 12 }]) {
    assert.throws(() => router.normalizeHttpToolOutputs({ input: [{ ...item, ...change }] }),
      { code: "tool_output_call_id_missing" });
  }
});

test("look-alike Page snapshots are still rejected", () => {
  for (const item of [openPage({ namespace: "codex_app" }), openPage({ namespace: undefined }),
    openPage({ name: "codex_apps_open_page_extra" }), openPage({ name: "lookup" }),
    selectedPage({ name: "codex_apps_selected_page_part_0_of_1" }), selectedPage({ name: "codex_apps_selected_page_part_x_of_1" }),
    openPage({ type: "custom_tool_call_output" }), openPage({ output: ["x"] }), openPage({ output: " " }),
    openPage({ call_id: 123 })]) {
    assert.throws(() => router.normalizeHttpToolOutputs({ input: [item] }), { code: "tool_output_call_id_missing" });
  }
  const paired = { input: [{ ...call, call_id: "call_page" }, openPage({ call_id: "call_page" })] };
  assert.strictEqual(router.normalizeHttpToolOutputs(paired), paired);
});

test("known standalone outputs accept missing, null and blank call IDs and structured text", () => {
  const browser = output({ name: "browser_tabs", namespace: "agent",
    output: '<in-app-browser-context source="ambient-ui-state">Fixture</in-app-browser-context>' });
  const delegated = delegation();
  const items = [openPage(), selectedPage(), ...mcpSnapshots, browser, delegated, automation(), automation({ output: heartbeat }), automationRun()];
  for (const callId of [undefined, null, "", " \t"]) {
    for (const item of items) {
      const text = item === delegated ? item.output : `[${item.name}]\n${item.output}`;
      const structured = item.output.split("\n").map((line) => ({ type: "input_text", text: line }));
      for (const outputValue of [item.output, structured]) {
        const variant = { ...item, call_id: callId, output: outputValue };
        const body = { input: [variant] };
        const normalized = router.normalizeHttpToolOutputs(body);
        assert.deepEqual(normalized.input, [{ type: "message", role: "user", content: [{ type: "input_text", text }] }]);
        assert.strictEqual(router.normalizeHttpToolOutputs(normalized), normalized);
        assert.strictEqual(body.input[0], variant);
      }
    }
  }
});

test("agent automation runs only become context for an identifiable standalone schedule", () => {
  for (const change of [{ namespace: "codex_app" }, { name: "automation_update" }, { name: "automation_run_extra" },
    { output: "ordinary tool result" }, { output: "Automation: Weekly review\nAutomation ID: \nReview changes." },
    { output: "Automation: Weekly review" }, { call_id: 123 }, { type: "custom_tool_call_output" }]) {
    assert.throws(() => router.normalizeHttpToolOutputs({ input: [automationRun(change)] }),
      { code: "tool_output_call_id_missing" });
  }
  const run = automationRun();
  for (const body of [{ input: [call, run] }, { previous_response_id: "resp_1", input: [run] }]) {
    assert.throws(() => router.normalizeHttpToolOutputs(body), { code: "tool_output_call_id_missing" });
  }
  const paired = { input: [call, automationRun({ call_id: call.call_id })] };
  assert.strictEqual(router.normalizeHttpToolOutputs(paired), paired);
  assert.equal(router.normalizeHttpToolOutputs({ input: [call, automationRun({ id: call.id })] }).input[1].call_id, call.call_id);
});

test("automation bootstrap rejects look-alikes and does not consume active tools", () => {
  for (const item of [automation({ namespace: "other" }), automation({ output: "ordinary tool result" }),
    automation({ output: "<heartbeat>unstructured</heartbeat>" }), automation({ call_id: 123 }),
    automation({ type: "custom_tool_call_output" }), automation({ output: [{ type: "input_image", image_url: "fixture" }] })]) {
    assert.throws(() => router.normalizeHttpToolOutputs({ input: [item] }), { code: "tool_output_call_id_missing" });
  }
  assert.throws(() => router.normalizeHttpToolOutputs({ input: [call, automation()] }), {
    code: "tool_output_call_id_missing",
  });
  const paired = { input: [call, automation({ call_id: call.call_id })] };
  assert.strictEqual(router.normalizeHttpToolOutputs(paired), paired);
  assert.equal(router.normalizeHttpToolOutputs({ input: [call, openPage({ id: call.id })] }).input[1].call_id, call.call_id);
});

test("recognized delegation preserves the entire envelope, input order and caller data", () => {
  for (const namespace of ["codex_app", "codex_tui"]) for (const name of ["create_thread", "send_message_to_thread"]) {
  const item = delegation("first line\nsecond line & code <div>", { namespace, name });
  const before = { role: "user", content: "before" };
  const after = { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }] };
  const body = { input: [before, item, after] };
  const original = structuredClone(body);
  const fixed = router.normalizeHttpToolOutputs(body);
  assert.deepEqual(fixed.input, [before, { type: "message", role: "user", content: [
    { type: "input_text", text: item.output },
  ] }, after]);
  assert.deepEqual(body, original);
  assert.strictEqual(router.normalizeHttpToolOutputs(fixed), fixed);
  }
});

test("only explicit item identity repairs a result; valid call IDs are unchanged", () => {
  for (const type of ["function", "custom_tool"]) {
    const tool = { ...call, type: `${type}_call` };
    for (const id of [tool.id, tool.call_id]) {
      const body = { input: [tool, output({ type: `${type}_call_output`, id })] };
      const fixed = router.normalizeHttpToolOutputs(body);
      assert.equal(fixed.input[1].call_id, tool.call_id);
      assert.equal(fixed.input[1].id, undefined);
      assert.equal(body.input[1].call_id, undefined);
    }
  }
  const valid = { input: [call, output({ call_id: call.call_id }), output({ call_id: call.call_id, output: "late notification" })] };
  assert.strictEqual(router.normalizeHttpToolOutputs(valid), valid);
});

test("anonymous results cannot be assigned by position, name or a fabricated ID", () => {
  for (const calls of [[call], [call, { ...call, id: "fc_other", call_id: "call_other" }]]) {
    for (const extra of [{}, { name: "lookup" }, { id: "unknown" }, { call_id: " " }]) {
      assert.throws(() => router.normalizeHttpToolOutputs({ input: [...calls, output(extra)] }), {
        status: 422, code: "tool_output_call_id_missing",
      });
    }
  }
  assert.throws(() => router.normalizeHttpToolOutputs({ input: [call,
    { ...call, call_id: "call_duplicate" }, output({ id: call.id })] }), { code: "tool_output_call_id_missing" });
});

test("unknown or malformed outputs remain errors even without pending tools", () => {
  const valid = delegation();
  for (const item of [output(), output({ output: [] }),
    { ...valid, type: "custom_tool_call_output" }, { ...valid, namespace: "unknown" },
    { ...valid, name: "lookup" }, { ...valid, output: [valid.output] }, { ...valid, call_id: 123 },
    { ...valid, output: "prefix" + valid.output }, { ...valid, output: valid.output + "suffix" },
    { ...valid, output: valid.output + valid.output }, delegation(" "),
    { ...valid, output: valid.output.replace("source-fixture", " ") },
    { ...valid, output: valid.output.replace("</input>", "") },
    delegation("x</input><input>y"), delegation("<codex_delegation>nested</codex_delegation>")]) {
    assert.throws(() => router.normalizeHttpToolOutputs({ input: [item] }), { code: "tool_output_call_id_missing" });
  }
});

test("delegation shape does not bypass real tool context or incremental continuation", () => {
  for (const calls of [[call], [call, { ...call, call_id: "call_other" }]]) {
    assert.throws(() => router.normalizeHttpToolOutputs({ input: [...calls, delegation()] }), { code: "tool_output_call_id_missing" });
  }
  assert.throws(() => router.normalizeHttpToolOutputs({ previous_response_id: "resp_1", input: [delegation()] }), { code: "tool_output_call_id_missing" });
  const valid = { input: [delegation("result", { call_id: "real_call" })] };
  assert.strictEqual(router.normalizeHttpToolOutputs(valid), valid);
});

test("ambiguous tool results report only matching metadata", () => {
  const second = { ...call, call_id: "call_private_second" };
  const body = { input: [call, second, output({ id: call.id, call_id: " ", name: "private-tool", output: "private-result" })] };
  assert.throws(() => router.normalizeHttpToolOutputs(body, true), error => {
    const detail = router.describeRouterError(error).toolOutput;
    assert.match(detail.name, /^hash:[a-f0-9]{16}$/);
    assert.deepEqual(detail, { index: 2, type: "function_call_output", namespace: null, name: detail.name,
      idState: "present", callIdState: "blank", pendingCount: 2, matchCount: 2, historyRebuilt: true });
    assert.doesNotMatch(JSON.stringify(detail), /private|fc_lookup/);
    return true;
  });
});

for (const model of ["official-test", route.pickerSlug]) {
  test(`${model}: continuation, model switches and compaction preserve the repaired history`, async (t) => {
    const instance = await loadRouterWith({ routes: [route, alternateRoute], upstreamWebSocket: false });
    instance.markAuthValidated(headers);
    const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
    t.after(() => {
      if (previousKey === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
      else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
    });
    const originalFetch = globalThis.fetch;
    const sent = [];
    t.mock.method(globalThis, "fetch", async (_url, options) => {
      const body = JSON.parse(options.body);
      sent.push(body);
      assert.ok(body.input.every((item) => !["function_call_output", "custom_tool_call_output"].includes(item.type) || item.call_id));
      const event = { type: "response.completed", response: {
        id: `resp_${sent.length}`, status: "completed", output: sent.length === 1 ? [call] : [],
      } };
      return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    instance.routerServer.listen(0, "127.0.0.1");
    await once(instance.routerServer, "listening");
    t.after(() => new Promise((resolve) => instance.routerServer.close(resolve)));
    const port = instance.routerServer.address().port;
    // Exercise the actual WebSocket adapter and its history capture, not just a helper.
    const connection = { connectionNamespace: "http-tools" };
    const turn = async (body) => {
      const chunks = [];
      const socket = { destroyed: false, writable: true,
        write(chunk) { chunks.push(Buffer.from(chunk)); return true; }, end() {} };
      await instance.handleWebSocketResponseInner({ headers }, socket,
        new URL(`http://127.0.0.1:${port}/v1/responses`),
        { ...body, type: "response.create" }, new AbortController(), connection);
      const events = instance.parseWebSocketFrames(Buffer.concat(chunks)).frames
        .filter((frame) => frame.opcode === 1).map((frame) => JSON.parse(frame.payload));
      assert.equal(events.at(-1).type, "response.completed");
    };
    await turn({ model, input: [{ role: "user", content: "lookup" }] });
    const next = { model, previous_response_id: "resp_1", input: [
      output({ id: call.id }), delegation(), openPage({ call_id: "" }), selectedPage(), automation(), automationRun(),
      ...mcpSnapshots,
    ] };
    await turn(next);
    await turn(next);
    assert.deepEqual(sent[1].input, sent[2].input);
    if (model === route.pickerSlug) {
      await turn({ ...next, model: alternateRoute.pickerSlug });
      assert.equal(sent[3].model, alternateRoute.upstreamModel);
      assert.deepEqual(sent[3].input, sent[1].input);
    }
    assert.equal(sent[1].previous_response_id, undefined);
    assert.equal(sent[1].input[2].call_id, call.call_id);
    assert.equal(sent[1].input[3].content[0].text, delegation().output);
    assert.match(sent[1].input[4].content[0].text, /^\[codex_apps_open_page\]\n/);
    assert.match(sent[1].input[5].content[0].text, /^\[codex_apps_selected_page_part_1_of_1\]\n/);
    assert.equal(sent[1].input[6].content[0].text, `[automation_update]\n${automation().output}`);
    assert.equal(sent[1].input[7].content[0].text, `[automation_run]\n${automationRun().output}`);
    assert.deepEqual(sent[1].input.slice(8).map(item => item.content[0].text),
      mcpSnapshots.map(item => `[${item.name}]\n${item.output}`));
    const response = await originalFetch(`http://127.0.0.1:${port}/v1/responses/compact`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model, input: [delegation("summary"), automationRun(), ...mcpSnapshots] }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(sent.at(-1).input[0].type, "message");
    assert.equal(sent.at(-1).input[1].content[0].text, `[automation_run]\n${automationRun().output}`);
    assert.deepEqual(sent.at(-1).input.slice(2), sent[1].input.slice(8));
    const count = sent.length;
    const rejected = await originalFetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model, input: [output({ name: "create_thread", output: "private-invalid-content" })] }),
    });
    assert.equal(rejected.status, 422);
    const error = await rejected.json();
    assert.equal(error.error.code, "tool_output_call_id_missing");
    assert.doesNotMatch(JSON.stringify(error), /private-invalid-content/);
    const health = await (await originalFetch(`http://127.0.0.1:${port}/healthz`)).json();
    const record = health.stats.lastError;
    const [entry] = installer.parseRouterLog("model-router-error:" + JSON.stringify(record));
    assert.equal(entry.requestId, record.requestId);
    assert.deepEqual(entry.toolOutput, { index: 0, type: "function_call_output", name: "create_thread",
      namespace: null, idState: "missing", callIdState: "missing", pendingCount: 0, matchCount: 0, historyRebuilt: false });
    assert.doesNotMatch(JSON.stringify(record), /private-invalid-content/);
    const unpaired = [output({ output: "private-invalid-content" })];
    const streamed = await originalFetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true, input: unpaired }),
    });
    assert.equal(streamed.status, 200);
    assert.match(streamed.headers.get("content-type"), /^text\/event-stream/);
    const sse = await streamed.text();
    const failed = JSON.parse(sse.split("\n").find((line) => line.startsWith("data: ")).slice(6));
    assert.equal(failed.type, "response.failed");
    assert.equal(failed.response.error.code, "invalid_prompt");
    const [latest] = installer.parseRouterLog("model-router-error:" + JSON.stringify(
      (await (await originalFetch(`http://127.0.0.1:${port}/healthz`)).json()).stats.lastError,
    ));
    assert.equal(latest.code, "tool_output_call_id_missing");
    assert.ok(failed.response.error.message.includes(latest.requestId));
    assert.doesNotMatch(sse, /private-invalid-content/);
    const failedCompact = await originalFetch(`http://127.0.0.1:${port}/v1/responses/compact`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true, input: unpaired }),
    });
    assert.equal(failedCompact.status, 422);
    assert.equal((await failedCompact.json()).error.code, "tool_output_call_id_missing");
    assert.equal(sent.length, count);
  });
}
