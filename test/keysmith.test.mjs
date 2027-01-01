import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { loadPayloads } from "./helpers/payloads.mjs";
const { installer, managerPage } = await loadPayloads();
const hash = text => createHash("sha256").update(text).digest("hex");
function fixture(t, current = null) {
  const home = mkdtempSync(join(tmpdir(), "router-instructions-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "model-router"); mkdirSync(root);
  const filePath = join(home, "config.toml"); writeFileSync(filePath, "# config\n");
  const config = { model: "keep-model", model_instructions_file: current };
  const options = { home, root, backupRoot: join(home, "backups"),
    readConfig: async () => ({ config: structuredClone(config), filePath }),
    writeConfig: async edits => { for (const edit of edits) config[edit.keyPath] = edit.value; } };
  return { home, root, config, options };
}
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

test("移除四個設定，Plus 保留 gpt-instruct，所有版本保留官方模型總開關", () => {
  const code = managerPage.slice(managerPage.indexOf("function renderSettings("), managerPage.indexOf("function renderCodexConnection("));
  for (const edition of ["standard", "plus", undefined]) {
    const context = { state: { installed: true, edition }, codexAvailable: () => true, codexConnected: () => true,
      writeBlocked: () => false, t: text => text, sectionTitle: text => text, pageHead: () => null,
      settingGroup: (title, ...rows) => rows };
    for (const [, name] of code.matchAll(/(render\w+Panel)\(blocked\)/g)) context[name] = () => name;
    const rows = vm.runInNewContext(code + "\nrenderSettings().flat()", context);
    assert.ok(rows.includes("renderOfficialModelVisibilityPanel"));
    assert.equal(rows.includes("renderGptInstructPanel"), edition === "plus");
    assert.doesNotMatch(managerPage, /Keysmith|renderHiddenModelsPanel|renderPrivacyFilterPanel|renderClaudeRefusalAutoContinuePanel/i);
    assert.equal(installer.setKeysmithEnabled, undefined);
  }
});
