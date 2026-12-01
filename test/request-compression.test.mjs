// 第三方請求壓縮：每個閘道入口首次使用時以不經過模型的請求偵測是否接受 zstd，
// 支援時把 64 KB 以上的請求壓縮送出；壓縮請求被拒時改送原始內容並停用該入口的壓縮。
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import { loadRouterInDir } from "./helpers/payloads.mjs";

const route = { pickerSlug: "custom/owo-gpt", upstreamModel: "gpt-6.1-sol", displayName: "owo/gpt-6.1-sol",
  providerHost: "gateway.example", efforts: ["low"], stripReasoning: false, contextWindow: null };
const endpoint = "gateway.example/v1/responses";
const completed = { id: "resp_1", object: "response", status: "completed", output: [], model: "gpt-6.1-sol",
  usage: { input_tokens: 10, output_tokens: 1 } };
const sse = () => new Response("data: " + JSON.stringify({ type: "response.completed", response: completed }) + "\n\n",
  { headers: { "content-type": "text/event-stream" } });
const jsonError = (status, message) => new Response(JSON.stringify({ error: { message } }),
  { status, headers: { "content-type": "application/json" } });
// 約 200 KB、可壓縮但不是單一重複字元的長對話內容。
const longInput = Array.from({ length: 3000 }, (_, index) => "第 " + index + " 行：檢查路由器的長對話內容 " + (index * 7919 % 1000)).join("\n");

// 假閘道：decodes 決定是否解開 zstd；空模型的請求回驗證錯誤，壞掉的 JSON 回解析錯誤。
function gateway({ decodes = true, probeStatus = 400, onModelRequest = null } = {}) {
  const state = { decodes, requests: [] };
  const handler = async (url, options = {}) => {
    if (String(url).endsWith("/models")) return new Response("missing client_version", { status: 400 });
    const encoding = new Headers(options.headers).get("content-encoding");
    const sent = Buffer.from(options.body ?? "");
    let raw = sent;
    if (encoding === "zstd" && state.decodes) {
      try { raw = zstdDecompressSync(sent); } catch { return jsonError(400, "failed to read request body"); }
    }
    let body;
    try { body = JSON.parse(raw.toString("utf8")); } catch {
      state.requests.push({ kind: "invalid", encoding });
      return jsonError(400, "invalid request body: invalid character looking for beginning of value");
    }
    if (!body.model) {
      state.requests.push({ kind: "probe", encoding });
      return probeStatus === 400 ? jsonError(400, "model is required") : jsonError(probeStatus, "slow down");
    }
    state.requests.push({ kind: "model", encoding, sentBytes: sent.length, bodyBytes: raw.length, input: body.input });
    return onModelRequest?.(encoding, body) ?? sse();
  };
  return { state, handler };
}

async function startRouter(t, upstream) {
  const previous = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-provider-key";
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previous;
  });
  const { dir, router } = await loadRouterInDir({ upstreamWebSocket: false, routes: [route] });
  router.enableRequestCompression();
  router.routerServer.listen(0, "127.0.0.1");
  await once(router.routerServer, "listening");
  t.after(() => new Promise((resolve) => router.routerServer.close(resolve)));
  const origin = "http://127.0.0.1:" + router.routerServer.address().port;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", upstream.handler);
  const send = async (input) => {
    const response = await realFetch(origin + "/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer fixture", "chatgpt-account-id": "acct", "session-id": "compression-test",
        "content-type": "application/json" },
      body: JSON.stringify({ model: "custom/owo-gpt", input, stream: true }),
    });
    return { status: response.status, text: await response.text() };
  };
  const health = async () => (await realFetch(origin + "/healthz")).json();
  return { dir, router, send, health };
}

async function settled(router) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const entry = router.requestCompressionSummary().endpoints.find((item) => item.endpoint === endpoint);
    if (entry && !entry.probing) return entry;
    await delay(10);
  }
  throw new Error("compression check did not finish");
}

const modelRequests = (upstream) => upstream.state.requests.filter((request) => request.kind === "model");

test("接受 zstd 的閘道：偵測後大請求改送壓縮內容，小請求與內容本身維持不變", async (t) => {
  const upstream = gateway();
  const { dir, router, send, health } = await startRouter(t, upstream);
  assert.equal((await send("hello")).status, 200);
  assert.equal(modelRequests(upstream)[0].encoding, null, "偵測完成前照常送出");
  assert.equal((await settled(router)).state, "zstd");
  assert.equal(upstream.state.requests.filter((request) => request.kind !== "model").length, 3, "偵測只用三個不經過模型的請求");
  assert.equal((await send(longInput)).status, 200);
  assert.equal((await send("small again")).status, 200);
  const [, large, small] = modelRequests(upstream);
  assert.equal(large.encoding, "zstd");
  assert.equal(large.input, longInput, "閘道解壓後拿到完全相同的內容");
  assert.ok(large.sentBytes * 3 < large.bodyBytes, large.sentBytes + " vs " + large.bodyBytes);
  assert.equal(small.encoding, null, "64 KB 以下不壓縮");
  const usage = readFileSync(join(dir, "usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const timing = usage.map((record) => record.httpTiming).find((item) => item?.wireBytes);
  assert.equal(timing.requestBytes, large.bodyBytes);
  assert.equal(timing.wireBytes, large.sentBytes);
  const status = await health();
  assert.equal(status.requestCompression.enabled, true);
  assert.equal(status.requestCompression.endpoints[0].state, "zstd");
  assert.equal(status.stats.requestCompressionRequests, 1);
});

test("不解壓的閘道：偵測判定不支援，大請求照常送出未壓縮內容", async (t) => {
  const upstream = gateway({ decodes: false });
  const { router, send } = await startRouter(t, upstream);
  await send("hello");
  assert.equal((await settled(router)).state, "none");
  assert.equal((await send(longInput)).status, 200);
  assert.equal(modelRequests(upstream).at(-1).encoding, null);
});

test("閘道之後不再解壓：壓縮請求被拒時改送原始內容，並停用該入口的壓縮", async (t) => {
  const upstream = gateway();
  const { router, send, health } = await startRouter(t, upstream);
  await send("hello");
  assert.equal((await settled(router)).state, "zstd");
  upstream.state.decodes = false;
  const before = upstream.state.requests.length;
  assert.equal((await send(longInput)).status, 200);
  assert.deepEqual(upstream.state.requests.slice(before).map((request) => [request.kind, request.encoding]),
    [["invalid", "zstd"], ["model", null]]);
  const entry = router.requestCompressionSummary().endpoints[0];
  assert.equal(entry.state, "none");
  assert.match(entry.reason, /rejected/);
  assert.equal((await health()).stats.requestCompressionFallbacks, 1);
  await send(longInput);
  assert.equal(upstream.state.requests.at(-1).encoding, null, "停用後直接送未壓縮內容");
});

test("真正的請求錯誤（例如對話太長）不會關閉壓縮", async (t) => {
  const upstream = gateway({ onModelRequest: (encoding, body) => body.input === longInput ? jsonError(400, "context too long") : null });
  const { router, send } = await startRouter(t, upstream);
  await send("hello");
  assert.equal((await settled(router)).state, "zstd");
  const before = upstream.state.requests.length;
  assert.notEqual((await send(longInput)).status, 200);
  assert.deepEqual(upstream.state.requests.slice(before).map((request) => [request.kind, request.encoding]),
    [["model", "zstd"], ["model", null]]);
  assert.equal(router.requestCompressionSummary().endpoints[0].state, "zstd");
});

test("settings.json 設 requestCompression: false 時不偵測也不壓縮，免重啟", async (t) => {
  const upstream = gateway();
  const { dir, router, send } = await startRouter(t, upstream);
  const settingsPath = join(dir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, "utf8")), requestCompression: false }));
  await send("hello");
  await send(longInput);
  assert.equal(router.requestCompressionSummary().enabled, false);
  assert.deepEqual(upstream.state.requests.map((request) => [request.kind, request.encoding]), [["model", null], ["model", null]]);
});

test("偵測遇到限流等無法判斷的回應時不啟用壓縮", async (t) => {
  const upstream = gateway({ probeStatus: 429 });
  const { router, send } = await startRouter(t, upstream);
  await send("hello");
  const entry = await settled(router);
  assert.equal(entry.state, "none");
  assert.equal(entry.reason, "probe status 429");
  await send(longInput);
  assert.equal(modelRequests(upstream).at(-1).encoding, null);
});

