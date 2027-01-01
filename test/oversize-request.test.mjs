// 送往上游前的尺寸檢查。
//
// 背景：一條長對話的完整歷史送不出去時，閘道只回一句通用的
// {"error":{"message":"Upstream request failed"}}，客戶端看不出原因，於是 Codex
// 每 8 秒重試一次——而每次重試都把整份歷史重新上傳一遍。實測那條對話：
// 622 個項目、37.6 MB，其中 166 筆工具輸出就佔了 34.3 MB（91%），最大單筆 3 MB；
// 轉譯成 Anthropic 請求後 35.5 MB，超過當時閘道的 32 MB 上限。
// 重試 31 次 = 白傳 1.1 GB，而且不可能成功。
//
// 較舊工具截圖先由圖片預算縮減；仍超限時，最後這層才拒收並說明可行的處理方式。

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPayloads, loadRouterWith } from "./helpers/payloads.mjs";

const { router } = await loadPayloads();
const { upstreamRequestTooLarge, oversizeMessage } = router;

const MB = 1024 * 1024;

// --- 門檻 -------------------------------------------------------------------

test("超過上限才擋，剛好等於上限要放行", () => {
  assert.equal(upstreamRequestTooLarge(32 * MB, 32 * MB), false, "等於上限 -> 放行");
  assert.equal(upstreamRequestTooLarge(32 * MB + 1, 32 * MB), true, "多一個位元組 -> 擋");
  assert.equal(upstreamRequestTooLarge(1, 32 * MB), false);
});

test("實際踩到的那筆會被擋下來", () => {
  // 002-custom-http.anthropic-request.json 的實際大小。
  assert.equal(upstreamRequestTooLarge(37264963, 32 * MB), true);
});

test("量不到大小時不擋（寧可讓上游自己判斷，也不要憑空拒絕）", () => {
  for (const bytes of [NaN, Infinity, undefined, null, "37264963"]) {
    assert.equal(upstreamRequestTooLarge(bytes, 32 * MB), false, String(bytes));
  }
});

// --- 訊息 -------------------------------------------------------------------

test("訊息帶上實際大小與上限，使用者才知道差多少", () => {
  const message = oversizeMessage(37264963, 32 * MB);
  assert.match(message, /35\.5 MiB/, "要講出實際大小");
  assert.match(message, /32 MiB/, "也要講出上限");
  assert.match(oversizeMessage(32 * MB + 1, 32 * MB), /超出 1 byte/);
});

test("Messages 依實際主機區分直連與中轉，僅超過上限才擋", () => {
  for (const [host, limit] of [["api.anthropic.com", 128_000_000], ["api.anthropic.com.example", 64 * MB]]) {
    const actual = router.messagesRequestLimit(`https://${host}/v1`);
    assert.equal(actual, limit);
    assert.equal(upstreamRequestTooLarge(limit, actual), false);
    assert.equal(upstreamRequestTooLarge(limit + 1, actual), true);
  }
});

test("Responses、直連與中轉 Messages 放行略超 32 MiB 的歷史，明訂的上限仍優先", async (t) => {
  const model = "custom/gpt-test";
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture" };
  const url = new URL("http://127.0.0.1/v1/responses");
  const key = process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = "fixture-key";
  t.after(() => {
    if (key === undefined) delete process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
    else process.env.CODEX_MODEL_ROUTER_TEST_API_KEY = key;
  });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (target, options) => {
    sent.push({ url: String(target), bytes: options.body.length });
    return new Response("ok");
  });
  const send = async (instance, size) => {
    instance.markAuthValidated(headers);
    const body = { model, input: [{ type: "message", role: "user", content: "a".repeat(size) }] };
    return instance.fetchModelUpstream(headers, url, body, Buffer.from(JSON.stringify(body)), undefined, {});
  };
  for (const [host, translate] of [["gateway.example"], ["gateway.example", "anthropic"], ["api.anthropic.com", "anthropic"]]) {
    const apiRoot = `https://${host}/v1`;
    const routes = [{ pickerSlug: model, upstreamModel: translate ? "claude-test" : "gpt-test", translate, efforts: [] }];
    const settings = { routes, apiRoot, requestCompression: false };
    const instance = await loadRouterWith(settings);
    sent.length = 0;
    assert.equal((await send(instance, 1)).status, 200);
    const bytes = 32 * MB + 6552;
    assert.equal((await send(instance, bytes - sent[0].bytes + 1)).status, 200);
    assert.deepEqual(sent[1], { url: apiRoot + (translate ? "/messages" : "/responses"), bytes });
    const limited = await loadRouterWith({ ...settings, maxUpstreamRequestBytes: 1024 });
    const refused = await send(limited, 1024);
    assert.equal(refused.status, 413);
    assert.match((await refused.json()).error.message, /1024 bytes/);
    assert.equal(sent.length, 2);
  }
});

test("訊息要說明重試沒用，否則使用者只會一直按重試", () => {
  const message = oversizeMessage(37264963, 32 * MB);
  assert.match(message, /重試/);
  assert.match(message, /新對話/);
  assert.match(message, /縮小近期圖片或附件/);
  assert.match(message, /路由器設定/);
});
