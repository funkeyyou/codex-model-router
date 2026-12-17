import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { antigravityFailureKind, envelopeText, formatCorrection, formatRetryPrefix, parseAntigravityEnvelope } from "../src/antigravity-cli.mjs";
import { loadPayloads, loadRouterInDir } from "./helpers/payloads.mjs";
import { codexBin } from "./helpers/codex-bin.mjs";

const fence = raw => "```json\n" + raw + "\n```";
const bareQuote = '{"text":"範例：read("label","value")。後續說明。","calls":[]}';
const answer = '範例：read("label","value")。後續說明。';
const quotedCode = String.raw`{"text":"Existing \"quote\" and \u4f60. Match ^\s* then \u12z.\n", "calls" : [ ] }`;
const argument = String.raw`^\s*"label"$`;
const validTool = JSON.stringify({ text: "先檢查這個模式。", calls: [{ name: "lookup", arguments: { pattern: argument } }] });
const brokenTool = String.raw`{"text":"Looking up","calls":[{"name":"lookup","arguments":{"pattern":"^\s* PRIVATE_FIXTURE"}}]}`;
const repeated = fence(validTool) + "\n" + fence(validTool);
const contextFailure = "\n⚠ agent executor error: generating and executing: serializing trajectory: no messages fit within the context token budget\n";
const zeroBudgetFailure = "\n⚠ agent executor error: generating and executing: serializing trajectory: maxMessageTokens must be positive, got 0\n";
const executorFailure = "\n⚠ agent executor error: unknown failure PRIVATE_FIXTURE\n";
const quotaFailure = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h15m28s.\n";
const locationFailure = "\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n";
const progress = "[P]\n先檢查相關檔案，再依結果繼續。\n\n";
const prefacedTool = progress + validTool;
// Observed on Windows: PowerShell paths and regular expressions with single backslashes.
const windowsPath = String.raw`C:\Users\me\.codex`;
const escapeTool = String.raw`{"text":"先檢查設定。","calls":[{"name":"lookup","arguments":{"pattern":"C:\Users\me\.codex"}}]}`;
const escapeFixed = JSON.stringify({ text: "先檢查設定。", calls: [{ name: "lookup", arguments: { pattern: windowsPath } }] });
const proseOnly = "我先檢查設定檔，再決定下一步。";
const proseFixed = JSON.stringify({ text: proseOnly, calls: [{ name: "lookup", arguments: { pattern: "settings" } }] });
// Observed: a long apply_patch argument closed with one brace too many ("}}}]}").
const extraBrace = validTool.slice(0, -2) + "}]}";

function rejectsAs(raw, kind) {
  assert.throws(() => parseAntigravityEnvelope(raw), error =>
    error instanceof Error && antigravityFailureKind(error, { stage: "parse_response" }) === kind);
}

test("valid Antigravity envelopes keep all escapes and tool arguments unchanged", () => {
  const validText = '文字 "hello"\\folder\n下一行\t🙂';
  for (const raw of [JSON.stringify({ text: validText, calls: [] }), fence(validTool)]) {
    const parsed = parseAntigravityEnvelope(raw);
    assert.equal(parsed.recovered, false);
    assert.equal(parsed.reply.text, envelopeText(raw));
    if (parsed.reply.calls.length) assert.equal(parsed.reply.calls[0].arguments.pattern, argument);
    else assert.equal(parsed.reply.text, validText);
  }
});

test("Antigravity repairs only invalid text escaping while preserving the streamed prefix", () => {
  for (const [raw, expected] of [
    [bareQuote, answer],
    [fence(bareQuote), answer],
    [quotedCode, 'Existing "quote" and 你. Match ^\\s* then \\u12z.\n'],
    ['{"text":"first\nsecond\tline","calls":[]}', "first\nsecond\tline"],
    [String.raw`{"text":"Write ("x") and (\"y\") after a slash \\.","calls":[]}`, 'Write ("x") and ("y") after a slash \\.'],
  ]) {
    const { reply, recovered } = parseAntigravityEnvelope(raw);
    assert.equal(recovered, true);
    assert.deepEqual(reply, { text: expected, calls: [] });
    assert.ok(reply.text.startsWith(envelopeText(raw)));
  }
});

test("Antigravity preserves plain progress before exactly one strict host envelope", () => {
  for (const reply of [JSON.parse(validTool), { calls: [], text: "檢查完成。" }, { calls: JSON.parse(validTool).calls, text: "" }]) {
    const parsed = parseAntigravityEnvelope(progress + JSON.stringify(reply));
    assert.equal(parsed.recovered, true);
    assert.deepEqual(parsed.reply.calls, reply.calls, "host arguments are not rewritten");
    assert.equal(parsed.reply.text, progress + reply.text);
    assert.equal(envelopeText(progress + JSON.stringify(reply)), "", "unvalidated preambles remain buffered");
  }
  for (const raw of [
    progress + brokenTool, progress + bareQuote, progress + validTool + validTool,
    progress + '{"text":"done","calls":[],"extra":true}',
    '```json\n' + progress + validTool + '\n```',
    '[null, ' + validTool, '"quoted prose" ' + validTool,
    '{"broken":' + progress + validTool, progress + validTool + ' trailing',
    '⚠ Model quota exhausted.\n' + validTool,
  ]) rejectsAs(raw, "invalid_response_json");
  rejectsAs(JSON.stringify({ calls: [], text: "done" }) + validTool, "extra_response_content");
});

test("Antigravity classifies CLI quota warnings even after plain progress, not JSON examples", () => {
  assert.equal(quotaFailure.length, 107, "matches the original failed-turn diagnostics");
  assert.equal(quotaFailure.replace("4h15m28s", "4h2m29s").length, 106, "matches the captured live ACP warning");
  for (const raw of [
    quotaFailure, progress + quotaFailure, quotaFailure.replace("⚠", "⚠️"),
    quotaFailure.replace("4h15m28s", "4h2m29s"),
    "\n⚠ agent executor error: generating and executing: RESOURCE_EXHAUSTED (code 429): PRIVATE_FIXTURE\n",
    "\n⚠ Quota limit reached for this model. Please retry later.\n",
    "\n⚠ You have exhausted your quota on this model. Try using another model.\n",
    "\n⚠ Rate limit exceeded. Please retry later.\n",
  ]) rejectsAs(raw, "rate_limited");
  for (const raw of [
    "\n⚠ agent executor error: UNAUTHENTICATED (code 401): PRIVATE_FIXTURE\n",
    "\n⚠ UNAUTHENTICATED (code 401): PRIVATE_FIXTURE\n",
  ]) rejectsAs(raw, "auth_required");
  rejectsAs(progress + contextFailure, "context_length_exceeded");
  const valid = JSON.stringify({ text: quotaFailure, calls: [] });
  assert.deepEqual(parseAntigravityEnvelope(valid), { reply: { text: quotaFailure, calls: [] }, recovered: false });
  for (const raw of [valid.slice(0, -1), quotaFailure + validTool, '{"text":"' + quotaFailure,
    "Quoted warning: " + quotaFailure, "\n⚠ A harmless warning about PRIVATE_FIXTURE\n"])
    rejectsAs(raw, "invalid_response_json");
});

test("Antigravity refuses to repair tool arguments, competing boundaries or extra envelopes", () => {
  rejectsAs(brokenTool, "invalid_tool_call_json");
  rejectsAs(escapeTool, "invalid_tool_call_json");
  rejectsAs(repeated, "extra_response_content");
  rejectsAs(validTool + bareQuote, "extra_response_content");
  rejectsAs('{"text":"done","calls":[]} trailing bytes', "extra_response_content");
  for (const raw of [
    bareQuote.replace("[]", '[{"name":"lookup","arguments":{}}]'),
    bareQuote.replace("[]", '[],"other":0'),
    bareQuote.slice(0, -1),
    '{"text":"Broken "quote""}' + bareQuote,
    bareQuote + '{"text":"another reply","calls":[]}',
    '{"text":"example: ","calls":[] then trailing text","calls":[]}',
    '{"text":"other: ","other":true and a fake ending","calls":[]}',
    '{"text":"missing ' + 'x'.repeat(1024 * 1024) + ' "quote"","calls":[]}',
  ]) rejectsAs(raw, "invalid_response_json");
});

test("Antigravity drops only stray trailing closers; strings, missing or reordered closers are never rewritten", () => {
  for (const [raw, expected] of [
    [extraBrace, JSON.parse(validTool)],
    [fence(extraBrace), JSON.parse(validTool)],
    [validTool + "}", JSON.parse(validTool)],
    ['{"text":"done","calls":[]}}\n', { text: "done", calls: [] }],
    [validTool.slice(0, -2) + "} ] }}", JSON.parse(validTool)],
  ]) {
    const parsed = parseAntigravityEnvelope(raw);
    assert.equal(parsed.recovered, true, raw);
    assert.deepEqual(parsed.reply, expected);
    assert.equal(parsed.reply.calls[0]?.arguments.pattern ?? null, expected.calls[0]?.arguments.pattern ?? null);
  }
  for (const raw of [
    validTool.slice(0, -1), validTool.slice(0, -4) + "}]]}", validTool.slice(0, -4) + "]}}}",
    '{"text":"done","calls":[]}' + '{"text":"again","calls":[]}}',
    '{"text":"done","calls":[],"extra":{}}}',
  ]) assert.throws(() => parseAntigravityEnvelope(raw), raw);
  rejectsAs(escapeTool.slice(0, -2) + "}]}", "invalid_tool_call_json");
});

test("format corrections name the defect without echoing the rejected reply", () => {
  const escape = formatCorrection("invalid_tool_call_json", null, escapeTool, {});
  assert.ok(escape.startsWith(formatRetryPrefix));
  assert.match(escape, /two backslashes[\s\S]*"C:\\\\Users\\\\me" for C:\\Users\\me/);
  assert.ok(!escape.includes(".codex"), "the rejected reply is not repeated");
  for (const raw of [validTool, escapeFixed, proseOnly, '{"text":"\\u00e9 \\\\server","calls":[]}']) {
    assert.doesNotMatch(formatCorrection("invalid_response_json", null, raw, {}), /backslash/, raw);
  }
  assert.match(formatCorrection("invalid_response_format", Error("Parallel calls disabled"), validTool, {}), /at most ONE call/);
  assert.match(formatCorrection("invalid_response_format", Error("Antigravity did not respect tool_choice"), validTool,
    { tool_choice: "required" }), /at least one call/);
  assert.match(formatCorrection("invalid_response_format", Error("Antigravity did not respect tool_choice"), validTool,
    { tool_choice: "none" }), /calls must be \[\]/);
  assert.match(formatCorrection("extra_response_content", null, repeated, {}), /more content after the JSON object/);
});

test("Antigravity CLI warnings distinguish provider failures from JSON", () => {
  assert.equal(contextFailure.length, 123, "matches the observed failed turn length");
  assert.equal(zeroBudgetFailure.length, 116, "matches the isolated real CLI capacity probe");
  for (const [raw, code] of [
    [contextFailure, "context_length_exceeded"], [zeroBudgetFailure, "context_length_exceeded"],
    [contextFailure.replace("⚠", "⚠️"), "context_length_exceeded"],
    [executorFailure, "cli_execution_error"],
    [locationFailure, "location_not_supported"],
  ]) {
    assert.equal(envelopeText(raw), "", "CLI errors are not answer text");
    assert.throws(() => parseAntigravityEnvelope(raw), error => {
      assert.equal(antigravityFailureKind(error, { stage: "parse_response" }), code);
      assert.doesNotMatch(error.message, /PRIVATE_FIXTURE|serializing trajectory/);
      return true;
    });
  }
  const valid = JSON.stringify({ text: contextFailure, calls: [] });
  assert.deepEqual(parseAntigravityEnvelope(valid), { reply: { text: contextFailure, calls: [] }, recovered: false });
  rejectsAs(valid.slice(0, -1), "invalid_response_json");
  rejectsAs(contextFailure + validTool, "invalid_response_json");
  rejectsAs("Quoted warning: " + contextFailure, "invalid_response_json");
  rejectsAs("\n⚠ FAILED_PRECONDITION (code 400): Unrelated failure.\n", "invalid_response_json");
  const quotedWarning = { text: locationFailure, calls: [] };
  assert.deepEqual(parseAntigravityEnvelope(JSON.stringify(quotedWarning)), { reply: quotedWarning, recovered: false });
});

// Run the *embedded* router and a fixture ACP process, including on Windows (no shebang or
// .cmd needed). `node acp` treats `acp` in the isolated CLI cwd as the fixture entry point.
test("Antigravity ACP recovery and error codes reach Codex Responses events, logs and usage", { timeout: 45000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agy-envelope-test-"));
  const env = Object.fromEntries(["TEMP", "TMP", "TMPDIR"].map(name => [name, process.env[name]]));
  Object.keys(env).forEach(name => { process.env[name] = root; });
  let server, agy;
  t.after(async () => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    agy?.closeAntigravitySessions();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    // Windows can keep the killed fixture's working directory locked until process exit.
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const workspace = join(root, "codex-model-router-agy");
  await mkdir(workspace);
  const replies = { recover: bareQuote, bad_calls: brokenTool, repeated, valid: validTool, bad_json: '{"text":"PRIVATE_FIXTURE',
    context: contextFailure, zero_budget: zeroBudgetFailure, executor: executorFailure,
    prefaced: prefacedTool, prefaced_bad: progress + brokenTool,
    prefaced_foreign: progress + JSON.stringify({ text: "checking", calls: [{ name: "unavailable", arguments: {} }] }),
    calls_first_repeated: JSON.stringify({ calls: [], text: "done" }) + validTool,
    quota: quotaFailure, quota_progress: progress + quotaFailure,
    quota_executor: "\n⚠ agent executor error: RESOURCE_EXHAUSTED (code 429): PRIVATE_FIXTURE\n",
    location: locationFailure,
    final: "Ready.", final_fixed: JSON.stringify({ text: "Ready.", calls: [] }),
    missing: "Ready.", missing_fixed: JSON.stringify({ text: "Ready.", calls: [] }),
    escape: escapeTool, escape_fixed: escapeFixed, prose: proseOnly, prose_fixed: proseFixed, extra_brace: extraBrace };
  await writeFile(join(workspace, "acp"), `
const replies = ${JSON.stringify(replies)};
const retryPrefix = ${JSON.stringify(formatRetryPrefix)};
const zeroBudget = ${JSON.stringify(zeroBudgetFailure)};
let system = "";
let last = null;
const send = event => process.stdout.write(JSON.stringify({jsonrpc: "2.0", ...event}) + "\\n");
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  const result = value => send({id, result: value});
  if (method === "initialize") return result({agentInfo: {version: "1.5.20"},
    agentCapabilities: {_meta: {antigravity: {systemPrompt: {append: true}}}}});
  if (method === "session/new") {
    system = params._meta.antigravity.systemPrompt.append;
    return result({sessionId: "fixture"});
  }
  if (method === "session/set_model") return result({});
  if (method !== "session/prompt") return;
  const input = params.prompt[0].text;
  const update = value => send({method: "session/update", params: {sessionId: "fixture", update: value}});
  const chunk = text => update({sessionUpdate: "agent_message_chunk", content: {type: "text", text}});
  if (input.includes("FIXTURE_LONG_REPLAY") || system.includes("LONG_CONTEXT_BEGIN")) {
    if (system.includes("LONG_CONTEXT_MIDDLE") || input.includes("FIXTURE_REPEAT_BUDGET")) {
      chunk(zeroBudget);
      return result({stopReason: "end_turn"});
    }
    const valid = system.includes("LONG_CONTEXT_BEGIN") && system.includes("LONG_CONTEXT_END") &&
      system.includes("Middle of earlier tool output omitted") && system.includes("Preserve this earlier user request") &&
      system.includes("preserve-old-argument") && !system.includes("\\uFFFD") &&
      (input.includes("CURRENT_TOOL_RESULT") || input.includes("CONTEXT CHECKPOINT COMPACTION"));
    chunk(JSON.stringify({text: valid ? "Recovered fixture" : "Incomplete fixture", calls: []}));
    return result({stopReason: "end_turn", usage: {outputTokens: 5}});
  }
  if (input.includes("FIXTURE_LOCAL")) return update({sessionUpdate: "tool_call"});
  const timing = /FIXTURE_TIMING_(active|deadline|stall)/.exec(input)?.[1];
  if (timing) {
    const timer = setInterval(() => {
      const step = ++ticks;
      if (step <= 5 || timing === "deadline") {
        update({sessionUpdate: "agent_thought_chunk", content: {type: "text", text: "checking fixture"}});
      } else {
        chunk(step === 6 ? '{"text":"Long reply' : step < 10 ? "." : '","calls":[]}');
      }
      if (timing === "stall" || (timing === "active" && step === 10)) {
        clearInterval(timer);
        if (timing === "active") result({stopReason: "end_turn"});
      }
    }, 100);
    let ticks = 0;
    return;
  }
  if (input.includes("FIXTURE_TIMEOUT")) return;
  if (input.includes("FIXTURE_RATE")) return send({id, error: {code: -32603, message: "HTTP 429 PRIVATE_FIXTURE"}});
  // A format correction answers the previous fixture: with its "_fixed" reply when one exists (the
  // escape fix only after the backslash hint), otherwise by repeating the same rejected reply.
  const fixing = input.startsWith(retryPrefix);
  const key = fixing ? last : /FIXTURE_REPLY_([a-z_]+)/.exec(input)?.[1];
  last = key;
  const fixed = fixing && replies[key + "_fixed"] && (key !== "escape" || input.includes("two backslashes"));
  const raw = fixed ? replies[key + "_fixed"] : replies[key];
  if (typeof raw !== "string") return send({id, error: {code: -32603, message: "unknown fixture input"}});
  update({sessionUpdate: "agent_thought_chunk", content: {type: "text", text: "checking fixture"}});
  chunk(raw.slice(0, 15));
  let usage = {outputTokens: 5};
  if (key === "escape") usage = {inputTokens: 12, outputTokens: 5, ...(fixing ? {} : {cachedReadTokens: 9})};
  if (key === "final" || key === "missing") {
    usage = fixing ? {inputTokens: 1000, cachedReadTokens: 350000, outputTokens: 400, thoughtTokens: 20}
      : {inputTokens: 10000, cachedReadTokens: 340000, outputTokens: 500, thoughtTokens: 50};
    if (fixing && key === "missing") usage = undefined;
  }
  setTimeout(() => { chunk(raw.slice(15)); result({stopReason: "end_turn", usage}); }, 10);
});
`);
  const slug = "custom/agy-fixture";
  const neonSlug = "custom/agy-neon-fixture";
  const { dir, router } = await loadRouterInDir({ antigravityCli: { binary: process.execPath }, upstreamWebSocket: false,
    routes: [[slug, "fixture"], [neonSlug, "gemini-4-neon-xhigh"]].map(([pickerSlug, model]) => ({
      pickerSlug, upstreamModel: model, providerId: "antigravity-cli", providerHost: "Antigravity CLI",
      translate: "chat", transport: "antigravity-cli", efforts: [], defaultCliModel: model,
    })) });
  agy = await import(pathToFileURL(join(dir, "antigravity-cli.mjs")).href);
  const { installer } = await loadPayloads();
  const stderr = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (data, ...args) => {
    if (String(data).startsWith("model-router-")) { stderr.push(String(data)); return true; }
    return write(data, ...args);
  });
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(String(url), "https://chatgpt.example/backend-api/codex/models", "no real upstream calls");
    return new Response("missing client_version", { status: 400 });
  });
  const timer = globalThis.setTimeout;
  let turnTiming;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (turnTiming && ms === 600_000) ms = turnTiming.idle;
    if (turnTiming && ms === 1_800_000) ms = turnTiming.deadline;
    return timer(fn, ms, ...args);
  });
  server = router.routerServer;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/responses`;
  const lastRecord = async () => JSON.parse((await readFile(join(dir, "usage.jsonl"), "utf8")).trim().split("\n").at(-1));
  const tools = [{ type: "function", name: "lookup", parameters: { type: "object", properties: { pattern: { type: "string" } } } }];
  let counter = 0;
  async function ask(fixture, extra = {}) {
    const response = await localFetch(endpoint, {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", authorization: "Bearer fixture", "chatgpt-account-id": "fixture-account",
        "session-id": `agy-fixture-${++counter}` },
      body: JSON.stringify({ model: slug, input: fixture, tools, stream: true, ...extra }),
    });
    assert.equal(response.status, 200);
    return (await response.text()).split(/\r?\n/).filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  }

  const recovered = await ask("FIXTURE_REPLY_recover");
  const terminal = recovered.at(-1);
  assert.equal(terminal.type, "response.completed");
  assert.ok(recovered.some(event => event.type === "response.reasoning_summary_text.delta"));
  const deltas = recovered.filter(event => event.type === "response.output_text.delta").map(event => event.delta);
  assert.ok(deltas.length >= 2, "the prefix streams and the repaired suffix does not repeat it");
  assert.equal(deltas.join(""), answer);
  assert.doesNotMatch(JSON.stringify(terminal), /function_call/);
  assert.match(stderr.join(""), /model-router-antigravity:envelope-recovered .*"emittedChars":[1-9]/);
  const valid = (await ask("FIXTURE_REPLY_valid")).at(-1);
  assert.equal(valid.type, "response.completed");
  assert.equal(valid.response.output.find(item => item.type === "message").phase, "commentary");
  assert.deepEqual(JSON.parse(valid.response.output.find(item => item.type === "function_call").arguments), { pattern: argument });
  const prefaced = await ask("FIXTURE_REPLY_prefaced");
  assert.equal(prefaced.at(-1).type, "response.completed");
  assert.equal(prefaced.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""),
    progress + JSON.parse(validTool).text);
  assert.deepEqual(JSON.parse(prefaced.at(-1).response.output.find(item => item.type === "function_call").arguments), { pattern: argument });
  assert.equal(prefaced.at(-1).response.output.filter(item => item.type === "function_call").length, 1);
  const functionCalls = events => events.at(-1).response.output.filter(item => item.type === "function_call");
  const textOf = events => events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("");

  // Windows backslashes: rejected once, resent in the same session after the hint; text is not repeated.
  const escaped = await ask("FIXTURE_REPLY_escape");
  assert.equal(escaped.at(-1).type, "response.completed");
  assert.equal(textOf(escaped), "先檢查設定。");
  assert.equal(functionCalls(escaped).length, 1);
  assert.deepEqual(JSON.parse(functionCalls(escaped)[0].arguments), { pattern: windowsPath });
  assert.deepEqual(escaped.at(-1).response.usage, {
    input_tokens: 12, input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 17,
  });
  const correction = await lastRecord();
  assert.equal(correction.cached, null);
  assert.equal(correction.input, 33);
  assert.equal(correction.output, 10, "both attempts are counted locally");
  assert.deepEqual(correction.acp.attempts.map(a => a.cached), [9, null]);
  assert.deepEqual(correction.acp.events.map(e => e.type), ["new", "format-retry"]);
  assert.deepEqual(correction.acp.attempts.map(a => a.rpcId), [4, 5]);
  assert.equal(correction.acp.attempts[0].pid, correction.acp.attempts[1].pid);
  // A progress sentence without the envelope gets its calls on the resend.
  const prose = await ask("FIXTURE_REPLY_prose");
  assert.equal(prose.at(-1).type, "response.completed");
  assert.equal(textOf(prose), proseOnly);
  assert.deepEqual(JSON.parse(functionCalls(prose)[0].arguments), { pattern: "settings" });
  // A stray closing brace is dropped locally without another model turn.
  const braced = await ask("FIXTURE_REPLY_extra_brace");
  assert.equal(braced.at(-1).type, "response.completed");
  assert.deepEqual(JSON.parse(functionCalls(braced)[0].arguments), { pattern: argument });
  assert.equal(braced.at(-1).response.usage.output_tokens, 5);
  const corrected = stderr.join("");
  assert.equal(corrected.match(/model-router-antigravity:format-retry /g)?.length, 2);
  assert.equal(corrected.match(/model-router-antigravity:format-corrected /g)?.length, 2);
  assert.match(corrected, /format-retry \{"kind":"invalid_tool_call_json"/);
  assert.match(corrected, /format-retry \{"kind":"invalid_response_json","responseShape":"plain_text"/);

  const rejected = [
    ["FIXTURE_REPLY_bad_calls", "invalid_tool_call_json"], ["FIXTURE_REPLY_repeated", "extra_response_content"],
    ["FIXTURE_REPLY_bad_json", "invalid_response_json"], ["FIXTURE_LOCAL", "local_tool_attempt"],
    ["FIXTURE_RATE", "rate_limit_exceeded"], ["FIXTURE_REPLY_recover", "invalid_response_format", { tool_choice: "required" }],
    ["FIXTURE_REPLY_context", "context_length_exceeded"], ["FIXTURE_REPLY_zero_budget", "context_length_exceeded"],
    ["FIXTURE_REPLY_executor", "cli_execution_error"],
    ["FIXTURE_REPLY_quota", "rate_limit_exceeded"], ["FIXTURE_REPLY_quota_progress", "rate_limit_exceeded"],
    ["FIXTURE_REPLY_quota_executor", "rate_limit_exceeded"],
    ["FIXTURE_REPLY_location", "invalid_prompt"],
    ["FIXTURE_REPLY_prefaced_bad", "invalid_response_json"], ["FIXTURE_REPLY_prefaced_foreign", "invalid_response_format"],
    ["FIXTURE_REPLY_prefaced", "invalid_response_format", { tool_choice: "none" }],
    ["FIXTURE_REPLY_calls_first_repeated", "extra_response_content"],
    ["FIXTURE_TIMEOUT", "turn_timeout"],
  ];
  for (const [input, code, extra] of rejected) {
    turnTiming = code === "turn_timeout" ? { idle: 150, deadline: 2000 } : undefined;
    const events = await ask(input, extra);
    assert.equal(events.at(-1).type, "response.failed");
    assert.equal(events.at(-1).response.error.code, code);
    assert.doesNotMatch(JSON.stringify(events.at(-1)), /PRIVATE_FIXTURE/);
    assert.ok(events.every(event => !event.type.includes("function_call") && event.item?.type !== "function_call"));
  }
  turnTiming = undefined;
  const diagnostic = stderr.join("");
  assert.doesNotMatch(diagnostic, /PRIVATE_FIXTURE|範例：|checking fixture|先檢查相關檔案|先檢查設定|\.codex/);
  assert.match(diagnostic, /"kind":"rate_limited"[^\n]*"responseShape":"warning_line"/);
  // Each correctable rejection is resent exactly once before it fails; CLI errors are not resent.
  const correctable = new Set(["invalid_tool_call_json", "extra_response_content", "invalid_response_json", "invalid_response_format"]);
  assert.equal(diagnostic.match(/format-retry /g).length, 2 + rejected.filter(([, code]) => correctable.has(code)).length);
  assert.match(diagnostic, /turn-failed [^\n]*"kind":"invalid_tool_call_json"[^\n]*"formatRetries":1/);
  assert.match(diagnostic, /turn-failed [^\n]*"kind":"rate_limited"[^\n]*"formatRetries":0/);
  assert.match(diagnostic, /turn-failed [^\n]*"kind":"location_not_supported"[^\n]*"formatRetries":0/);
  const expected = rejected.map(([, code]) => code);
  const recentErrors = installer.parseRouterLog(diagnostic).filter(row => row.kind === "error");
  assert.deepEqual(recentErrors.map(row => row.code).sort(), expected.toSorted());

  await t.test("Neon format retry reports the final context to Codex and both attempts to usage.jsonl", async () => {
    const events = await ask("FIXTURE_REPLY_final", { model: neonSlug });
    assert.equal(events.at(-1).type, "response.completed");
    assert.equal(textOf(events), "Ready.");
    assert.deepEqual(events.at(-1).response.usage, {
      input_tokens: 351000, input_tokens_details: { cached_tokens: 350000 },
      output_tokens: 400, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 351400,
    });
    const row = await lastRecord();
    assert.deepEqual([row.input, row.cached, row.output, row.reasoning], [701000, 690000, 900, 70]);
    assert.deepEqual(row.acp.attempts.map(a => [a.input, a.output, a.reasoning]), [[350000, 500, 50], [351000, 400, 20]]);

    const missing = await ask("FIXTURE_REPLY_missing", { model: neonSlug });
    assert.equal(missing.at(-1).type, "response.completed");
    assert.equal(missing.at(-1).response.usage, null, "never substitute a rejected attempt for missing final usage");
    const partial = await lastRecord();
    assert.deepEqual([partial.input, partial.cached, partial.output, partial.reasoning, partial.hasUsage],
      [350000, null, 500, 50, true]);
  });

  const usage = (await readFile(join(dir, "usage.jsonl"), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(usage.filter(row => row.status === "failed").map(row => row.error), expected);

  await t.test("real Codex stops after an Antigravity context or location rejection", { skip: !codexBin }, async () => {
    const home = join(root, "codex-home");
    await mkdir(home);
    const env = { ...process.env, CODEX_HOME: home };
    delete env.OPENAI_API_KEY;
    delete env.CODEX_MODEL_ROUTER_IMPORT_ONLY;
    const bundled = JSON.parse(execFileSync(codexBin, ["debug", "models", "--bundled"], { cwd: home, env, encoding: "utf8" }));
    const model = installer.customCatalogEntry(bundled.models, { pickerSlug: slug, upstreamModel: "fixture", efforts: [],
      transport: "antigravity-cli", translate: "chat", contextWindow: 1000000 }, 0);
    await writeFile(join(home, "models.json"), JSON.stringify({ models: [model] }));
    await writeFile(join(home, "config.toml"), `model = "${slug}"
model_catalog_json = ${JSON.stringify(join(home, "models.json"))}
openai_base_url = "http://127.0.0.1:${server.address().port}/v1"
[features]
apps = false
plugins = false
`);
    const jwt = "e30." + Buffer.from(JSON.stringify({ sub: "fixture", email: "fixture@example.com",
      "https://api.openai.com/auth": { chatgpt_account_id: "fixture", chatgpt_plan_type: "plus", chatgpt_user_id: "fixture" } })).toString("base64url") + ".fake";
    await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", last_refresh: new Date().toISOString(),
      tokens: { access_token: jwt, id_token: jwt, refresh_token: "fake", account_id: "fixture" } }));
    for (const fixture of ["FIXTURE_REPLY_context", "FIXTURE_REPLY_location"]) {
      const child = spawn(codexBin, ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", fixture],
        { cwd: home, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], signal: AbortSignal.timeout(25000) });
      let output = "", spawnError = null;
      child.on("error", error => { spawnError = error; });
      child.stdout.setEncoding("utf8").on("data", data => { output += data; });
      const exit = await new Promise(resolve => child.once("close", resolve));
      assert.equal(spawnError, null);
      assert.equal(exit, 1);
      const events = output.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      assert.ok(events.some(event => event.type === "turn.failed"));
      assert.doesNotMatch(output, /Reconnecting|invalid JSON reply|stream disconnected/);
      if (fixture === "FIXTURE_REPLY_location") assert.match(output, /If you are using a VPN or proxy, turn it off and try again/);
    }
    const current = (await readFile(join(dir, "usage.jsonl"), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    const additional = current.slice(usage.length);
    assert.deepEqual(additional.map(row => row.error), ["context_length_exceeded", "invalid_prompt"],
      "each request reaches the router exactly once");
  });

  await t.test("ACP text and reasoning extend the idle timeout within the turn deadline", async () => {
    try {
      turnTiming = { idle: 400, deadline: 2000 };
      const active = await ask("FIXTURE_TIMING_active");
      assert.equal(active.at(-1).type, "response.completed");
      assert.ok(active.some(event => event.type === "response.reasoning_summary_text.delta"));
      const stalled = await ask("FIXTURE_TIMING_stall");
      assert.ok(stalled.some(event => event.type === "response.reasoning_summary_text.delta"));
      assert.equal(stalled.at(-1).response.error.code, "turn_timeout");
      assert.match(stalled.at(-1).response.error.message, /no reasoning or response text for 10 minutes/);
      turnTiming = { idle: 400, deadline: 800 };
      const deadline = await ask("FIXTURE_TIMING_deadline");
      assert.ok(deadline.some(event => event.type === "response.reasoning_summary_text.delta"));
      assert.equal(deadline.at(-1).response.error.code, "turn_timeout");
      assert.match(deadline.at(-1).response.error.message, /30-minute turn limit/);
      assert.match(stderr.join(""), /"kind":"turn_timeout"[^\n]*"timeout":"deadline"/);
    } finally {
      turnTiming = undefined;
    }
  });

  const message = (role, text) => ({ type: "message", role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
  const call = (id, pattern) => ({ type: "function_call", name: "lookup", call_id: id,
    arguments: JSON.stringify({ pattern }) });
  const output = (id, text) => ({ type: "function_call_output", call_id: id, output: text });

  await t.test("a cold ACP replay shortens only completed tool output after a budget rejection", async () => {
    const original = [
      message("user", "Preserve this earlier user request"),
      call("call_old", "preserve-old-argument"),
      output("call_old", "LONG_CONTEXT_BEGIN😀" + "😀".repeat(2400) + "LONG_CONTEXT_MIDDLE" + "測".repeat(4000) + "LONG_CONTEXT_END"),
      call("call_open", "continue this call"),
    ];
    const resumed = [...original, output("call_open", "FIXTURE_LONG_REPLAY CURRENT_TOOL_RESULT")];
    const from = stderr.length;
    const events = await ask(resumed);
    assert.equal(events.at(-1).type, "response.completed");
    assert.equal(textOf(events), "Recovered fixture");
    assert.equal(functionCalls(events).length, 0);
    assert.match(stderr.slice(from).join(""), /context-retry \{"shortenedToolOutputs":1,"omittedBytes":\d+/);

    const checkpoint = (await ask([...original.slice(0, -1), message("assistant", "Tool work completed"), { type: "compaction_trigger" }])).at(-1);
    assert.equal(checkpoint.type, "response.completed");
    const { bridge } = await loadPayloads();
    assert.deepEqual(checkpoint.response.output.map(item => item.type), ["compaction"]);
    assert.equal(bridge.decodeCompaction(checkpoint.response.output[0].encrypted_content), "Recovered fixture");
    const { acp } = await lastRecord();
    assert.deepEqual(acp.events.map(e => e.type), ["compaction-trigger", "new", "context-retry", "rebuild",
      "new", "history-shortened", "compaction-completed"]);
    assert.equal(acp.attempts.length, 2);
    assert.notEqual(acp.attempts[0].pid, acp.attempts[1].pid);
    assert.equal(acp.attempts[1].pid, acp.pid);
    assert.doesNotMatch(JSON.stringify(acp), /LONG_CONTEXT|Recovered fixture|CURRENT_TOOL_RESULT/);

    const retryFrom = stderr.length;
    const rejected = (await ask([...original, output("call_open", "FIXTURE_LONG_REPLAY FIXTURE_REPEAT_BUDGET CURRENT_TOOL_RESULT")])).at(-1);
    assert.equal(rejected.response.error.code, "context_length_exceeded");
    assert.equal(stderr.slice(retryFrom).join("").match(/model-router-antigravity:context-retry /g)?.length, 1);
    assert.match(resumed[2].output, /LONG_CONTEXT_MIDDLE/, "original tool history is intact");
  });

  await t.test("agy 1.5.20 replays long Neon history within the pinned prompt budget on its first attempt", async () => {
    const original = [
      message("user", "Preserve this earlier user request"),
      call("call_old", "preserve-old-argument"),
      output("call_old", "LONG_CONTEXT_BEGIN😀" + "測".repeat(240000) + "LONG_CONTEXT_MIDDLE" +
        "測".repeat(240000) + "😀LONG_CONTEXT_END"),
      call("call_open", "continue this call"),
      output("call_open", "FIXTURE_LONG_REPLAY CURRENT_TOOL_RESULT"),
    ];
    const from = stderr.length;
    const events = await ask(original, { model: neonSlug });
    assert.equal(events.at(-1).type, "response.completed");
    assert.equal(textOf(events), "Recovered fixture");
    const log = stderr.slice(from).join("");
    const starts = [...log.matchAll(/model-router-antigravity:new (\{[^\n]+\})/g)];
    assert.equal(starts.length, 1);
    assert.doesNotMatch(log, /context-retry/);
    const { systemBytes, shortenedToolOutputs, omittedBytes } = JSON.parse(starts[0][1]);
    assert.equal(shortenedToolOutputs, 1);
    assert.ok(systemBytes <= 1344000);
    assert.ok(omittedBytes > 96000 && omittedBytes < 120000, "the cut leaves as much history as the budget allows");
  });

  await t.test("WebSocket reconnect reuses ACP only for the same account, task and history", async () => {
    agy.closeAntigravitySessions();
    const auth = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture-account", "thread-id": "reconnect-task" };
    const ws = async (connectionNamespace, input, { headers = auth, prior } = {}) => {
      const chunks = [];
      const socket = { destroyed: false, writable: true, write: (chunk) => { chunks.push(Buffer.from(chunk)); return true; } };
      await router.handleWebSocketResponseInner({ headers }, socket, new URL(endpoint),
        { type: "response.create", model: slug, input, tools, client_metadata: { session_id: "shared-metadata" },
          ...(prior ? { previous_response_id: prior } : {}) }, new AbortController(),
        { connectionNamespace, upstreamRetryAt: Infinity });
      return router.parseWebSocketFrames(Buffer.concat(chunks)).frames
        .filter(frame => frame.opcode === 1).map(frame => JSON.parse(frame.payload));
    };
    const start = [message("user", "FIXTURE_REPLY_recover")];
    const first = (await ws("first", start)).at(-1).response;
    const tail = message("user", "FIXTURE_REPLY_recover");
    const replay = [...start, ...first.output, tail];
    await assert.rejects(ws("second", [tail], { prior: first.id }), { code: "router_history_unavailable" });
    const resumedFrom = stderr.length;
    const second = (await ws("second", replay)).at(-1);
    assert.equal(second.type, "response.completed");
    assert.match(stderr.slice(resumedFrom).join(""), /antigravity:continue \{"messages":1,"reconnected":true/);

    for (const [other, headers] of [
      ["different task", { ...auth, "thread-id": "other-task" }],
      ["different account", { ...auth, "chatgpt-account-id": "other-account" }],
      ["changed assistant", auth],
    ]) {
      const before = stderr.length;
      const input = other === "changed assistant" ? [...start, message("assistant", "edited"), tail] : replay;
      const result = (await ws(other, input, { headers })).at(-1);
      assert.equal(result.type, "response.completed", other);
      assert.match(stderr.slice(before).join(""), /antigravity:new /, other);
    }
  });
});
