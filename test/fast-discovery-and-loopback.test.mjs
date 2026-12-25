// 模型偵測／新增提速、models.dev 能力補全、快速新增路由與本機迴環系統代理自檢測試。

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createServer } from "node:net";
import { once } from "node:events";
import { loadPayloads } from "./helpers/payloads.mjs";

const { installer } = await loadPayloads();
const silent = { write() {}, line() {} };

test("candidateApiRoots 剝離常見 Anthropic／coding 相容子路徑作為備援候選", () => {
  const roots = installer.candidateApiRoots("https://api.deepseek.com/anthropic");
  assert.deepEqual(roots, [
    "https://api.deepseek.com/anthropic/v1",
    "https://api.deepseek.com/anthropic",
    "https://api.deepseek.com/v1",
    "https://api.deepseek.com",
  ]);
});

test("models.dev 能力索引、純文字表（fail-open）與快速新增路由", () => {
  const index = installer.buildModelsDevIndex({
    anthropic: {
      models: {
        "claude-sonnet-5": { id: "claude-sonnet-5", limit: { context: 200000, output: 64000 }, reasoning: true, modalities: { input: ["text", "image"] } },
      },
    },
    deepseek: {
      models: {
        "deepseek-chat": { id: "deepseek-chat", limit: { context: 128000, output: 8192 }, reasoning: false, modalities: { input: ["text"] } },
      },
    },
  });
  const claude = installer.lookupModelCapabilities("anthropic/claude-sonnet-5", index);
  assert.equal(claude.contextWindow, 200000);
  assert.equal(claude.maxOutputTokens, 64000);
  assert.equal(claude.imageInput, true);
  const ds = installer.lookupModelCapabilities("deepseek-chat", index);
  assert.equal(ds.contextWindow, 128000);
  assert.equal(ds.imageInput, false);

  assert.equal(installer.isConfirmedTextOnlyModel("glm-5.3"), true);
  assert.equal(installer.isConfirmedTextOnlyModel("glm-5.3v"), false, "未來視覺型號必須 fail-open");

  const quickClaude = installer.buildQuickRouteForModel({ apiRoot: "https://relay.example/v1" }, "claude-sonnet-5", "relay", claude);
  assert.equal(quickClaude.translate, "anthropic");
  assert.equal(quickClaude.contextWindow, 200000);
  assert.equal(quickClaude.maxOutputTokens, 64000);

  const quickDs = installer.buildQuickRouteForModel({ apiRoot: "https://api.deepseek.com/v1" }, "deepseek-chat", "ds", ds);
  assert.equal(quickDs.translate, "chat");
  assert.deepEqual(quickDs.inputModalities, ["text"]);
  assert.deepEqual(quickDs.efforts, []);

  const entry = installer.customCatalogEntry([], installer.applyNewModelDefaults(quickDs, { contextWindow: 1000000, maxOutputTokens: 128000 }, ds), 0);
  assert.deepEqual(entry.input_modalities, ["text"]);
  assert.equal(entry.context_window, 128000);
});

test("探測提速：/responses 回 404 時只打一次就立刻改走 Chat，且 Anthropic 有 models.dev 上下文時跳過 6.5MB 上傳", async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    requests.push({ url: req.url, bytes: raw.length, body: raw.length < 4096 ? JSON.parse(raw.toString()) : null });
    if (req.url.endsWith("/responses")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    if (req.url.endsWith("/chat/completions")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      return;
    }
    if (req.url.endsWith("/messages")) {
      if (raw.length < 4096 && JSON.parse(raw.toString()).max_tokens === 9999999) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "max_tokens: 9999999 > 64000" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m1", type: "message", content: [{ type: "text", text: "OK" }] }));
      return;
    }
    res.writeHead(404); res.end();
  });
  // WebSocket 探測的握手：和不支援的閘道一樣直接拒絕，不算一次 /responses 請求。
  server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const apiRoot = `http://127.0.0.1:${server.address().port}/v1`;

  // Chat-only 模型：/responses 404 後立刻切換，只打 1 次 /responses（原本要打 6 次）。
  const chatOutcome = await installer.buildRouteForModel({ apiRoot }, "k", "deepseek-chat", silent, "ds");
  assert.equal(chatOutcome.route.translate, "chat");
  assert.equal(requests.filter((r) => r.url.endsWith("/responses")).length, 1);

  // Anthropic 模型帶有 models.dev contextWindow：不應出現 > 1MB 的 filler 上傳請求。
  requests.length = 0;
  const claudeOutcome = await installer.buildRouteForModel({ apiRoot }, "k", "claude-sonnet-5", silent, "relay", {
    modelsDevCap: { contextWindow: 200000, maxOutputTokens: 64000 },
  });
  assert.equal(claudeOutcome.route.translate, "anthropic");
  assert.equal(claudeOutcome.route.contextWindow, 200000);
  assert.equal(claudeOutcome.route.maxOutputTokens, 64000);
  assert.ok(requests.every((r) => r.bytes < 4096), "有 models.dev 上下文時不得上傳 6.5MB filler");
});

test("系統代理偵測與本機迴環自檢：抓出 Clash 攔截 502 與正常透傳 200", async (t) => {
  const mac = installer.detectSystemLoopbackProxy({
    envMap: {}, platform: "darwin",
    scutilOutput: "<dictionary> {\n  HTTPEnable : 1\n  HTTPProxy : 127.0.0.1\n  HTTPPort : 7890\n}\n",
  });
  assert.equal(mac.url, "http://127.0.0.1:7890");
  assert.equal(mac.source, "macos-system");

  const winWildcard = installer.detectSystemLoopbackProxy({
    envMap: {}, platform: "win32",
    winRegOutput: "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n    ProxyOverride    REG_SZ    localhost;127.*\r\n",
  });
  assert.equal(winWildcard.url, "http://127.0.0.1:7897");
  assert.match(winWildcard.note, /127\.\*/);

  const winSafe = installer.detectSystemLoopbackProxy({
    envMap: {}, platform: "win32",
    winRegOutput: "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n    ProxyOverride    REG_SZ    localhost;127.0.0.1\r\n",
  });
  assert.equal(winSafe, null);

  // 模擬被代理劫持回 502。
  const badProxy = createServer((socket) => {
    socket.once("data", () => socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
  });
  badProxy.listen(0, "127.0.0.1");
  await once(badProxy, "listening");
  t.after(() => new Promise((resolve) => badProxy.close(resolve)));
  const badPort = badProxy.address().port;
  const badCheck = await installer.probeLoopbackProxy(48953, {
    detected: { source: "macos-system", protocol: "http:", host: "127.0.0.1", port: badPort, url: `http://127.0.0.1:${badPort}` },
  });
  assert.equal(badCheck.ok, false);
  assert.equal(badCheck.status, 502);

  // 模擬代理正確回到本機路由器 /healthz。
  const goodProxy = createServer((socket) => {
    const body = JSON.stringify({ status: "ok", claudeDesktopGateway: true });
    socket.once("data", () => socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`));
  });
  goodProxy.listen(0, "127.0.0.1");
  await once(goodProxy, "listening");
  t.after(() => new Promise((resolve) => goodProxy.close(resolve)));
  const goodPort = goodProxy.address().port;
  const goodCheck = await installer.probeLoopbackProxy(48953, {
    detected: { source: "macos-system", protocol: "http:", host: "127.0.0.1", port: goodPort, url: `http://127.0.0.1:${goodPort}` },
  });
  assert.equal(goodCheck.ok, true);
});

async function probeChunkedHealth(t, health) {
  const body = Buffer.from(JSON.stringify(health));
  const proxy = http.createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, "http://127.0.0.1:48953/healthz");
    assert.equal(req.headers.host, "127.0.0.1:48953");
    assert.equal(req.headers.connection, "close");
    res.writeHead(200, { "Content-Type": "application/json", "Transfer-Encoding": "chunked" });
    // 把「錯」的 UTF-8 位元組拆到兩個 chunk。
    const split = body.indexOf("錯") + 1;
    res.write(body.subarray(0, split));
    res.end(body.subarray(split));
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => new Promise((resolve) => proxy.close(resolve)));
  const port = proxy.address().port;
  return installer.probeLoopbackProxy(48953, {
    detected: { source: "macos-system", protocol: "http:", host: "127.0.0.1", port, url: `http://127.0.0.1:${port}` },
  });
}

test("本機迴環自檢接受 Clash 分塊透傳的 /healthz，含跨 chunk 的中文", async (t) => {
  const result = await probeChunkedHealth(t, { status: "ok", claudeDesktopGateway: true, stats: { error: "錯誤" } });
  assert.equal(result.ok, true, result.reason);
});

test("本機迴環自檢接受超過 16 KiB 的 stats，仍以位元組限制回應大小", async (t) => {
  const health = { status: "ok", claudeDesktopGateway: true, stats: { error: "錯".repeat(20000) } };
  const large = await probeChunkedHealth(t, health);
  assert.equal(large.ok, true, large.reason);
  health.stats.error = "錯".repeat(100000);
  const oversized = await probeChunkedHealth(t, health);
  assert.equal(oversized.reason, "unexpected_response");
});

test("本機迴環自檢拒絕缺少路由器識別欄位的 chunked 200", async (t) => {
  const result = await probeChunkedHealth(t, { status: "ok", message: "錯誤" });
  assert.equal(result.reason, "not_router");
});
