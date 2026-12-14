// 網頁搜尋（POST /v1/alpha/search）會把目前聊天的模型 slug 放在 JSON body 的 model 欄位。
// 聊天選了 custom/ 模型時，官方後端回 400 Invalid model ID，web.run 的 search / open 全部失敗。
// 路由器轉送前把 custom/ 換成官方模型；官方 slug、非 JSON 與挑不到官方模型時原樣轉送。

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { loadPayloads, loadRouterInDir } from "./helpers/payloads.mjs";

const { router, installer } = await loadPayloads();
const { rewriteSearchModel, officialSearchModel, isSearchPath } = router;

const catalog = { models: [
  { slug: "custom/claude-opus", priority: 0 },
  { slug: "codex-auto-review", priority: -1 },
  { slug: "gpt-reserve", priority: 4 },
  { slug: "gpt-main", priority: 1 },
  { slug: "gpt-unranked" },
] };
const body = (value) => Buffer.from(JSON.stringify(value));

test("custom/ 模型會改寫成官方模型，其他欄位保留", () => {
  const original = { id: "s1", model: "custom/claude-opus-5-5-005912be", reasoning: { effort: "high" },
    commands: { search_query: [{ q: "codex" }] } };
  const result = rewriteSearchModel(body(original), () => "gpt-reserve");
  assert.equal(result.from, "custom/claude-opus-5-5-005912be");
  assert.equal(result.to, "gpt-reserve");
  assert.deepEqual(JSON.parse(result.body.toString("utf8")), { ...original, model: "gpt-reserve" });
});

test("官方 slug 保持原樣，也不必讀模型目錄", () => {
  let picked = 0;
  assert.equal(rewriteSearchModel(body({ id: "s1", model: "gpt-6.2-sol" }), () => { picked += 1; return "gpt-main"; }), null);
  assert.equal(rewriteSearchModel(body({ id: "s1" }), () => "gpt-main"), null, "沒有 model 欄位");
  assert.equal(rewriteSearchModel(body({ id: "s1", model: 42 }), () => "gpt-main"), null, "model 不是字串");
  assert.equal(picked, 0);
});

test("非 JSON 或不是物件的 body 保持原樣", () => {
  for (const raw of ["", "not json", "{\"model\":\"custom/a\"", "[\"custom/a\"]", "\"custom/a\"", "null"]) {
    assert.equal(rewriteSearchModel(Buffer.from(raw), () => "gpt-main"), null, raw);
  }
});

test("沒有可用官方模型時保持原樣", () => {
  const request = body({ id: "s1", model: "custom/claude-opus" });
  assert.equal(rewriteSearchModel(request, () => null), null);
  assert.equal(rewriteSearchModel(request, () => "custom/other"), null, "不會換成另一個 custom/");
  assert.equal(officialSearchModel({ models: [{ slug: "custom/a", priority: 1 }, { slug: "codex-auto-review", priority: 2 }] }), null);
  assert.equal(officialSearchModel(null), null);
  assert.equal(officialSearchModel({ models: "broken" }), null);
});

test("管理頁和路由器自動選用版本最高的官方 Sol，保留手動設定與清單順序", () => {
  const models = [...catalog.models, { slug: "gpt-6.3-astra", priority: 0 },
    { slug: "gpt-6.2-sol", priority: 1 }, { slug: "gpt-6-sol", priority: 2 },
    { slug: "custom/gpt-9-sol" }, { slug: "gpt-8-sol-preview" }, { slug: "gpt-7-solar" }];
  for (const expected of ["gpt-6.2-sol", "gpt-6.10-sol", "gpt-7-sol"]) {
    if (expected !== "gpt-6.2-sol") models.push({ slug: expected, priority: 100 });
    for (const searchModel of [undefined, "  custom/gpt-9-sol ", "gpt-6.3-astra"]) {
      const state = installer.searchModelState({ searchModel }, models);
      assert.equal(state.auto, expected);
      assert.equal(state.options[0].slug, "gpt-6.3-astra");
      assert.equal(state.configured, searchModel === "gpt-6.3-astra" ? searchModel : null);
      assert.equal(officialSearchModel({ models }, searchModel), state.configured ?? state.auto);
    }
  }
});

test("沒有 Sol 時依 priority 取非 custom/、非 codex-auto-review 的第一個", () => {
  assert.equal(installer.searchModelState({}, catalog.models).auto, "gpt-main");
  assert.equal(officialSearchModel(catalog), "gpt-main");
  assert.equal(officialSearchModel(catalog, "gpt-reserve"), "gpt-reserve");
  assert.equal(officialSearchModel(catalog, "  gpt-reserve  "), "gpt-reserve");
  assert.equal(officialSearchModel(catalog, "custom/claude-opus"), "gpt-main", "誤填 custom/ 視為未設定");
  assert.equal(officialSearchModel(catalog, ""), "gpt-main");
  assert.equal(officialSearchModel({ models: [{ slug: "gpt-unranked" }, { slug: "gpt-b", priority: 9 }] }), "gpt-b",
    "沒有 priority 的排在最後");
});

test("只認 /alpha/search 結尾的路徑", () => {
  assert.ok(isSearchPath("/v1/alpha/search"));
  assert.ok(isSearchPath("/alpha/search"));
  assert.ok(!isSearchPath("/v1/alpha/notes/v2/read_file"));
  assert.ok(!isSearchPath("/v1/alpha/history/v2/search_contents"));
  assert.ok(!isSearchPath("/v1/alpha/search_more"));
});

test("真實 HTTP：搜尋改寫 custom/ 模型（含 zstd 壓縮請求），notes/history 原樣轉送，searchModel 熱更新", async (t) => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, body: Buffer.concat(chunks).toString(), encoding: req.headers["content-encoding"] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const dir = mkdtempSync(join(tmpdir(), "codex-model-router-search-"));
  const catalogPath = join(dir, "models.json");
  writeFileSync(catalogPath, JSON.stringify(catalog));
  const overrides = { officialBaseUrl: `http://127.0.0.1:${upstream.address().port}`, catalogPath };
  const { dir: routerDir, router: instance } = await loadRouterInDir(overrides);
  const server = instance.routerServer;
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: "Bearer fixture", "chatgpt-account-id": "fixture", "session-id": "search" };
  const post = (path, payload, extra = {}) => fetch(base + path, { method: "POST", headers: { ...headers, ...extra },
    body: payload, signal: AbortSignal.timeout(3000) });
  const logs = [];
  const write = process.stderr.write;
  process.stderr.write = function (chunk, ...rest) {
    if (String(chunk).startsWith("model-router-search-model-rewrite:")) { logs.push(String(chunk)); return true; }
    return write.call(this, chunk, ...rest);
  };
  t.after(() => { process.stderr.write = write; });

  const search = JSON.stringify({ id: "s1", model: "custom/claude-test", commands: { open: [{ ref_id: "x" }] } });
  assert.deepEqual(await (await post("/v1/alpha/search", search)).json(), { ok: true });
  assert.equal(seen.at(-1).path, "/alpha/search");
  assert.deepEqual(JSON.parse(seen.at(-1).body), { ...JSON.parse(search), model: "gpt-main" });
  assert.deepEqual(logs.map((line) => line.trim()),
    ['model-router-search-model-rewrite:{"from":"custom/claude-test","to":"gpt-main"}']);

  await post("/v1/alpha/search", zstdCompressSync(Buffer.from(search)), { "content-encoding": "zstd" });
  assert.equal(seen.at(-1).encoding, undefined, "轉送的是解壓後的明文");
  assert.equal(JSON.parse(seen.at(-1).body).model, "gpt-main");

  // 模型目錄同步之後，下一次搜尋應自動選用新加入的 Sol。
  writeFileSync(catalogPath, JSON.stringify({ models: [...catalog.models, { slug: "gpt-6.2-sol", priority: 9 }] }));
  await post("/v1/alpha/search", search);
  assert.equal(JSON.parse(seen.at(-1).body).model, "gpt-6.2-sol");
  writeFileSync(catalogPath, JSON.stringify({ models: [...catalog.models, { slug: "gpt-6.2-sol" }, { slug: "gpt-6.10-sol" }] }));
  await post("/v1/alpha/search", search);
  assert.equal(JSON.parse(seen.at(-1).body).model, "gpt-6.10-sol");

  await post("/v1/alpha/search", JSON.stringify({ id: "s2", model: "gpt-6.2-sol" }));
  assert.equal(JSON.parse(seen.at(-1).body).model, "gpt-6.2-sol");

  for (const path of ["/v1/alpha/notes/v2/read_file", "/v1/alpha/history/v2/list_items"]) {
    const payload = JSON.stringify({ model: "custom/claude-test", path: "a", context: { session_id: "x" } });
    await post(path, payload);
    assert.equal(seen.at(-1).body, payload, path);
  }

  // 管理頁寫入 settings.json 的 searchModel 後，下一次搜尋立即改用，不必重新啟動。
  const settings = JSON.parse((await import("node:fs")).readFileSync(join(routerDir, "settings.json"), "utf8"));
  writeFileSync(join(routerDir, "settings.json"), JSON.stringify({ ...settings, searchModel: "gpt-reserve" }));
  await post("/v1/alpha/search", search);
  assert.equal(JSON.parse(seen.at(-1).body).model, "gpt-reserve");

  const health = await (await fetch(`${base}/healthz`)).json();
  assert.equal(health.stats.searchModelRewrites, 5);
});
