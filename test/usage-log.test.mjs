// 模型使用記錄：路由器每一輪寫一筆到 usage.jsonl，管理頁彙整各模型的 token、快取命中率與耗時。
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFileSync, existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { loadPayloads, loadRouterInDir } from "./helpers/payloads.mjs";

const { installer } = await loadPayloads();

test("summarizeUsage 依模型彙整並計算快取命中率", () => {
  const summary = installer.summarizeUsage([
    { model: "custom/a", route: "custom", provider: "owo", status: "completed", input: 1000, cached: 800, cacheWrite: 0, output: 100, reasoning: 10, durationMs: 2000 },
    { model: "custom/a", route: "custom", provider: "owo", status: "failed", input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, durationMs: 500 },
    { model: "gpt-6-luna", route: "official", status: "completed", input: 200, cached: 0, cacheWrite: 0, output: 20, reasoning: 0, durationMs: 300, background: "title" },
  ]);
  assert.equal(summary.total.requests, 3);
  assert.equal(summary.total.failed, 1);
  assert.equal(summary.total.input, 1200);
  assert.equal(summary.total.cacheHitRate, 800 / 1200);
  const a = summary.models.find((item) => item.model === "custom/a");
  assert.equal(a.requests, 2);
  assert.equal(a.cacheHitRate, 0.8);
  assert.equal(a.avgDurationMs, 1250);
  assert.equal(summary.models.find((item) => item.model === "gpt-6-luna").background, 1);
  assert.equal(installer.summarizeUsage([]).total.cacheHitRate, null);
});

test("所有模型未回報快取讀取時按零命中統計，保留原始紀錄", () => {
  const missing = { at: "2026-12-11T00:00:01Z", model: "neon", input: 500, cached: null };
  const known = { ...missing, input: 100, cached: 80 };
  const zero = { ...missing, input: 100, cached: 0 };
  assert.equal(installer.summarizeUsage([missing]).total.cacheHitRate, 0);
  assert.equal(installer.summarizeUsage([missing, zero]).total.cacheHitRate, 0);
  const rows = [known, missing, zero];
  const { total, models } = installer.summarizeUsage(rows);
  assert.equal(total.input, 700);
  assert.equal(total.cacheHitRate, 80 / 700);
  assert.equal(models[0].cacheHitRate, 80 / 700);
  const [bucket] = installer.usageSeries(rows, Date.parse(missing.at), Date.parse(missing.at) + 1000, 1);
  assert.equal(bucket.input, 700);
  assert.equal(bucket.cached, 80);
  assert.equal(missing.cached, null);
  const sharkora = { ...missing, provider: "sharkora", model: "custom/sharkora-gemini-4-neon", hasUsage: true };
  const mixed = installer.summarizeUsage([known, sharkora, { ...missing, input: 0, hasUsage: false }]);
  assert.equal(mixed.total.cacheHitRate, 80 / 600);
  assert.equal(mixed.models.find(item => item.provider === "sharkora").cacheHitRate, 0);
});

test("各模型的首次輸出與總耗時取平均，TPS 取中位數，各自採計有數值的請求", () => {
  const { models, total } = installer.summarizeUsage([
    { model: "custom/a", durationMs: 3000, firstOutputMs: 1000, firstTextMs: 1500, generationMs: 1800, outputTps: 10 },
    { model: "custom/a", durationMs: 10000, firstOutputMs: null, firstTextMs: 3000, generationMs: 6500, outputTps: 50 },
    { model: "custom/a", durationMs: 0, firstOutputMs: 0, status: "failed", outputTps: null },
    { model: "custom/a", firstOutputMs: -1, outputTps: -1 },
    { model: "custom/b", durationMs: 7000, firstOutputMs: null, outputTps: null },
    { model: "custom/c", durationMs: null },
    { model: "custom/d", durationMs: 4000, firstOutputMs: 1000, firstTextMs: null, generationMs: 2500, outputTps: 500 },
    { model: "custom/d", durationMs: 5000, firstOutputMs: 2000, firstTextMs: null, hasText: true, generationMs: 2500, outputTps: 20 },
  ]);
  const a = models.find((item) => item.model === "custom/a");
  const b = models.find((item) => item.model === "custom/b");
  const c = models.find((item) => item.model === "custom/c");
  const d = models.find((item) => item.model === "custom/d");
  assert.equal(a.avgDurationMs, 13000 / 3);
  assert.equal(a.avgFirstOutputMs, 4000 / 3);
  assert.equal(a.medianOutputTps, 30);
  assert.equal(a.outputTpsSamples, 2);
  assert.equal(b.avgDurationMs, 7000);
  assert.equal(b.avgFirstOutputMs, null);
  assert.equal(b.medianOutputTps, null);
  assert.equal(c.avgDurationMs, null);
  assert.equal(d.avgFirstOutputMs, 1500);
  assert.equal(d.medianOutputTps, 20);
  assert.equal(total.avgDurationMs, 29000 / 6);
  assert.equal(total.avgFirstOutputMs, 7000 / 5);
});

test("舊版使用記錄依新規則重算 TPS；各模型的中位數不受少數極端值影響", () => {
  const legacy = (fields) => ({ model: "custom/x", hasText: true, outputTps: 129000, ...fields });
  const { models } = installer.summarizeUsage([
    // 中轉站把整段一次送出：首次輸出到結束只有 3 毫秒，量不到生成速度。
    legacy({ durationMs: 8980, firstOutputMs: 8977, firstTextMs: 8977, output: 387, reasoning: 166 }),
    // 推理沒有串流：隱藏的 500 個推理 tokens 不計入，(1001 − 1) ÷ 10 秒。
    legacy({ durationMs: 12000, firstOutputMs: 2000, firstTextMs: 2000, output: 1501, reasoning: 500 }),
    // 先串流思考再出正文：推理 tokens 也在視窗內，(601 − 1) ÷ 10 秒。
    legacy({ durationMs: 12000, firstOutputMs: 2000, firstTextMs: 7000, output: 601, reasoning: 300 }),
    { model: "custom/x", hasText: true, generationMs: 1000, outputTps: 80 },
    // 原本就沒有 TPS 的紀錄（例如整段一次送達的 CLI 回覆）維持不計算。
    { model: "custom/x", hasText: true, outputTps: null, durationMs: 5000, firstOutputMs: 1000, output: 500 },
  ]);
  assert.equal(models[0].medianOutputTps, 80);
  assert.equal(models[0].outputTpsSamples, 3);
});

test("趨勢小圖的時間區段", () => {
  const since = Date.parse("2026-11-25T00:00:00Z");
  const at = (hours) => new Date(since + hours * 3600000).toISOString();
  const series = installer.usageSeries([
    { at: at(0.5), status: "completed", input: 100, cached: 80, output: 10, durationMs: 2000 },
    { at: at(0.9), status: "failed", durationMs: 1000 },
    { at: at(23.99), status: "completed", input: 50, cached: 50 },
    { at: at(30), status: "completed" },
    { at: "invalid" },
  ], since, since + 24 * 3600000);
  assert.equal(series.length, 24);
  assert.deepEqual(series[0], { requests: 2, failed: 1, input: 100, cached: 80, output: 10, durationMs: 3000, durationSamples: 2 });
  assert.equal(series[23].requests, 1);
  assert.equal(series.reduce((sum, bucket) => sum + bucket.requests, 0), 3);
});

test("經過路由器的一輪會寫進 usage.jsonl，不含提示詞內容", async (t) => {
  const previous = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-provider-key";
  t.after(() => { if (previous === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY; else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previous; });
  const route = { pickerSlug: "custom/owo-gpt", upstreamModel: "gpt-6.1-sol", displayName: "owo/gpt-6.1-sol",
    providerHost: "gateway.example", efforts: ["low"], stripReasoning: false, contextWindow: null };
  const { dir, router } = await loadRouterInDir({ upstreamWebSocket: false, routes: [route] });
  router.routerServer.listen(0, "127.0.0.1");
  await once(router.routerServer, "listening");
  t.after(() => new Promise((resolve) => router.routerServer.close(resolve)));
  const origin = `http://127.0.0.1:${router.routerServer.address().port}`;
  const realFetch = globalThis.fetch;
  const secret = "這段提示詞不該出現在使用記錄裡";
  const result = { id: "resp_1", object: "response", status: "completed", output: [], model: "gpt-6.1-sol",
    usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 400 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 5 } } };
  const delta = (type, text) => `data: ${JSON.stringify({ type, delta: text })}\n\n`;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let toolOnly = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/models")) return new Response("missing client_version", { status: 400 });
    const chunks = [[10, delta("response.reasoning_summary_text.delta", "private reasoning")]];
    if (toolOnly) {
      chunks.push([20, `data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "custom_tool_call", input: "" } })}\n\n`]);
      chunks.push([0, delta("response.custom_tool_call_input.delta", "private tool input")]);
    } else {
      chunks.push([20, delta("response.output_text.delta", "private output")]);
      chunks.push([520, delta("response.output_text.delta", " continued")]);
    }
    chunks.push([20, `data: ${JSON.stringify({ type: "response.completed", response: result })}\n\n`]);
    // 按需送出每段 SSE，讓路由器先處理上一段再推進測試時鐘，避免 CI 排程延遲讓兩段同時被讀取。
    return new Response(new ReadableStream({
      async pull(controller) {
        await setImmediate();
        const [elapsed, text] = chunks.shift();
        now += elapsed;
        controller.enqueue(Buffer.from(text));
        if (!chunks.length) controller.close();
      },
    }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
  });
  const path = join(dir, "usage.jsonl");
  const yesterday = new Date(Date.now() - 86400000);
  writeFileSync(path, JSON.stringify({ at: yesterday.toISOString(), model: "previous-day" }) + "\n");
  utimesSync(path, yesterday, yesterday);
  const sendRequest = () => realFetch(origin + "/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer fixture", "chatgpt-account-id": "acct", "session-id": "usage-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "custom/owo-gpt", input: secret, stream: true }),
  });
  const response = await sendRequest();
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  assert.ok(existsSync(path));
  const text = readFileSync(path, "utf8");
  for (const privateText of [secret, "private reasoning", "private output"]) assert.ok(!text.includes(privateText));
  const archive = readdirSync(dir).find((name) => name.startsWith("usage.jsonl." + yesterday.toISOString().slice(0, 10)));
  assert.equal(JSON.parse(readFileSync(join(dir, archive), "utf8")).model, "previous-day");
  const record = JSON.parse(text.trim().split("\n").pop());
  assert.equal(record.model, "custom/owo-gpt");
  assert.equal(record.status, "completed");
  assert.equal(record.httpTiming.sendMs, null, "mock fetch has no transport upload signal");
  assert.equal(record.httpTiming.waitHeadersMs, null);
  assert.ok(Number.isFinite(record.httpTiming.dispatchToHeadersMs));
  assert.equal(record.input, 500);
  assert.equal(record.cached, 400);
  assert.equal(record.output, 30);
  assert.equal(record.thread, "usage-test");
  assert.equal(record.firstTextMs, 30);
  // 串流的思考就是第一段輸出；TPS 從那裡算到最後一段串流輸出，推理 tokens 也在視窗內。
  assert.equal(record.firstOutputMs, 10);
  assert.equal(record.generationMs, 540);
  assert.equal(record.durationMs, 570);
  assert.equal(record.outputTps, 29000 / record.generationMs);

  toolOnly = true;
  const toolResponse = await sendRequest();
  assert.equal(toolResponse.status, 200);
  await toolResponse.text();
  const updated = readFileSync(path, "utf8");
  assert.ok(!updated.includes("private tool input"));
  const toolRecord = JSON.parse(updated.trim().split("\n").at(-1));
  assert.equal(toolRecord.firstTextMs, null);
  assert.equal(toolRecord.firstOutputMs, 10, "streamed thinking starts the output clock");
  assert.equal(toolRecord.generationMs, 20);
  assert.equal(toolRecord.durationMs, 50);
  assert.equal(toolRecord.output, 30);
  assert.equal(toolRecord.outputTps, null);
});

test("HTTP 分段：兩個並行請求、換 Key 重試，以及標頭後延遲的第一段 SSE", async (t) => {
  const previous = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => { if (previous === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY; else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previous; });
  const listen = async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise(resolve => server.close(resolve)));
    return "http://127.0.0.1:" + server.address().port;
  };
  const bytes = {};
  let rejected = false;
  const apiRoot = await listen(http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const id = body.includes("private-prompt-b") ? "b" : "a";
    bytes[id] = body.length;
    await delay(40);
    if (id === "b" && !rejected) { rejected = true; res.writeHead(429); res.end(); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    await delay(id === "b" ? 90 : 50);
    res.end('data: {"type":"response.output_text.delta","delta":"x"}\n\ndata: ' + JSON.stringify({
      type: "response.completed", response: { id, status: "completed", output: [] },
    }) + "\n\n");
  }));
  const route = { pickerSlug: "custom/relay", upstreamModel: "relay", efforts: [] };
  const { router, dir } = await loadRouterInDir({ apiRoot, routes: [route] });
  writeFileSync(router.KEY_POOL_FILE, JSON.stringify({ providers: { default: [{ id: "k-a", keychainService: "fixture" }] } }));
  const origin = await listen(router.routerServer);
  const headers = { authorization: "Bearer synthetic", "chatgpt-account-id": "test" };
  router.markAuthValidated(headers);
  await Promise.all(["a", "b"].map(async id => {
    const response = await fetch(origin + "/v1/responses", { method: "POST", headers: { ...headers, "thread-id": id },
      body: JSON.stringify({ model: route.pickerSlug, stream: true, input: "private-prompt-" + id + (id === "b" ? "x".repeat(30000) : "") }) });
    assert.equal(response.status, 200);
    await response.text();
  }));
  const raw = readFileSync(join(dir, "usage.jsonl"), "utf8");
  assert.doesNotMatch(raw, /private-prompt|fixture-key|Bearer synthetic/);
  const records = raw.trim().split("\n").map(s => JSON.parse(s));
  assert.equal(records.length, 2);
  for (const r of records) {
    const m = r.httpTiming;
    assert.equal(m.attempts, r.thread === "b" ? 2 : 1);
    assert.equal(m.requestBytes, bytes[r.thread]);
    assert.ok(Number.isFinite(m.sendMs) && m.sendMs >= 0);
    assert.ok(m.waitHeadersMs >= 25);
    assert.ok(m.headersToFirstOutputMs >= (r.thread === "b" ? 65 : 25));
    assert.ok(r.thread === "b" ? m.previousAttemptsMs >= 25 : m.previousAttemptsMs === 0);
    assert.equal(m.dispatchToHeadersMs, m.sendMs + m.waitHeadersMs);
    assert.equal(r.firstOutputMs, m.beforeDispatchMs + m.previousAttemptsMs + m.dispatchToHeadersMs + m.headersToFirstOutputMs);
  }
});

test("最近請求先按模型篩選再分頁，保留其他模型選項與原始順序", () => {
  const rows = Array.from({ length: 205 }, (_, i) => ({
    at: new Date(1700000000000 + i * 1000).toISOString(), model: i % 2 ? "a" : "b",
  }));
  const result = installer.recentUsagePage(rows, { model: "a", page: 2 });
  assert.deepEqual(result.pagination, { page: 2, pages: 2, total: 102 });
  assert.deepEqual(result.entries.map(r => r.at), [rows[3].at, rows[1].at]);
  assert.deepEqual(result.recentModels.sort(), ["a", "b"]);
  assert.equal(installer.recentUsagePage(rows, { model: "" }).pagination.total, 205);
  assert.deepEqual(installer.recentUsagePage(rows, { model: "gone", page: 3 }).pagination,
    { page: 1, pages: 1, total: 0 });
  assert.equal(installer.recentUsagePage(rows, { includeEntries: false }).entries.length, 0);
});

test("隱藏背景任務時，模型清單和分頁只計入一般請求，仍可切回完整記錄", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    at: new Date(1700000000000 + i * 1000).toISOString(), model: "a", background: null,
  }));
  for (const background of ["memory", "suggestions", "title", "prediction", "fork-description"]) {
    rows.push({ at: "2026-12-28T03:20:18Z", model: background === "memory" ? "a" : "b", background });
  }
  const result = installer.recentUsagePage(rows, { hideBackground: true, model: "a", page: 2 });
  assert.deepEqual(result.pagination, { page: 1, pages: 1, total: 100 });
  assert.deepEqual(result.recentModels, ["a"]);
  assert.equal(result.entries.length, 100);
  assert.ok(result.entries.every(row => !row.background));
  assert.equal(installer.recentUsagePage(rows, { hideBackground: false }).pagination.total, 105);
});
