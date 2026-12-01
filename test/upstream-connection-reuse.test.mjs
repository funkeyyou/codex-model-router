// 上游連線重用：Claude 串流收到 message_stop 後要把回應讀完，Node 內建 fetch 才會把連線放回
// 連線池；路由服務另把閒置的上游連線保留 30 秒，舊連線剛好被上游關掉時換新連線重送一次。
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { loadPayloads, loadRouterWith, loadRouterInDir } from "./helpers/payloads.mjs";

const { bridge } = await loadPayloads();
const encoder = new TextEncoder();
const anthropic = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const completedTurn = anthropic([
  { type: "message_start", message: { usage: { input_tokens: 5 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]);
const ctxFor = (extra = {}) => ({ model: "claude-test", requestBody: {}, freeform: new Set(), ...extra });

// 可觀察的上游本文：第一段立刻送出，其餘要等 open() 之後；hold 代表伺服器一直不結束回應。
function upstreamBody(first, { rest = [], hold = false } = {}) {
  const state = { cancelled: false, ended: false };
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const queue = [...rest];
  let sentFirst = false;
  const stream = new ReadableStream({
    async pull(controller) {
      if (!sentFirst) { sentFirst = true; controller.enqueue(encoder.encode(first)); return; }
      await gate;
      if (hold) return new Promise(() => {});
      if (queue.length) { controller.enqueue(encoder.encode(queue.shift())); return; }
      state.ended = true;
      controller.close();
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, state, open };
}

test("Claude 串流在 message_stop 後於背景讀完上游回應，不取消連線也不讓 Codex 等待", async () => {
  const { stream, state, open } = upstreamBody(completedTurn, { rest: [": trailing\n\n"] });
  let aborted = false;
  const events = [];
  await bridge.bridgeAnthropicStream(stream, (event) => events.push(event),
    ctxFor({ abortClaudeUpstream: () => { aborted = true; } }));
  assert.equal(events.at(-1).type, "response.completed");
  assert.equal(state.ended, false, "轉譯不應等上游結束回應才返回");
  open();
  await delay(20);
  assert.equal(state.ended, true);
  assert.equal(state.cancelled, false);
  assert.equal(aborted, false);
});

test("上游在 message_stop 後遲遲不結束回應時，寬限期後照舊中斷", async () => {
  const { stream, state, open } = upstreamBody(completedTurn, { hold: true });
  let aborted = false;
  const events = [];
  await bridge.bridgeAnthropicStream(stream, (event) => events.push(event),
    ctxFor({ abortClaudeUpstream: () => { aborted = true; }, upstreamReleaseGraceMs: 30 }));
  open();
  assert.equal(events.at(-1).type, "response.completed");
  await delay(100);
  assert.equal(state.cancelled, true);
  assert.equal(aborted, true);
});

test("上游串流出錯或來自本機 CLI 時仍立即取消，不在背景讀取", async () => {
  const failedTurn = anthropic([
    { type: "message_start", message: { usage: { input_tokens: 5 } } },
    { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
  ]);
  const failed = upstreamBody(failedTurn, { hold: true });
  const failedEvents = [];
  await bridge.bridgeAnthropicStream(failed.stream, (event) => failedEvents.push(event), ctxFor({ abortClaudeUpstream: () => {} }));
  assert.equal(failedEvents.at(-1).type, "response.failed");
  // 本機 CLI 的串流沒有 abortClaudeUpstream：完成後照舊取消，CLI 行程隨之結束。
  const cli = upstreamBody(completedTurn, { hold: true });
  const cliEvents = [];
  await bridge.bridgeAnthropicStream(cli.stream, (event) => cliEvents.push(event), ctxFor());
  assert.equal(cliEvents.at(-1).type, "response.completed");
  await delay(0);
  assert.equal(failed.state.cancelled, true);
  assert.equal(cli.state.cancelled, true);
});

test("連續的 Claude 回合重用同一條上游連線", async () => {
  let connections = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(completedTurn);
      // 中轉站常在 message_stop 之後稍晚才結束回應。
      setTimeout(() => response.end(), 20);
    });
  });
  server.on("connection", () => { connections += 1; });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/v1/messages`;
  try {
    for (let turn = 0; turn < 3; turn += 1) {
      const controller = new AbortController();
      const response = await fetch(url, { method: "POST", body: "{}", signal: controller.signal });
      const events = [];
      await bridge.bridgeAnthropicStream(response.body, (event) => events.push(event),
        ctxFor({ abortClaudeUpstream: () => controller.abort() }));
      assert.equal(events.at(-1).type, "response.completed");
      await delay(100);
    }
    assert.equal(connections, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// 不送 Keep-Alive 提示、也不主動關閉閒置連線的上游：連線保留多久完全由路由決定。
// failSecondOnSocket 模擬第二個請求到達時伺服器正好關掉這條閒置連線。
async function upstreamServer({ failSecondOnSocket = false } = {}) {
  let connections = 0;
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    request.socket.served = (request.socket.served ?? 0) + 1;
    if (failSecondOnSocket && request.socket.served === 2) { request.socket.destroy(); return; }
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });
  });
  server.keepAliveTimeout = 0;
  server.on("connection", () => { connections += 1; });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}/v1/messages`,
    get connections() { return connections; },
    get requests() { return requests; },
    close() { server.closeAllConnections(); server.close(); },
  };
}
const post = (router, url, body = Buffer.from("{}")) =>
  router.upstreamFetch(url, { method: "POST", body, ...(body instanceof ReadableStream ? { duplex: "half" } : {}) });

test("路由服務把閒置的上游連線保留超過 Node 預設的 4 秒", { timeout: 20000 }, async () => {
  const tuned = await loadRouterWith({});
  const plain = await loadRouterWith({});
  assert.notEqual(await tuned.enableUpstreamKeepAlive(), null);
  const [kept, dropped] = [await upstreamServer(), await upstreamServer()];
  const twoTurns = async (router, url) => {
    await (await post(router, url)).arrayBuffer();
    await delay(4500);
    await (await post(router, url)).arrayBuffer();
  };
  try {
    await Promise.all([twoTurns(tuned, kept.url), twoTurns(plain, dropped.url)]);
    assert.equal(kept.connections, 1, "閒置 4.5 秒後應重用原連線");
    assert.equal(dropped.connections, 2, "未啟用時沿用 Node 預設：閒置 4 秒就關閉");
  } finally {
    kept.close();
    dropped.close();
  }
});

test("閒置連線剛好被上游關掉時換新連線重送一次；串流本文不重送", async () => {
  const router = await loadRouterWith({});
  await router.enableUpstreamKeepAlive();
  const upstream = await upstreamServer({ failSecondOnSocket: true });
  try {
    await (await post(router, upstream.url)).arrayBuffer();
    // 讀完回應後要等下一輪事件迴圈，連線才回到連線池；實際的下一輪請求一定晚於這個時間點。
    await delay(20);
    const response = await post(router, upstream.url);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(upstream.requests, 3);
    assert.equal(upstream.connections, 2);
    await delay(20);
    const streamed = new ReadableStream({ start(controller) { controller.enqueue(encoder.encode("{}")); controller.close(); } });
    await assert.rejects(post(router, upstream.url, streamed));
    assert.equal(upstream.requests, 4, "無法重放的本文只送一次");
  } finally {
    upstream.close();
  }
});

test("使用 NODE_USE_ENV_PROXY 代理時不替換 Node 的連線池", async () => {
  const { dir } = await loadRouterInDir({});
  const script = [
    `const router = await import(${JSON.stringify(pathToFileURL(join(dir, "router.mjs")).href)});`,
    "const replaced = (await router.enableUpstreamKeepAlive()) !== null;",
    "const global = globalThis[Symbol.for('undici.globalDispatcher.1')]?.constructor?.name ?? null;",
    "console.log(JSON.stringify({ global, replaced }));",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, CODEX_MODEL_ROUTER_IMPORT_ONLY: "1", NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9" },
  });
  assert.equal(result.status, 0, result.stderr);
  const { global, replaced } = JSON.parse(result.stdout.trim().split("\n").at(-1));
  // 支援 NODE_USE_ENV_PROXY 的 Node 會裝上代理連線池；只有一般連線池才會被換成較長的保留時間。
  assert.equal(replaced, global === "Agent");
});
