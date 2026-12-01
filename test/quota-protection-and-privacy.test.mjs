// 官方額度耗盡前保護（防鎖死 Luna Reserve）與第三方請求隱私脫敏過濾器測試。

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { loadPayloads, loadRouterWith } from "./helpers/payloads.mjs";

const { router } = await loadPayloads();

test("解析官方 x-codex-* 標頭（含原始 HTTP/WS 101 標頭文字）與 wham/usage JSON", () => {
  const now = 1_780_000_000_000;
  const headers = new Headers({
    "x-codex-primary-used-percent": "96.5",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-after-seconds": "1200",
    "x-codex-secondary-used-percent": "42",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": "1780500000",
  });
  const snap = router.parseOfficialQuotaHeaders(headers, now);
  assert.equal(snap.fiveHour.usedPercent, 96.5);
  assert.equal(snap.fiveHour.resetsAt, Math.floor(now / 1000) + 1200);
  assert.equal(snap.weekly.usedPercent, 42);
  assert.equal(snap.weekly.resetsAt, 1780500000);

  const rawWs = [
    "HTTP/1.1 101 Switching Protocols",
    "x-codex-active-limit: codex_pro",
    "x-codex_pro-primary-used-percent: 88",
    "x-codex_pro-primary-window-minutes: 300",
  ].join("\r\n");
  const wsSnap = router.parseOfficialQuotaHeaders(rawWs, now);
  assert.equal(wsSnap.fiveHour.usedPercent, 88);

  const usage = router.parseOfficialQuotaPayload({
    rate_limit: {
      primary_window: { used_percent: 95, limit_window_seconds: 18000, reset_after_seconds: 600 },
      secondary_window: { used_percent: 99, limit_window_seconds: 604800, reset_at: 1780600000 },
    },
  }, now);
  assert.equal(usage.fiveHour.usedPercent, 95);
  assert.equal(usage.weekly.usedPercent, 99);
  assert.equal(router.evaluateOfficialQuota(usage, { enabled: true, fiveHourThreshold: 95, weeklyThreshold: 98 }).blocked, true);
  assert.equal(router.evaluateOfficialQuota(usage, { enabled: false, fiveHourThreshold: 95, weeklyThreshold: 98 }).blocked, false);
});

test("端到端：官方回應標頭觸達門檻後擋下後續官方請求，但第三方模型照常可用", async (t) => {
  const previousKey = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => {
    if (previousKey === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = previousKey;
  });
  const route = {
    pickerSlug: "custom/relay-gpt", upstreamModel: "gpt-relay", displayName: "relay/gpt-relay",
    providerHost: "gateway.example", efforts: ["low", "high"], stripReasoning: false, contextWindow: null,
  };
  const instance = await loadRouterWith({
    upstreamWebSocket: false,
    routes: [route],
    quotaProtection: { enabled: true, fiveHourThreshold: 95, weeklyThreshold: 98 },
  });
  instance.routerServer.listen(0, "127.0.0.1");
  await once(instance.routerServer, "listening");
  t.after(() => new Promise((resolve) => instance.routerServer.close(resolve)));
  const origin = `http://127.0.0.1:${instance.routerServer.address().port}`;
  const originalFetch = globalThis.fetch;
  let officialCalls = 0;
  let customCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const href = String(url);
    if (href.includes("/wham/usage")) return new Response("unavailable", { status: 503 });
    if (href.endsWith("/models")) return new Response("missing client_version", { status: 400 });
    if (href.includes("chatgpt.example") || href.includes("chatgpt.com")) {
      officialCalls += 1;
      return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-codex-primary-used-percent": "96",
          "x-codex-primary-window-minutes": "300",
          "x-codex-primary-reset-after-seconds": "3600",
        },
      });
    }
    customCalls += 1;
    return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
      status: 200, headers: { "content-type": "text/event-stream" },
    });
  });
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "acc-qp", "content-type": "application/json" };
  const post = (model) => originalFetch(`${origin}/v1/responses`, {
    method: "POST", headers,
    body: JSON.stringify({ model, stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
  });

  // 第一輪：wham/usage 失敗時 fail-open 放行，並記錄回應帶回的 96% 標頭。
  const first = await post("gpt-6.2-sol");
  assert.equal(first.status, 200);
  await first.text();
  assert.equal(officialCalls, 1);

  // 第二輪官方請求：被額度保護擋下（不打上游），以 Codex 立即顯示的 response.failed (invalid_prompt) 回應。
  const second = await post("gpt-6.2-sol");
  assert.equal(second.status, 200);
  const sseText = await second.text();
  assert.match(sseText, /"type":"response\.failed"/);
  assert.match(sseText, /"code":"invalid_prompt"/);
  assert.match(sseText, /96\.0% >= 95%/);
  assert.equal(officialCalls, 1);

  // /healthz 同步回報目前使用率與阻擋狀態。
  const health = await (await originalFetch(`${origin}/healthz`)).json();
  assert.equal(health.quotaProtection.blocked, true);
  assert.equal(health.quotaProtection.snapshot.fiveHour.usedPercent, 96);

  // 第三方模型不受官方額度保護影響，照常轉送。
  const third = await post(route.pickerSlug);
  assert.equal(third.status, 200);
  await third.text();
  assert.equal(customCalls, 1);
});

test("隱私脫敏過濾器：脫敏 PII 與密鑰，保留工具定義、推理與預設不動工具輸出", () => {
  const sample = "Email alice@example.com phone 13812345678 ip 8.8.8.8 local 127.0.0.1 key sk-ant-api03-1234567890abcdefghij123456 password=mySecretPass99";
  const scrubbed = router.scrubSensitiveText(sample, { scrubPii: true, scrubSecrets: true });
  assert.equal(scrubbed.text.includes("alice@example.com"), false);
  assert.equal(scrubbed.text.includes("13812345678"), false);
  assert.equal(scrubbed.text.includes("8.8.8.8"), false);
  assert.equal(scrubbed.text.includes("127.0.0.1"), true, "本機回環 IP 不誤殺");
  assert.equal(scrubbed.text.includes("sk-ant-api03-"), false);
  assert.equal(scrubbed.text.includes("mySecretPass99"), false);
  assert.ok(scrubbed.count >= 5);

  const body = {
    instructions: "Contact ops@company.org",
    tools: [{ type: "function", name: "demo", description: "Example noreply@anthropic.com" }],
    input: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "keep sk-123456789012345678901234" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "My token is ghp_1234567890abcdefghij123456" }] },
      { type: "function_call", name: "demo", call_id: "c1", arguments: '{"email":"keep@example.com"}' },
      { type: "function_call_output", call_id: "c1", output: "file contains dev@example.com" },
    ],
  };
  const offTools = router.applyPrivacyFilter(body, { enabled: true, scrubPii: true, scrubSecrets: true, scrubToolResults: false });
  assert.equal(offTools.body.instructions, "Contact [REDACTED:EMAIL]");
  assert.equal(offTools.body.tools[0].description, "Example noreply@anthropic.com", "不碰工具定義");
  assert.equal(offTools.body.input[0].summary[0].text.includes("sk-"), true, "不碰 reasoning");
  assert.equal(offTools.body.input[1].content[0].text, "My token is [REDACTED:GITHUB_TOKEN]");
  assert.equal(offTools.body.input[2].arguments, '{"email":"keep@example.com"}', "不碰工具呼叫參數");
  assert.equal(offTools.body.input[3].output, "file contains dev@example.com", "預設不碰工具輸出");

  const withTools = router.applyPrivacyFilter(body, { enabled: true, scrubPii: true, scrubSecrets: true, scrubToolResults: true });
  assert.equal(withTools.body.input[3].output, "file contains [REDACTED:EMAIL]");
});
