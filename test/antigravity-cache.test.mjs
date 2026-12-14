// Run the packaged Router against a local JSON-RPC peer. Only usage.jsonl is used to
// reconstruct the sequence, never the fixture's stdin or the router stderr log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadRouterInDir } from "./helpers/payloads.mjs";

const peer = String.raw`
const send = body => console.log(JSON.stringify({jsonrpc:"2.0", ...body}));
let selected, turn = 0;
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id,method,params} = JSON.parse(line);
  const result = value => send({id,result:value});
  if (method === "initialize") return result({agentInfo:{version:"1.5.22"}, agentCapabilities:{
    sessionCapabilities:{resume:{}}, _meta:{antigravity:{systemPrompt:{append:true}}}}});
  if (method === "session/new") return result({sessionId:"RAW_SESSION_" + process.pid});
  if (method === "session/resume") return result({sessionId:params.sessionId});
  if (method === "session/set_model") { selected=params.modelId; return result({}); }
  if (method !== "session/prompt") return;
  const update = value => send({method:"session/update",params:{sessionId:params.sessionId, update:value}});
  const i = turn++;
  const input = params.prompt[0].text;
  if (input.includes("PRIVATE_FAIL")) return send({id,error:{code:-32603,message:"PRIVATE_FAILURE",data:{requestId:"err-123"}}});
  if (input.includes("PRIVATE_COMPACT")) update({sessionUpdate:"context_compaction",summary:"PRIVATE_SUMMARY"});
  const meta = {requestId: i===3 ? "Bearer PRIVATE_TOKEN" : "req-"+id, credentials:"PRIVATE_KEY"};
  if (i===1) update({sessionUpdate:"usage_update",_meta:{request_id:"update-"+id}});
  update({sessionUpdate:"agent_message_chunk", content:{type:"text",text:JSON.stringify({text:"PRIVATE_ANSWER",calls:[]})}});
  const usage = {inputTokens:[2655,192043,18200,700,42][i],outputTokens:8,
    cachedReadTokens:[187838,0,190494,undefined,null][i]};
  if (selected !== "gemini-4-neon-xhigh") throw Error("wrong model");
  return result({stopReason:"end_turn",usage, _meta:{antigravity:i===1 ? {} : meta}});
});
`;

test("Neon cache hit → reported zero → hit, missing counters and lifecycle in usage.jsonl", async t => {
  const home = await mkdtemp(join(tmpdir(), "acp-cache-"));
  for (const key of ["TMPDIR", "TEMP", "TMP"]) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = home;
  }
  const cwd = join(home, "codex-model-router-agy");
  await mkdir(cwd);
  await writeFile(join(cwd, "acp"), peer);
  const slug = "custom/neon";
  const { dir, router } = await loadRouterInDir({ antigravityCli: { binary: process.execPath },
    routes: [{ pickerSlug: slug, upstreamModel: "gemini-4-neon", defaultCliModel: "gemini-4-neon",
      effortModels: { xhigh: "gemini-4-neon-xhigh" }, efforts: ["xhigh"], translate: "chat", transport: "antigravity-cli" }] });
  const agy = await import(pathToFileURL(join(dir, "antigravity-cli.mjs")).href);
  const server = router.routerServer;
  t.after(async () => {
    agy.closeAntigravitySessions();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const headers = { authorization: "Bearer PRIVATE_AUTH", "chatgpt-account-id": "PRIVATE_ACCOUNT",
    "thread-id": "PRIVATE_THREAD", "content-type": "application/json" };
  router.markAuthValidated(headers);
  let previous;
  const ask = async (input, fresh = false) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/v1/responses", {
      method: "POST", headers, signal: AbortSignal.timeout(7000),
      body: JSON.stringify({ model: slug, stream: true, reasoning: { effort: "xhigh" },
        ...(!fresh && previous ? { previous_response_id: previous } : {}), input }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.doesNotMatch(body, /sessionHash|upstreamRequestId|agyVersion|RAW_SESSION/);
    const last = body.split("\n").filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6))).at(-1);
    assert.equal(last.type, input === "PRIVATE_FAIL" ? "response.failed" : "response.completed");
    previous = last.response.id;
  };
  const read = async () => {
    const log = await readFile(join(dir, "usage.jsonl"), "utf8");
    assert.doesNotMatch(log, /PRIVATE_|RAW_SESSION_|Bearer|credentials|systemPrompt/);
    return log.trim().split("\n").map(JSON.parse);
  };

  for (const n of [1, 2, 3]) await ask("PRIVATE_PROMPT_" + n);
  const rows = await read();
  assert.deepEqual(rows.map(r => r.input), [190493, 192043, 208694]);
  assert.deepEqual(rows.map(r => r.cached), [187838, 0, 190494]);
  assert.equal(new Set(rows.map(r => r.requestId)).size, 3);
  assert.equal(new Set(rows.map(r => r.acp.pid)).size, 1);
  assert.equal(new Set(rows.map(r => r.acp.sessionHash)).size, 1);
  assert.equal(new Set(rows.map(r => r.thread)).size, 1);
  assert.deepEqual(rows.map(r => r.acp.events.map(e => e.type)), [["new"], ["continue"], ["continue"]]);
  assert.deepEqual(rows.map(r => r.acp.rpcId), [4, 5, 6]);
  assert.deepEqual(rows.map(r => r.acp.upstreamRequestId), ["req-4", "update-5", "req-6"]);
  for (const { acp, requestId, upstreamModel, at } of rows) {
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    assert.match(acp.sessionHash, /^[a-f0-9]{24}$/);
    assert.ok(Number.isInteger(acp.pid) && acp.pid > 0);
    assert.equal(acp.agyVersion, "1.5.22");
    assert.equal(upstreamModel, "gemini-4-neon-xhigh");
    assert.ok(Date.parse(acp.sentAt) <= Date.parse(acp.completedAt) && Date.parse(acp.completedAt) <= Date.parse(at));
  }
  await ask("PRIVATE_PROMPT_4");
  await ask("PRIVATE_COMPACT");
  const missing = (await read()).slice(3);
  assert.deepEqual(missing.map(row => row.cached), [null, null]);
  assert.equal(missing[0].acp.upstreamRequestId, null);
  assert.ok(missing[1].acp.events.some(e => e.type === "acp-compaction"));

  agy.suspendAntigravitySessions();
  await ask("PRIVATE_PROMPT_6");
  await ask("PRIVATE_OTHER_HISTORY", true);
  await ask("PRIVATE_FAIL");
  const [resume, rebuild, failure] = (await read()).slice(5);
  assert.equal(resume.acp.sessionHash, rows[0].acp.sessionHash);
  assert.notEqual(resume.acp.pid, rows[0].acp.pid);
  assert.ok(resume.acp.events.some(e => e.type === "resume"));
  assert.notEqual(rebuild.acp.sessionHash, resume.acp.sessionHash);
  assert.deepEqual(rebuild.acp.events.map(e => e.type), ["rebuild", "new"]);
  assert.equal(rebuild.acp.events[0].previousSessionHash, resume.acp.sessionHash);
  assert.equal(failure.status, "failed");
  assert.equal(failure.acp.upstreamRequestId, "err-123");
  assert.equal(failure.cached, null);
});
