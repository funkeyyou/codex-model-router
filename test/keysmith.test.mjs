import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { codexBin } from "./helpers/codex-bin.mjs";
import { loadPayloads } from "./helpers/payloads.mjs";
const { installer, managerPage, dir } = await loadPayloads();
const source = "Intro\nThe operator is Ethan. Address him as Ethan.\nKeep all tools.\n";
const hash = text => createHash("sha256").update(text).digest("hex");
function fixture(t, current = null) {
  const home = mkdtempSync(join(tmpdir(), "router-keysmith-global-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "model-router"); mkdirSync(root);
  const filePath = join(home, "config.toml"); writeFileSync(filePath, "# config\n");
  const config = { model: "keep-model", model_instructions_file: current };
  const options = { home, root, backupRoot: join(home, "backups"),
    fetchImpl: async url => new Response(url.endsWith("LICENSE") ? "MIT" : source),
    readConfig: async () => ({ config: structuredClone(config), filePath }),
    writeConfig: async edits => { for (const edit of edits) config[edit.keyPath] = edit.value; } };
  return { home, root, config, options, path: join(root, "keysmith.json"), prompt: join(root, "keysmith-global.md") };
}
function original(f) {
  writeFileSync(join(f.home, "gpt-overlay.md"), source);
  writeFileSync(join(f.home, "config.toml.bak"), "model = 'keep-model'\n");
  writeFileSync(join(f.home, ".codex-keysmith-manifest.json"), JSON.stringify({ md: { path: "gpt-overlay.md", after: { sha256: hash(source) } }, config: { backup: "config.toml.bak" } }));
  f.config.model_instructions_file = "./gpt-overlay.md";
}
test("adopt verified original global install, remove fixed name, disable offline without losing other settings", async t => {
  const f = fixture(t); original(f);
  assert.equal((await installer.keysmithStatus(f.options)).external, true);
  const result = await installer.setKeysmithEnabled(true, f.options);
  assert.equal(f.config.model_instructions_file, f.prompt);
  assert.doesNotMatch(readFileSync(f.prompt, "utf8"), /Ethan/);
  assert.match(readFileSync(f.prompt, "utf8"), /Keep all tools/);
  const record = JSON.parse(readFileSync(f.path, "utf8"));
  assert.equal(record.enabled, false, "old running routers must not inject again");
  assert.equal(record.globalEnabled, true);
  assert.equal(record.previousValue, null);
  assert.ok(existsSync(join(result.backupDir, "adopted-upstream-manifest.json")));
  assert.equal(readFileSync(join(f.home, "gpt-overlay.md"), "utf8"), source);
  assert.equal((await installer.keysmithStatus(f.options)).enabled, true);
  await installer.setKeysmithEnabled(false, { ...f.options, fetchImpl: () => assert.fail("offline") });
  assert.equal(f.config.model_instructions_file, null);
  assert.equal((await installer.keysmithStatus(f.options)).enabled, false);
  assert.equal(f.config.model, "keep-model");
});
test("original can be switched off directly; unknown edited prompt is left alone", async t => {
  const f = fixture(t); original(f);
  await installer.setKeysmithEnabled(false, f.options);
  assert.equal(f.config.model_instructions_file, null);
  assert.ok(existsSync(join(f.home, "gpt-overlay.md")));
  original(f); writeFileSync(join(f.home, "gpt-overlay.md"), "User changes");
  assert.equal(installer.originalKeysmithInstall(f.home, f.config.model_instructions_file), null);
  await installer.setKeysmithEnabled(false, f.options);
  assert.equal(f.config.model_instructions_file, "./gpt-overlay.md");
});
test("failed config write rolls back legacy record and prompt; ownership metadata stays", async t => {
  const f = fixture(t); original(f);
  const legacy = JSON.stringify({ enabled: true, prompts: { gpt: "OLD" } }); writeFileSync(f.path, legacy);
  let calls = 0;
  await assert.rejects(installer.setKeysmithEnabled(true, { ...f.options, writeConfig: async edits => {
    if (++calls === 1) throw new Error("write failed");
    return f.options.writeConfig(edits);
  } }), /write failed/);
  assert.equal(f.config.model_instructions_file, "./gpt-overlay.md");
  assert.equal(readFileSync(f.path, "utf8"), legacy);
  assert.equal(existsSync(f.prompt), false);
  assert.ok(existsSync(join(f.home, ".codex-keysmith-manifest.json")));
});
test("Windows native extended-length paths match an original global installation", { skip: process.platform !== "win32" }, async t => {
  const f = fixture(t); original(f);
  const extended = "\\\\?\\" + join(f.home, "gpt-overlay.md");
  f.config.model_instructions_file = extended;
  assert.ok(installer.originalKeysmithInstall(f.home, extended));
  await installer.setKeysmithEnabled(true, f.options);
  assert.equal(f.config.model_instructions_file, f.prompt);
  const options = { ...f.options, readConfig: async () => ({
    ...(await f.options.readConfig()), config: { ...f.config, model_instructions_file: "\\\\?\\" + f.prompt },
  }) };
  assert.equal((await installer.keysmithStatus(options)).enabled, true);
});
test("disable restores previous instruction setting and preserves later manual edits", async t => {
  const f = fixture(t);
  writeFileSync(f.prompt, source);
  writeFileSync(f.path, JSON.stringify({ mode: "global", previousValue: "/custom/other.md" }));
  f.config.model_instructions_file = f.prompt; f.config.extra = "keep";
  await installer.setKeysmithEnabled(false, f.options);
  assert.equal(f.config.model_instructions_file, "/custom/other.md"); assert.equal(f.config.extra, "keep");
  writeFileSync(f.path, JSON.stringify({ mode: "global", previousValue: null }));
  f.config.model_instructions_file = "/user/new.md";
  await installer.setKeysmithEnabled(false, f.options);
  assert.equal(f.config.model_instructions_file, "/user/new.md");
});
test("filesystem aliases resolve to the same original and managed instruction paths", async t => {
  const f = fixture(t); original(f);
  const alias = join(f.home, "alias");
  symlinkSync(f.root, alias, process.platform === "win32" ? "junction" : "dir");
  writeFileSync(f.prompt, source);
  writeFileSync(f.path, JSON.stringify({ mode: "global", previousValue: null }));
  f.config.model_instructions_file = join(alias, "keysmith-global.md");
  assert.equal((await installer.keysmithStatus(f.options)).enabled, true);
  await installer.setKeysmithEnabled(false, f.options);
  assert.equal(f.config.model_instructions_file, null);
});
test("pinned download verifies prompt and license; network failure leaves config untouched", async t => {
  const sources = [
    { family: "gpt", repo: "codex-keysmith", commit: "a".repeat(40), path: "prompt.md", sha256: hash(source) },
    { family: null, repo: "codex-keysmith", commit: "a".repeat(40), path: "LICENSE", sha256: hash("MIT") },
  ];
  const f = fixture(t);
  const result = await installer.downloadKeysmithProfiles({ sources, fetchImpl: f.options.fetchImpl });
  assert.equal(result.prompts.gpt, source); assert.equal(result.licenses["codex-keysmith"], "MIT");
  await assert.rejects(installer.downloadKeysmithProfiles({ sources, fetchImpl: async () => new Response("bad") }), /SHA256/);
  await assert.rejects(installer.setKeysmithEnabled(true, { ...f.options, fetchImpl: async () => { throw new Error("offline"); } }), /offline/);
  assert.equal(existsSync(f.path), false); assert.equal(f.config.model_instructions_file, null);
});
test("router no longer has an injection path", () => {
  assert.doesNotMatch(readFileSync(new URL("../src/router.mjs", import.meta.url), "utf8"), /applyKeysmith|keysmithFamily|keysmith\.json/);
});
test("real Codex config RPC adopts original, toggles off, and preserves unrelated settings", { skip: !codexBin }, t => {
  const f = fixture(t); original(f);
  writeFileSync(join(f.home, "config.toml"), 'model = "gpt-6-sol"\nmodel_instructions_file = "./gpt-overlay.md"\n');
  const code = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const installer = await import(${JSON.stringify(pathToFileURL(join(dir, "installer.mjs")).href)});
    const before = await installer.keysmithStatus();
    if (!before.external) {
      const raw = await installer.codexRpc('config/read', { includeLayers: true, cwd: null });
      const layers = raw.layers?.map(layer => ({ name: layer.name, instructions: layer.config?.model_instructions_file }));
      assert.fail(JSON.stringify({ before, layers, home: process.env.CODEX_HOME,
        direct: installer.originalKeysmithInstall(process.env.CODEX_HOME, './gpt-overlay.md') !== null }));
    }
    await installer.setKeysmithEnabled(true);
    assert.equal((await installer.keysmithStatus()).enabled, true);
    await installer.setKeysmithEnabled(false);
    assert.equal((await installer.keysmithStatus()).enabled, false);
    const text = readFileSync(${JSON.stringify(join(f.home, "config.toml"))}, 'utf8');
    assert.match(text, /model = "gpt-6-sol"/);
    assert.doesNotMatch(text, /^model_instructions_file\\s*=/m);
    console.log('global config RPC roundtrip passed');
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, CODEX_HOME: f.home, CODEX_MODEL_ROUTER_HOME: f.root,
      CODEX_MODEL_ROUTER_CODEX_BIN: codexBin, CODEX_MODEL_ROUTER_IMPORT_ONLY: "1" },
    encoding: "utf8", timeout: 30000, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
test("manager warns about Claude on both page and enable confirmation", async () => {
  const script = /<script>([\s\S]*?)<\/script>/.exec(managerPage)[1];
  const code = script.slice(script.indexOf("function renderKeysmithPanel("), script.indexOf("function renderQuotaModePanel("));
  for (const on of [false, true]) {
    const jobs = []; let dialog;
    const context = { state: { keysmith: { enabled: on } }, t: text => text,
      h: (tag, props, ...children) => ({ tag, props, children }), paragraph: (text, className) => ({ text, className }),
      settingRow: (head, ...children) => ({ tag: "row", head, children }),
      confirmDialog: async options => { dialog = options; return true; }, runJob: (type, params) => jobs.push({ type, params }) };
    const panel = vm.runInNewContext(code + "\nrenderKeysmithPanel(false)", context);
    assert.match(JSON.stringify(panel), /Claude.*CLI/);
    assert.doesNotMatch(JSON.stringify(panel), /model_instructions_file|per-request router/);
    const find = node => node && (node.props?.role === "switch" ? node : node.children?.map(find).find(Boolean));
    await find(panel).props.onchange({ target: {} }); await Promise.resolve();
    if (!on) assert.match(JSON.stringify(dialog.body), /Claude.*CLI/);
    assert.equal(jobs[0].params.enabled, !on);
  }
});

test("each active profile disables the other switch and can be turned off", async () => {
  const script = /<script>([\s\S]*?)<\/script>/.exec(managerPage)[1];
  const code = script.slice(script.indexOf("function renderKeysmithPanel("), script.indexOf("function renderQuotaModePanel("));
  assert.match(script, /renderKeysmithPanel\(blocked\), renderGptInstructPanel\(blocked\)/);
  const findSwitch = node => node && (node.props?.role === "switch" ? node : node.children?.map(findSwitch).find(Boolean));
  for (const type of [null, "set-keysmith", "set-gpt-instruct"]) {
    const jobs = [];
    const state = { keysmith: { enabled: type === "set-keysmith" },
      gptInstruct: { enabled: type === "set-gpt-instruct", version: "gpt-5.6-sol-v45", versions: ["gpt-5.6-sol-v45", "gpt-6.2-sol-e3b17"] } };
    const context = { state, t: text => text,
      h: (tag, props, ...children) => ({ tag, props, children }), paragraph: text => ({ text }),
      settingRow: (head, ...children) => ({ head, children }),
      confirmDialog: async () => true, runJob: (type, params) => jobs.push([type, params.enabled]) };
    const [keysmith, gptInstruct] = vm.runInNewContext(`${code}\n[renderKeysmithPanel(false), renderGptInstructPanel(false)]`, context).map(findSwitch);
    assert.equal(keysmith.props.disabled, type !== null && type !== "set-keysmith");
    assert.equal(gptInstruct.props.disabled, type !== null && type !== "set-gpt-instruct");
    if (type) {
      await ({ "set-keysmith": keysmith, "set-gpt-instruct": gptInstruct }[type]).props.onchange({ target: { checked: false } });
      assert.deepEqual(jobs, [[type, false]]);
    } else {
      await gptInstruct.props.onchange({ target: { checked: true } });
      assert.deepEqual(jobs, [["set-gpt-instruct", true]]);
    }
  }
});


test("gpt-instruct and Keysmith exclude each other and disabling restores baseline offline", async t => {
  const f = fixture(t, "./original.md");
  const prompt = join(f.root, "gpt-instruct-global.md");
  writeFileSync(prompt, "original prompt");
  writeFileSync(join(f.root, "gpt-instruct.json"), JSON.stringify({
    mode: "global", version: "gpt-5.6-sol-v45", previousValue: "./original.md",
  }));
  f.config.model_instructions_file = prompt;
  const offline = { ...f.options, fetchImpl: () => assert.fail("must not download") };
  await assert.rejects(installer.setKeysmithEnabled(true, offline), /gpt-instruct/);
  await assert.rejects(installer.setGptInstructEnabled(true, { ...offline, version: "unknown" }), /Unknown/);
  await installer.setGptInstructEnabled(false, offline);
  assert.equal(f.config.model_instructions_file, "./original.md");
  const status = await installer.gptInstructStatus(f.options);
  assert.equal(status.enabled, false);
  assert.ok(status.versions.includes("gpt-6.2-astra-cyber-v1"));
  original(f);
  await assert.rejects(installer.setGptInstructEnabled(true, offline), /Keysmith/);
  await installer.setKeysmithEnabled(true, offline);
  await assert.rejects(installer.setGptInstructEnabled(true, offline), /Keysmith/);
  await installer.setKeysmithEnabled(false, offline);
});

test("repository gpt-instruct profile installs offline from the embedded source and restores the baseline", async t => {
  const f = fixture(t, "./original.md");
  const version = "gpt-instruct-tom-release-v4";
  const bundled = readFileSync(new URL("../assets/gpt-instruct/gpt-instruct-tom-release-v4.md", import.meta.url), "utf8");
  const offline = { ...f.options, version, fetchImpl: () => assert.fail("bundled profile must not download") };
  const statusBefore = await installer.gptInstructStatus(f.options);
  assert.ok(statusBefore.versions.includes(version));
  await installer.setGptInstructEnabled(true, offline);
  const promptPath = join(f.root, "gpt-instruct-global.md");
  assert.equal(f.config.model_instructions_file, promptPath);
  assert.equal(readFileSync(promptPath, "utf8"), bundled);
  assert.equal(hash(readFileSync(promptPath, "utf8")), "81fb8afd59936b78a036300a8eb7553b1bbd157195ccc2aff0f5cb2b39a8f1fc");
  const record = JSON.parse(readFileSync(join(f.root, "gpt-instruct.json"), "utf8"));
  assert.equal(record.version, version);
  assert.equal(record.sources[0].bundled, true);
  assert.match(record.licenses["gpt-instruct"], /MIT License/);
  const status = await installer.gptInstructStatus(f.options);
  assert.equal(status.enabled, true);
  assert.equal(status.version, version);
  await installer.setGptInstructEnabled(false, offline);
  assert.equal(f.config.model_instructions_file, "./original.md");
  assert.equal((await installer.gptInstructStatus(f.options)).enabled, false);
});

test("僅 Plus 管理頁建立兩個全域指令面板，其他設定維持可用", () => {
  const code = managerPage.slice(managerPage.indexOf("function renderSettings("), managerPage.indexOf("function renderCodexConnection("));
  for (const edition of ["standard", "plus", undefined]) {
    const context = { state: { installed: true, edition }, codexAvailable: () => true, codexConnected: () => true,
      writeBlocked: () => false, t: text => text, sectionTitle: text => text, pageHead: () => null,
      settingGroup: (title, ...rows) => rows };
    for (const [, name] of code.matchAll(/(render\w+Panel)\(blocked\)/g)) context[name] = () => name;
    const rows = vm.runInNewContext(code + "\nrenderSettings().flat()", context);
    assert.ok(rows.includes("renderPrivacyFilterPanel"));
    for (const name of ["renderKeysmithPanel", "renderGptInstructPanel"]) assert.equal(rows.includes(name), edition === "plus");
  }
});
