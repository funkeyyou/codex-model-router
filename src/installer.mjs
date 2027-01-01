import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  cpSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, isIP } from "node:net";
import { homedir, release as osRelease, tmpdir } from "node:os";
import { Writable } from "node:stream";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { inflateRawSync } from "node:zlib";

const INSTALLER_VERSION = "1.59.0";
export const CLAUDE_CLI_MIN_VERSION = "2.1.280";
const isWindows = process.platform === "win32";
// 憑證儲存：macOS 走鑰匙圈；Windows 走 DPAPI（CurrentUser 範圍）加密檔。
const secretStoreLabel = isWindows ? "Windows 憑證保護（DPAPI）" : "macOS 鑰匙圈";
// 常駐方式：macOS 走 LaunchAgent；Windows 走工作排程器（登入時觸發）。
const serviceKindLabel = isWindows ? "Windows 排程工作" : "LaunchAgent";
const desktopAppName = isWindows ? "Codex 桌面版" : "ChatGPT Desktop";
const PROVIDER_ID = "compat_router";
const OFFICIAL_BASE_URL = "https://chatgpt.com/backend-api/codex";
const DEFAULT_RELEASES_URL =
  "https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/releases.json";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_DESCRIPTIONS = {
  low: "響應較快，使用較少推理",
  medium: "平衡響應速度與推理深度",
  high: "為複雜任務提供更深入的推理",
  xhigh: "為高難度任務提供超高推理深度",
  max: "最高推理深度",
  ultra: "由 Codex 主動分派子 Agent 平行工作",
  persistent: "持續執行長時間任務，等待後自動接續",
};

const env = process.env;
const cliArgs = process.argv.slice(2);
const plusRequested = cliArgs.includes("--plus");
const requestedAction = cliArgs.find(arg => arg !== "--plus")?.toLowerCase() ?? null;
// 外殼傳來的是 $0，照 README 執行 `bash codex-model-router.sh` 時只是相對路徑；背景管理程序
// 由 launchd 啟動，工作目錄不同，相對路徑會找不到檔案。一開始就轉成絕對路徑。
const scriptPath = env.CODEX_MODEL_ROUTER_SCRIPT_PATH ? resolve(env.CODEX_MODEL_ROUTER_SCRIPT_PATH) : undefined;
const nodeBin = env.CODEX_MODEL_ROUTER_NODE_BIN;
const homeDir = env.HOME || homedir();
const codexHome = resolve(env.CODEX_HOME || join(homeDir, ".codex"));
const installRoot = resolve(
  env.CODEX_MODEL_ROUTER_HOME || join(codexHome, "model-router"),
);
const backupsRoot = resolve(join(codexHome, "backups", "model-router"));
const launchAgentsDir = resolve(
  env.CODEX_MODEL_ROUTER_LAUNCH_AGENTS_DIR ||
    join(homeDir, "Library", "LaunchAgents"),
);
const manifestPath = join(installRoot, "install.json");
const routerPath = join(installRoot, "router.mjs");
const bridgePath = join(installRoot, "claude-bridge.mjs");
const chatBridgePath = join(installRoot, "chat-bridge.mjs");
const claudeCliPath = join(installRoot, "claude-cli.mjs");
const agyPath = join(installRoot, "antigravity-cli.mjs");
const claudeDesktopPath = join(installRoot, "claude-desktop.mjs");
const claudeDesktopConfigPath = join(installRoot, "claude-desktop.json");
const claudeDesktopBackupPath = join(backupsRoot, "claude-desktop-active.json");
const settingsPath = join(installRoot, "settings.json");
const catalogPath = join(installRoot, "models.json");
const apiKeyCatalogPath = join(installRoot, "models-api-key.json");
// 備用 API Key 清單（只有鑰匙圈項目名稱與 Key 末四碼，沒有 Key 本身）。路由器依修改時間重讀。
const keyPoolPath = join(installRoot, "key-pool.json");
const logPath = join(installRoot, "router.err.log");
const relaySkillRoot = join(codexHome, "skills", "router-imagegen");
const RELAY_IMAGEGEN_OWNER = "codex-model-router";
export const RELAY_IMAGE_MODELS = [
  { id: "gpt-image-2", label: "Image 2", description: "上一代圖片模型，適合既有流程與相容需求。" },
  { id: "gpt-image-2.5-sunburst", label: "Image 2.5 Sunburst", description: "偏重編輯精準度，適合精細改圖與需保留原圖細節的工作。" },
  { id: "gpt-image-2.5-flare", label: "Image 2.5 Flare", description: "偏重速度，適合一般生圖與快速迭代。" },
  { id: "gpt-image-2.6-sunburst", label: "Image 2.6 Sunburst", description: "Sunburst 新一代：偏重編輯精準度，適合精細改圖與需保留原圖細節的工作。" },
  { id: "gpt-image-2.6-flare", label: "Image 2.6 Flare", description: "Flare 新一代：偏重速度，適合一般生圖與快速迭代。" },
  { id: "gemini-nano-banana-2.1", label: "Nano Banana 2.1", description: "Google 目前的主力生圖模型：速度快、成本低，畫質、文字渲染與多輪改圖一致性都比 Nano Banana 2 好。" },
  { id: "gemini-3-pro-image", label: "Nano Banana Pro", description: "Google 品質最高的生圖模型：適合複雜構圖、精準文字、品牌一致性與精細控制，較慢也較貴。" },
  { id: "gemini-3.1-flash-image", label: "Nano Banana 2", description: "上一代主力：兼顧速度、4K 輸出與多張參考圖的一致性。" },
  { id: "gemini-3.1-flash-lite-image", label: "Nano Banana 2 Lite", description: "最快、最便宜，適合大量出圖；不擅長多張參考圖或連續改圖。" },
  { id: "gemini-2.5-flash-image", label: "Nano Banana", description: "初代舊型號，適合既有流程；Google 建議改用 Nano Banana 2 Lite。" },
];
const RELAY_IMAGE_MODE_LABELS = { images: "通用", "ark-task": "Ark", chat: "Chat", gemini: "Gemini 原生" };
// 管理頁與終端選單的顯示順序：新版在前。
const RELAY_IMAGE_DISPLAY_ORDER = ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2"];
export function relayImageKnownChoices() {
  const rank = (id) => { const index = RELAY_IMAGE_DISPLAY_ORDER.indexOf(id); return index < 0 ? RELAY_IMAGE_DISPLAY_ORDER.length : index; };
  return RELAY_IMAGE_MODELS.map((model, index) => ({ model, index }))
    .sort((a, b) => rank(a.model.id) - rank(b.model.id) || a.index - b.index).map(({ model }) => model);
}
// 供應商清單偵測到、不在已知清單的生圖模型（與 imagegen.mjs 的規則相同）。
const DETECTED_IMAGE_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export function looksLikeImageModel(name) {
  return typeof name === "string" && /(?:^|[-_.])image(?:[-_.]|$)|banana|imagen|dall-e/i.test(name);
}
export function isRelayImageModelId(id) {
  return RELAY_IMAGE_MODELS.some((model) => model.id === id) ||
    (typeof id === "string" && DETECTED_IMAGE_ID.test(id) && looksLikeImageModel(id));
}
function isGeminiImageId(id) {
  return String(id).startsWith("gemini-") || (!RELAY_IMAGE_MODELS.some((model) => model.id === id) && /gemini|banana|imagen/i.test(String(id)));
}
export function relayImageModelInfo(id) {
  return RELAY_IMAGE_MODELS.find((model) => model.id === id) ||
    { id, label: id, description: "由供應商模型清單偵測到；特性未知，尺寸與品質交給上游決定。", detected: true };
}
// 技能內容用英文：Codex 的系統提示與內建 imagegen 技能都是英文，英文指示對模型最明確。
const RELAY_IMAGE_SKILL_NOTES = {
  "gpt-image-2": "Previous-generation model for existing workflows and compatibility.",
  "gpt-image-2.5-sunburst": "Optimized for editing precision; best for detailed edits that must keep source details.",
  "gpt-image-2.5-flare": "Optimized for speed; best for general generation and fast iteration.",
  "gpt-image-2.6-sunburst": "Newer Sunburst: optimized for editing precision; best for detailed edits that must keep source details.",
  "gpt-image-2.6-flare": "Newer Flare: optimized for speed; best for general generation and fast iteration.",
  "gemini-nano-banana-2.1": "Google's current main image model: fast and low-cost, with better quality, text rendering and multi-turn edit consistency than Nano Banana 2.",
  "gemini-3-pro-image": "Google's highest-quality image model: complex compositions, accurate in-image text, brand consistency and fine control; slower and more expensive.",
  "gemini-3.1-flash-image": "Previous main model: balances speed, 4K output and consistency across several reference images.",
  "gemini-3.1-flash-lite-image": "Fastest and cheapest, for high volume; weak with several references or repeated edits.",
  "gemini-2.5-flash-image": "Original legacy model for existing workflows; Google recommends Nano Banana 2 Lite instead.",
};
function relayImageSkillNote(model) {
  return RELAY_IMAGE_SKILL_NOTES[model.id] ||
    "Detected from the provider's model list; capabilities unknown, size and quality are left to the provider.";
}
const installHash = createHash("sha256")
  .update(codexHome)
  .digest("hex")
  .slice(0, 10);
const launchLabel = `com.openai.codex.model-router.${installHash}`;
const plistPath = join(launchAgentsDir, `${launchLabel}.plist`);
// Windows：以工作排程器取代 LaunchAgent。wscript 屬 GUI 子系統不會開主控台，
// 由它跑一個「執行 → 等結束 → 重跑」的迴圈，等同 launchd 的 KeepAlive。
const taskName = `CodexModelRouter-${installHash}`;
const taskXmlPath = join(installRoot, "service-task.xml");
// 守護迴圈用 JScript 寫。1.22.5 以前是 VBScript，但微軟預計約 2027 年起預設停用
// VBScript（改為選用功能），屆時新裝的服務會起不來；JScript 引擎不在這次淘汰範圍內。
const launcherPath = join(installRoot, "router-launcher.js");
const legacyLauncherVbsPath = join(installRoot, "router-launcher.vbs");
// 憑證放在 installRoot 之外：安裝失敗時 installRoot 會整個被封存搬走，
// 但已存好的金鑰應該像鑰匙圈項目一樣留著。
const credentialsRoot = resolve(
  env.CODEX_MODEL_ROUTER_CREDENTIALS_DIR ||
    join(codexHome, "model-router-credentials"),
);
const serviceName = isWindows ? taskName : launchLabel;
const testMode = env.CODEX_MODEL_ROUTER_TEST_MODE === "1";
const assumeYes = env.CODEX_MODEL_ROUTER_YES === "1";
const releasesUrl = env.CODEX_MODEL_ROUTER_RELEASES_URL || DEFAULT_RELEASES_URL;
let releaseCatalogPromise = null;
let releaseCatalogLoadedAt = 0;
// 網頁管理介面執行期間沒有人在終端回答問題；任何流程若走到提問，直接當成程式錯誤，
// 不能讓背景工作卡在等待 stdin。
let managerMode = false;
let pickerSyncCompleted = false;

function fail(message) {
  throw new Error(message);
}

function printHeading(message) {
  console.log(`\n${message}`);
}

function timestamp() {
  return new Date().toISOString().replaceAll(":", "-").replace(".", "-");
}

function ensureDirectory(path, mode = 0o700) {
  mkdirSync(path, { recursive: true, mode });
  chmodSync(path, mode);
}

function writeJsonAtomic(path, value, mode = 0o600) {
  const temporaryPath = `${path}.tmp-${process.pid}`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    mode,
  });
  renameSync(temporaryPath, path);
  chmodSync(path, mode);
  if (path === catalogPath) {
    writeJsonAtomic(apiKeyCatalogPath, apiKeyCatalog(value, readSettingsIfExists().classicSubagents === true), mode);
  }
}

export function apiKeyCatalog(catalog, classicSubagents = false) {
  // 桌面版可用 includeHidden:true 讀取目錄；只標成 hide 仍會被列出。
  // API Key 模式沒有官方推理權限，專用目錄只保留自訂項目，原始目錄留作帳號模式還原。
  const custom = catalog.models.filter(model => String(model.slug).startsWith("custom/"));
  // Codex 拒絕空的 model_catalog_json；尚未添加模型時保留隱藏目錄供初始化使用。
  const models = custom.length ? custom : catalog.models.map(model => ({ ...model, visibility: "hide" }));
  return {
    ...catalog,
    models: classicSubagents
      ? models.map(model => (model?.multi_agent_version === "v1" ? model : { ...model, multi_agent_version: "v1" }))
      : models,
  };
}

function shell(command, args, options = {}) {
  // 有 input 時 stdin 必須是管線：spawnSync 對 "ignore" 的 stdio[0] 會直接
  // 丟掉 input，子行程只會讀到空字串。
  const defaultStdio = options.input != null
    ? ["pipe", "pipe", "pipe"]
    : ["ignore", "pipe", "pipe"];
  const result = spawnSync(command, args, {
    // Windows 的 schtasks、reg、where 等原生工具輸出到管線時用的是系統代碼頁
    // （簡中 GBK、繁中 Big5…），不是 UTF-8；直接當 UTF-8 讀，錯誤訊息就成了亂碼。
    // 先取原始位元組，再由 decodeWindowsOutput 判斷。
    encoding: isWindows ? "buffer" : "utf8",
    stdio: options.stdio ?? defaultStdio,
    env: options.env ?? env,
    cwd: options.cwd,
    // 有 input 時 spawnSync 會自動把 stdio[0] 換成管線。字串一律先轉成 UTF-8 位元組：
    // spawnSync 會拿 encoding 轉換字串 input，而 Windows 這裡的 encoding 是 "buffer"，
    // 直接傳字串會丟出 Unknown encoding: buffer（1.44.7 的 API Key 保存就是這樣壞掉的）。
    input: typeof options.input === "string" ? Buffer.from(options.input, "utf8") : options.input,
    windowsHide: options.windowsHide ?? true,
  });
  if (isWindows) {
    if (Buffer.isBuffer(result.stdout)) result.stdout = decodeWindowsOutput(result.stdout);
    if (Buffer.isBuffer(result.stderr)) result.stderr = decodeWindowsOutput(result.stderr);
  }
  if (options.allowFailure !== true && result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    fail(`${command} 執行失敗${detail ? `：${detail}` : ""}`);
  }
  return result;
}

// 測試用：直接驗證 shell() 的 input 與輸出解碼。
export { shell as runShellForTest };

// Windows 代碼頁 → TextDecoder 標籤。Node 內建完整 ICU，這些都能解。
const WINDOWS_CODEPAGE_LABELS = new Map([
  [65001, "utf-8"],
  [936, "gbk"],
  [54936, "gb18030"],
  [950, "big5"],
  [932, "shift_jis"],
  [949, "euc-kr"],
  [866, "ibm866"],
  [874, "windows-874"],
  [1250, "windows-1250"],
  [1251, "windows-1251"],
  [1252, "windows-1252"],
  [1253, "windows-1253"],
  [1254, "windows-1254"],
  [1255, "windows-1255"],
  [1256, "windows-1256"],
  [1257, "windows-1257"],
  [1258, "windows-1258"],
]);

let cachedWindowsCodepages = null;

// 主控台程式導向管線時多半用 OEM 代碼頁，少數用 ANSI；中日韓系統兩者相同。
// 從登錄檔讀，不靠 chcp：chcp 反映的是目前主控台，GUI 啟動的安裝器未必有主控台。
function windowsCodepages() {
  if (cachedWindowsCodepages) return cachedWindowsCodepages;
  const codepages = [];
  for (const name of ["OEMCP", "ACP"]) {
    const result = spawnSync(
      "reg.exe",
      ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", name],
      { encoding: "latin1", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    const match = String(result.stdout || "").match(new RegExp(`${name}\\s+REG_SZ\\s+(\\d+)`));
    if (match) codepages.push(Number(match[1]));
  }
  cachedWindowsCodepages = codepages;
  return codepages;
}

// 合法的 UTF-8（含純 ASCII）原樣採用：PowerShell 子行程與已 chcp 65001 的主控台都輸出 UTF-8。
// 不合法才改用系統代碼頁；GBK、Big5 的中文位元組幾乎不可能恰好是合法 UTF-8。
export function decodeWindowsOutput(buffer, codepages = null) {
  if (!buffer || buffer.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    // 落到系統代碼頁。
  }
  for (const codepage of codepages ?? windowsCodepages()) {
    const label = WINDOWS_CODEPAGE_LABELS.get(codepage);
    if (!label || label === "utf-8") continue;
    try {
      return new TextDecoder(label, { fatal: true }).decode(buffer);
    } catch {
      // 試下一個代碼頁。
    }
  }
  return buffer.toString("utf8");
}

function findExecutable(candidates) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function commandPath(name) {
  const result = isWindows
    ? shell("where.exe", [name], { allowFailure: true })
    : shell("/usr/bin/which", [name], { allowFailure: true });
  if (result.status !== 0) return null;
  // where.exe 可能一次回多行，取第一個命中。
  const first = (result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return first || null;
}

// --- Windows 專用小工具 ----------------------------------------------------
// 一律用 -EncodedCommand 傳腳本，免去跨層引號逸出的問題。
// 這些子行程一律非互動：需要使用者輸入的部分留在本行程做，避免兩邊搶主控台。
// $ProgressPreference 要關，否則 Add-Type 的進度條會蓋掉畫面。
function powershell(script, options = {}) {
  const full = `$ProgressPreference = 'SilentlyContinue'\n${script}`;
  const encoded = Buffer.from(full, "utf16le").toString("base64");
  return shell(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encoded,
    ],
    options,
  );
}

function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

// --- 代理環境變數與本機路由器 ----------------------------------------------------
// Codex 會遵守 ALL_PROXY / HTTPS_PROXY / HTTP_PROXY；NO_PROXY 沒排除本機時，連 127.0.0.1 的路由器
// 也會先送去代理。代理沒開就是 os error 10061，模型清單也拿不到而退回官方清單。
const PROXY_ENV_NAMES = ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY"];
const LOCAL_BYPASS_HOSTS = ["localhost", "127.0.0.1", "::1"];

function envValue(vars, name) {
  const value = vars?.[name] ?? vars?.[name.toLowerCase()];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function redactProxyUrl(value) {
  return String(value).replace(/\/\/[^/@\s]*@/, "//***@");
}

function bypassCovers(entries, host) {
  return entries.some((entry) => entry === "*" || entry === host ||
    (host === "::1" && entry === "[::1]") ||
    (host === "127.0.0.1" && (entry === "127.0.0.0/8" || entry === "127.0.0.1/32")));
}

// 純函式：傳入環境變數（名稱大小寫皆可），回傳需要補上的 NO_PROXY；不需要時回傳 null。
export function localProxyBypassPlan(vars) {
  const proxies = PROXY_ENV_NAMES.map((name) => [name, envValue(vars, name)]).filter(([, value]) => value);
  if (proxies.length === 0) return null;
  const current = envValue(vars, "NO_PROXY") || "";
  const entries = current.split(/[,;\s]+/).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const missing = LOCAL_BYPASS_HOSTS.filter((host) => !bypassCovers(entries, host));
  if (missing.length === 0) return null;
  const kept = current.split(/[,;\s]+/).map((entry) => entry.trim()).filter(Boolean);
  return {
    proxies: proxies.map(([name, value]) => `${name}=${redactProxyUrl(value)}`),
    previous: current || null,
    missing,
    noProxy: [...kept, ...missing].join(","),
  };
}

function readWindowsUserProxyEnv() {
  const names = [...PROXY_ENV_NAMES, "NO_PROXY"];
  const script = `$r=@{}; foreach($n in @(${names.map(psQuote).join(",")})){ $v=[Environment]::GetEnvironmentVariable($n,'User'); if(-not $v){ $v=[Environment]::GetEnvironmentVariable($n,'Machine') }; if($v){ $r[$n]=[string]$v } }; $r | ConvertTo-Json -Compress`;
  const result = powershell(script, { allowFailure: true });
  if (result.status !== 0) return null;
  try { return JSON.parse(String(result.stdout || "").trim() || "{}"); } catch { return null; }
}

function writeWindowsUserNoProxy(value) {
  const result = powershell(`[Environment]::SetEnvironmentVariable('NO_PROXY', ${psQuote(value)}, 'User')`, { allowFailure: true });
  return result.status === 0;
}

let localProxyBypassChecked = false;
// 偵測到代理但沒排除本機時：Windows 自動在使用者環境變數補上 NO_PROXY；其他平台只提醒。
// 本行程也一併補上，讓安裝器接著啟動的 Codex 能直接連到路由器。
export function ensureLocalProxyBypass({
  platform = process.platform,
  processEnv = env,
  readPersistent = platform === "win32" ? readWindowsUserProxyEnv : null,
  writePersistent = platform === "win32" ? writeWindowsUserNoProxy : null,
  log = (line) => console.log(line),
} = {}) {
  const results = { persisted: null, process: null };
  const processPlan = localProxyBypassPlan(processEnv);
  if (processPlan) {
    delete processEnv.no_proxy;
    processEnv.NO_PROXY = processPlan.noProxy;
    results.process = processPlan;
  }
  const persistentPlan = readPersistent ? localProxyBypassPlan(readPersistent() || {}) : null;
  if (persistentPlan && writePersistent) {
    const ok = writePersistent(persistentPlan.noProxy);
    results.persisted = { ...persistentPlan, ok };
    log("");
    log(`偵測到代理環境變數 ${persistentPlan.proxies.join("、")}，但 NO_PROXY 沒有排除本機。`);
    log("Codex 連本機路由器時也會先走代理；代理沒開時會出現 os error 10061，模型選單也會退回官方模型。");
    if (ok) {
      log(`已在使用者環境變數設定 NO_PROXY=${persistentPlan.noProxy}${persistentPlan.previous ? `（原本為 ${persistentPlan.previous}）` : ""}；對外連線仍照常走代理。`);
      log("請完全退出並重新打開 Codex 桌面版，新的環境變數才會生效。");
    } else {
      log(`自動設定失敗，請在 PowerShell 執行：[Environment]::SetEnvironmentVariable('NO_PROXY','${persistentPlan.noProxy}','User')，再完全退出並重新打開 Codex 桌面版。`);
    }
  } else if (processPlan && platform !== "win32") {
    log("");
    log(`偵測到代理環境變數 ${processPlan.proxies.join("、")}，但 NO_PROXY 沒有排除本機；本次安裝已暫時補上。`);
    log(`請在 shell 設定檔（例如 ~/.zshrc）加上 export NO_PROXY="${processPlan.noProxy}"，否則 Codex 連本機路由器時會走代理而失敗。`);
  }
  return results;
}

function checkLocalProxyBypass() {
  if (localProxyBypassChecked || testMode) return;
  localProxyBypassChecked = true;
  try { ensureLocalProxyBypass(); }
  catch (error) { console.error(`檢查代理設定時發生錯誤：${error.message}`); }
}

// Windows 沒有 POSIX 權限位元；把檔案 ACL 收成只有本人可存取。
function restrictAcl(path) {
  if (!isWindows || !existsSync(path) || !env.USERNAME) return;
  shell(
    "icacls.exe",
    [path, "/inheritance:r", "/grant:r", `${env.USERNAME}:(F)`],
    { allowFailure: true, stdio: ["ignore", "ignore", "ignore"] },
  );
}

// Windows 的「下載」可以被搬到別的磁碟，而且相當常見；固定用
// %USERPROFILE%\Downloads 會把生成的圖寫到使用者根本不會去看的舊位置。
// 真正的來源是已知資料夾的登錄項，讀不到就退回預設。
//
// 必須用 String.raw：一般字串裡的 \S、\M 不是跳脫字元，反斜線會被 JS 靜默吃掉，
// 查的就變成不存在的 HKCU:SOFTWAREMicrosoft...——1.22.5 以前正是如此，偵測從未成功。
export const USER_SHELL_FOLDERS_KEY =
  String.raw`HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`;
const DOWNLOADS_FOLDER_GUID = "{374DE290-123F-4565-9164-39C4925E467B}";

function windowsDownloadsDir() {
  const result = powershell(
    [
      `$value = (Get-ItemProperty -LiteralPath ${psQuote(USER_SHELL_FOLDERS_KEY)} -Name ${psQuote(DOWNLOADS_FOLDER_GUID)}).${psQuote(DOWNLOADS_FOLDER_GUID)}`,
      "[Environment]::ExpandEnvironmentVariables($value)",
    ].join("\n"),
    { allowFailure: true },
  );
  if (result.status !== 0) return null;
  return (result.stdout || "").trim() || null;
}

// 舊版偵測必定失敗，於是把預設的 %USERPROFILE%\Downloads 寫進了 settings。
// 仍是那個預設值、而「下載」其實已搬到別處時，視為當年偵測失敗的結果，改用實際位置；
// 其他任何值都當成使用者自己設定的，一律保留。回傳 null 表示不需要改。
export function migratedImageOutputDir(previous, knownFolder, defaultDir) {
  // 只有 Windows 會用到：以 Windows 規則比較（不分大小寫、忽略結尾的分隔符號），
  // 在其他平台跑測試時結果也一樣。
  const same = (a, b) => win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
  if (typeof previous !== "string" || !previous || !same(previous, defaultDir)) return null;
  if (typeof knownFolder !== "string" || !knownFolder || same(knownFolder, defaultDir)) return null;
  return knownFolder;
}

// 生成的圖預設落在使用者的「下載」。明確寫進 settings 讓它看得見也改得動；
// 使用者若已經改過就沿用，重新安裝不該把它蓋掉。
function resolveImageOutputDir() {
  const defaultDir = join(homeDir, "Downloads");
  const knownFolder = isWindows ? windowsDownloadsDir() : null;
  if (existsSync(settingsPath)) {
    try {
      const previous = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (typeof previous.imageOutputDir === "string" && previous.imageOutputDir) {
        return migratedImageOutputDir(previous.imageOutputDir, knownFolder, defaultDir) ||
          previous.imageOutputDir;
      }
    } catch {}
  }
  return knownFolder || defaultDir;
}

function listDirectories(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
  } catch {
    return [];
  }
}

// %LOCALAPPDATA%\OpenAI\Codex\bin 會同時留著多個版本的雜湊子目錄，取最新的。
function newestNested(directory, relativePath) {
  const matches = [];
  for (const entry of listDirectories(directory)) {
    const candidate = join(directory, entry.name, relativePath);
    try {
      matches.push({ path: candidate, mtime: statSync(candidate).mtimeMs });
    } catch {}
  }
  matches.sort((a, b) => b.mtime - a.mtime);
  return matches.map((match) => match.path);
}

function localAppData() {
  return env.LOCALAPPDATA || join(homeDir, "AppData", "Local");
}

// Codex 執行檔：macOS 在 App bundle 裡；Windows 的 MSIX 主體因 WindowsApps 的
// ACL 不能直接執行，但應用程式會在 %LOCALAPPDATA%\OpenAI\Codex\bin 留可執行副本。
function codexCandidates() {
  if (!isWindows) {
    return [
      env.CODEX_MODEL_ROUTER_CODEX_BIN,
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      "/Applications/ChatGPT.app/Contents/Resources/codex",
      commandPath("codex"),
    ];
  }
  const codexBinDir = join(localAppData(), "OpenAI", "Codex", "bin");
  const npmVendor = join(
    env.APPDATA || join(homeDir, "AppData", "Roaming"),
    "npm",
    "node_modules",
    "@openai",
    "codex",
    "vendor",
  );
  return [
    env.CODEX_MODEL_ROUTER_CODEX_BIN,
    ...newestNested(codexBinDir, "codex.exe"),
    join(codexBinDir, "codex.exe"),
    join(codexHome, "plugins", ".plugin-appserver", "codex.exe"),
    ...newestNested(npmVendor, join("codex", "codex.exe")),
    commandPath("codex.exe"),
  ];
}

const codexBin = testMode && env.CODEX_MODEL_ROUTER_TEST_NO_CODEX === "1" ? null : findExecutable(codexCandidates());

// 舊版安裝都接入 Codex；新安裝沒有 Codex 時只建立獨立路由服務。
// 用持久標記判斷，避免日後安裝 Codex 就意外改寫它的設定。
export function codexIntegrationEnabled(manifest = readManifest(), available = Boolean(codexBin)) {
  return manifest ? manifest.codexIntegration !== false : available;
}

function requireCodex() {
  if (!codexBin) fail(`未找到 Codex CLI，請先安裝 ${desktopAppName} 或 Codex CLI。`);
}

function requireCodexIntegration() {
  requireCodex();
  if (readManifest() && !codexIntegrationEnabled()) fail("請先在 Codex設定中連接 Codex。");
}

function readRoutingUserConfig() {
  return codexIntegrationEnabled() ? readUserConfig() : Promise.resolve({ config: {}, filePath: null });
}

function readManifest() {
  if (!existsSync(manifestPath)) return null;
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

// 只安裝網頁管理頁（尚未連接供應商）時的記錄：版本與 Codex 入口的回退資料。
// 完整安裝後這些資料改存在 install.json，這份記錄隨即刪除。
const managerRecordPath = join(installRoot, "manager-install.json");
function readManagerRecord() {
  if (!existsSync(managerRecordPath)) return null;
  try { return JSON.parse(readFileSync(managerRecordPath, "utf8")); } catch { return null; }
}

// 首次啟動可能只安裝管理頁。兩種紀錄都以缺少 edition 辨認分版前的安裝，
// 不依賴全域指令的開關狀態。已明確選定的 Standard 只在指定 Plus 時升級。
export function resolveEdition(record, requestPlus = false) {
  if (requestPlus || record?.edition === "plus") return "plus";
  if (record?.version && !Object.hasOwn(record, "edition")) return "plus";
  return "standard";
}

function extractRouterSource() {
  if (!scriptPath || !existsSync(scriptPath)) {
    fail("無法讀取安裝器原始檔。" );
  }
  // .ps1 版本同樣內嵌這段負載；正規化換行讓兩種容器共用同一組標記。
  const source = readFileSync(scriptPath, "utf8").replaceAll("\r\n", "\n");
  const marker = "__CODEX_MODEL_ROUTER_ROUTER_JS__\n";
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) fail("安裝器中缺少內嵌路由器程式碼。" );
  const routerSource = source.slice(markerIndex + marker.length);
  const endMarker = "\n__CODEX_MODEL_ROUTER_BRIDGE_JS__";
  const endIndex = routerSource.lastIndexOf(endMarker);
  return endIndex < 0 ? routerSource : routerSource.slice(0, endIndex);
}

function loadBridgeSource() {
  if (!scriptPath || !existsSync(scriptPath)) {
    fail("無法讀取安裝器原始檔。" );
  }
  const source = readFileSync(scriptPath, "utf8").replaceAll("\r\n", "\n");
  const marker = "__CODEX_MODEL_ROUTER_BRIDGE_JS__\n";
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) fail("安裝器中缺少內嵌 Claude 轉譯程式碼。" );
  const bridgeSource = source.slice(markerIndex + marker.length);
  const endMarker = "\n__CODEX_MODEL_ROUTER_CHAT_JS__";
  const endIndex = bridgeSource.lastIndexOf(endMarker);
  return endIndex < 0 ? bridgeSource : bridgeSource.slice(0, endIndex);
}

function loadChatBridgeSource() {
  if (!scriptPath || !existsSync(scriptPath)) {
    fail("無法讀取安裝器原始檔。" );
  }
  const source = readFileSync(scriptPath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_CHAT_JS__\n";
  const start = source.indexOf(marker);
  const end = source.lastIndexOf("\n__CODEX_MODEL_ROUTER_IMAGEGEN_JS__");
  if (start < 0 || end <= start) fail("安裝器中缺少內嵌 Chat Completions 轉譯程式碼。");
  return source.slice(start + marker.length, end) + "\n";
}

// 較新的 Chat 與 Claude CLI 轉接檔在舊安裝裡不存在，備份時跳過；
// 還原時備份裡沒有它，就刪掉這次新寫的那份（舊版路由器用不到）。
function writeBridgeSources() {
  writeFileSync(bridgePath, loadBridgeSource(), { mode: 0o600 });
  chmodSync(bridgePath, 0o600);
  writeFileSync(chatBridgePath, loadChatBridgeSource(), { mode: 0o600 });
  chmodSync(chatBridgePath, 0o600);
  writeFileSync(claudeCliPath, loadClaudeCliSource(), { mode: 0o600 });
  chmodSync(claudeCliPath, 0o600);
  writeFileSync(agyPath, loadAntigravitySource(), { mode: 0o600 });
  writeFileSync(claudeDesktopPath, loadClaudeDesktopSource(), { mode: 0o600 });
  chmodSync(claudeDesktopPath, 0o600);
}

function backupChatBridge(directory) {
  copyIfExists(agyPath, join(directory, "antigravity-cli.mjs"));
  copyIfExists(chatBridgePath, join(directory, "chat-bridge.mjs"));
  copyIfExists(claudeCliPath, join(directory, "claude-cli.mjs"));
  copyIfExists(claudeDesktopPath, join(directory, "claude-desktop.mjs"));
}

function restoreChatBridge(directory) {
  if (!copyIfExists(join(directory, "antigravity-cli.mjs"), agyPath)) rmSync(agyPath, { force: true });
  if (!copyIfExists(join(directory, "chat-bridge.mjs"), chatBridgePath)) rmSync(chatBridgePath, { force: true });
  if (!copyIfExists(join(directory, "claude-cli.mjs"), claudeCliPath)) rmSync(claudeCliPath, { force: true });
  if (!copyIfExists(join(directory, "claude-desktop.mjs"), claudeDesktopPath)) rmSync(claudeDesktopPath, { force: true });
}

export function loadImagegenSource(sourcePath = scriptPath) {
  const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_IMAGEGEN_JS__\n";
  const start = source.indexOf(marker);
  const end = source.lastIndexOf("\n__CODEX_MODEL_ROUTER_CLAUDE_CLI_JS__");
  if (start < 0 || end <= start) fail("安裝器中缺少中轉生圖命令。");
  return source.slice(start + marker.length, end) + "\n";
}

export function loadClaudeCliSource(sourcePath = scriptPath) {
  const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_CLAUDE_CLI_JS__\n";
  const start = source.indexOf(marker);
  const end = source.lastIndexOf("\n__CODEX_MODEL_ROUTER_CLAUDE_DESKTOP_JS__");
  if (start < 0 || end <= start) fail("安裝器中缺少 Claude CLI 轉接程式碼。");
  return source.slice(start + marker.length, end) + "\n";
}

export function loadClaudeDesktopSource(sourcePath = scriptPath) {
  const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_CLAUDE_DESKTOP_JS__\n";
  const start = source.indexOf(marker);
  const end = source.lastIndexOf("\n__CODEX_MODEL_ROUTER_AGY_JS__");
  if (start < 0 || end <= start) fail("Missing Claude Desktop gateway payload.");
  return source.slice(start + marker.length, end) + "\n";
}

export function loadAntigravitySource(sourcePath = scriptPath) {
  const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_AGY_JS__\n";
  const start = source.indexOf(marker);
  const end = source.lastIndexOf("\n__CODEX_MODEL_ROUTER_MANAGER_JS__");
  if (start < 0 || end <= start) fail("Missing Antigravity CLI payload.");
  return source.slice(start + marker.length, end) + "\n";
}

// 網頁管理介面只在執行 ui 命令時取出，不寫進路由器目錄。
export function loadManagerSource(sourcePath = scriptPath) {
  const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_MANAGER_JS__\n";
  const start = source.indexOf(marker);
  const end = source.lastIndexOf("\n__CODEX_MODEL_ROUTER_MANAGER_HTML__");
  if (start < 0 || end <= start) fail("安裝器中缺少網頁管理介面程式碼。");
  return source.slice(start + marker.length, end) + "\n";
}

export function loadManagerPage(sourcePath = scriptPath) {
  const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_MANAGER_HTML__\n";
  const start = source.indexOf(marker);
  const entryStart = source.indexOf("\n__CODEX_MODEL_ROUTER_MANAGER_ENTRY_JS__");
  const end = entryStart < 0 ? source.lastIndexOf("\n__CODEX_MODEL_ROUTER_EMBEDDED__") : entryStart;
  if (start < 0 || end <= start) fail("安裝器中缺少網頁管理介面頁面。");
  return source.slice(start + marker.length, end) + "\n";
}

export function loadManagerEntrySource(sourcePath = scriptPath) {
  const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
  const marker = "\n__CODEX_MODEL_ROUTER_MANAGER_ENTRY_JS__\n";
  const start = source.indexOf(marker);
  const end = source.lastIndexOf("\n__CODEX_MODEL_ROUTER_EMBEDDED__");
  if (start < 0 || end <= start) fail("安裝器中缺少 Codex 管理頁入口程式。");
  return source.slice(start + marker.length, end) + "\n";
}

function assertTerminalPrompt(question) {
  if (managerMode) fail(`內部錯誤：網頁管理介面不能等待終端輸入（${question}）。`);
}

async function ask(question, defaultValue = null) {
  assertTerminalPrompt(question);
  if (defaultValue != null && env.CODEX_MODEL_ROUTER_BASE_URL) {
    return defaultValue;
  }
  const rl = createInterface({ input, output });
  try {
    const suffix = defaultValue == null ? "" : ` [${defaultValue}]`;
    const answer = (await rl.question(`${question}${suffix}: `)).trim();
    return answer || defaultValue || "";
  } finally {
    rl.close();
  }
}

async function confirm(question, defaultYes = true) {
  assertTerminalPrompt(question);
  if (assumeYes) return true;
  const rl = createInterface({ input, output });
  try {
    const answer = (
      await rl.question(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"}: `)
    )
      .trim()
      .toLowerCase();
    if (!answer) return defaultYes;
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

// 隱藏輸入的提問。這一段一定要留在本行程：spawnSync 期間本行程的 stdin
// 仍掛在同一個主控台上，交給子行程 Read-Host 會被吃掉第一次輸入。
async function askSecret(question) {
  assertTerminalPrompt(question);
  let muted = false;
  const maskedOutput = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) output.write(chunk, encoding);
      callback();
    },
  });
  const rl = createInterface({
    input,
    output: maskedOutput,
    terminal: Boolean(output.isTTY),
  });
  try {
    const answer = rl.question(`${question}: `);
    muted = true;
    return (await answer).trim();
  } finally {
    muted = false;
    rl.close();
    output.write("\n");
  }
}

function normalizeUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(`Base URL 無效：${value}`);
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    fail("Base URL 必須使用 http:// 或 https://。" );
  }
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return parsed.toString().replace(/\/$/, "");
}

function keychainServiceFor(baseUrl) {
  const digest = createHash("sha256").update(baseUrl).digest("hex").slice(0, 16);
  return `com.openai.codex.model-router.${digest}`;
}

// Windows 的憑證檔名由 service 名稱推導，讓不同 Base URL 各自獨立。
function credentialFileFor(service) {
  const digest = createHash("sha256").update(service).digest("hex").slice(0, 10);
  return join(credentialsRoot, `credential-${digest}.dat`);
}

function keychainHas(service) {
  if (env.CODEX_MODEL_ROUTER_TEST_API_KEY) return false;
  if (isWindows) return existsSync(credentialFileFor(service));
  return (
    shell(
      "/usr/bin/security",
      ["find-generic-password", "-a", "codex", "-s", service],
      { allowFailure: true },
    ).status === 0
  );
}

async function storeApiKey(service, baseUrl) {
  if (env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
    return;
  }

  if (isWindows) {
    console.log("API Key 會用 Windows 憑證保護（DPAPI）以當前使用者身份加密儲存，" );
    console.log("不會寫入 config.toml 或安裝器檔案。" );
    let apiKey = "";
    for (let attempt = 0; attempt < 3 && !apiKey; attempt += 1) {
      if (attempt > 0) console.log("API Key 不能為空，請重新輸入。" );
      apiKey = await askSecret("API Key（輸入不會顯示）");
    }
    storeApiKeyValue(service, baseUrl, apiKey);
    return;
  }

  console.log("API Key 將儲存到 macOS 鑰匙圈，只需輸入一次。" );
  console.log("API Key 不會寫入 config.toml 或安裝器檔案。" );
  const apiKey = await askSecret("API Key（輸入不會顯示）");
  storeApiKeyValue(service, baseUrl, apiKey);
}

// 不經終端提問的版本：互動流程問完後呼叫它，網頁管理介面直接用表單送來的值。
function storeApiKeyValue(service, baseUrl, value) {
  const apiKey = String(value ?? "").trim();
  if (!apiKey) fail("API Key 不能為空。" );
  if (env.CODEX_MODEL_ROUTER_TEST_API_KEY) return;

  if (isWindows) {
    ensureDirectory(credentialsRoot);
    const target = credentialFileFor(service);
    // 明文以管線交給 PowerShell 做 DPAPI 加密：不會出現在命令列或行程清單。
    const result = powershell(
      [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -AssemblyName System.Security",
        "$buffer = New-Object IO.MemoryStream",
        "[Console]::OpenStandardInput().CopyTo($buffer)",
        "$plain = [Text.Encoding]::UTF8.GetString($buffer.ToArray()).Trim()",
        "if ([string]::IsNullOrEmpty($plain)) { exit 2 }",
        `$entropy = [Text.Encoding]::UTF8.GetBytes(${psQuote(service)})`,
        "$bytes = [Text.Encoding]::UTF8.GetBytes($plain)",
        "$blob = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
        `[IO.File]::WriteAllText(${psQuote(target)}, [Convert]::ToBase64String($blob))`,
      ].join("\n"),
      { input: apiKey, allowFailure: true },
    );
    if (result.status === 2) fail("API Key 不能為空。" );
    if (result.status !== 0 || !existsSync(target)) {
      const detail = (result.stderr || "").trim().split(/\r?\n/)[0] || "";
      fail(`API Key 未能保存。${detail ? `${detail}` : ""}`);
    }
    restrictAcl(target);
    return;
  }

  storeMacosApiKey(service, `模型路由器：${new URL(baseUrl).host}`, apiKey);
}

export function storeMacosApiKey(service, label, apiKey, run = spawnSync, keychain = null) {
  // security -i reads commands from stdin. Hex data avoids command-language
  // quoting of the secret; neither the key nor its hex form enters argv.
  const quote = (value) => {
    if (/["\\\r\n\0]/.test(value)) throw new Error("鑰匙圈項目名稱包含不支援的字元。");
    return `"${value}"`;
  };
  const suffix = keychain ? ` ${quote(keychain)}` : "";
  const command = `add-generic-password -U -a codex -s ${quote(service)} -l ${quote(label)} -X ${Buffer.from(apiKey, "utf8").toString("hex")}${suffix}\n`;
  const result = run("/usr/bin/security", ["-i"], { input: command, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  // Interactive security may exit successfully even when a command failed.
  // Verify the actual saved value, without exposing captured output on errors.
  const saved = result.status === 0 ? run("/usr/bin/security",
    ["find-generic-password", "-a", "codex", "-s", service, "-w", ...(keychain ? [keychain] : [])],
    { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }) : null;
  if (!saved || saved.status !== 0 || saved.stdout?.replace(/\r?\n$/, "") !== apiKey) {
    throw new Error("API Key 未能儲存到鑰匙圈。");
  }
}

function readApiKey(service) {
  if (env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
    return env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  }
  if (isWindows) {
    const target = credentialFileFor(service);
    if (!existsSync(target)) fail("找不到已保存的 API Key。" );
    const value = powershell(
      [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -AssemblyName System.Security",
        "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
        `$blob = [Convert]::FromBase64String(([IO.File]::ReadAllText(${psQuote(target)})).Trim())`,
        `$entropy = [Text.Encoding]::UTF8.GetBytes(${psQuote(service)})`,
        "$plain = [Security.Cryptography.ProtectedData]::Unprotect($blob, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))",
      ].join("\n"),
    ).stdout.trim();
    if (!value) fail("儲存的 API Key 解密後為空。" );
    return value;
  }
  return shell("/usr/bin/security", [
    "find-generic-password",
    "-a",
    "codex",
    "-s",
    service,
    "-w",
  ]).stdout.trim();
}

function deleteApiKey(service, account = "codex") {
  if (isWindows) {
    rmSync(credentialFileFor(service), { force: true });
    return;
  }
  shell(
    "/usr/bin/security",
    ["delete-generic-password", "-a", account, "-s", service],
    { allowFailure: true },
  );
}

// --- 備用 API Key ----------------------------------------------------------------
//
// 同一家供應商可以再放最多 5 把備用 Key。主 Key 仍是供應商原本那一把；路由器在目前這把
// 回 401／402／403／429 時自動換下一把（見 router.mjs 的 createKeyRotation）。
export const MAX_BACKUP_KEYS = 5;

export function normalizeKeyPoolFile(source) {
  const providers = {};
  const primaryModels = {};
  const entries = source && typeof source === "object" && source.providers && typeof source.providers === "object"
    ? source.providers : {};
  for (const [providerId, list] of Object.entries(entries)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((item) => item && typeof item.id === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(item.id) &&
      item.id !== "primary" && typeof item.keychainService === "string" && item.keychainService)
      .map((item) => ({
        id: item.id,
        keychainService: item.keychainService,
        keychainAccount: "codex",
        credentialPath: typeof item.credentialPath === "string" && item.credentialPath ? item.credentialPath : null,
        tail: typeof item.tail === "string" ? item.tail.slice(-4) : "",
        addedAt: typeof item.addedAt === "string" ? item.addedAt : null,
        models: normalizeKeyModels(item.models),
      }));
    if (kept.length) {
      providers[providerId] = kept;
      const primary = normalizeKeyModels(source.primaryModels?.[providerId]);
      if (primary) primaryModels[providerId] = primary;
    }
  }
  return { version: 1, providers, primaryModels };
}

// 每把 Key 查到的模型清單：路由器只在有這個模型的 Key 之間切換。查不到時為 null（視為都支援）。
export function normalizeKeyModels(list) {
  if (!Array.isArray(list)) return null;
  const models = [...new Set(list.filter((id) => typeof id === "string" && id && id.length <= 200 && !/[\x00-\x1f\x7f]/.test(id)))];
  return models.length ? models.slice(0, 5000) : null;
}

function readKeyPoolFile() {
  if (!existsSync(keyPoolPath)) return { version: 1, providers: {} };
  try {
    return normalizeKeyPoolFile(JSON.parse(readFileSync(keyPoolPath, "utf8")));
  } catch {
    fail(`key-pool.json 已損壞；刪除 ${keyPoolPath} 後重新新增備用 Key 即可，主 Key 不受影響。`);
  }
}

function writeKeyPoolFile(pool) {
  const next = normalizeKeyPoolFile(pool);
  if (Object.keys(next.providers).length === 0) {
    rmSync(keyPoolPath, { force: true });
    return;
  }
  writeJsonAtomic(keyPoolPath, next);
}

export function backupKeysOf(pool, providerId) {
  return Array.isArray(pool?.providers?.[providerId]) ? pool.providers[providerId] : [];
}

// 用某把 Key 查模型清單。查不到（網路錯誤、非 2xx、格式不符）時 models 為 null。
async function fetchKeyModels(apiRoot, key) {
  try {
    const response = await fetchWithTimeout(`${apiRoot}/models`, { headers: upstreamAuthHeaders(apiRoot, key) }, 15000);
    if (!response.ok) {
      await response.arrayBuffer().catch(() => {});
      return { status: response.status, models: null };
    }
    let payload = null;
    try { payload = await response.json(); } catch { /* 不是 JSON 就當作查不到清單。 */ }
    return { status: response.status, models: payload ? normalizeKeyModels(parseModelList(payload)) : null };
  } catch (error) {
    return { status: null, models: null, problem: error?.name === "AbortError" ? "逾時" : error.message };
  }
}

// 主 Key 換了或重新查過：更新它的模型清單（只有這家有備用 Key 時才需要）。
function rememberPrimaryModels(providerId, models) {
  try {
    const pool = readKeyPoolFile();
    if (!backupKeysOf(pool, providerId).length) return;
    pool.primaryModels = { ...(pool.primaryModels || {}) };
    if (models) pool.primaryModels[providerId] = models; else delete pool.primaryModels[providerId];
    writeKeyPoolFile(pool);
  } catch { /* 清單只用來挑 Key，存不下時路由器把主 Key 視為支援全部模型。 */ }
}

// 變更供應商 Base URL 時探測可用的 API 根地址並驗證金鑰；任一候選回 2xx 即確認可用，
// 上游明確拒絕（401／403）或全部連不上則直接失敗，不覆蓋原本能用的設定。
async function probeProviderBaseUrl(baseUrl, apiKey) {
  const candidates = candidateApiRoots(baseUrl);
  const failures = [];
  let authStatus = null;
  for (const apiRoot of candidates) {
    const result = await fetchKeyModels(apiRoot, apiKey);
    if (result.status != null && result.status >= 200 && result.status < 300) {
      return { apiRoot, models: result.models, status: result.status };
    }
    if (result.status === 401 || result.status === 403) authStatus = result.status;
    failures.push(`${apiRoot}/models: ${result.status != null ? `HTTP ${result.status}` : result.problem}`);
  }
  if (authStatus) {
    fail(`新的 Base URL 拒絕這把 API Key（HTTP ${authStatus}），設定未修改。若換了供應商站點，請一併填寫對應的 API Key。`);
  }
  fail(`無法連線到新的 Base URL（${failures.join("；")}），設定未修改。`);
}

// Base URL 變更後，重整該供應商在 key-pool.json 裡記錄的主 Key 與備用 Key 模型清單；
// 查不到的備用 Key 清掉舊清單，免得路由器沿用舊站點的清單而跳過它。
async function refreshKeyPoolModels(providerId, apiRoot, primaryModels) {
  try {
    const pool = readKeyPoolFile();
    const backups = backupKeysOf(pool, providerId);
    if (!backups.length) return;
    pool.primaryModels = { ...(pool.primaryModels || {}) };
    if (primaryModels) pool.primaryModels[providerId] = primaryModels; else delete pool.primaryModels[providerId];
    await Promise.all(backups.map(async (item) => {
      let key;
      try { key = readApiKey(item.keychainService); } catch { delete item.models; return; }
      const checked = await fetchKeyModels(apiRoot, key);
      if (checked.models) item.models = checked.models;
      else delete item.models;
    }));
    writeKeyPoolFile(pool);
  } catch { /* 清單只用來挑 Key，更新失敗不影響剛儲存好的供應商設定。 */ }
}

// 合併主 Key 與備用 Key 的模型清單，順便把各自的清單記進 key-pool.json 給路由器用。
// 清單只決定探測順序，有些閘道對所有 Key 公布相同清單，實際推理時才檢查權限。
const PROVIDER_DISCOVERY_CACHE_TTL_MS = 60_000;
const providerDiscoveryCache = new Map();

function invalidateProviderDiscoveryCache(providerId = null) {
  if (!providerId) { providerDiscoveryCache.clear(); return; }
  for (const key of providerDiscoveryCache.keys()) {
    if (key.startsWith(`${providerId}\0`)) providerDiscoveryCache.delete(key);
  }
}

async function discoverProviderModels(provider, primaryKey, { useCache = false } = {}) {
  const keyHash = createHash("sha256").update(String(primaryKey || "")).digest("hex").slice(0, 12);
  const cacheKey = `${provider.id}\0${provider.baseUrl}\0${keyHash}`;
  if (useCache) {
    const cached = providerDiscoveryCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < PROVIDER_DISCOVERY_CACHE_TTL_MS) {
      return cached.result;
    }
  }
  const discovery = await discoverApiRoot(provider.baseUrl, primaryKey);
  const primary = { key: primaryKey };
  const backups = backupKeysOf(readKeyPoolFile(), provider.id);
  if (!backups.length) {
    const result = { discovery, onlyBackup: new Set(), keysFor: () => [primary] };
    providerDiscoveryCache.set(cacheKey, { fetchedAt: Date.now(), result });
    return result;
  }
  const checked = await Promise.all(backups.map(async (item) => {
    let key;
    try { key = readApiKey(item.keychainService); } catch { return null; }
    return { item, key, models: (await fetchKeyModels(discovery.apiRoot, key)).models };
  }));
  const lists = checked.filter(Boolean);
  const primarySet = new Set(discovery.models);
  try {
    // 查清單期間可能刪除了備用 Key，合併到當前清單以免把它寫回去。
    const pool = readKeyPoolFile();
    const current = backupKeysOf(pool, provider.id);
    if (current.length) {
      pool.primaryModels = { ...(pool.primaryModels || {}), [provider.id]: discovery.models };
      for (const item of current) {
        const models = lists.find((entry) => entry.item.id === item.id)?.models;
        if (models) item.models = models;
      }
      writeKeyPoolFile(pool);
    }
  } catch (error) {
    console.error(`各 Key 的模型清單未能保存：${error.message}`);
  }
  const extra = [];
  for (const { models } of lists) {
    for (const model of models || []) if (!primarySet.has(model) && !extra.includes(model)) extra.push(model);
  }
  if (extra.length) console.log(`備用 Key 另外提供 ${extra.length} 個主 Key 沒有的模型。`);
  const keysFor = (model, preferredKeyId) => {
    const listed = lists.filter((entry) => entry.models?.includes(model));
    const unlisted = lists.filter((entry) => !listed.includes(entry));
    const ordered = primarySet.has(model) || listed.length === 0 ? [primary, ...listed] : [...listed, primary];
    ordered.push(...unlisted);
    const preferred = lists.find(({ item }) => item.id === preferredKeyId);
    return preferred ? [preferred, ...ordered.filter((entry) => entry !== preferred)] : ordered;
  };
  const result = { discovery: { ...discovery, models: [...discovery.models, ...extra] }, onlyBackup: new Set(extra), keysFor };
  providerDiscoveryCache.set(cacheKey, { fetchedAt: Date.now(), result });
  return result;
}

// 供應商被移除或整個回退時呼叫：刪掉這些備用 Key 的鑰匙圈項目／密文檔與清單記錄。
function purgeBackupKeys(providerIds, { deleteSecrets = true } = {}) {
  if (!existsSync(keyPoolPath)) return 0;
  let pool;
  try { pool = normalizeKeyPoolFile(JSON.parse(readFileSync(keyPoolPath, "utf8"))); } catch { return 0; }
  let removed = 0;
  for (const providerId of providerIds) {
    for (const item of backupKeysOf(pool, providerId)) {
      if (deleteSecrets && !env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
        try { deleteApiKey(item.keychainService, item.keychainAccount); } catch { /* 留下一筆沒人用的憑證而已。 */ }
      }
      removed += 1;
    }
    delete pool.providers[providerId];
  }
  if (existsSync(installRoot)) writeKeyPoolFile(pool);
  return removed;
}

export function maskKeyTail(tail) {
  return tail ? `••••${tail}` : "••••";
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

// 只代理本專案的公開下載；自訂來源、查詢參數和任何登入憑證都不送給第三方。
export function publicGithubDownloadUrls(value) {
  const original = String(value);
  const url = new URL(original);
  const repo = "/funkeyyou/codex-model-router/";
  const allowed = url.protocol === "https:" && !url.username && !url.password &&
    !url.search && !url.hash && !url.port && (
    (url.hostname === "github.com" && url.pathname.startsWith(repo) &&
      /^(raw\/|releases\/download\/)/.test(url.pathname.slice(repo.length))) ||
    (url.hostname === "raw.githubusercontent.com" && url.pathname.startsWith(repo)));
  return allowed ? [`https://gh-proxy.com/${original}`, original] : [original];
}

export async function downloadPublicGithubFile(url, {
  limit = 16 * 1024 * 1024, timeoutMs = 60000, fetchImpl = fetch, validate = () => {},
} = {}) {
  const candidates = publicGithubDownloadUrls(url);
  for (let index = 0; index < candidates.length; index += 1) {
    const controller = new AbortController();
    // 包含本文下載時間，避免收到標頭後串流停住卻永遠不逾時。
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(candidates[index], {
        headers: { accept: "application/octet-stream, application/json, text/plain", "user-agent": `codex-model-router/${INSTALLER_VERSION}` },
        credentials: "omit",
        signal: controller.signal,
      });
      if (!response.ok) fail(`公開檔案下載失敗（HTTP ${response.status}）。`);
      if (response.headers.get("content-type")?.includes("text/html")) fail("下載來源回傳網頁，並非預期的檔案。");
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) fail("下載檔案超過大小限制，已停止下載。");
        chunks.push(chunk);
      }
      const content = Buffer.concat(chunks);
      validate(content);
      return content;
    } catch (error) {
      // 代理回傳 404 也要嘗試直連，避免代理尚未同步新版本。
      if (index === candidates.length - 1) throw error;
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
}

export function versionParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value || "").trim());
  return match ? match.slice(1).map(Number) : null;
}

export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function assertInstallerNotOlder(installedVersion) {
  const comparison = compareVersions(INSTALLER_VERSION, installedVersion);
  if (comparison != null && comparison < 0) {
    fail(
      `已安裝版本 ${installedVersion} 比當前安裝器 ${INSTALLER_VERSION} 更新。` +
        "為避免降級，請重新下載最新版安裝器。",
    );
  }
}

export function terminalSafeText(value, maxLength = 320) {
  return String(value ?? "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function normalizeReleaseCatalog(payload) {
  if (!payload || typeof payload !== "object") fail("版本清單格式無效。");
  const latest = terminalSafeText(payload.latest, 32);
  if (!versionParts(latest)) fail("版本清單缺少有效的 latest 版本。");
  if (!Array.isArray(payload.releases)) fail("版本清單缺少 releases 陣列。");

  const releases = [];
  const seen = new Set();
  for (const item of payload.releases.slice(0, 50)) {
    const version = terminalSafeText(item?.version, 32);
    if (!versionParts(version) || seen.has(version)) continue;
    const changes = Array.isArray(item?.changes)
      ? item.changes
          .map((change) => terminalSafeText(change))
          .filter(Boolean)
          .slice(0, 20)
      : [];
    if (changes.length === 0) continue;
    seen.add(version);
    releases.push({
      version,
      date: terminalSafeText(item?.date, 32),
      changes,
    });
  }
  if (!seen.has(latest)) fail(`版本清單中找不到最新版本 ${latest} 的說明。`);
  releases.sort((left, right) => compareVersions(right.version, left.version));
  return { latest, releases };
}

// force 時重新抓取；maxAgeMs 讓長時間開著的管理頁定期更新。失敗的結果不快取，下次再試。
async function loadReleaseCatalog({ force = false, maxAgeMs = Infinity } = {}) {
  if (releaseCatalogPromise && !force && Date.now() - releaseCatalogLoadedAt < maxAgeMs) {
    return releaseCatalogPromise;
  }
  releaseCatalogLoadedAt = Date.now();
  const promise = (async () => {
    let raw;
    if (env.CODEX_MODEL_ROUTER_RELEASES_JSON) {
      raw = env.CODEX_MODEL_ROUTER_RELEASES_JSON;
    } else {
      raw = (await downloadPublicGithubFile(releasesUrl, {
        limit: 128 * 1024,
        timeoutMs: 4000,
        validate: (content) => normalizeReleaseCatalog(JSON.parse(content.toString("utf8"))),
      })).toString("utf8");
    }
    if (Buffer.byteLength(raw, "utf8") > 128 * 1024) {
      fail("版本清單超過大小限制。");
    }
    return normalizeReleaseCatalog(JSON.parse(raw));
  })();
  releaseCatalogPromise = promise;
  promise.catch(() => {
    if (releaseCatalogPromise === promise) releaseCatalogPromise = null;
  });
  return promise;
}

export function releasesBetween(catalog, installedVersion) {
  const latestEntry = catalog.releases.find((entry) => entry.version === catalog.latest);
  if (!installedVersion || compareVersions(installedVersion, catalog.latest) === null) {
    return latestEntry ? [latestEntry] : [];
  }
  const installedVsLatest = compareVersions(installedVersion, catalog.latest);
  if (installedVsLatest === 0) return latestEntry ? [latestEntry] : [];
  if (installedVsLatest > 0) return [];
  return catalog.releases
    .filter((entry) => {
      const afterInstalled = compareVersions(entry.version, installedVersion);
      const notAfterLatest = compareVersions(entry.version, catalog.latest);
      return (
        afterInstalled != null &&
        afterInstalled > 0 &&
        notAfterLatest != null &&
        notAfterLatest <= 0
      );
    })
    .sort((left, right) => compareVersions(left.version, right.version));
}

async function printVersionSummary() {
  const manifest = readManifest() || readManagerRecord();
  const installedVersion = terminalSafeText(manifest?.version, 32) || null;
  printHeading("版本信息");
  console.log(`已安裝版本：${installedVersion || "尚未安裝"}`);
  console.log(`當前安裝器：${INSTALLER_VERSION}`);

  let catalog;
  try {
    catalog = await loadReleaseCatalog();
  } catch {
    console.log("線上最新版本：無法檢查");
    console.log("版本狀態：網路不可用或 GitHub 版本清單暫時無法讀取（不影響安裝）");
    return;
  }

  console.log(`線上最新版本：${catalog.latest}`);
  const installerVsLatest = compareVersions(INSTALLER_VERSION, catalog.latest);
  const installedVsLatest = installedVersion
    ? compareVersions(installedVersion, catalog.latest)
    : null;

  if (installerVsLatest != null && installerVsLatest < 0) {
    console.log(`版本狀態：當前安裝器已過期，請重新下載 ${catalog.latest}`);
  } else if (!installedVersion) {
    console.log(`版本狀態：將安裝 ${INSTALLER_VERSION}`);
  } else if (installedVsLatest == null) {
    console.log("版本狀態：無法比較已安裝版本，請重新執行最新版安裝器");
  } else if (installedVsLatest < 0) {
    console.log(`版本狀態：可更新 ${installedVersion} → ${catalog.latest}`);
  } else if (installedVsLatest === 0) {
    console.log("版本狀態：已是最新版本");
  } else {
    console.log("版本狀態：已安裝版本比線上版本更新");
  }

  const releases = releasesBetween(catalog, installedVersion);
  if (releases.length === 0) return;
  const heading =
    !installedVersion || installedVsLatest == null
      ? "最新版本內容"
      : installedVsLatest === 0
        ? "當前版本內容"
        : "更新內容";
  console.log(`${heading}：`);
  for (const release of releases) {
    console.log(`  ${release.version}${release.date ? `（${release.date}）` : ""}`);
    for (const change of release.changes) console.log(`    - ${change}`);
  }
}

const KNOWN_COMPAT_SUFFIXES = [
  "/api/claudecode", "/api/anthropic", "/apps/anthropic", "/api/coding",
  "/claudecode", "/anthropic", "/step_plan", "/coding", "/claude",
];

export function candidateApiRoots(baseUrl) {
  const normalized = normalizeUrl(baseUrl);
  const candidates = [];
  if (/\/v1$/i.test(new URL(normalized).pathname)) {
    candidates.push(normalized);
  } else {
    candidates.push(`${normalized}/v1`, normalized);
  }
  const parsed = new URL(normalized);
  const lowerPath = parsed.pathname.toLowerCase();
  for (const suffix of KNOWN_COMPAT_SUFFIXES) {
    if (lowerPath.endsWith(suffix)) {
      const strippedPath = parsed.pathname.slice(0, parsed.pathname.length - suffix.length).replace(/\/+$/, "");
      const stripped = `${parsed.origin}${strippedPath}`;
      candidates.push(`${stripped}/v1`, stripped);
      break;
    }
  }
  return [...new Set(candidates)];
}

// 模型 -> 供應商（取自 /models 的 owned_by），用來決定是否啟用 Anthropic 轉譯。
const modelOwners = new Map();

export function normalizeOwner(owner) {
  const value = String(owner || "").toLowerCase();
  if (value.includes("anthropic")) return "anthropic";
  if (value.includes("openai")) return "openai";
  if (value.includes("xai") || value.includes("grok")) return "xai";
  return value || "unknown";
}

// 官方 Anthropic API 以 x-api-key 認證，且每個請求都必須帶 anthropic-version；
// 中轉站沿用 Bearer。Claude 原生 /messages 測試一律補上 anthropic-version，對中轉站無害。
export function upstreamAuthHeaders(url, apiKey, anthropicNative = false) {
  let official = false;
  try { official = new URL(url).hostname.toLowerCase() === "api.anthropic.com"; } catch {}
  return {
    ...(official ? { "x-api-key": apiKey } : { authorization: `Bearer ${apiKey}` }),
    ...(official || anthropicNative ? { "anthropic-version": "2023-06-01" } : {}),
  };
}

// 供應商欄位沒有統一名稱，各家自架閘道用的鍵不一樣。
function ownerOf(item) {
  return normalizeOwner(item?.owned_by ?? item?.owner ?? item?.provider ?? item?.vendor);
}

// 有些閘道的 /models 完全不帶供應商欄位（例如直接回 Anthropic 格式的
// {id, type, display_name, created_at}），此時只能從模型名推斷。
// 猜錯是安全的：下面會先探測原生 /messages，不通就回退到通用 Responses 路由。
export function looksAnthropic(model) {
  return /(^|[/:_-])(claude|anthropic)([/:._-]|$)/i.test(String(model || ""));
}

const NON_CHAT_ENDPOINT_TYPES = new Set(["image-generation", "openai-video", "embeddings", "jina-rerank"]);

function isNonChatModelEntry(item) {
  return Array.isArray(item?.supported_endpoint_types) && NON_CHAT_ENDPOINT_TYPES.has(item.supported_endpoint_types[0]);
}

function parseModelList(payload) {
  const values = [];
  if (Array.isArray(payload?.data)) {
    for (const item of payload.data) {
      if (isNonChatModelEntry(item)) continue;
      if (typeof item?.id === "string" && item.id.trim()) {
        values.push(item.id.trim());
        modelOwners.set(item.id.trim(), ownerOf(item));
      }
    }
  }
  if (Array.isArray(payload?.models)) {
    for (const item of payload.models) {
      let value = item?.id ?? item?.slug ?? item?.model;
      if (!value && typeof item?.name === "string" && item.name.startsWith("models/")) {
        value = item.name.slice("models/".length);
      }
      if (typeof value === "string" && value.trim()) {
        values.push(value.trim());
        if (!modelOwners.has(value.trim())) modelOwners.set(value.trim(), ownerOf(item));
      }
    }
  }
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

async function discoverApiRoot(baseUrl, apiKey) {
  const candidates = candidateApiRoots(baseUrl);
  if (candidates.length === 0) fail("無法發現可用模型。");
  const tryOne = async (apiRoot, signal = undefined) => {
    const modelsUrl = `${apiRoot.replace(/\/$/, "")}/models`;
    try {
      const response = await fetchWithTimeout(modelsUrl, {
        headers: upstreamAuthHeaders(modelsUrl, apiKey),
        ...(signal ? { signal } : {}),
      }, 15000);
      const text = await response.text();
      if (!response.ok) {
        return { ok: false, failure: `${modelsUrl}: HTTP ${response.status}` };
      }
      const models = parseModelList(JSON.parse(text));
      if (models.length === 0) {
        return { ok: false, failure: `${modelsUrl}：響應中沒有模型 ID` };
      }
      return { ok: true, apiRoot, models };
    } catch (error) {
      return { ok: false, failure: `${modelsUrl}: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  // 先試第一候選（多數標準 /v1 閘道一次就中，不對限流閘道多送請求）；失敗時再把其餘備援候選全部平行試完。
  const primary = await tryOne(candidates[0]);
  if (primary.ok) return { apiRoot: primary.apiRoot, models: primary.models };
  const failures = [primary.failure];
  const rest = candidates.slice(1);
  if (rest.length > 0) {
    const controllers = rest.map(() => new AbortController());
    const attempts = rest.map((apiRoot, index) => tryOne(apiRoot, controllers[index].signal));
    try {
      for (let index = 0; index < attempts.length; index += 1) {
        const result = await attempts[index];
        if (result.ok) {
          for (let other = index + 1; other < controllers.length; other += 1) controllers[other].abort();
          return { apiRoot: result.apiRoot, models: result.models };
        }
        failures.push(result.failure);
      }
    } finally {
      for (const controller of controllers) controller.abort();
    }
  }
  fail(`無法發現可用模型。${failures.join("；")}`);
}

// --- models.dev 模型能力自動補全與純文字模型表 -----------------------------------
//
// 借鏡 CC Switch：從 models.dev/api.json 快取（24 小時）查詢模型的上下文視窗、
// 最大輸出、推理能力與圖片輸入能力，填補探測未取得的空缺並跳過冗長的 6.5MB 上傳測試。
// 離線或測試環境永遠 fail-open，絕不阻塞模型偵測與新增。
const MODELS_DEV_DEFAULT_URL = "https://models.dev/api.json";
const MODELS_DEV_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const modelsDevCachePath = join(installRoot, "models-dev-cache.json");
let modelsDevIndexMemory = null;
let modelsDevFetchedAt = 0;

const CONFIRMED_TEXT_ONLY_TAILS = new Set([
  "ark-code-latest", "deepseek-chat", "deepseek-reasoner", "deepseek-v4-flash-0731",
  "glm-5.1", "glm-5.2", "glm-5.3",
  "kat-coder", "kat-coder-pro", "kat-coder-pro-v1", "kat-coder-pro-v2",
  "ling-2.5-1t", "ling-2.6-1t", "longcat-2.0", "longcat-flash-chat",
  "minimax-m2.7", "minimax-m2.7-highspeed", "mimo-v2.5-pro",
  "qwen3-coder-480b", "qwen3-coder-480b-a35b-instruct", "qwen3-coder-flash", "qwen3-coder-next", "qwen3-coder-plus",
  "step-3.5-flash", "step-3.5-flash-2603", "us.deepseek.r1-v1",
]);

export function isConfirmedTextOnlyModel(modelId) {
  const normalized = String(modelId || "").trim().toLowerCase();
  if (!normalized) return false;
  const tail = normalized.split("/").at(-1);
  return CONFIRMED_TEXT_ONLY_TAILS.has(tail);
}

export function buildModelsDevIndex(payload) {
  const byExact = Object.create(null);
  const byTail = Object.create(null);
  if (!payload || typeof payload !== "object") return { byExact, byTail };
  for (const [providerKey, providerObj] of Object.entries(payload)) {
    const models = providerObj?.models;
    if (!models || typeof models !== "object") continue;
    for (const [modelKey, info] of Object.entries(models)) {
      if (!info || typeof info !== "object") continue;
      const id = String(info.id || modelKey || "").trim().toLowerCase();
      if (!id) continue;
      const contextWindow = positiveNumber(Number(info.limit?.context));
      const maxOutputTokens = positiveNumber(Number(info.limit?.output));
      const reasoning = typeof info.reasoning === "boolean" ? info.reasoning : null;
      const inputMods = Array.isArray(info.modalities?.input) ? info.modalities.input.map((m) => String(m).toLowerCase()) : null;
      const imageInput = inputMods ? inputMods.includes("image") : null;
      if (!contextWindow && !maxOutputTokens && reasoning === null && imageInput === null) continue;
      const record = { contextWindow, maxOutputTokens, reasoning, imageInput, provider: String(providerKey).toLowerCase(), source: "models.dev" };
      const fullKey = `${String(providerKey).toLowerCase()}/${id}`;
      if (!byExact[fullKey]) byExact[fullKey] = record;
      if (!byExact[id]) byExact[id] = record;
      const tail = id.split("/").at(-1);
      if (!byTail[tail]) byTail[tail] = record;
    }
  }
  return { byExact, byTail };
}

export function lookupModelCapabilities(modelId, index = modelsDevIndexMemory) {
  const raw = String(modelId || "").trim().toLowerCase();
  if (!raw) return null;
  const tail = raw.split("/").at(-1);
  const hit = index?.byExact?.[raw] || index?.byExact?.[tail] || index?.byTail?.[tail] || null;
  if (hit) {
    const imageInput = hit.imageInput !== null ? hit.imageInput : (isConfirmedTextOnlyModel(raw) ? false : null);
    return { ...hit, imageInput };
  }
  if (isConfirmedTextOnlyModel(raw)) {
    return { contextWindow: null, maxOutputTokens: null, reasoning: null, imageInput: false, provider: null, source: "registry" };
  }
  return null;
}

export async function fetchModelsDevCatalog({ fetchImpl = null, force = false } = {}) {
  const overrideUrl = env.CODEX_MODEL_ROUTER_MODELS_DEV_URL;
  if (overrideUrl === "off") return null;
  if (!fetchImpl && !overrideUrl && (testMode || env.CODEX_MODEL_ROUTER_TEST_API_KEY)) return null;
  if (!force && modelsDevIndexMemory && Date.now() - modelsDevFetchedAt < MODELS_DEV_CACHE_TTL_MS) {
    return modelsDevIndexMemory;
  }
  if (!force && !fetchImpl && existsSync(modelsDevCachePath)) {
    try {
      const cached = JSON.parse(readFileSync(modelsDevCachePath, "utf8"));
      if (cached?.index && Number.isFinite(cached.fetchedAt) && Date.now() - cached.fetchedAt < MODELS_DEV_CACHE_TTL_MS) {
        modelsDevIndexMemory = cached.index;
        modelsDevFetchedAt = cached.fetchedAt;
        return modelsDevIndexMemory;
      }
    } catch {}
  }
  const targetUrl = overrideUrl || MODELS_DEV_DEFAULT_URL;
  try {
    const doFetch = fetchImpl || ((url, opts) => fetchWithTimeout(url, opts, 4000));
    const response = await doFetch(targetUrl, { headers: { accept: "application/json" } });
    if (!response.ok) return modelsDevIndexMemory;
    const payload = await response.json();
    const index = buildModelsDevIndex(payload);
    modelsDevIndexMemory = index;
    modelsDevFetchedAt = Date.now();
    if (!fetchImpl && existsSync(installRoot)) {
      try { writeJsonAtomic(modelsDevCachePath, { fetchedAt: modelsDevFetchedAt, index }); } catch {}
    }
    return index;
  } catch {
    return modelsDevIndexMemory;
  }
}

function parseSelection(value, modelCount) {
  if (/^(all|\*)$/i.test(value.trim())) {
    return Array.from({ length: modelCount }, (_, index) => index);
  }
  const selected = new Set();
  for (const rawPart of value.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      const low = Math.min(start, end);
      const high = Math.max(start, end);
      for (let number = low; number <= high; number += 1) {
        if (number < 1 || number > modelCount) fail(`選擇項 ${number} 超出範圍。`);
        selected.add(number - 1);
      }
      continue;
    }
    if (!/^\d+$/.test(part)) fail(`選擇格式無效：${part}`);
    const number = Number(part);
    if (number < 1 || number > modelCount) fail(`選擇項 ${number} 超出範圍。`);
    selected.add(number - 1);
  }
  if (selected.size === 0) fail("沒有選擇任何模型。" );
  return [...selected].sort((a, b) => a - b);
}

// 選擇模型：編號、範圍、all，或直接輸入清單沒有列出的模型 ID——部分閘道的 /models
// 不完整，模型明明能用卻選不到。手動輸入的 ID 照樣要通過探測才會加入。
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export function parseModelSelection(value, models) {
  const trimmed = String(value || "").trim();
  if (/^(all|\*)$/i.test(trimmed)) return [...models];
  const selected = [];
  const add = (model) => { if (!selected.includes(model)) selected.push(model); };
  for (const rawPart of trimmed.split(/[,，]/)) {
    const part = rawPart.trim();
    if (!part) continue;
    if (/^\d+(?:\s*-\s*\d+)?$/.test(part)) {
      for (const index of parseSelection(part, models.length)) add(models[index]);
      continue;
    }
    if (!MODEL_ID_PATTERN.test(part)) fail(`模型 ID 格式無效：${part}`);
    add(part);
  }
  if (selected.length === 0) fail("沒有選擇任何模型。");
  return selected;
}

async function selectModels(models) {
  printHeading("可用模型");
  if (models.length === 0) console.log("  （清單上沒有可選的模型）");
  models.forEach((model, index) => {
    console.log(`${String(index + 1).padStart(3)}. ${model}`);
  });
  const automaticSelection = env.CODEX_MODEL_ROUTER_TEST_MODELS;
  const answer =
    automaticSelection ||
    (await ask("請輸入模型編號（可用逗號、範圍或 all），清單沒列出的模型也可以直接輸入 ID"));
  return parseModelSelection(answer, models);
}

// 探測輸出。平行探測時每個模型先寫進自己的緩衝區，完成後依選擇順序整段印出。
const consoleProbeLog = {
  write: (text) => process.stdout.write(text),
  line: (text = "") => console.log(text),
};

function bufferedProbeLog() {
  const chunks = [];
  return {
    write: (text) => { chunks.push(String(text)); },
    line: (text = "") => { chunks.push(`${text}\n`); },
    text: () => chunks.join(""),
  };
}

// 同時最多探測幾個模型。每個模型內部的探測仍依序進行，同時送往閘道的請求不會超過這個數；
// 閘道限流較嚴時可用 CODEX_MODEL_ROUTER_PROBE_CONCURRENCY 調低（1 等於逐一探測）。
function probeConcurrency() {
  const value = Number(env.CODEX_MODEL_ROUTER_PROBE_CONCURRENCY);
  return Number.isInteger(value) && value >= 1 ? Math.min(value, 10) : 5;
}

// 平行執行、依序輸出：結果與輸出都照 models 的順序，不會交錯。
// 任何一個探測丟出例外時，等全部結束後拋出第一個，與逐一探測時一樣中止流程。
export async function probeModelsInParallel(models, probe, {
  concurrency = probeConcurrency(),
  print = (text) => process.stdout.write(text),
} = {}) {
  const results = new Array(models.length);
  const errors = new Array(models.length);
  const logs = models.map(() => bufferedProbeLog());
  const done = new Array(models.length).fill(false);
  let printed = 0;
  let next = 0;
  const flush = () => {
    while (printed < models.length && done[printed]) {
      print(logs[printed].text());
      printed += 1;
    }
  };
  const worker = async () => {
    while (next < models.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await probe(models[index], logs[index]);
      } catch (error) {
        errors[index] = error;
      }
      done[index] = true;
      flush();
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), models.length) }, worker));
  const failure = errors.find((error) => error !== undefined);
  if (failure) throw failure;
  return results;
}

async function testResponse(apiRoot, apiKey, model, effort, extra = {}) {
  const body = {
    model,
    input: "Reply with exactly OK.",
    max_output_tokens: 128,
    store: false,
    ...extra,
  };
  if (effort) body.reasoning = { effort };
  const response = await fetchWithTimeout(
    `${apiRoot.replace(/\/$/, "")}/responses`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    },
    90000,
  );
  const responseText = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    detail: response.ok ? "" : responseText.slice(0, 240),
    toolCalled: response.ok ? /"type"\s*:\s*"(?:custom_tool_call|function_call)"/.test(responseText) : undefined,
  };
}

// Anthropic 的驗證錯誤會直接回報上限，且驗證在推論前發生（不計費）。
// 送遠超任何現有模型的長度，確保必定被拒 —— 因此這個探測是免費的。
async function probeAnthropicContextWindow(apiRoot, apiKey, model) {
  const filler = "word ".repeat(1300000);
  try {
    const response = await fetchWithTimeout(
      `${apiRoot.replace(/\/$/, "")}/messages`,
      {
        method: "POST",
        headers: { ...upstreamAuthHeaders(apiRoot, apiKey, true), "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: filler }] }),
      },
      180000,
    );
    const text = await response.text();
    const match = /prompt is too long:\s*\d+\s*tokens?\s*>\s*(\d+)\s*maximum/i.exec(text);
    if (match) return Number(match[1]);
  } catch {}
  return null;
}

// max_tokens 超標同樣是免費的驗證錯誤，順便帶出正式模型 ID。
async function probeAnthropicMaxOutput(apiRoot, apiKey, model) {
  try {
    const response = await fetchWithTimeout(
      `${apiRoot.replace(/\/$/, "")}/messages`,
      {
        method: "POST",
        headers: { ...upstreamAuthHeaders(apiRoot, apiKey, true), "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 9999999, messages: [{ role: "user", content: "hi" }] }),
      },
      60000,
    );
    const text = await response.text();
    const limit = /max_tokens:\s*\d+\s*>\s*(\d+)/i.exec(text);
    const id = /output tokens for ([A-Za-z0-9._-]+)/i.exec(text);
    return { maxOutput: limit ? Number(limit[1]) : null, canonicalId: id ? id[1] : null };
  } catch {}
  return { maxOutput: null, canonicalId: null };
}

// 探測某個 Anthropic 請求參數能不能用。
// 回傳 true / false；無法判定（暫時性故障）時回傳 null，由呼叫端保守處理。
async function probeAnthropicParam(apiRoot, apiKey, model, extra) {
  try {
    const response = await fetchWithTimeout(
      `${apiRoot.replace(/\/$/, "")}/messages`,
      {
        method: "POST",
        headers: { ...upstreamAuthHeaders(apiRoot, apiKey, true), "content-type": "application/json" },
        body: JSON.stringify({
          model, max_tokens: 16,
          messages: [{ role: "user", content: "Reply with exactly OK." }],
          ...extra,
        }),
      },
      60000,
    );
    if (response.ok) {
      await response.text();
      return true;
    }
    await response.text();
    // 5xx／限流只代表這次問不到，不能據此判定參數不支援。
    if (isTransientProbeStatus(response.status)) return null;
    return false;
  } catch {
    return null;
  }
}

// Anthropic 模型走原生 /messages（閘道的 Responses 相容層對 Claude 是壞的）。
async function probeAnthropicModel(apiRoot, apiKey, model) {
  try {
    const response = await fetchWithTimeout(
      `${apiRoot.replace(/\/$/, "")}/messages`,
      {
        method: "POST",
        headers: { ...upstreamAuthHeaders(apiRoot, apiKey, true), "content-type": "application/json" },
        body: JSON.stringify({
          model, max_tokens: 16, stream: true,
          messages: [{ role: "user", content: "Reply with exactly OK." }],
        }),
      },
      90000,
    );
    const text = await response.text();
    let detail = "";
    try {
      const parsed = JSON.parse(text);
      detail = parsed?.error?.message || "";
    } catch {}
    return { ok: response.ok, status: response.status, detail: detail || text.slice(0, 160) };
  } catch (error) {
    return { ok: false, status: 0, detail: error instanceof Error ? error.message : String(error) };
  }
}

// 「這次問不到」與「模型不支援」必須分開。額度用盡、上游容量不足、閘道逾時
// 都會讓探測失敗，但模型本身好好的——把這種結果當成不支援，就會在重新配置時
// 把原本正常的模型或推理強度從設定裡刪掉，而且刪得無聲無息。
export function isTransientProbeStatus(status) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

// 第三方的 Fast（service_tier=priority）。不少閘道收到任何 service_tier 都回 200、
// 實際上不處理，所以再送一個無效等級做對照：priority 通過、無效值被拒（400／422），
// 才代表上游真的認得這個欄位。回應裡的 service_tier 不可靠（有的閘道加速了仍回 default），
// 不拿來判斷。send(tier) 回傳 { ok, status }。
//
// 回傳 "supported"、"unsupported"（priority 被拒）、"unvalidated"（無效值也通過，
// 無法確認是否生效）或 "unknown"（這次問不到）。只有 supported 會自動開啟 Fast。
export const FAST_PROBE_INVALID_TIER = "codex-router-invalid-tier";
export async function probeServiceTier(send, log = consoleProbeLog) {
  const describe = (error) => (error instanceof Error ? error.message : String(error));
  log.write("  Fast 模式     ");
  try {
    const fast = await send("priority");
    if (!fast.ok) {
      if (isTransientProbeStatus(fast.status)) {
        log.line(`暫時無法確認（HTTP ${fast.status}），不開啟`);
        return "unknown";
      }
      log.line(`不支援（HTTP ${fast.status}）`);
      return "unsupported";
    }
    const control = await send(FAST_PROBE_INVALID_TIER);
    if (control.ok) {
      log.line("上游不檢查 service_tier，無法確認是否生效，不自動開啟（可在管理頁手動開啟）");
      return "unvalidated";
    }
    if (control.status === 400 || control.status === 422) {
      log.line("支援（service_tier=priority），選擇器會顯示 Fast");
      return "supported";
    }
    log.line(`暫時無法確認（對照請求 HTTP ${control.status}），不開啟`);
    return "unknown";
  } catch (error) {
    log.line(`暫時無法確認（${describe(error)}），不開啟`);
    return "unknown";
  }
}

export function fastFieldsFromProbe(fastProbe) {
  return fastProbe ? { fast: fastProbe === "supported", fastProbe } : {};
}

// 探測 Responses 的 WebSocket 模式：握手、完成一輪，再用 previous_response_id 接續一輪。
// 有些閘道會收下 previous_response_id 卻不接續前文，只看狀態碼分辨不出來，所以第二輪要答出
// 第一輪給的隨機代碼才算支援。請求不帶 max_output_tokens：部分上游的 WebSocket 不接受。
// supported 可增量、full 需完整歷史、unsupported 不支援、unknown 暫時無結果。
export async function probeWebSocket(apiRoot, apiKey, model, log = consoleProbeLog, {
  allowFull = false, WebSocketImpl = globalThis.WebSocket, handshakeMs = 10000, turnMs = 60000,
} = {}) {
  log.write("  WebSocket ");
  if (typeof WebSocketImpl !== "function") {
    log.line("無法確認（目前的 Node.js 沒有 WebSocket）");
    return "unknown";
  }
  const code = String(100000 + randomBytes(4).readUInt32BE(0) % 900000);
  const acknowledgement = allowFull ? "OK-" + randomBytes(3).toString("hex") : "OK";
  return await new Promise((resolve) => {
    let socket = null;
    let timer = null;
    let settled = false;
    let opened = false;
    let turn = 0;
    let output = "";
    let firstVerified = false;
    const finish = (result, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close(); } catch {}
      // SUB2API 等閘道可在前段提供 Responses WebSocket，後段則以 HTTP/SSE 轉送。
      // 確認首輪有正確文字、但沒有接續能力時，轉譯模型仍能用完整歷史。
      if (allowFull && firstVerified && result === "unsupported") {
        log.line("支援 WebSocket 串流，未確認接續；轉譯路由可傳送完整歷史");
        resolve("full");
        return;
      }
      log.line(message);
      resolve(result);
    };
    const limit = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => finish("unknown", "暫時無法確認（逾時），先使用 HTTP"), ms);
    };
    const send = (text, previousId = null) => {
      turn += 1;
      output = "";
      limit(turnMs);
      socket.send(JSON.stringify({
        type: "response.create", model, store: false, stream: true, instructions: "Reply briefly.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
        ...(previousId ? { previous_response_id: previousId } : {}),
      }));
    };
    const closed = () => finish("unsupported", opened ? "不支援（上游中斷連線），使用 HTTP" : "不支援（握手失敗），使用 HTTP");
    limit(handshakeMs);
    try {
      const url = new URL(`${apiRoot.replace(/\/$/, "")}/responses`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocketImpl(url, {
        headers: { authorization: `Bearer ${apiKey}`, "openai-beta": "responses_websockets=2026-02-06" },
      });
    } catch {
      closed();
      return;
    }
    socket.addEventListener("open", () => {
      if (settled) return;
      opened = true;
      send(`Remember this number: ${code}. Reply with exactly ${acknowledgement}.`);
    });
    socket.addEventListener("error", closed);
    socket.addEventListener("close", closed);
    socket.addEventListener("message", ({ data }) => {
      if (settled) return;
      let event;
      try { event = JSON.parse(data); } catch { return; }
      if (event?.type === "response.output_text.delta" && typeof event.delta === "string") output += event.delta;
      if (event?.type === "error" || event?.type === "response.failed") {
        const error = event.error || event.response?.error || {};
        const status = event.status ?? event.status_code;
        if (status === 401 || status === 403) firstVerified = false;
        if (isTransientProbeStatus(status) || /server_error|overloaded|rate_limit|unavailable/i.test(`${error.code} ${error.type}`)) {
          finish("unknown", "暫時無法確認（上游忙碌或限流），先使用 HTTP");
        } else {
          finish("unsupported", turn > 1 ? "不支援接續對話，使用 HTTP" : "不支援（上游拒絕請求），使用 HTTP");
        }
      } else if (event?.type === "response.incomplete") {
        finish("unknown", "暫時無法確認（回應不完整），先使用 HTTP");
      } else if (event?.type === "response.completed") {
        if (allowFull && turn === 1) {
          const items = event.response?.output;
          const text = Array.isArray(items) ? items.flatMap(item => Array.isArray(item?.content) ? item.content : [])
            .filter(part => part?.type === "output_text").map(part => part.text).join("") : "";
          firstVerified = (output || text).trim() === acknowledgement;
        }
        if (turn === 1 && event.response?.id) {
          send("What was the number? Reply with only the number.", event.response.id);
          return;
        }
        const recalled = turn > 1 && (output + JSON.stringify(event.response?.output ?? "")).includes(code);
        finish(recalled ? "supported" : "unsupported", recalled ? "支援，已開啟" : "上游沒有接續前文，使用 HTTP");
      }
    });
  });
}

export function webSocketFieldsFromProbe(webSocketProbe) {
  return webSocketProbe ? { webSocket: webSocketProbe === "supported" || webSocketProbe === "full", webSocketProbe } : {};
}

async function probeModel(apiRoot, apiKey, model, log = consoleProbeLog) {
  const supportedEfforts = [];
  const transientEfforts = [];
  const fixedEffort = fixedReasoningEffort(model);
  const probeOneEffort = async (effort) => {
    try {
      const result = await testResponse(apiRoot, apiKey, model, effort);
      if (result.ok) return { effort, kind: "ok", status: result.status };
      if (isTransientProbeStatus(result.status)) return { effort, kind: "transient", status: result.status };
      return { effort, kind: "unsupported", status: result.status };
    } catch (error) {
      return { effort, kind: "transient", status: 0, message: error instanceof Error ? error.message : String(error) };
    }
  };
  const logEffort = (item) => {
    log.write(`  ${item.effort.padEnd(7)} `);
    if (item.kind === "ok") log.line("支持");
    else if (item.kind === "transient") log.line(`暫時不可用（${item.message || `HTTP ${item.status}`}）`);
    else log.line(`不支持（HTTP ${item.status}）`);
  };

  if (!fixedEffort) {
    // 先探最低檔位：若端點本身不存在（404／405／501）立即中止，免去白跑 5 輪探測才改走 Chat。
    const first = await probeOneEffort(EFFORTS[0]);
    logEffort(first);
    if (first.kind === "unsupported" && (first.status === 404 || first.status === 405 || first.status === 501)) {
      return { supported: false, efforts: [], stripReasoning: false, transientEfforts: [], transient: false };
    }
    if (first.kind === "ok") supportedEfforts.push(first.effort);
    else if (first.kind === "transient") transientEfforts.push(first.effort);
    // 若首檔被拒（如不支援 reasoning 的 400），先測預設不帶 reasoning；不通就不必浪費其餘四檔。
    if (first.kind === "unsupported") {
      log.write("  預設    ");
      try {
        const fallback = await testResponse(apiRoot, apiKey, model, null);
        if (fallback.ok) {
          log.line("支援，但不提供推理強度控制");
          return { supported: true, efforts: [], stripReasoning: true, transientEfforts };
        }
        log.line(`不支持（HTTP ${fallback.status}）`);
        return {
          supported: false, efforts: [], stripReasoning: false, transientEfforts,
          transient: isTransientProbeStatus(fallback.status),
        };
      } catch (error) {
        log.line(`暫時不可用（${error instanceof Error ? error.message : String(error)}）`);
        return { supported: false, efforts: [], stripReasoning: false, transientEfforts, transient: true };
      }
    }
    const rest = await Promise.all(EFFORTS.slice(1).map(probeOneEffort));
    for (const item of rest) {
      logEffort(item);
      if (item.kind === "ok") supportedEfforts.push(item.effort);
      else if (item.kind === "transient") transientEfforts.push(item.effort);
    }
  }

  if (supportedEfforts.length > 0) {
    return {
      supported: true,
      efforts: supportedEfforts,
      stripReasoning: false,
      transientEfforts,
    };
  }

  log.write("  預設    ");
  try {
    const result = await testResponse(apiRoot, apiKey, model, null);
    if (result.ok) {
      log.line(fixedEffort ? `支援，上游模型固定為 ${fixedEffort}` : "支援，但不提供推理強度控制");
      return { supported: true, efforts: [], stripReasoning: true, transientEfforts };
    }
    log.line(`不支持（HTTP ${result.status}）`);
    return {
      supported: false,
      efforts: [],
      stripReasoning: false,
      transientEfforts,
      transient: isTransientProbeStatus(result.status),
    };
  } catch (error) {
    log.line(`暫時不可用（${error instanceof Error ? error.message : String(error)}）`);
    return { supported: false, efforts: [], stripReasoning: false, transientEfforts, transient: true };
  }
}

// Codex 實際送出的工具格式：input 裡的 additional_tools 項目、namespace 分組，以及 Code Mode
// 的 custom（自由格式）工具 exec。簡單的文字探測測不出上游認不認得這些（例如 xAI 只收
// function 工具），結果模型加進去後第一輪就 422。
export const CODEX_TOOL_SHAPE_INPUT = [
  { type: "additional_tools", role: "developer", tools: [{ type: "namespace", name: "functions", description: "Tools.", tools: [
    { type: "custom", name: "exec", description: "Run code.", format: { type: "grammar", syntax: "lark", definition: "start: /[\\s\\S]+/" } },
  ] }] },
  { type: "message", role: "user", content: [{ type: "input_text", text: "Call the exec tool once with the input 1+1. Do not answer in text." }] },
];

// 回傳 "supported"、"unsupported"（上游拒收這些格式）、"ignored"（回 200 卻沒有呼叫工具，
// 多半是閘道悄悄丟掉了工具定義，例如 sharkora 的 Gemini）或 "unknown"（這次問不到）。
export async function probeCodexToolShapes(send, log = consoleProbeLog) {
  log.write("  Codex 工具格式  ");
  try {
    const result = await send({ input: CODEX_TOOL_SHAPE_INPUT, max_output_tokens: 1024 });
    if (result.ok) {
      if (result.toolCalled === false) {
        log.line("上游接受請求但沒有呼叫工具（可能丟掉了 Codex 工具格式）");
        return "ignored";
      }
      log.line("支持");
      return "supported";
    }
    if ([400, 404, 405, 422, 501].includes(result.status)) {
      log.line(`不支持（HTTP ${result.status}）`);
      return "unsupported";
    }
    log.line(`暫時無法確認（HTTP ${result.status}），先沿用 Responses`);
    return "unknown";
  } catch (error) {
    log.line(`暫時無法確認（${error instanceof Error ? error.message : String(error)}），先沿用 Responses`);
    return "unknown";
  }
}

// Chat Completions 的小型探測：串流一小段回覆。extra 用來測上游收不收某個參數。
async function testChatCompletion(apiRoot, apiKey, model, extra = {}) {
  const response = await fetchWithTimeout(
    `${apiRoot.replace(/\/$/, "")}/chat/completions`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with exactly OK." }],
        max_tokens: 32,
        stream: true,
        ...extra,
      }),
    },
    90000,
  );
  const text = await response.text();
  return {
    // 串流回應裡一定有 choices；少數伺服器不理會 stream 直接回整個 JSON，一樣有 choices。
    ok: response.ok && text.includes("\"choices\""),
    status: response.ok && !text.includes("\"choices\"") ? 502 : response.status,
    detail: response.ok ? "" : text.slice(0, 240),
  };
}

const CHAT_PROBE_TOOL = {
  type: "function",
  function: {
    name: "report_status",
    description: "Report the current status.",
    parameters: { type: "object", properties: {}, required: [] },
  },
};

// 回傳 { supported, transient, tools, streamOptions, efforts }。
export async function probeChatModel(apiRoot, apiKey, model, log = consoleProbeLog) {
  const describe = (error) => (error instanceof Error ? error.message : String(error));
  let streamOptions = true;
  log.write("  Chat Completions ");
  let result;
  try {
    result = await testChatCompletion(apiRoot, apiKey, model, { stream_options: { include_usage: true } });
    // 少數閘道不認得 stream_options：拿掉再試一次，之後就不要求用量。
    if (!result.ok && result.status === 400) {
      const retry = await testChatCompletion(apiRoot, apiKey, model);
      if (retry.ok) {
        result = retry;
        streamOptions = false;
      }
    }
  } catch (error) {
    log.line(`暫時不可用（${describe(error)}）`);
    return { supported: false, transient: true };
  }
  if (!result.ok) {
    const transient = isTransientProbeStatus(result.status);
    log.line(`${transient ? "暫時不可用" : "不支持"}（HTTP ${result.status}）${result.detail ? "：" + result.detail : ""}`);
    return { supported: false, transient };
  }
  log.line(streamOptions ? "支持" : "支持（閘道不接受 stream_options，不回報用量）");
  const base = streamOptions ? { stream_options: { include_usage: true } } : {};

  // 基礎連通確認後，工具、推理強度與 Fast 探測互不相依，平行一次跑完。
  const fixedEffort = fixedReasoningEffort(model);
  const fastLog = bufferedProbeLog();
  const [toolsRes, effortRes, fastProbe] = await Promise.all([
    testChatCompletion(apiRoot, apiKey, model, { ...base, tools: [CHAT_PROBE_TOOL] })
      .then((probe) => ({ probe })).catch((error) => ({ error })),
    fixedEffort
      ? Promise.resolve({ fixed: fixedEffort })
      : probeChatEfforts(apiRoot, apiKey, model, base),
    probeServiceTier((tier) => testChatCompletion(apiRoot, apiKey, model, { ...base, service_tier: tier }), fastLog),
  ]);

  log.write("  工具呼叫         ");
  let tools = true;
  if (toolsRes.error) {
    log.line(`暫時無法確認（${describe(toolsRes.error)}），先當作支援`);
  } else if (toolsRes.probe.ok) {
    log.line("支持");
  } else if (isTransientProbeStatus(toolsRes.probe.status)) {
    log.line(`暫時無法確認（HTTP ${toolsRes.probe.status}），先當作支援`);
  } else {
    tools = false;
    log.line(`不支持（HTTP ${toolsRes.probe.status}），這個模型在 Codex 裡只能用文字回答`);
  }

  const efforts = effortRes.efforts || [];
  if (effortRes.fixed) log.line("  上游模型固定為 " + effortRes.fixed);
  else {
    for (const [level, result] of effortRes.results) {
      log.line("  Chat " + level + "  " + (result.ok ? "接受" : "HTTP " + (result.status || "未知")));
    }
    if (!effortRes.validated) log.line("  無效檔位也被接受或無法驗證，僅保留通過的基本與已知檔位。");
    log.line("  推理強度控制     " + (efforts.length ? "reasoning_effort（" + efforts.join("／") + "）" : "使用模型預設"));
  }
  log.write(fastLog.text());
  const transientEfforts = effortRes.results ? EFFORTS.filter(level => {
    const probe = effortRes.results.get(level);
    return isTransientProbeStatus(probe.status) || (probe.ok && !efforts.includes(level) &&
      isTransientProbeStatus(effortRes.results.get("invalid_control").status));
  }) : [];
  return { supported: true, transient: false, tools, streamOptions, efforts, fastProbe,
    ...(transientEfforts.length ? { transientEfforts } : {}) };
}

// 每個模型最多兩個並行檔位探測，避免一次送出六個請求。
async function probeChatEfforts(apiRoot, apiKey, model, base) {
  const results = new Map();
  const levels = [...EFFORTS, "invalid_control"];
  for (let i = 0; i < levels.length; i += 2) {
    const batch = levels.slice(i, i + 2);
    const replies = await Promise.all(batch.map(reasoning_effort =>
      testChatCompletion(apiRoot, apiKey, model, { ...base, reasoning_effort })
        .catch(() => ({ ok: false, status: 0 }))));
    batch.forEach((level, j) => results.set(level, replies[j]));
  }
  const validated = [400, 422].includes(results.get("invalid_control").status);
  const known = ["low", "medium", "high", ...knownChatExtraEfforts(model)];
  const efforts = EFFORTS.filter(level => results.get(level).ok && (validated || known.includes(level)));
  return { results, efforts, validated };
}

// Chat Completions 的 low／medium／high 以外的檔位。很多閘道照收不存在的 reasoning_effort
// （回 200、落回預設），狀態碼分不出真假，所以只對已知支援的模型加入；其他模型在管理頁
// 「修改模型」手動調整。比對上游 ID 的最後一段，不分大小寫。
const KNOWN_CHAT_EXTRA_EFFORTS = Object.freeze({
  // Gemini 4 家族目前只有 Hydrogen 有 Extra High。
  "gemini-4-hydrogen": ["xhigh"],
});

export function knownChatExtraEfforts(model) {
  const key = String(model || "").split("/").at(-1).toLowerCase();
  return [...(KNOWN_CHAT_EXTRA_EFFORTS[key] || [])];
}

// 辨識上游模型 ID 中獨立的推理檔位，忽略供應商前綴和大小寫。
function fixedReasoningEffort(model) {
  const id = String(model || "").split("/").at(-1).toLowerCase();
  const words = id.replace(/extra[-_.:]high/g, "xhigh").split(/[-_.:]+/);
  return words.findLast(word => EFFORTS.includes(word) || ["none", "minimal", "ultra"].includes(word)) ?? null;
}

function normalizeFixedReasoningRoute(route) {
  if (route.transport === "antigravity-cli" || !fixedReasoningEffort(route.upstreamModel)) return route;
  const updated = { ...route, efforts: [], stripReasoning: true, fixedReasoning: true };
  delete updated.effortsManual;
  delete updated.modeEfforts;
  return updated;
}

// --- 中轉供應商 ---------------------------------------------------------------
//
// 1.24.0 起可以同時設定多家。settings.json 以 providers 陣列記錄；舊版只有一家，
// 欄位直接放在頂層。讀的時候兩種都認，寫的時候一律寫成新格式。
//
// 第一家是主要供應商：「安裝或重新配置」改的是它，Codex 內建 image_gen 也送它。
// 舊版的唯一一家 id 是 default，它的選擇器 ID 與顯示名稱規則與以前完全相同，
// 既有對話選的模型不會因為升級而失效。其他供應商的路由帶 providerId，
// 選擇器 ID 與顯示名稱都含供應商名稱，同一個模型在兩家都有時才不會撞在一起。
export const DEFAULT_PROVIDER_ID = "default";
// Claude 訂閱（Claude CLI）的路由也帶 providerId，但它不在 providers 陣列裡：沒有 Base URL 與 API Key。
export const CLAUDE_CLI_PROVIDER_ID = "claude-cli";
const LEGACY_PROVIDER_FIELDS = ["apiRoot", "baseUrl", "keychainService", "keychainAccount", "credentialPath"];
const PROVIDER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;
const RESERVED_PROVIDER_IDS = new Set([DEFAULT_PROVIDER_ID, "api", "custom", "official", CLAUDE_CLI_PROVIDER_ID, "antigravity-cli"]);

function providerRecord(source, id) {
  return {
    id,
    baseUrl: source.baseUrl,
    apiRoot: source.apiRoot,
    keychainService: source.keychainService,
    keychainAccount: source.keychainAccount || "codex",
    credentialPath: source.credentialPath ?? null,
    // 顯示名稱與模型前綴是 1.28.0 起的選填欄位；舊設定沒有，讀到無效值也一律當作沒設定。
    ...(validProviderName(source.name) ? { name: validProviderName(source.name) } : {}),
    ...(validModelPrefix(source.modelPrefix) ? { modelPrefix: validModelPrefix(source.modelPrefix) } : {}),
  };
}

export function installedProviders(settings, manifest = null) {
  for (const source of [settings, manifest]) {
    if (Array.isArray(source?.providers) && source.providers.length > 0) {
      return source.providers.map((provider) => providerRecord(provider, String(provider.id || DEFAULT_PROVIDER_ID)));
    }
  }
  // 舊版只有一家，欄位在頂層；settings 缺的欄位用 manifest 補。
  const legacy = {};
  for (const field of LEGACY_PROVIDER_FIELDS) legacy[field] = settings?.[field] ?? manifest?.[field];
  if (!legacy.baseUrl && !legacy.apiRoot && !legacy.keychainService) return [];
  return [providerRecord(legacy, DEFAULT_PROVIDER_ID)];
}

// 寫回 settings／manifest：記錄 providers，拿掉舊版放在頂層的單一供應商欄位。
export function withProviders(record, providers) {
  const next = { ...record, providers: providers.map((provider) => ({ ...provider })) };
  for (const field of LEGACY_PROVIDER_FIELDS) delete next[field];
  return next;
}

// install.json 另外留一份主要供應商的舊欄位：舊版安裝器的 status 與 rollback 不檢查版本，
// 仍會讀這些欄位（rollback 靠 keychainService 刪 Key，缺了會中途出錯）。讀取時以 providers 為準。
export function manifestWithProviders(manifest, providers) {
  const next = withProviders(manifest, providers);
  if (providers[0]) {
    for (const field of LEGACY_PROVIDER_FIELDS) next[field] = providers[0][field];
  }
  return next;
}

export function routeProviderId(route) {
  return route?.providerId || DEFAULT_PROVIDER_ID;
}

export function providerIdError(id, takenIds = []) {
  if (!PROVIDER_ID_PATTERN.test(id)) {
    return "ID 只能用小寫英文、數字與連字號，1 到 24 個字元，不能以連字號開頭或結尾。";
  }
  if (RESERVED_PROVIDER_IDS.has(id)) return `「${id}」是保留名稱，請換一個。`;
  if (takenIds.includes(id)) return `已經有叫「${id}」的供應商了。`;
  return null;
}

// --- 供應商的顯示名稱與模型前綴 -------------------------------------------------
//
// id 一旦建立就不改：選擇器 ID、路由的 providerId、生圖設定與既有對話都靠它對應，
// 主要供應商的 id 還是舊版留下的 default。使用者看到的「名稱」另存在 name，
// 只影響管理頁、終端選單與記錄的顯示。
//
// 模型前綴決定這家模型在選擇器裡的顯示名稱。沒設定時沿用預設規則：上游已有前綴
// （例如 ark/gpt-6-sol）就用上游原名，否則補「供應商 id/」，主要供應商補 api/。
// 設定之後一律顯示成「前綴/模型名」，上游自帶的前綴會被取代，不會疊成兩層。
// 只有自動產生的顯示名稱會跟著前綴改；使用者手動改過的名稱保留。
export const PROVIDER_NAME_MAX_LENGTH = 32;
const MODEL_PREFIX_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,30}[A-Za-z0-9])?$/;

function validProviderName(value) {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim();
  return name && name.length <= PROVIDER_NAME_MAX_LENGTH && !/[\u0000-\u001f\u007f]/.test(name) ? name : null;
}

function validModelPrefix(value) {
  return typeof value === "string" && MODEL_PREFIX_PATTERN.test(value) ? value : null;
}

// 空白、null 代表沿用預設規則；結尾的斜線會被去掉（使用者常照著畫面輸入「ark/」）。
export function normalizeModelPrefix(value) {
  if (value === undefined || value === null) return null;
  const prefix = String(value).trim().replace(/\/+$/, "");
  if (!prefix) return null;
  if (!MODEL_PREFIX_PATTERN.test(prefix)) {
    fail("前綴只能用英文字母、數字、點、底線與連字號，1 到 32 個字元，開頭與結尾必須是英文字母或數字。");
  }
  return prefix;
}

// 空白、null 代表不另取名稱，顯示供應商 id。
export function normalizeProviderName(value) {
  if (value === undefined || value === null) return null;
  const name = String(value).replace(/\s+/g, " ").trim();
  if (!name) return null;
  if (name.length > PROVIDER_NAME_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    fail(`供應商名稱最多 ${PROVIDER_NAME_MAX_LENGTH} 個字，且不能包含控制字元。`);
  }
  return name;
}

export function providerName(provider) {
  return provider?.name || provider?.id || "";
}

export function modelPrefixFor(settings, providerId) {
  if (providerId === CLAUDE_CLI_PROVIDER_ID) return validModelPrefix(settings?.claudeCli?.modelPrefix);
  const provider = installedProviders(settings).find((item) => item.id === providerId);
  return provider?.modelPrefix || null;
}

// 預設規則或指定前綴下的自動顯示名稱。
export function autoModelDisplayName(route, prefix = null) {
  const model = String(route?.upstreamModel || "");
  if (prefix) return `${prefix}/${model.split("/").at(-1)}`;
  if (model.includes("/")) return model;
  const providerId = routeProviderId(route);
  return `${providerId === DEFAULT_PROVIDER_ID ? "api" : providerId}/${model}`;
}

// 同一家的自動顯示名稱。取代上游前綴後，同一家若有兩個模型最後一段相同
// （例如 ark/x 與 azure/x），改用「前綴/完整上游 ID」，名稱才不會撞在一起。
export function autoModelDisplayNames(routes, prefix = null) {
  const counts = new Map();
  const base = (route) => String(route.upstreamModel || "").split("/").at(-1);
  if (prefix) for (const route of routes) counts.set(base(route), (counts.get(base(route)) || 0) + 1);
  return new Map(routes.map((route) => [route.pickerSlug, prefix && counts.get(base(route)) > 1
    ? `${prefix}/${route.upstreamModel}`
    : autoModelDisplayName(route, prefix)]));
}

// 這個名稱是不是自動產生的：預設規則、指定前綴下的兩種寫法，或上游原名。
function isAutoDisplayName(name, route, prefix) {
  return name === route.upstreamModel || name === autoModelDisplayName(route, null) ||
    (Boolean(prefix) && (name === autoModelDisplayName(route, prefix) || name === `${prefix}/${route.upstreamModel}`));
}

// 新加入的路由套用供應商的前綴。只動自動產生的名稱，並與同一家既有的模型一起檢查重名。
export function applyModelPrefix(newRoutes, prefix, existingRoutes = []) {
  if (!prefix) return newRoutes;
  const added = new Set(newRoutes.map((route) => route.pickerSlug));
  const siblings = existingRoutes.filter((route) => !added.has(route.pickerSlug) &&
    newRoutes.some((item) => routeProviderId(item) === routeProviderId(route) &&
      (item.transport === "claude-cli") === (route.transport === "claude-cli")));
  const names = autoModelDisplayNames([...siblings, ...newRoutes], prefix);
  return newRoutes.map((route) => (route.displayName && !isAutoDisplayName(route.displayName, route, null)
    ? route
    : { ...route, displayName: names.get(route.pickerSlug) }));
}

function providerRoutes(routes, providerId) {
  return routes.filter((route) => providerId === CLAUDE_CLI_PROVIDER_ID
    ? route.transport === "claude-cli"
    : route.transport !== "claude-cli" && routeProviderId(route) === providerId);
}

// 修改供應商的顯示名稱、模型前綴與 Base URL。只改名稱與前綴時不必重啟路由器；
// 變更 Base URL 時一併更新 apiRoot、keychainService、credentialPath、路由的 providerHost
// 與模型目錄裡的來源描述，並由呼叫端重啟路由器。name／modelPrefix 為 undefined 表示不修改，
// 空字串代表恢復預設；Claude 訂閱只能改前綴，名稱固定且沒有 Base URL。
export function planEditProvider(manifest, settings, catalog, providerId, { name, modelPrefix, baseUrl, apiRoot } = {}) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法修改供應商。");
  }
  const cli = providerId === CLAUDE_CLI_PROVIDER_ID;
  const providers = installedProviders(settings, manifest);
  const provider = cli ? null : providers.find((item) => item.id === providerId);
  if (!cli && !provider) fail(`找不到供應商：${terminalSafeText(providerId, 40)}`);
  const routes = providerRoutes(settings.routes, providerId);
  if (cli && routes.length === 0) fail("尚未連接 Claude 訂閱，沒有可以修改的模型前綴。");

  let nextName = cli ? null : provider.name || null;
  if (name !== undefined) {
    if (cli) {
      if (name !== null && String(name).trim() !== "") fail("Claude 訂閱的名稱目前不支援修改。");
    } else {
      nextName = normalizeProviderName(name);
      if (nextName === provider.id) nextName = null;
      if (nextName) {
        const folded = nextName.toLowerCase();
        const clash = providers.find((item) => item.id !== provider.id &&
          [item.id, item.name].some((value) => typeof value === "string" && value.toLowerCase() === folded));
        if (clash) fail(`已經有叫「${nextName}」的供應商了。`);
        if (RESERVED_PROVIDER_IDS.has(folded) && folded !== provider.id) fail(`「${nextName}」是保留名稱，請換一個。`);
      }
    }
  }
  const previousPrefix = cli ? validModelPrefix(settings.claudeCli?.modelPrefix) : provider.modelPrefix || null;
  const nextPrefix = modelPrefix === undefined ? previousPrefix : normalizeModelPrefix(modelPrefix);

  let nextBaseUrl = cli ? null : provider.baseUrl;
  if (baseUrl !== undefined) {
    if (cli) {
      if (baseUrl !== null && String(baseUrl).trim() !== "") fail("Claude 訂閱沒有 Base URL，不支援修改。");
    } else {
      const rawUrl = baseUrl === null ? "" : String(baseUrl).trim();
      if (!rawUrl) fail("請填寫 Base URL。");
      nextBaseUrl = normalizeUrl(rawUrl);
      const clash = providers.find((item) => item.id !== provider.id && item.baseUrl === nextBaseUrl);
      if (clash) fail(`這個 Base URL 已經是供應商「${providerName(clash)}」。`);
    }
  }
  const baseUrlChanged = !cli && nextBaseUrl !== provider.baseUrl;
  const resolvedApiRoot = !cli && apiRoot !== undefined && apiRoot !== null && String(apiRoot).trim() !== ""
    ? normalizeUrl(String(apiRoot).trim()) : null;
  const nextApiRoot = cli ? null : (resolvedApiRoot || (baseUrlChanged ? candidateApiRoots(nextBaseUrl)[0] : provider.apiRoot));
  const nextKeychainService = cli ? null : (baseUrlChanged ? keychainServiceFor(nextBaseUrl) : provider.keychainService);
  const nextCredentialPath = cli ? null : (baseUrlChanged
    ? (isWindows ? credentialFileFor(nextKeychainService) : null)
    : (provider.credentialPath ?? null));
  const previousHost = cli ? null : new URL(provider.apiRoot || provider.baseUrl).host;
  const nextHost = cli ? null : new URL(nextApiRoot).host;
  const routeSlugs = new Set(routes.map((route) => route.pickerSlug));

  const entries = new Map(catalog.models.map((model) => [model.slug, model]));
  const targets = autoModelDisplayNames(routes, nextPrefix);
  const renames = [];
  const kept = [];
  for (const route of routes) {
    const current = entries.get(route.pickerSlug)?.display_name || route.displayName || route.upstreamModel;
    if (!isAutoDisplayName(current, route, previousPrefix)) {
      kept.push({ slug: route.pickerSlug, displayName: current, upstreamModel: route.upstreamModel });
      continue;
    }
    const target = targets.get(route.pickerSlug);
    if (target !== current || route.displayName !== target) {
      renames.push({ slug: route.pickerSlug, from: current, to: target, upstreamModel: route.upstreamModel });
    }
  }
  const renamed = new Map(renames.map((item) => [item.slug, item.to]));
  const updateRoute = (route) => {
    let next = route;
    if (renamed.has(route.pickerSlug)) next = { ...next, displayName: renamed.get(route.pickerSlug) };
    if (baseUrlChanged && routeSlugs.has(route.pickerSlug)) {
      next = { ...next, providerHost: nextHost };
      delete next.preferredKeyId;
    }
    return next;
  };
  const routeBySlug = new Map(routes.map((route) => [route.pickerSlug, route]));
  const hostChanged = baseUrlChanged && nextHost !== previousHost;
  let catalogChanged = renames.length > 0;
  const updatedModels = catalog.models.map((model) => {
    let next = model;
    if (renamed.has(model.slug)) next = { ...next, display_name: renamed.get(model.slug) };
    if (hostChanged && routeBySlug.has(model.slug) && typeof next.description === "string") {
      const route = routeBySlug.get(model.slug);
      const oldDesc = `${route.upstreamModel}，由 ${route.providerHost || previousHost} 提供`;
      if (next.description === oldDesc) {
        next = { ...next, description: `${route.upstreamModel}，由 ${nextHost} 提供` };
        catalogChanged = true;
      }
    }
    return next;
  });
  const nextCatalog = !catalogChanged ? catalog : {
    ...catalog,
    models: updatedModels,
  };
  // 同名不擋：使用者可能就是想這樣命名；交給畫面提醒。
  const counts = new Map();
  for (const model of nextCatalog.models) {
    if (!String(model.slug).startsWith("custom/") || typeof model.display_name !== "string") continue;
    counts.set(model.display_name, [...(counts.get(model.display_name) || []), model.slug]);
  }
  const conflicts = [...counts].filter(([value, slugs]) => slugs.length > 1 && slugs.some((slug) => renamed.has(slug)) && value)
    .map(([value, slugs]) => ({ displayName: value, slugs }));

  const withFields = (record) => {
    const next = { ...record };
    delete next.name;
    delete next.modelPrefix;
    if (nextName) next.name = nextName;
    if (nextPrefix) next.modelPrefix = nextPrefix;
    if (baseUrlChanged) {
      next.baseUrl = nextBaseUrl;
      next.apiRoot = nextApiRoot;
      next.keychainService = nextKeychainService;
      next.credentialPath = nextCredentialPath;
    }
    return next;
  };
  const routesOf = (record) => (Array.isArray(record.routes) ? record.routes.map(updateRoute) : record.routes);
  let nextSettings;
  let nextManifest;
  if (cli) {
    const claudeCli = (record) => {
      const next = { ...(record || {}) };
      delete next.modelPrefix;
      if (nextPrefix) next.modelPrefix = nextPrefix;
      return next;
    };
    nextSettings = { ...settings, routes: routesOf(settings), claudeCli: claudeCli(settings.claudeCli) };
    nextManifest = { ...manifest, routes: routesOf(manifest),
      ...(manifest.claudeCli || settings.claudeCli ? { claudeCli: claudeCli(manifest.claudeCli || settings.claudeCli) } : {}) };
  } else {
    const nextProviders = providers.map((item) => (item.id === provider.id ? withFields(item) : item));
    nextSettings = withProviders({ ...settings, routes: routesOf(settings) }, nextProviders);
    nextManifest = manifestWithProviders({ ...manifest, routes: routesOf(manifest) }, nextProviders);
  }
  const providerChanged = nextName !== (cli ? null : provider.name || null) || nextPrefix !== previousPrefix;
  return {
    changed: providerChanged || baseUrlChanged || renames.length > 0,
    providerId,
    name: nextName,
    previousName: cli ? null : provider.name || null,
    modelPrefix: nextPrefix,
    previousModelPrefix: previousPrefix,
    baseUrl: nextBaseUrl,
    previousBaseUrl: cli ? null : provider.baseUrl,
    apiRoot: nextApiRoot,
    previousApiRoot: cli ? null : provider.apiRoot,
    baseUrlChanged,
    keychainService: nextKeychainService,
    previousKeychainService: cli ? null : provider.keychainService,
    restartRouter: baseUrlChanged,
    renames,
    kept,
    conflicts,
    restartDesktop: renames.length > 0,
    settings: nextSettings,
    manifest: nextManifest,
    catalog: nextCatalog,
  };
}

// 從網址猜一個好記的名稱：api.openrouter.ai → openrouter、relay.example.com.cn → example。
// 只是預設值，使用者可以改。
const GENERIC_HOST_LABELS = new Set(["api", "www", "gateway", "gw"]);
const SECOND_LEVEL_SUFFIXES = new Set(["com", "net", "org", "co", "ac", "gov", "edu"]);

// 常用供應商的預設 Base URL。端點與協議整理自 CC Switch（MIT）公開的 Codex 供應商預設
// （https://github.com/farion1231/cc-switch/blob/main/src/config/codexProviderPresets.ts），
// 只收原廠 API 與中立的聚合平台，不收推廣或邀請碼連結。協議不必寫：新增時照常探測
// /responses，不通再改用 /chat/completions；預設只省去查網址，能不能用仍以使用者的 Key 實測為準。
export const PROVIDER_PRESETS = Object.freeze([
  { key: "anthropic", id: "anthropic", icon: "anthropic", name: "Anthropic API", region: "global", baseUrl: "https://api.anthropic.com", keyUrl: "https://console.anthropic.com/settings/keys" },
  { key: "openai", id: "openai", icon: "openai", name: "OpenAI API", region: "global", baseUrl: "https://api.openai.com/v1", keyUrl: "https://platform.openai.com/api-keys" },
  { key: "openrouter", id: "openrouter", icon: "openrouter", name: "OpenRouter", region: "global", baseUrl: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/keys" },
  { key: "deepseek", id: "deepseek", icon: "deepseek", name: "DeepSeek", region: "global", baseUrl: "https://api.deepseek.com", keyUrl: "https://platform.deepseek.com/api_keys" },
  { key: "xai", id: "xai", icon: "xai", name: "xAI (Grok)", region: "global", baseUrl: "https://api.x.ai/v1", keyUrl: "https://console.x.ai" },
  { key: "kimi", id: "kimi", icon: "kimi", name: "Kimi (Moonshot)", region: "global", baseUrl: "https://api.moonshot.ai/v1", keyUrl: "https://platform.kimi.ai/console/api-keys" },
  { key: "kimi-coding", id: "kimi-coding", icon: "kimi", name: "Kimi For Coding", region: "global", baseUrl: "https://api.kimi.ai/coding/v1", keyUrl: "https://www.kimi.ai/code" },
  { key: "zai", id: "zai", icon: "zhipu", name: "Z.ai (GLM)", region: "global", baseUrl: "https://api.z.ai/api/v1", keyUrl: "https://z.ai" },
  { key: "qwen", id: "qwen", icon: "qwen", name: "Qwen (DashScope)", region: "global", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", keyUrl: "https://home.qwencloud.com/api-keys" },
  { key: "minimax", id: "minimax", icon: "minimax", name: "MiniMax", region: "global", baseUrl: "https://api.minimax.io/v1", keyUrl: "https://platform.minimax.io" },
  { key: "stepfun", id: "stepfun", icon: "stepfun", name: "StepFun", region: "global", baseUrl: "https://api.stepfun.ai/v1", keyUrl: "https://platform.stepfun.ai/interface-key" },
  { key: "siliconflow", id: "siliconflow", icon: "siliconflow", name: "SiliconFlow", region: "global", baseUrl: "https://api.siliconflow.com/v1", keyUrl: "https://siliconflow.com" },
  { key: "nvidia", id: "nvidia", icon: "nvidia", name: "NVIDIA NIM", region: "global", baseUrl: "https://integrate.api.nvidia.com/v1", keyUrl: "https://build.nvidia.com/settings/api-keys" },
  { key: "opencode-go", id: "opencode-go", icon: "opencode", name: "OpenCode Go", region: "global", baseUrl: "https://opencode.ai/zen/go/v1", keyUrl: "https://opencode.ai/go" },
  { key: "novita", id: "novita", icon: "novita", name: "Novita AI", region: "global", baseUrl: "https://api.novita.ai/openai/v1", keyUrl: "https://novita.ai" },
  { key: "aihubmix", id: "aihubmix", icon: "aihubmix", name: "AiHubMix", region: "global", baseUrl: "https://aihubmix.com/v1", keyUrl: "https://aihubmix.com" },
  { key: "kimi-cn", id: "kimi", icon: "kimi", name: "Kimi (Moonshot)", region: "cn", baseUrl: "https://api.moonshot.cn/v1", keyUrl: "https://platform.kimi.com/console/api-keys" },
  { key: "kimi-coding-cn", id: "kimi-coding", icon: "kimi", name: "Kimi For Coding", region: "cn", baseUrl: "https://api.kimi.com/coding/v1", keyUrl: "https://www.kimi.com/code" },
  { key: "zhipu", id: "zhipu", icon: "zhipu", name: "Zhipu GLM (BigModel)", region: "cn", baseUrl: "https://open.bigmodel.cn/api/v1", keyUrl: "https://open.bigmodel.cn" },
  { key: "qwen-cn", id: "qwen", icon: "qwen", name: "Qwen (DashScope)", region: "cn", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", keyUrl: "https://platform.qianwenai.com/home/api-keys" },
  { key: "minimax-cn", id: "minimax", icon: "minimax", name: "MiniMax", region: "cn", baseUrl: "https://api.minimax.cn/v1", keyUrl: "https://platform.minimax.cn" },
  { key: "stepfun-cn", id: "stepfun", icon: "stepfun", name: "StepFun", region: "cn", baseUrl: "https://api.stepfun.com/v1", keyUrl: "https://platform.stepfun.com/interface-key" },
  { key: "siliconflow-cn", id: "siliconflow", icon: "siliconflow", name: "SiliconFlow", region: "cn", baseUrl: "https://api.siliconflow.cn/v1", keyUrl: "https://siliconflow.cn" },
  { key: "mimo", id: "mimo", icon: "mimo", name: "Xiaomi MiMo", region: "cn", baseUrl: "https://api.xiaomimimo.com/v1", keyUrl: "https://platform.xiaomimimo.com/#/console/api-keys" },
  { key: "hunyuan", id: "hunyuan", icon: "hunyuan", name: "Tencent TokenHub (Hunyuan)", region: "cn", baseUrl: "https://tokenhub.tencentmaas.com/v1", keyUrl: "https://console.cloud.tencent.com/tokenhub/apikey" },
  { key: "qianfan", id: "qianfan", icon: "qianfan", name: "Baidu Qianfan", region: "cn", baseUrl: "https://qianfan.baidubce.com/v2", keyUrl: "https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application" },
  { key: "modelscope", id: "modelscope", icon: "modelscope", name: "ModelScope", region: "cn", baseUrl: "https://api-inference.modelscope.cn/v1", keyUrl: "https://modelscope.cn/my/myaccesstoken" },
  { key: "longcat", id: "longcat", icon: "longcat", name: "LongCat", region: "cn", baseUrl: "https://api.longcat.chat/openai/v1", keyUrl: "https://longcat.chat/platform/api_keys" },
].map((preset) => Object.freeze(preset)));

export function presetForBaseUrl(baseUrl) {
  const target = String(baseUrl || "").trim().replace(/\/+$/, "").toLowerCase();
  return PROVIDER_PRESETS.find((preset) => preset.baseUrl.toLowerCase() === target) || null;
}

function presetLabel(preset) {
  return `${preset.name}${preset.region === "cn" ? "（中國大陸）" : ""}`;
}

// 終端的 Base URL 提問：先列出常用供應商，可以輸入編號，也可以直接貼網址。
async function askProviderBaseUrl(defaultValue = null) {
  console.log("常用供應商（輸入編號即可帶入網址；其他服務直接貼上 Base URL）：");
  const width = String(PROVIDER_PRESETS.length).length;
  PROVIDER_PRESETS.forEach((preset, index) => {
    console.log(`  ${String(index + 1).padStart(width)}. ${presetLabel(preset)}  ${preset.baseUrl}`);
  });
  const answer = String(await ask("Base URL（OpenAI 相容服務或官方 Anthropic API）", defaultValue) ?? "").trim();
  if (!/^\d{1,3}$/.test(answer)) return answer;
  const preset = PROVIDER_PRESETS[Number(answer) - 1];
  if (!preset) fail(`沒有編號 ${answer} 的常用供應商。`);
  console.log(`已選擇 ${presetLabel(preset)}：${preset.baseUrl}`);
  console.log(`取得 API Key：${preset.keyUrl}`);
  return preset.baseUrl;
}

export function suggestProviderId(baseUrl, takenIds = []) {
  let base = "relay";
  const preset = presetForBaseUrl(baseUrl);
  if (preset) base = preset.id;
  else try {
    const hostname = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (hostname === "localhost" || isIP(hostname)) base = "local";
    else {
      const labels = hostname.split(".").filter(Boolean);
      let end = labels.length - 1;
      if (end >= 2 && SECOND_LEVEL_SUFFIXES.has(labels[end - 1])) end -= 1;
      const meaningful = labels.slice(0, Math.max(end, 1)).filter((label) => !GENERIC_HOST_LABELS.has(label));
      base = meaningful.at(-1) || base;
    }
  } catch { /* 網址無效時用預設名稱，稍後的驗證會擋下網址本身。 */ }
  base = base.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "relay";
  let candidate = base;
  for (let suffix = 2; providerIdError(candidate, takenIds); suffix += 1) candidate = `${base}-${suffix}`;
  return candidate;
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return String(url || ""); }
}

function providerLine(provider, routes = []) {
  const count = routes.filter((route) => routeProviderId(route) === provider.id).length;
  const id = provider.name ? `ID ${provider.id}，` : "";
  return `${providerName(provider)}（${id}${hostOf(provider.baseUrl || provider.apiRoot)}）— ${count} 個模型`;
}

function printProviders(providers, routes = []) {
  if (providers.length === 1) {
    console.log(`Base URL：${providers[0].baseUrl}`);
    return;
  }
  console.log(`供應商：${providers.length} 家`);
  providers.forEach((provider, index) => {
    console.log(`  ${index + 1}. ${providerLine(provider, routes)}${index === 0 ? "，主要供應商" : ""}`);
  });
}

// 依編號或名稱選一家。allowCancel 時 Enter 或 cancel 回傳 null。
async function chooseProvider(providers, routes, question, { preferredId = null, allowCancel = false } = {}) {
  providers.forEach((provider, index) => console.log(`  ${index + 1}. ${providerLine(provider, routes)}`));
  const preferred = Math.max(0, providers.findIndex((provider) => provider.id === preferredId));
  const answer = (await ask(
    `${question}（編號或名稱${allowCancel ? "；Enter／cancel 返回" : ""}）`,
    allowCancel ? null : String(preferred + 1),
  )).trim().toLowerCase();
  if (allowCancel && (!answer || answer === "cancel")) return null;
  // 名稱可以是另外取的顯示名稱，也可以是供應商 id；不分大小寫。
  const provider = /^\d+$/.test(answer)
    ? providers[Number(answer) - 1]
    : providers.find((item) => item.id === answer || item.name?.toLowerCase() === answer);
  if (!provider) fail(`找不到供應商：${answer}`);
  return provider;
}

export function pickerSlug(model, providerId = DEFAULT_PROVIDER_ID) {
  const scope = providerId && providerId !== DEFAULT_PROVIDER_ID ? providerId : null;
  const readable = model
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 44) || "model";
  const digest = createHash("sha256").update(scope ? `${scope}\n${model}` : model).digest("hex").slice(0, 8);
  return scope ? `custom/${scope}-${readable}-${digest}` : `custom/${readable}-${digest}`;
}

export function withDefaultModelPrefix(route) {
  if (typeof route?.upstreamModel !== "string" || !route.upstreamModel) return route;
  const model = route.upstreamModel;
  const providerId = routeProviderId(route);
  // 已有上游前綴時保留原名；不同供應商仍由 pickerSlug 與 providerId 區分。
  if (model.includes("/")) return route.displayName ? route : { ...route, displayName: model };
  if (providerId !== DEFAULT_PROVIDER_ID) {
    if (route.displayName && route.displayName !== model) return route;
    return { ...route, displayName: `${providerId}/${model}` };
  }
  // 只補自動產生的顯示名稱；上游 ID、選擇器 ID 與使用者手動取的名稱都保留。
  if (route.displayName && route.displayName !== model) return route;
  return { ...route, displayName: `api/${model}` };
}

export function prefixCatalogDisplayNames(catalog, routes) {
  if (!Array.isArray(catalog?.models)) return catalog;
  const bySlug = new Map(routes.map((route) => [route.pickerSlug, withDefaultModelPrefix(route)]));
  let changed = false;
  const models = catalog.models.map((model) => {
    const route = bySlug.get(model.slug);
    if (!String(model.slug).startsWith("custom/") || !route ||
        route.upstreamModel.includes("/") ||
        (model.display_name && model.display_name !== route.upstreamModel) ||
        model.display_name === route.displayName) return model;
    changed = true;
    return { ...model, display_name: route.displayName };
  });
  return changed ? { ...catalog, models } : catalog;
}

function defaultEffort(efforts) {
  for (const effort of ["medium", "low", "high", "xhigh", "max"]) {
    if (efforts.includes(effort)) return effort;
  }
  return "none";
}

// Codex 在 Windows 上每次更新都裝進新的版本雜湊目錄，所以不能只記住當下那支
// 執行檔——路由器得知道去哪裡找最新的。
function codexBinSearchDir() {
  if (!isWindows) return null;
  return join(localAppData(), "OpenAI", "Codex", "bin");
}

// bundled 目錄把尚未普及的模型標成 hide，但實際能不能用是後端依帳號決定的；
// model_catalog_json 會蓋掉後端的判斷，於是帳號有權限也看不到。
export function applyForcedVisibility(models, forceListed) {
  if (!Array.isArray(forceListed) || forceListed.length === 0) return models;
  const forced = new Set(forceListed);
  return models.map((model) =>
    forced.has(model.slug) ? { ...model, visibility: "list" } : model,
  );
}

export function hiddenOfficialModels(catalog) {
  return (catalog?.models || []).filter(
    (model) =>
      !String(model?.slug || "").startsWith("custom/") &&
      model?.visibility === "hide",
  );
}


export function normalizeForceListedModels(officialModels, forceListed) {
  const known = new Set(
    (officialModels || [])
      .map((model) => model?.slug)
      .filter(
        (slug) =>
          typeof slug === "string" &&
          slug &&
          !slug.startsWith("custom/"),
      ),
  );
  const wanted = new Set(Array.isArray(forceListed) ? forceListed : []);
  return (officialModels || [])
    .map((model) => model?.slug)
    .filter(
      (slug) =>
        typeof slug === "string" &&
        known.has(slug) &&
        wanted.has(slug),
    );
}

// 只更新官方模型的 visibility，第三方 custom/* 項目原樣保留。
// 這是獨立 hidden-models 命令與路由器自動刷新共用的資料契約。
export function mergeCatalogForForcedModels(
  freshCatalog,
  currentCatalog,
  forceListed = [],
) {
  const officialModels = (freshCatalog?.models || []).filter(
    (model) => !String(model?.slug || "").startsWith("custom/"),
  );
  if (officialModels.length === 0) throw new Error("bundled 目錄沒有官方模型");
  const official = applyForcedVisibility(
    officialModels,
    normalizeForceListedModels(officialModels, forceListed),
  );
  const custom = (currentCatalog?.models || []).filter((model) =>
    String(model?.slug || "").startsWith("custom/"),
  );
  const maxPriority = Math.max(
    0,
    ...official.map((model) => Number(model.priority) || 0),
  );
  const renumbered = custom.map((model, index) => ({
    ...model,
    priority: maxPriority + index + 1,
  }));
  return { ...freshCatalog, models: [...official, ...renumbered] };
}

export function validateManagedCatalog(catalog, forceListed = [], customSlugs = [], hideOfficialModels = false) {
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const bySlug = new Map(
    models
      .filter((model) => typeof model?.slug === "string")
      .map((model) => [model.slug, model]),
  );
  const hiddenForced = forceListed.filter(
    (slug) => !hideOfficialModels && bySlug.get(slug)?.visibility === "hide",
  );
  const missingForced = forceListed.filter((slug) => !bySlug.has(slug));
  const missingCustom = customSlugs.filter((slug) => !bySlug.has(slug));
  return {
    ok: hiddenForced.length === 0 && missingForced.length === 0 && missingCustom.length === 0,
    hiddenForced,
    missingForced,
    missingCustom,
  };
}

// 使用者可以在 settings.json 裡調的旋鈕。安裝器用固定欄位重寫整個檔案，因此
// 沒列在這裡的東西每次重裝都會靜默消失——README 明文寫給使用者調的
// maxLogBytes、viewImageBridge、upstreamWebSocket* 全都在內。
// imageOutputDir 與 forceListedModels 不列在這：前者由 resolveImageOutputDir
// 處理（沒設過時還要算預設值），後者由 install() 直接沿用既有值——安裝流程
// 不再詢問隱藏模型，改由 hidden-models 命令單獨管理。
// 路由器讀取的每一個可調設定都要列在這裡；test/settings-keys.test.mjs 會核對。
export const preservedSettingKeys = [
  "claudeCli",
  "claudeStreamIdleTimeoutMs",
  "antigravityCli",
  // false 時路由器不寫 usage.jsonl（使用記錄）。
  "usageLog",
  // false 時不壓縮送往第三方閘道的請求；預設由路由器自動偵測閘道是否接受 zstd。
  "requestCompression",
  "authProbeGraceMs",
  "captureDir",
  "catalogRefresh",
  "closeOnUpstreamError",
  // 網頁管理介面拖曳排序後設為 "manual"：之後新增的模型接在最後，不再依探測清單重排。
  "customModelOrder",
  "hideOfficialModels",
  "classicSubagents",
  // Claude 觸發拒答時自動補送一句「繼續」重試一次，預設關閉。
  "claudeRefusalAutoContinue",
  // 網頁搜尋（/v1/alpha/search）改用的官方模型；未設定時路由器依模型目錄自動挑選。
  "searchModel",
  "quotaProtection",
  "privacyFilter",
  "heartbeatIntervalMs",
  "historyTtlMs",
  "maxHistoryBytes",
  "maxHttpBodyBytes",
  "maxLogBytes",
  "maxUpstreamRequestBytes",
  "upstreamWebSocket",
  "upstreamWebSocketCooldownMs",
  "upstreamWebSocketRetryMs",
  "upstreamWebSocketFailureThreshold",
  "viewImageBridge",
];

function readSettingsIfExists() {
  try {
    return JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return {};
  }
}

function readCatalogIfExists() {
  try {
    return JSON.parse(readFileSync(catalogPath, "utf8"));
  } catch {
    return null;
  }
}

function preservedSettings() {
  const previous = readSettingsIfExists();
  const kept = {};
  for (const key of preservedSettingKeys) {
    if (previous[key] !== undefined) kept[key] = previous[key];
  }
  return kept;
}

// 隱藏模型只由 hidden-models 命令使用：安裝流程不該為了一個與 Base URL、
// API Key、模型探測都無關的選項多問一次。
async function chooseForcedModels(officialModels, previous) {
  const hidden = officialModels.filter((model) => model.visibility === "hide");
  const previousList = Array.isArray(previous) ? previous : [];
  if (hidden.length === 0) return previousList.filter((slug) => slug);

  printHeading("隱藏的官方模型");
  console.log("以下模型被 Codex 的內建目錄標成隱藏，預設不會出現在選擇器裡：\n");
  hidden.forEach((model, index) => {
    const mark = previousList.includes(model.slug) ? "（目前已強制顯示）" : "";
    console.log(`  ${index + 1}. ${model.display_name || model.slug}`);
    console.log(`     ${model.slug} ${mark}`);
  });
  console.log(
    "\n能不能用是後端依帳號決定的，跟這份目錄無關。強制顯示後若帳號其實沒有權限，",
  );
  console.log("選了會在請求時失敗——改回來就好，不影響其他模型。" );

  const answer = (
    await ask(
      "要強制顯示哪幾個？逗號分隔編號、all 全選、none 清空、留空保留目前設定",
      "",
    )
  ).trim();
  if (!answer) return previousList;
  if (/^(none|0)$/i.test(answer)) return [];
  if (answer.toLowerCase() === "all") return hidden.map((model) => model.slug);

  const chosen = [];
  for (const piece of answer.split(/[,，\s]+/).filter(Boolean)) {
    const index = Number(piece);
    if (!Number.isInteger(index) || index < 1 || index > hidden.length) {
      fail(`選擇超出範圍：${piece}`);
    }
    const slug = hidden[index - 1].slug;
    if (!chosen.includes(slug)) chosen.push(slug);
  }
  return chosen;
}

function loadBundledCatalog() {
  const result = shell(
    codexBin,
    [
      "debug",
      "models",
      "--bundled",
      "-c",
      "model_catalog_json=null",
      "-c",
      'model_provider="openai"',
    ],
    { env: { ...env, CODEX_HOME: codexHome } },
  );
  const catalog = JSON.parse(result.stdout);
  if (!Array.isArray(catalog?.models) || catalog.models.length === 0) {
    fail("Codex 回傳了空的內建模型目錄。" );
  }
  return catalog;
}

export function catalogTemplates(bundled, current) {
  const bySlug = new Map((bundled.models || []).filter(m => !m.slug.startsWith("custom/")).map(m => [m.slug, m]));
  for (const model of current?.models || []) {
    if (!model.slug.startsWith("custom/")) bySlug.set(model.slug, model);
  }
  return { ...bundled, models: [...bySlug.values()] };
}

function loadCatalogTemplates() {
  if (!codexIntegrationEnabled() || !codexBin) return { models: [] };
  const bundled = loadBundledCatalog();
  try { return catalogTemplates(bundled, JSON.parse(readFileSync(catalogPath, "utf8"))); }
  catch { return bundled; }
}

export function mergeAddedModels(officialModels, current, routes, newRoutes) {
  const added = new Set(newRoutes.map(r => r.pickerSlug));
  const previous = new Map((current?.models || []).map(m => [m.slug, m]));
  return routes.map((route, index) => {
    if (!added.has(route.pickerSlug) && previous.has(route.pickerSlug)) return previous.get(route.pickerSlug);
    return customCatalogEntry(officialModels, route, index);
  });
}

// Claude CLI 的 Opus 可用 Claude Code 快速模式；是否真的可用（使用點數、帳號設定、
// 模型版本）由 CLI 判斷，不可用時 CLI 會改用一般速度。
// Responses／Chat Completions 路由：新增時探測到上游認得 service_tier=priority，或使用者
// 在管理頁手動開啟（route.fast === true）才顯示；路由器只對這些路由轉送 service_tier。
// Claude API 路由不支援。
export function fastConfigurable(route) {
  return Boolean(route) && route.transport !== "antigravity-cli" && route.transport !== "claude-cli"
    && route.transport !== "combo" && route.translate !== "anthropic";
}

// API 路由各自偵測；CLI 與組合模型沒有獨立的上游 WebSocket。
export function webSocketConfigurable(route) {
  return Boolean(route) && !route.transport && (!route.translate || ["chat", "anthropic"].includes(route.translate));
}

export function customSpeedTiers(route) {
  const cliFast = route?.transport === "claude-cli" && /opus/i.test(route.upstreamModel || "");
  const apiFast = fastConfigurable(route) && route.fast === true;
  const fast = cliFast || apiFast;
  return {
    additional_speed_tiers: fast ? ["fast"] : [],
    service_tiers: fast
      ? [cliFast
        ? { id: "priority", name: "Fast", description: "Claude 快速模式：輸出更快，改扣使用點數（usage credits）" }
        : { id: "priority", name: "Fast", description: "供應商的優先處理（service_tier=priority）：通常更快，費用依供應商計算" }]
      : [],
  };
}

// 更新既有自訂項目的速度等級及固定推理模型的選擇器資料。
// Antigravity CLI 走 ACP，文字與圖片都能送；舊版只宣告文字，更新時一併補上。
const ANTIGRAVITY_INPUT_MODALITIES = ["text", "image"];
export function refreshCustomCatalogCapabilities(catalog, routes) {
  if (!Array.isArray(catalog?.models)) return catalog;
  const bySlug = new Map((routes || []).map((route) => [route.pickerSlug, route]));
  const officialModels = catalog.models.filter((model) => !String(model?.slug || "").startsWith("custom/"));
  let changed = false;
  const models = catalog.models.map((model) => {
    const route = bySlug.get(model.slug);
    if (!route) return model;
    const tiers = customSpeedTiers(route);
    const effortFields = Array.isArray(route.efforts) || fixedReasoningEffort(route.upstreamModel)
      ? catalogEffortFields(route, model.default_reasoning_level) : {};
    if (route.transport === "antigravity-cli") effortFields.input_modalities = ANTIGRAVITY_INPUT_MODALITIES;
    // 沒有官方模板可對照（獨立模式）時不動既有值；沒有這個欄位等同關閉，需要開啟才補上。
    const template = catalogTemplateFor(officialModels, route);
    const toolSearch = template ? customToolSearch(route, model, template) : false;
    const capabilityFields = template && (toolSearch || model.supports_search_tool !== undefined)
      ? { ...effortFields, supports_search_tool: toolSearch }
      : effortFields;
    const instructions = modelIdentityInstructions(model.base_instructions, route);
    const messages = modelIdentityMessages(model.model_messages, route);
    const tiersMatch = isDeepStrictEqual(model.additional_speed_tiers ?? [], tiers.additional_speed_tiers)
      && isDeepStrictEqual(model.service_tiers ?? [], tiers.service_tiers);
    if (tiersMatch && instructions === model.base_instructions && messages === model.model_messages
      && Object.entries(capabilityFields).every(([key, value]) => isDeepStrictEqual(model[key], value))) return model;
    changed = true;
    return { ...model, ...tiers, ...capabilityFields, ...(instructions === undefined ? {} : { base_instructions: instructions }),
      ...(messages === undefined ? {} : { model_messages: messages }) };
  });
  return changed ? { ...catalog, models } : catalog;
}

// 模板的模型身分改用上游 ID。只調整已知開場，不替換使用者另外寫的指令。
const MODEL_IDENTITY = /^You are Codex, (?:a coding agent|an agent based on [^\r\n]+?)\.(?= You and the user|$)/;

function modelIdentityInstructions(instructions, route) {
  const model = String(route.upstreamModel || "").split("/").at(-1);
  if (typeof instructions !== "string" || !model) return instructions;
  return instructions.replace(MODEL_IDENTITY, () => `You are Codex, an agent based on ${model}.`);
}

// Codex 0.17x 起實際送出的是 model_messages.instructions_template；沒變時回傳原物件。
export function modelIdentityMessages(messages, route) {
  if (!messages || typeof messages !== "object" || typeof messages.instructions_template !== "string") return messages;
  const template = modelIdentityInstructions(messages.instructions_template, route);
  return template === messages.instructions_template ? messages : { ...messages, instructions_template: template };
}

export function orderCustomModelsByDiscovery(officialModels, customModels, routes, discoveredModels) {
  const upstreamBySlug = new Map(routes.map(route => [route.pickerSlug, route.upstreamModel]));
  const rank = new Map(discoveredModels.map((model, index) => [model, index]));
  const maxPriority = Math.max(0, ...officialModels.map(model => Number(model.priority) || 0));
  return customModels
    .map((model, index) => ({ model, index, rank: rank.get(upstreamBySlug.get(model.slug)) ?? Infinity }))
    .sort((left, right) => left.rank === right.rank
      ? left.index - right.index
      : left.rank - right.rank)
    .map(({ model }, index) => ({ ...model, priority: maxPriority + index + 1 }));
}

// 多家供應商時，選單裡的自訂模型依供應商分組，主要供應商在前。這次探測的那一家
// 照 orderCustomModelsByDiscovery 的規則排；其他家維持現有目錄裡的相對順序——
// settings 裡的順序是添加的先後，不是選單上的順序。只有一家時結果與
// orderCustomModelsByDiscovery 完全相同。
//
// manual：使用者在網頁管理介面拖曳排過順序。既有模型一律維持目前目錄裡的位置，
// 新模型接在最後（彼此之間依探測清單的順序），不再依供應商分組。
export function arrangeCustomModels(officialModels, customModels, routes, providerIds, probed, currentCatalog = null,
  { manual = false } = {}) {
  const maxPriority = Math.max(0, ...officialModels.map((model) => Number(model.priority) || 0));
  if (manual) {
    const catalogOrder = new Map((currentCatalog?.models || [])
      .filter((model) => String(model.slug).startsWith("custom/"))
      .map((model, index) => [model.slug, index]));
    const upstreamBySlug = new Map(routes.map((route) => [route.pickerSlug, route.upstreamModel]));
    const rank = new Map((probed?.models || []).map((model, index) => [model, index]));
    const position = (model) => catalogOrder.has(model.slug)
      ? [0, catalogOrder.get(model.slug)]
      : [1, rank.get(upstreamBySlug.get(model.slug)) ?? Number.MAX_SAFE_INTEGER];
    return customModels
      .map((model, index) => ({ model, index, position: position(model) }))
      .sort((left, right) => left.position[0] - right.position[0] ||
        left.position[1] - right.position[1] || left.index - right.index)
      .map(({ model }, index) => ({ ...model, priority: maxPriority + index + 1 }));
  }
  const providerOf = new Map(routes.map((route) => [route.pickerSlug, routeProviderId(route)]));
  const probedRoutes = routes.filter((route) => routeProviderId(route) === probed.providerId);
  const ranked = orderCustomModelsByDiscovery(officialModels, customModels, probedRoutes, probed.models);
  const catalogOrder = new Map((currentCatalog?.models || []).map((model, index) => [model.slug, index]));
  const groupOf = (model) => {
    const index = providerIds.indexOf(providerOf.get(model.slug));
    return index < 0 ? providerIds.length : index;
  };
  const orderKey = (model, index) => {
    if (providerOf.get(model.slug) === probed.providerId) return [0, index];
    return catalogOrder.has(model.slug) ? [0, catalogOrder.get(model.slug)] : [1, index];
  };
  return ranked
    .map((model, index) => ({ model, group: groupOf(model), key: orderKey(model, index) }))
    .sort((left, right) => left.group - right.group || left.key[0] - right.key[0] || left.key[1] - right.key[1])
    .map(({ model }, index) => ({ ...model, priority: maxPriority + index + 1 }));
}

// 在既有供應商追加模型。純函式：寫檔、重啟與驗證交給 commitRouterChange。
export function planAddModels(manifest, settings, catalog, templates, provider, newRoutes, discoveredModels,
  binary = codexBin) {
  const providers = installedProviders(settings, manifest);
  const current = providers.find((item) => item.id === provider?.id);
  if (!current) fail(`找不到供應商：${provider?.id}`);
  if (!Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法添加模型。");
  }
  if (newRoutes.some((route) => routeProviderId(route) !== provider.id)) fail("新模型與供應商不一致，配置未改動。");
  const existing = new Set(settings.routes.map((route) => route.pickerSlug));
  // 供應商設了模型前綴時，新模型的自動名稱跟著前綴走，與既有模型一致。
  const added = applyModelPrefix(newRoutes.filter((route) => !existing.has(route.pickerSlug)), current.modelPrefix, settings.routes)
    .map(withModeEfforts);
  if (added.length === 0) fail("所選模型都已配置，配置未改動。");
  const routes = [...settings.routes, ...added];
  const officialModels = applyForcedVisibility(
    templates.models.filter((model) => !String(model.slug).startsWith("custom/")),
    settings.forceListedModels,
  );
  const customModels = arrangeCustomModels(
    officialModels,
    mergeAddedModels(officialModels, catalog, routes, added),
    routes,
    providers.map((item) => item.id),
    { providerId: provider.id, models: discoveredModels },
    catalog,
    { manual: settings.customModelOrder === "manual" },
  );
  const binaryField = binary ? { codexBin: binary } : {};
  return {
    added,
    settings: withProviders({ ...settings, version: INSTALLER_VERSION, routes, ...binaryField }, providers),
    manifest: manifestWithProviders({ ...manifest, version: INSTALLER_VERSION, routes, ...binaryField }, providers),
    catalog: { ...templates, models: [...officialModels, ...customModels] },
  };
}

// 依使用者在網頁上排好的順序重排自訂模型。路由器每次回應 /models 都會重讀 models.json，
// 自訂項目的順序就是陣列順序（見 router.mjs 的 mergeCatalog），因此不必重啟路由器。
export function planReorderModels(manifest, settings, catalog, orderedSlugs) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法調整順序。");
  }
  const isCustom = (model) => String(model?.slug || "").startsWith("custom/");
  const official = catalog.models.filter((model) => !isCustom(model));
  const custom = catalog.models.filter(isCustom);
  const bySlug = new Map(custom.map((model) => [model.slug, model]));
  if (!Array.isArray(orderedSlugs) || orderedSlugs.length !== custom.length ||
      new Set(orderedSlugs).size !== orderedSlugs.length || orderedSlugs.some((slug) => !bySlug.has(slug))) {
    fail("排序清單與目前的自訂模型不一致，請重新整理頁面後再試。");
  }
  const maxPriority = Math.max(0, ...official.map((model) => Number(model.priority) || 0));
  return {
    changed: orderedSlugs.some((slug, index) => custom[index].slug !== slug),
    settings: { ...settings, customModelOrder: "manual" },
    manifest,
    catalog: {
      ...catalog,
      models: [...official, ...orderedSlugs.map((slug, index) => ({ ...bySlug.get(slug), priority: maxPriority + index + 1 }))],
    },
  };
}

export const MIN_CONTEXT_WINDOW = 16000;
export const MAX_CONTEXT_WINDOW = 4000000;
// Claude 轉譯每次至少送出 4,096（claude-bridge 的 OUTPUT_HEADROOM，留給回答的餘裕），
// 設得更小也不會生效，因此最小值與它相同。
export const MIN_OUTPUT_TOKENS = 4096;
export const MAX_OUTPUT_TOKENS = 1000000;
// 網頁新增模型時預先填入的上下文與輸出，表單上可以改。
export const NEW_MODEL_DEFAULTS = Object.freeze({ contextWindow: 1000000, maxOutputTokens: 128000 });
// 與 claude-bridge.mjs 的 DEFAULT_MAX_TOKENS 相同：路由沒有設定預設輸出時，每次回覆送出的 max_tokens。
export const CLAUDE_DEFAULT_MAX_OUTPUT = 32000;

const positiveNumber = (value) => (Number.isFinite(value) && value > 0 ? value : null);
const positiveSafeInteger = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);

// 只有 Claude 路由（API 轉譯與 Claude CLI）會把輸出上限送往上游；Responses 與 Chat 路由
// 不送 max_output_tokens，輸出長度由上游模型自己決定，設定了也沒有作用。
export function routeUsesOutputSetting(route) {
  return route?.translate === "anthropic";
}

// 每次回覆實際送出的輸出上限。算法與 claude-bridge 的 toAnthropicRequest 相同：
// 路由的預設輸出（沒設定時 32,000，至少 4,096），再以模型上限（maxOutputTokens）夾住。
// 舊式 thinking budget 在最高強度可能再往上加一點，這裡不計入。
export function routeOutputLimit(route) {
  if (!routeUsesOutputSetting(route)) return null;
  const configured = Math.max(positiveSafeInteger(route.defaultMaxOutputTokens) ?? CLAUDE_DEFAULT_MAX_OUTPUT, MIN_OUTPUT_TOKENS);
  const cap = positiveNumber(route.maxOutputTokens);
  return cap ? Math.min(configured, cap) : configured;
}

function parseTokenSetting(value, { label, min, max }) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    fail(`${label}必須是 ${min.toLocaleString("en-US")} 到 ${max.toLocaleString("en-US")} 之間的整數。`);
  }
  return number;
}

export function normalizeNewModelDefaults({ contextWindow, maxOutputTokens } = {}) {
  const pick = (value, fallback) => (value === undefined || value === null || value === "" ? fallback : value);
  const context = parseTokenSetting(pick(contextWindow, NEW_MODEL_DEFAULTS.contextWindow),
    { label: "上下文上限", min: MIN_CONTEXT_WINDOW, max: MAX_CONTEXT_WINDOW });
  const output = parseTokenSetting(pick(maxOutputTokens, NEW_MODEL_DEFAULTS.maxOutputTokens),
    { label: "最大輸出", min: MIN_OUTPUT_TOKENS, max: MAX_OUTPUT_TOKENS });
  if (output > context) fail("最大輸出不能超過上下文上限。");
  return { contextWindow: context, maxOutputTokens: output };
}

// 套用新增模型的上下文與輸出設定。探測到上游的實際上限時以較小者為準，不會設定超過
// 模型能接受的範圍；探測不到（GPT、Chat 模型的上下文，或閘道不回報上限）才直接用設定值。
export function applyNewModelDefaults(route, defaults, cap = null) {
  const next = { ...route };
  const probedContext = positiveNumber(route.contextWindow) ?? positiveNumber(cap?.contextWindow);
  next.contextWindow = probedContext ? Math.min(probedContext, defaults.contextWindow) : defaults.contextWindow;
  if (routeUsesOutputSetting(route)) {
    const outputCap = positiveNumber(route.maxOutputTokens) ?? positiveNumber(cap?.maxOutputTokens);
    if (!positiveNumber(next.maxOutputTokens) && positiveNumber(cap?.maxOutputTokens)) {
      next.maxOutputTokens = positiveNumber(cap.maxOutputTokens);
    }
    next.defaultMaxOutputTokens = outputCap ? Math.min(outputCap, defaults.maxOutputTokens) : defaults.maxOutputTokens;
  }
  if (cap?.imageInput === false && !Array.isArray(next.inputModalities)) {
    next.inputModalities = ["text"];
  }
  return next;
}

export function describeRouteLimits(route) {
  const context = positiveNumber(route.contextWindow);
  const output = routeOutputLimit(route);
  return `上下文 ${context ? context.toLocaleString("en-US") : "沿用模板"}，輸出 ${output ? output.toLocaleString("en-US") : "由上游決定"}`;
}

// Keep the original automatic route so switching back does not require inference.
function withProtocol(route, protocol) {
  if (protocol === undefined || protocol === route.protocol) return route;
  if (route.transport || route.translate === "anthropic") fail("這個模型的介面不能在這裡切換。");
  if (!["auto", "chat", "responses"].includes(protocol)) fail("請選擇自動、Chat Completions 或 Responses。");
  const next = { ...route };
  if (protocol === "auto") {
    if (!route.protocol) return route;
    protocol = route.autoProtocol || defaultOpenAIProtocol("https://" + route.providerHost, route.upstreamModel);
    delete next.protocol;
    delete next.autoProtocol;
  } else {
    next.autoProtocol = route.autoProtocol || (route.translate === "chat" ? "chat" : "responses");
    next.protocol = protocol;
  }
  if (protocol === "chat") {
    next.translate = "chat";
    next.chatTools ??= true;
    next.chatStreamOptions ??= true;
  } else delete next.translate;
  if (routeTransport(route) !== routeTransport(next)) {
    delete next.webSocket;
    delete next.webSocketManual;
    delete next.webSocketProbe;
  }
  return next;
}

// 名稱與上下文只影響目錄。路由器在轉送時還會讀取輸出上限、Fast 和推理設定。
export function planEditModel(manifest, settings, catalog, slug, { displayName, contextWindow, maxOutputTokens, fast, webSocket, efforts, modeEfforts, protocol, predictionModel, suggestionsModel } = {}) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法修改模型。");
  }
  const route = settings.routes.find((item) => item.pickerSlug === slug);
  const entry = catalog.models.find((model) => model.slug === slug);
  if (!route || !entry || !String(slug).startsWith("custom/")) fail(`所選模型不是已配置的自訂模型：${slug}`);
  if (route.transport === "combo") fail("組合模型請在「組合模型」的修改視窗調整。");
  const selectedRoute = withProtocol(route, protocol);
  const protocolChanged = selectedRoute !== route;
  const backgroundPatch = {};
  for (const [key, value] of Object.entries({ predictionModel, suggestionsModel })) {
    if (value === undefined) continue;
    if (value !== null && value !== "codex" && value !== "official" &&
        !(typeof value === "string" && value.startsWith("custom/") && value !== slug &&
          settings.routes.some(candidate => candidate.pickerSlug === value))) {
      fail("背景任務模型不存在，請重新選擇。");
    }
    if ((route[key] ?? null) !== value) backgroundPatch[key] = value;
  }
  const backgroundChanged = Object.keys(backgroundPatch).length > 0;

  if (fast !== undefined && fast !== null) {
    if (typeof fast !== "boolean") fail("Fast 設定必須是開或關。");
    if (!fastConfigurable(route)) fail("這個模型的介面不支援在這裡切換 Fast。");
  }
  if (webSocket !== undefined && webSocket !== null) {
    if (typeof webSocket !== "boolean") fail("WebSocket 設定必須是開或關。");
    if (!webSocketConfigurable(selectedRoute)) fail("這個模型不能設定上游 WebSocket。");
  }

  // 推理強度：手動指定的檔位記成 effortsManual，之後更新或重新探測都不覆蓋。
  // Claude 訂閱（CLI）固定支援全部檔位，不在這裡改。
  let effortsPatch = null;
  if (efforts !== undefined && efforts !== null) {
    if (route.transport === "claude-cli") fail("這個模型的推理強度由 Claude CLI 決定，無法在這裡修改。");
    if (!effortsConfigurable(route)) fail("這個模型不支援在管理頁修改推理強度。");
    if (!Array.isArray(efforts) || efforts.some((effort) => !EFFORTS.includes(effort))) {
      fail(`推理強度只能是 ${EFFORTS.join("、")}。`);
    }
    if (efforts.length === 0) fail("至少要保留一個推理強度。");
    const ordered = EFFORTS.filter((effort) => efforts.includes(effort));
    const current = Array.isArray(route.efforts) ? route.efforts : [];
    if (JSON.stringify(ordered) !== JSON.stringify(current) || route.stripReasoning) {
      effortsPatch = { efforts: ordered, stripReasoning: false, effortsManual: true };
    }
  }

  const nextRoute = { ...selectedRoute, ...effortsPatch };
  if (modeEfforts !== undefined) {
    if (!modeEffortsFor(nextRoute) || !modeEfforts || typeof modeEfforts !== "object" || Array.isArray(modeEfforts) ||
        !Object.keys(modeEfforts).length || Object.entries(modeEfforts).some(([mode, effort]) => {
          if (mode === "persistent" && effort === "native") return !canUseNativePersistent(nextRoute);
          return !["ultra", "persistent"].includes(mode) || !EFFORTS.includes(effort) || !nextRoute.efforts.includes(effort);
        })) {
      fail("Ultra 和 Persistent 只能選用這個模型已啟用的推理強度。");
    }
    nextRoute.modeEfforts = { ...route.modeEfforts, ...modeEfforts };
  }
  const modes = modeEffortsFor(nextRoute);
  const modesChanged = !isDeepStrictEqual(modes, modeEffortsFor(route));
  let name = entry.display_name || route.displayName || route.upstreamModel;
  if (displayName !== undefined && displayName !== null) {
    name = String(displayName).replace(/\s+/g, " ").trim();
    if (!name) fail("顯示名稱不能是空白。");
    if (name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) fail("顯示名稱最多 80 個字，且不能包含控制字元。");
  }

  let context = null;
  if (contextWindow !== undefined && contextWindow !== null && contextWindow !== "") {
    const ceiling = route.transport === "claude-cli" ? 1000000 : MAX_CONTEXT_WINDOW;
    context = parseTokenSetting(contextWindow, { label: "上下文上限", min: MIN_CONTEXT_WINDOW, max: ceiling });
  }

  let outputPatch = null;
  if (maxOutputTokens !== undefined && maxOutputTokens !== null && maxOutputTokens !== "") {
    if (!routeUsesOutputSetting(route)) {
      fail("這個模型的輸出上限由上游決定：路由器不會送出 max_output_tokens，因此無法在這裡設定。");
    }
    const value = parseTokenSetting(maxOutputTokens, { label: "最大輸出", min: MIN_OUTPUT_TOKENS, max: MAX_OUTPUT_TOKENS });
    const contextLimit = context ?? positiveNumber(entry.context_window) ?? positiveNumber(route.contextWindow);
    if (contextLimit && value > contextLimit) fail("最大輸出不能超過上下文上限。");
    if (route.transport === "claude-cli") {
      // CLI 路由的上限是連接時填的保守值，不是探測結果；兩者一起調整，
      // Claude CLI 才會收到新的 CLAUDE_CODE_MAX_OUTPUT_TOKENS。
      outputPatch = { maxOutputTokens: value, defaultMaxOutputTokens: value };
    } else {
      const cap = positiveNumber(route.maxOutputTokens);
      if (cap && value > cap) {
        fail(`最大輸出不能超過這個模型的輸出上限 ${cap.toLocaleString("en-US")}（新增時由上游回報）。`);
      }
      outputPatch = { defaultMaxOutputTokens: value };
    }
    // 與目前實際送出的值相同就不寫入，免得無謂地重啟路由器。
    if (value === routeOutputLimit(route) && (!outputPatch.maxOutputTokens || outputPatch.maxOutputTokens === route.maxOutputTokens)) {
      outputPatch = null;
    }
  }

  const contextChanged = context != null && context !== entry.context_window;
  const nameChanged = name !== entry.display_name || name !== route.displayName;
  const routeContextChanged = context != null && route.contextWindow !== context;
  const outputChanged = Boolean(outputPatch) && Object.entries(outputPatch).some(([key, value]) => route[key] !== value);
  // 手動切換 Fast：記成 fastManual，之後重新探測也不覆蓋。路由器依 route.fast 決定是否轉送
  // service_tier，所以要重啟路由器；選擇器的 Fast 按鈕要重新啟動桌面版才會出現或消失。
  const fastPatch = typeof fast === "boolean" ? { fast, fastManual: true } : null;
  const fastChanged = Boolean(fastPatch) && (route.fast !== fast || route.fastManual !== true);
  // WebSocket 只影響路由器到上游的連線，與模型目錄無關，不必重新啟動桌面版。
  const webSocketPatch = typeof webSocket === "boolean" ? { webSocket, webSocketManual: true } : null;
  const webSocketChanged = Boolean(webSocketPatch) && (selectedRoute.webSocket !== webSocket || selectedRoute.webSocketManual !== true);
  const editRoute = (item) => item.pickerSlug !== slug ? item : {
    ...withProtocol(item, protocol), ...backgroundPatch, displayName: name, ...(context != null ? { contextWindow: context } : {}), ...(outputChanged ? outputPatch : {}),
    ...(fastChanged ? fastPatch : {}), ...(webSocketChanged ? webSocketPatch : {}), ...effortsPatch,
    ...(modes && (modesChanged || effortsPatch) ? { modeEfforts: modes } : {}),
  };
  const routes = settings.routes.map(editRoute);
  const tiers = fastChanged ? customSpeedTiers({ ...route, ...fastPatch }) : {};
  const effortFields = effortsPatch || modesChanged ? catalogEffortFields(nextRoute, entry.default_reasoning_level) : {};
  // Persistent 的轉換只在路由器發生，只有目錄實際變更才提示使用者重啟桌面版。
  const catalogEffortsChanged = Object.entries(effortFields).some(([key, value]) => !isDeepStrictEqual(entry[key], value));
  const effortsChanged = Boolean(effortsPatch) || modesChanged;
  const catalogEntry = { ...entry };
  if (protocolChanged) {
    const template = catalogTemplateFor(catalog.models.filter(m => !m.slug.startsWith("custom/")), nextRoute);
    if (!nextRoute.protocol && !nextRoute.translate && template?.tool_mode) catalogEntry.tool_mode = template.tool_mode;
    else delete catalogEntry.tool_mode;
    catalogEntry.supports_search_tool = customToolSearch(nextRoute, catalogEntry, template);
  }
  return {
    changed: backgroundChanged || nameChanged || contextChanged || routeContextChanged || outputChanged || fastChanged || webSocketChanged || effortsChanged || protocolChanged,
    // 路由器依 route.efforts 夾住請求的檔位，改了要重啟才會套用。
    restartRouter: outputChanged || fastChanged || webSocketChanged || effortsChanged || protocolChanged,
    restartDesktop: protocolChanged || nameChanged || contextChanged || routeContextChanged || fastChanged || catalogEffortsChanged,
    settings: { ...settings, routes },
    manifest: { ...manifest, routes: Array.isArray(manifest.routes) ? manifest.routes.map(editRoute) : routes },
    catalog: {
      ...catalog,
      models: catalog.models.map((model) => model.slug !== slug ? model : {
        ...catalogEntry,
        display_name: name,
        ...(context != null ? {
          context_window: context,
          max_context_window: context,
          effective_context_window_percent: model.effective_context_window_percent ?? 95,
        } : {}),
        ...(outputChanged && outputPatch.maxOutputTokens ? { max_output_tokens: outputPatch.maxOutputTokens } : {}),
        ...tiers,
        ...effortFields,
      }),
    },
  };
}

export function effortsConfigurable(route) {
  return route?.transport !== "antigravity-cli" && route?.transport !== "claude-cli" && route?.transport !== "combo"
    && !fixedReasoningEffort(route?.upstreamModel);
}

// 用上游模型 ID 判斷，允許供應商前綴和日期版。不要以顯示名稱或供應商名稱猜測。
function isAstra63(route) {
  return /(?:^|[/:])gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/i.test(route?.upstreamModel || "");
}

function canUseNativePersistent(route) {
  return isAstra63(route) && !route.translate && !route.transport && !route.fixedReasoning && !route.stripReasoning;
}

// 兩種工作模式只在 Codex 選擇器宣告，不能加入探測清單、預設深度或 CLI 的模型 ID。
// Ultra 在 Codex 端解析為 multi_agent_reasoning_effort，Persistent 在請求端會變成 disabled。
export function modeEffortsFor(route) {
  if (!route || route.transport === "combo" || route.fixedReasoning || route.stripReasoning ||
      (route.transport !== "antigravity-cli" && fixedReasoningEffort(route.upstreamModel)) ||
      !Array.isArray(route.efforts)) return null;
  const available = EFFORTS.filter(effort => route.efforts.includes(effort));
  if (!available.length) return null;
  const prefer = (...choices) => choices.find(effort => available.includes(effort)) ?? available.at(-1);
  const claude = route.translate === "anthropic" || /claude/i.test(route.upstreamModel);
  // 只在真實的 Persistent 請求嘗試原生格式。Chat 等轉譯路由直接用最高檔，手選值優先。
  const saved = route.modeEfforts?.persistent;
  const persistent = available.includes(saved) ? saved
    : canUseNativePersistent(route) ? "native"
    : isAstra63(route) || saved === "native" ? available.at(-1)
    : prefer("high", "medium", "low", "xhigh");
  return {
    ultra: prefer(route.modeEfforts?.ultra, claude ? "max" : "xhigh"),
    persistent,
  };
}

function withModeEfforts(route) {
  const modeEfforts = modeEffortsFor(route);
  if (modeEfforts) return isDeepStrictEqual(modeEfforts, route.modeEfforts) ? route : { ...route, modeEfforts };
  if (!route.modeEfforts) return route;
  const { modeEfforts: _old, ...rest } = route;
  return rest;
}

function catalogEffortFields(route, previousDefault) {
  const fixed = route.transport !== "antigravity-cli" && fixedReasoningEffort(route.upstreamModel);
  const efforts = fixed || route.fixedReasoning || route.stripReasoning ? [] : route.efforts || [];
  const modes = modeEffortsFor(route);
  const levels = modes ? [...efforts, "ultra", "persistent"] : efforts;
  return {
    default_reasoning_level: efforts.includes(previousDefault) ? previousDefault : defaultEffort(efforts),
    supported_reasoning_levels: levels.map((effort) => ({ effort, description: EFFORT_DESCRIPTIONS[effort] })),
    ...(modes ? { multi_agent_reasoning_effort: modes.ultra } : {}),
  };
}

// 重新偵測 Fast 的結果寫回：清掉手動設定，改用探測結果。unknown 不改任何東西。
export function planDetectedFast(manifest, settings, catalog, slug, fastProbe) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法修改模型。");
  }
  const route = settings.routes.find((item) => item.pickerSlug === slug);
  if (!route || !fastConfigurable(route)) fail(`所選模型不支援偵測 Fast：${slug}`);
  if (fastProbe === "unknown") return { changed: false, fast: route.fast === true };
  const fields = fastFieldsFromProbe(fastProbe);
  const editRoute = (item) => {
    if (item.pickerSlug !== slug) return item;
    const { fastManual: _manual, ...rest } = item;
    return { ...rest, ...fields };
  };
  const routes = settings.routes.map(editRoute);
  const updated = routes.find((item) => item.pickerSlug === slug);
  const changed = JSON.stringify(updated) !== JSON.stringify(route);
  const tiers = customSpeedTiers(updated);
  const tiersChanged = catalog.models.some((model) => model.slug === slug
    && JSON.stringify(model.additional_speed_tiers ?? []) !== JSON.stringify(tiers.additional_speed_tiers));
  return {
    changed: changed || tiersChanged,
    fast: updated.fast === true,
    restartDesktop: tiersChanged,
    settings: { ...settings, routes },
    manifest: { ...manifest, routes: Array.isArray(manifest.routes) ? manifest.routes.map(editRoute) : routes },
    catalog: { ...catalog, models: catalog.models.map((model) => model.slug !== slug ? model : { ...model, ...tiers }) },
  };
}

// 重新偵測 WebSocket 的結果寫回：清掉手動設定，改用探測結果。unknown 不改任何東西。
export function planDetectedWebSocket(manifest, settings, catalog, slug, webSocketProbe) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法修改模型。");
  }
  const route = settings.routes.find((item) => item.pickerSlug === slug);
  if (!route || !webSocketConfigurable(route)) fail(`所選模型不支援偵測 WebSocket：${slug}`);
  if (webSocketProbe === "unknown") return { changed: false, webSocket: route.webSocket === true };
  const editRoute = (item) => {
    if (item.pickerSlug !== slug) return item;
    const { webSocketManual: _manual, ...rest } = item;
    return { ...rest, ...webSocketFieldsFromProbe(webSocketProbe) };
  };
  const routes = settings.routes.map(editRoute);
  const updated = routes.find((item) => item.pickerSlug === slug);
  return {
    changed: !isDeepStrictEqual(updated, route),
    webSocket: updated.webSocket === true,
    restartDesktop: false,
    settings: { ...settings, routes },
    manifest: { ...manifest, routes: Array.isArray(manifest.routes) ? manifest.routes.map(editRoute) : routes },
    catalog,
  };
}

export function customCatalogEntry(officialModels, route, index) {
  const exactTemplate = exactCatalogTemplate(officialModels, route);
  const template = catalogTemplateFor(officialModels, route);
  // 獨立模式沒有 Codex 內建目錄，只保留路由器自己的中繼資料，不宣稱官方模型能力。
  const entry = structuredClone(template || {
    context_window: route.contextWindow || NEW_MODEL_DEFAULTS.contextWindow,
    max_context_window: route.contextWindow || NEW_MODEL_DEFAULTS.contextWindow,
    effective_context_window_percent: 95,
  });
  entry.slug = route.pickerSlug;
  entry.display_name = withDefaultModelPrefix(route).displayName;
  entry.description = `${route.upstreamModel}，由 ${route.providerHost} 提供`;
  if (entry.base_instructions !== undefined) entry.base_instructions = modelIdentityInstructions(entry.base_instructions, route);
  if (entry.model_messages !== undefined) entry.model_messages = modelIdentityMessages(entry.model_messages, route);
  Object.assign(entry, catalogEffortFields(route));
  entry.priority =
    Math.max(0, ...officialModels.map((model) => Number(model.priority || 0))) +
    index +
    1;
  entry.visibility = "list";
  entry.supported_in_api = true;
  Object.assign(entry, customSpeedTiers(route));
  entry.availability_nux = null;
  entry.upgrade = null;
  if (route.transport === "antigravity-cli") {
    entry.input_modalities = ANTIGRAVITY_INPUT_MODALITIES;
    entry.supports_parallel_tool_calls = true;
  } else if (Array.isArray(route.inputModalities) && route.inputModalities.length > 0) {
    entry.input_modalities = route.inputModalities;
  }
  delete entry.web_search_tool_type;
  // Chat 和手動指定的 Responses 都使用一般函式工具，保留本機工具搜尋。
  if (route.translate === "chat" || route.protocol === "responses") delete entry.tool_mode;
  if (route.transport === "combo") {
    if (route.combo?.executorTranslate === "chat") delete entry.tool_mode;
    if (Array.isArray(route.combo?.inputModalities)) entry.input_modalities = route.combo.inputModalities;
  }
  entry.supports_search_tool = customToolSearch(route, entry, template);
  // 上下文視窗解析順序：探測值 > 官方同名模板 > 通用模板值（並警告）。
  if (Number.isFinite(route.contextWindow) && route.contextWindow > 0) {
    entry.context_window = route.contextWindow;
    entry.max_context_window = route.contextWindow;
    entry.effective_context_window_percent = 95;
  } else if (!exactTemplate) {
    console.log(
      `  ⚠️  ${route.upstreamModel}：未取得中轉上下文上限，也沒有官方同名模板，` +
        `沿用模板值 ${entry.context_window}。如與實際不符請手動修改 models.json。`,
    );
  } else {
    console.log(`  ${route.upstreamModel}：沿用官方同名模板的上下文 ${entry.context_window} tokens（非中轉實測上限）。`);
  }
  if (Number.isFinite(route.maxOutputTokens) && route.maxOutputTokens > 0) {
    entry.max_output_tokens = route.maxOutputTokens;
  }
  return entry;
}

function exactCatalogTemplate(officialModels, route) {
  const upstream = String(route?.upstreamModel || "");
  const lastSegment = upstream.split("/").at(-1);
  return officialModels.find((model) => model.slug === upstream || model.slug === lastSegment);
}

// 自訂模型的能力欄位以哪個官方項目為模板：同名模型，否則 gpt-5.6-sol。router.mjs 的
// syncCustomInstructions 用同樣的順序挑模板。
export function catalogTemplateFor(officialModels, route) {
  const models = Array.isArray(officialModels) ? officialModels : [];
  return exactCatalogTemplate(models, route) ||
    models.find((model) => model.slug === "gpt-5.6-sol") ||
    models.find((model) => model.visibility === "list") ||
    models[0];
}

// 官方模型開啟 supports_search_tool 時，Codex 會延後載入外掛與 MCP 工具，而且全在 Codex 本機
// 完成，上游不必支援 Responses 原生的 tool_search：
//   - Code Mode：exec 說明只寫核心工具，其他工具改列命名空間清單，模型用到時從 ALL_TOOLS 查。
//   - 一般函式工具模式：Codex 改送一個 execution:"client" 的 tool_search 工具，由 Codex 執行搜尋。
//     chat-bridge.mjs 會把它轉成函式並把模型的呼叫改回 tool_search_call。支援函式工具的
//     Chat Completions API 路由預設開啟，若個別上游不會使用搜尋，再針對該路由關閉。
// 組合模型的大腦與雙手可能分屬兩種模式，也先關閉。router.mjs 的 customToolSearch 是同一條規則，
// 兩邊要一起改。
export function customToolSearch(route, entry, template) {
  if (route?.transport === "combo") return false;
  if (route?.deferTools === false) return false;
  if (route?.protocol === "responses") return true;
  if (route?.translate === "chat" && route?.chatTools !== false) return true;
  if (template?.supports_search_tool !== true) return false;
  if (entry?.tool_mode === "code_mode_only") return route?.translate !== "chat";
  return route?.transport === "antigravity-cli" ||
    (route?.translate === "chat" && /(?:^|\/)deepseek(?:[-/]|$)/i.test(route.upstreamModel || ""));
}

function deepGet(object, path) {
  const parts = path.split(".");
  let current = object;
  for (const part of parts) {
    if (current == null || !Object.hasOwn(current, part)) {
      return { present: false, value: null };
    }
    current = current[part];
  }
  return { present: true, value: current };
}

// 同一時間只讓本行程跑一個 Codex 子行程（app-server、debug models、login status）。網頁管理介面的
// 背景刷新常和操作撞在一起；Windows 上同一個 CODEX_HOME 同時啟動兩個 Codex 行程，後啟動的那個
// 會失敗（CI 上設定全域上下文後立即查詢就重現）。只包最底層的呼叫：被包的工作不能再取得這把鎖。
let codexChain = Promise.resolve();
export function withCodexLock(task) {
  const run = codexChain.then(() => task());
  codexChain = run.then(() => {}, () => {});
  return run;
}

// 等子行程真的結束再放開鎖：Windows 上檔案要等行程結束才會釋放。最多等 5 秒。
function stopChildProcess(child, timeoutMs = 5000) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolvePromise();
    });
    child.kill("SIGTERM");
  });
}

export function codexRpc(method, params, acceptResult = () => true, binary = codexBin, home = codexHome, { timeoutMs = 30000 } = {}) {
  return withCodexLock(() => codexRpcOnce(method, params, acceptResult, binary, home, timeoutMs));
}

async function codexRpcOnce(method, params, acceptResult, binary, home, timeoutMs = 30000) {
  const child = spawn(binary, ["app-server"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...env, CODEX_HOME: home },
  });
  // 保留 stderr 尾端：逾時時要能分辨「Codex 沒回應」與「回了但清單不符」，並附上 Codex 自己的說法。
  let stderrTail = "";
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
  });
  let buffer = "";
  let settled = false;
  let retryTimer;
  let timeout;
  let initialized = false;
  let replies = 0;
  const responsePromise = new Promise((resolvePromise, rejectPromise) => {
    timeout = setTimeout(() => {
      if (!settled) {
        const error = new Error(codexRpcTimeoutMessage({ method, initialized, replies, stderr: stderrTail, timeoutMs }));
        // 呼叫端據此判斷要不要重試：完全沒回覆多半是網路慢或啟動卡住，回了但不符則是設定問題。
        error.codexNoReply = replies === 0;
        rejectPromise(error);
      }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 0) initialized = true;
        if (message.id === 1) {
          replies += 1;
          if (!message.error && !acceptResult(message.result)) {
            retryTimer = setTimeout(() => {
              if (!settled) child.stdin.write(`${JSON.stringify({ method, id: 1, params })}\n`);
            }, 250);
            continue;
          }
          settled = true;
          clearTimeout(timeout);
          if (message.error) rejectPromise(new Error(message.error.message));
          else resolvePromise(message.result);
        }
      }
    });
    child.on("error", rejectPromise);
    child.on("exit", (code) => {
      if (!settled) rejectPromise(new Error(`Codex app-server exited with code ${code}`));
    });
  });
  child.stdin.write(
    `${JSON.stringify({
      method: "initialize",
      id: 0,
      params: {
        clientInfo: {
          name: "codex_model_router_installer",
          title: "模型路由器安裝器",
          version: INSTALLER_VERSION,
        },
      },
    })}\n`,
  );
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ method, id: 1, params })}\n`);
  try {
    return await responsePromise;
  } finally {
    settled = true;
    clearTimeout(timeout);
    clearTimeout(retryTimer);
    await stopChildProcess(child);
  }
}

// 逾時訊息要說清楚卡在哪一段：app-server 沒起來、初始化後不回應，還是回了但結果一直不被接受。
export function codexRpcTimeoutMessage({ method, initialized = false, replies = 0, stderr = "", timeoutMs = 30000 }) {
  const seconds = Math.round(timeoutMs / 1000);
  let stage;
  if (replies > 0) stage = `Codex 回覆了 ${replies} 次，但 ${seconds} 秒內結果始終不符合預期`;
  else if (initialized) stage = `Codex 已啟動，但 ${seconds} 秒內沒有回覆 ${method}（網路較慢或連不上 chatgpt.com 時常見）`;
  else stage = `Codex app-server ${seconds} 秒內完全沒有回應（可能啟動卡住、網路較慢，或被防毒、其他 Codex 行程阻擋）`;
  // 有回覆時差異由呼叫端逐項說明；stderr 多是無關警告，只在 Codex 沒回覆時才附上。
  const tail = replies > 0 ? "" : terminalSafeText(String(stderr || "").split(/\r?\n/).filter(Boolean).slice(-3).join(" | "), 600);
  return `Timed out waiting for ${method}：${stage}${tail ? `。Codex 輸出：${tail}` : ""}`;
}

// model/list 不符合預期時，逐項列出差在哪裡，供逾時訊息使用。
export function describePickerMismatch(result, expected, absent = [], allowed = null) {
  if (!result || !Array.isArray(result.data)) return ["Codex 沒有回傳可用的模型清單"];
  const models = new Map(result.data.map((model) => [model.id, model]));
  const missing = [];
  const hidden = [];
  const renamed = [];
  for (const item of expected) {
    const slug = typeof item === "string" ? item : item.pickerSlug;
    const model = models.get(slug);
    if (!model) { missing.push(slug); continue; }
    if (typeof item === "string") continue;
    if (model.hidden !== false) hidden.push(slug);
    else if (model.displayName !== item.displayName) renamed.push(`${slug}（Codex 顯示「${model.displayName}」，預期「${item.displayName}」）`);
  }
  const lingering = absent.filter((slug) => models.has(slug));
  const extra = allowed
    ? result.data.map((model) => model.id).filter((id) => id.startsWith("custom/") && !allowed.has(id) && !lingering.includes(id))
    : [];
  const customCount = result.data.filter((model) => String(model.id).startsWith("custom/")).length;
  const lines = [];
  if (missing.length) {
    lines.push(`Codex 清單缺少 ${missing.length} 個模型：${missing.slice(0, 5).join("、")}${missing.length > 5 ? " 等" : ""}`);
    if (customCount === 0) {
      lines.push("Codex 清單裡完全沒有自訂模型：多半是 Codex 沒有讀到路由器的 model_catalog_json（Codex 版本過舊，或設定被設定檔 profile、專案層 .codex/config.toml 覆蓋）");
    }
  }
  if (hidden.length) lines.push(`Codex 把 ${hidden.length} 個模型標為隱藏：${hidden.slice(0, 5).join("、")}`);
  if (renamed.length) lines.push(`顯示名稱不符：${renamed.slice(0, 3).join("；")}`);
  if (lingering.length) lines.push(`應移除的模型仍在清單中：${lingering.slice(0, 5).join("、")}`);
  if (extra.length) lines.push(`清單多出設定以外的自訂模型：${extra.slice(0, 5).join("、")}`);
  return lines.length ? lines : [`Codex 回傳 ${result.data.length} 個模型，但比對沒有通過（原因不明）`];
}

export function hasExpectedModels(result, expected, absent = []) {
  const models = new Map((result?.data || []).map(m => [m.id, m]));
  return expected.every(item => {
    if (typeof item === "string") return models.has(item);
    const model = models.get(item.pickerSlug);
    return model && model.hidden === false && model.displayName === item.displayName;
  }) && absent.every(slug => !models.has(slug));
}

// 不猜測前綴或跨供應商配對；只有舊路由能證明同一供應商、同一上游時才遷移。
export function planDefaultModelRepair(config, routes, previousRoutes = []) {
  const current = config?.model;
  if (typeof current !== "string" || !current.startsWith("custom/") ||
      routes.some(route => route.pickerSlug === current)) return null;
  const previous = previousRoutes.filter(route => route.pickerSlug === current);
  const matches = previous.length === 1 ? routes.filter(route =>
    routeProviderId(route) === routeProviderId(previous[0]) &&
    route.upstreamModel === previous[0].upstreamModel &&
    (route.transport || "api") === (previous[0].transport || "api")) : [];
  return { previous: current, value: matches.length === 1 ? matches[0].pickerSlug : null };
}

// 讓 Codex 自行依登入身分及版本重建快取，不寫入或仿造其私人快取格式。
// 僅處理這一個可重建檔案，保留備份；不觸碰登入憑證或聊天紀錄。
export function invalidatePickerCache(home = codexHome, backupDir = null) {
  const path = join(home, "models_cache.json");
  if (!existsSync(path)) return false;
  if (backupDir) copyIfExists(path, join(backupDir, "models_cache.json"));
  rmSync(path, { force: true });
  return true;
}

function invalidatePickerCacheAfterFailure() {
  if (!codexIntegrationEnabled() || !codexBin) return;
  try { invalidatePickerCache(); }
  catch (error) { console.error(`清單快取清理失敗，還原後請重開桌面版：${error.message}`); }
}

// 模型清單同步：網路慢時 Codex 啟動與首次查詢可能超過半分鐘（啟動時會連 chatgpt.com），
// 每次等 60 秒；完全沒回覆才換一個新的 app-server 重試，最多 3 次。有回覆但清單不符是設定問題，
// 重試也不會好，直接報錯。
export const PICKER_SYNC_TIMEOUT_MS = 60000;
export const PICKER_SYNC_ATTEMPTS = 3;

export async function retryWhenCodexNoReply(run, { attempts = PICKER_SYNC_ATTEMPTS, onRetry = () => {} } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run(attempt);
    } catch (error) {
      if (!error?.codexNoReply || attempt >= attempts) throw error;
      onRetry(attempt, error);
    }
  }
}

async function waitForPickerModels(routes, absent = [], previousRoutes = []) {
  if (!codexIntegrationEnabled()) {
    // 仍驗證已提交的目錄與路由一致；無需借助 Codex 程序或修改其快取。
    const models = readCatalogIfExists()?.models;
    const expected = new Set(routes.map(route => route.pickerSlug));
    if (!Array.isArray(models) || models.length !== expected.size ||
        new Set(models.map(model => model.slug)).size !== expected.size ||
        models.some(model => !expected.has(model.slug)) || absent.some(slug => models.some(model => model.slug === slug))) {
      fail("路由器模型目錄與設定不一致。");
    }
    return { data: models.map(model => ({ id: model.slug })) };
  }
  requireCodex();
  checkLocalProxyBypass();
  const expected = routes.map(withDefaultModelPrefix);
  const user = await readUserConfig();
  const repair = planDefaultModelRepair(user.config, routes, previousRoutes);
  const backupDir = join(backupsRoot, `picker-sync-${timestamp()}`);
  ensureDirectory(backupDir);
  if (repair) configBackup(user.filePath);
  let attempted = false;
  let lastListed = null;
  const allowed = new Set(routes.map(route => route.pickerSlug));
  try {
    if (repair) {
      attempted = true;
      await writeConfigEdits([{ keyPath: "model", value: repair.value }]);
      const verified = await readUserConfig();
      if ((verified.config.model ?? null) !== repair.value) fail("全域預設模型修復驗證失敗。");
    }
    invalidatePickerCache(codexHome, backupDir);
    const result = await retryWhenCodexNoReply(() => codexRpc("model/list", { includeHidden: true },
      result => {
        lastListed = result;
        return hasExpectedModels(result, expected, absent) &&
          !result.data.some(model => model.id.startsWith("custom/") && !allowed.has(model.id));
      }, codexBin, codexHome, { timeoutMs: PICKER_SYNC_TIMEOUT_MS }), {
      onRetry: (attempt) => console.log(
        `Codex 模型清單 ${PICKER_SYNC_TIMEOUT_MS / 1000} 秒內沒有回應，可能是網路較慢，正在重試（第 ${attempt + 1}/${PICKER_SYNC_ATTEMPTS} 次）…`),
    });
    const verifiedDefault = (await readUserConfig()).config.model;
    if (typeof verifiedDefault === "string" && verifiedDefault.startsWith("custom/") && !allowed.has(verifiedDefault)) {
      fail("全域預設模型在同步期間已變更為無效的模型，請重試。");
    }
    if (repair) console.log(repair.value
      ? `已修復全域預設模型：${repair.previous} → ${repair.value}`
      : `已清除失效的全域預設模型：${repair.previous}，改用官方預設模型。`);
    pickerSyncCompleted = true;
    return result;
  } catch (error) {
    if (attempted) {
      try { await writeConfigEdits([{ keyPath: "model", value: repair.previous }]); }
      catch (restoreError) { console.error(`預設模型還原失敗：${restoreError.message}`); }
    }
    // 外層會還原路由設定；不讓此次清單留在 Codex 快取中。
    invalidatePickerCacheAfterFailure();
    const details = [];
    if (lastListed) {
      details.push(...describePickerMismatch(lastListed, expected, absent, allowed).map(line => `  - ${line}`));
    }
    const version = await diagnosticCommandVersion(codexBin);
    details.push(`  - 使用的 Codex：${codexBin}${version ? `（${version}）` : "（無法取得版本）"}`);
    details.push(`  - Codex 設定目錄：${codexHome}`);
    throw new Error(`等待 Codex 模型清單同步失敗：${error.message}\n${details.join("\n")}`);
  }
}

async function readUserConfig() {
  const result = await codexRpc("config/read", {
    includeLayers: true,
    cwd: null,
  });
  const userLayer = result.layers?.find((layer) => layer.name?.type === "user");
  return {
    config: userLayer?.config || {},
    version: userLayer?.version || null,
    filePath: userLayer?.name?.file || join(codexHome, "config.toml"),
  };
}

// Codex 以「寫暫存檔再改名」更新 config.toml。Windows 上目標檔若正被其他程式短暫開著（例如防毒
// 掃描剛寫入的檔案），改名會失敗並回報 failed to persist（CI 的 Windows 環境實際遇到）。
// 寫入的是同一組鍵值，重寫是冪等的；稍等後重試，其他錯誤照常拋出。
export const CONFIG_WRITE_RETRY_DELAYS_MS = [300, 800, 1500];

export async function retryConfigWrite(write, { delays = CONFIG_WRITE_RETRY_DELAYS_MS,
  wait = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)) } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (!/failed to persist/i.test(error?.message || "") || attempt >= delays.length) throw error;
      await wait(delays[attempt]);
    }
  }
}

async function writeConfigEdits(edits) {
  return retryConfigWrite(() => codexRpc("config/batchWrite", {
    edits: edits.map(({ keyPath, value }) => ({
      keyPath,
      value,
      mergeStrategy: "replace",
    })),
    reloadUserConfig: false,
  }));
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function launchAgentPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xmlEscape(launchLabel)}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xmlEscape(nodeBin)}</string>
      <string>${xmlEscape(routerPath)}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xmlEscape(installRoot)}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>5</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>Umask</key>
    <integer>63</integer>
    <key>StandardOutPath</key>
    <string>/dev/null</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(logPath)}</string>
  </dict>
</plist>
`;
}

function launchDomain() {
  return `gui/${process.getuid()}`;
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function stopLaunchAgent() {
  shell("/bin/launchctl", ["bootout", `${launchDomain()}/${launchLabel}`], {
    allowFailure: true,
  });
}

function startLaunchAgent() {
  stopLaunchAgent();
  sleepSync(300);
  let lastResult = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    lastResult = shell(
      "/bin/launchctl",
      ["bootstrap", launchDomain(), plistPath],
      { allowFailure: true },
    );
    if (lastResult.status === 0) return;
    sleepSync(500 * (attempt + 1));
  }
  const detail = (lastResult?.stderr || lastResult?.stdout || "").trim();
  fail(`無法啟動 LaunchAgent${detail ? `：${detail}` : ""}`);
}

// --- Windows：工作排程器 + 隱藏視窗守護迴圈 --------------------------------

// 走 cmd.exe 只為了把 stdout/stderr 附加到記錄檔，對應 launchd 的 StandardErrorPath。
// 不落地成 .cmd：批次檔是以主控台 OEM 代碼頁讀取的，使用者名稱含非 ASCII 時路徑會壞；
// 命令列則由 CreateProcessW 以 Unicode 傳遞，不受代碼頁影響。
function routerCommandLine() {
  const inner = `"${nodeBin}" "${routerPath}" >>"${logPath}" 2>&1`;
  return `cmd.exe /d /s /c "${inner}"`;
}

// wscript 屬 GUI 子系統，不會配置主控台；Run(..., 0, true) 隱藏執行並等待結束，
// 迴圈本身就是 launchd KeepAlive 的等價物（含 3 秒節流）。
//
// JSON 字串就是合法的 JScript（ES3）字串常值；U+2028/U+2029 在 ES3 字串裡是換行，
// 另外跳脫。檔案以 UTF-16LE 加 BOM 寫出，路徑含非 ASCII 字元也不受代碼頁影響。
export function jscriptLauncher(commandLine) {
  const literal = JSON.stringify(String(commandLine))
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return [
    'var shell = new ActiveXObject("WScript.Shell");',
    `var command = ${literal};`,
    "for (;;) {",
    "  shell.Run(command, 0, true);",
    "  WScript.Sleep(3000);",
    "}",
    "",
  ].join("\r\n");
}

function launcherScript() {
  return jscriptLauncher(routerCommandLine());
}

// 系統管理員可以用原則停用 Windows Script Host；先確認它能執行 JScript，
// 否則排程工作會靜默地起不來，只剩健康檢查逾時這個看不出原因的錯誤。
export function assertScriptHostAvailable() {
  const directory = mkdtempSync(join(tmpdir(), "codex-model-router-wsh-"));
  try {
    const probe = join(directory, "probe.js");
    writeFileSync(probe, utf16leWithBom("WScript.Quit(7);\r\n"));
    const cscript = join(env.SystemRoot || "C:\\Windows", "System32", "cscript.exe");
    const result = shell(cscript, ["//nologo", "//B", "//E:jscript", probe], { allowFailure: true });
    if (result.status !== 7) {
      fail("Windows Script Host 無法執行 JScript（可能被系統原則停用）；背景服務需要它以隱藏視窗啟動路由器。");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// 舊版的 VBScript 啟動器；新的排程定義註冊成功後就用不到了。
function removeLegacyLauncher() {
  if (isWindows) rmSync(legacyLauncherVbsPath, { force: true });
}

function currentAccount() {
  const result = shell("whoami.exe", [], { allowFailure: true });
  const value = (result.stdout || "").trim();
  if (value) return value;
  const domain = env.USERDOMAIN || env.COMPUTERNAME || "";
  return domain ? `${domain}\\${env.USERNAME || ""}` : env.USERNAME || "";
}

function taskXmlDocument() {
  const account = currentAccount();
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>模型路由器（本機回送代理）</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xmlEscape(account)}</UserId>
      <Repetition>
        <Interval>PT10M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(account)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <DisallowStartOnRemoteAppSession>false</DisallowStartOnRemoteAppSession>
    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>10</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(join(env.SystemRoot || "C:\\Windows", "System32", "wscript.exe"))}</Command>
      <Arguments>//nologo //B //E:jscript ${xmlEscape(`"${launcherPath}"`)}</Arguments>
      <WorkingDirectory>${xmlEscape(installRoot)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

// schtasks /End 只結束 wscript，它用 Run 起的 node 會留下來佔著埠，必須另外收掉。
// 只認路由器服務本身：執行 router-launcher.js 的 wscript，以及執行 router.mjs 的
// cmd 外殼與 node。不能用「命令列含安裝目錄」來比對：管理頁、它的背景程序與 Codex 的
// 管理入口也放在安裝目錄裡，被一起結束時，正在重啟路由器的管理頁會跟著死掉，
// 路由器就停在已停止、沒人重新啟動的狀態。
function killRouterProcesses() {
  powershell(
    [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$router = ${psQuote(routerPath)}`,
      `$launcher = ${psQuote(launcherPath)}`,
      "function Has($text, $value) { $text.IndexOf($value, [StringComparison]::OrdinalIgnoreCase) -ge 0 }",
      "Get-CimInstance Win32_Process |",
      `  Where-Object { $_.ProcessId -ne ${process.pid} -and $_.CommandLine -and (`,
      "    ($_.Name -eq 'wscript.exe' -and (Has $_.CommandLine $launcher)) -or",
      "    (($_.Name -eq 'node.exe' -or $_.Name -eq 'cmd.exe') -and (Has $_.CommandLine $router))) } |",
      "  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
    ].join("\n"),
    { allowFailure: true },
  );
}

// 解除安裝搬移安裝目錄前用：結束仍在目錄內執行的本工具程式（管理頁、Codex 啟動的管理入口、
// 路由器殘留）。Windows 上只要有行程以該目錄內的檔案或工作目錄執行，整個目錄就 rename 不動。
// 只比對 node／wscript／cmd 且命令列含安裝目錄者，並排除本行程與父行程。
function installRootProcesses({ stop = false } = {}) {
  if (!isWindows) return [];
  const result = powershell(
    [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$root = ${psQuote(installRoot)}`,
      `$skip = @(${process.pid}, ${process.ppid})`,
      "Get-CimInstance Win32_Process |",
      "  Where-Object { $skip -notcontains $_.ProcessId -and $_.CommandLine -and",
      "    @('node.exe','wscript.exe','cmd.exe') -contains $_.Name.ToLowerInvariant() -and",
      "    $_.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 } |",
      `  ForEach-Object { ${stop ? "Stop-Process -Id $_.ProcessId -Force; " : ""}'{0} {1}' -f $_.ProcessId, $_.Name }`,
    ].join("\n"),
    { allowFailure: true },
  );
  return String(result.stdout || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function isBusyRenameError(error) {
  return ["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(error?.code);
}

// 把安裝目錄搬進封存；被佔用時先收掉本工具自己的行程再重試，仍不行就說清楚是誰佔著。
function archiveInstallRoot(archiveDir) {
  if (!existsSync(installRoot)) return;
  const target = join(archiveDir, "model-router");
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      renameSync(installRoot, target);
      return;
    } catch (error) {
      if (!isWindows || !isBusyRenameError(error)) throw error;
      lastError = error;
      if (attempt === 0) installRootProcesses({ stop: true });
      sleepSync(500 * (attempt + 1));
    }
  }
  const holders = installRootProcesses();
  fail(installRootBusyMessage({ installRoot, holders, detail: lastError?.message }));
}

export function installRootBusyMessage({ installRoot: root, holders = [], detail = "" }) {
  return [
    `安裝目錄仍被佔用，無法封存：${root}`,
    detail ? `（${detail}）` : null,
    "Codex 設定已經還原；剩下的只是搬移這個資料夾。",
    holders.length
      ? `仍在使用它的程式：${holders.join("、")}`
      : "多半是 Codex 桌面版、網頁管理頁，或開在這個資料夾的檔案總管／終端機。",
    `請完全退出 ${desktopAppName}（含系統匣圖示）、關閉管理頁與位於該資料夾的視窗後，再執行一次 rollback。`,
  ].filter(Boolean).join("\n");
}

function stopScheduledTask() {
  shell("schtasks.exe", ["/End", "/TN", taskName], {
    allowFailure: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  killRouterProcesses();
  // 收掉行程後稍等，讓記錄檔等握把釋放，後續才 rename 得動整個安裝目錄。
  sleepSync(500);
}

function startScheduledTask({ action = "install" } = {}) {
  stopScheduledTask();
  sleepSync(300);
  const created = shell("schtasks.exe", ["/Create", "/TN", taskName, "/XML", taskXmlPath, "/F"], {
    allowFailure: true,
  });
  if (created.status !== 0) {
    const detail = (created.stderr || created.stdout || "").trim();
    const denied = isAccessDeniedText(detail);
    // 訊息沒認出來時（例如其他語系），再用「工作已存在且目前未提權」來推斷。
    const taskExists = shell("schtasks.exe", ["/Query", "/TN", taskName], {
      allowFailure: true,
      stdio: ["ignore", "ignore", "ignore"],
    }).status === 0;
    const elevated = denied || taskExists ? isProcessElevated() : true;
    fail(scheduledTaskCreateFailure({ detail, denied, taskExists, elevated, taskName, action }));
  }
  let lastResult = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    lastResult = shell("schtasks.exe", ["/Run", "/TN", taskName], {
      allowFailure: true,
    });
    if (lastResult.status === 0) return;
    sleepSync(500 * (attempt + 1));
  }
  const detail = (lastResult?.stderr || lastResult?.stdout || "").trim();
  fail(`無法啟動排程工作${detail ? `：${detail}` : ""}`);
}

// schtasks 的「拒絕存取」在各語系的寫法。解碼正確後才比對得到，所以依賴 decodeWindowsOutput。
const ACCESS_DENIED_PATTERNS = [
  /access is denied/i,
  /拒绝访问/,
  /存取被拒/,
  /拒絕存取/,
  /アクセスが拒否されました/,
  /액세스가 거부되었습니다/,
  /zugriff verweigert/i,
  /acc[eè]s refus[eé]/i,
  /acceso denegado/i,
  /отказано в доступе/i,
];

export function isAccessDeniedText(text) {
  const value = String(text || "");
  return ACCESS_DENIED_PATTERNS.some((pattern) => pattern.test(value));
}

// fltmc 只有系統管理員能執行，未提權時以非零結束；不依賴語系或 PowerShell。
function isProcessElevated() {
  const result = spawnSync("fltmc.exe", [], { stdio: "ignore", windowsHide: true });
  return result.status === 0;
}

// 首次設定註冊排程工作失敗時的說明。最常見的是同名工作先前以系統管理員身分建立，
// 一般使用者對它只有讀取權，/Create /F 無法覆蓋。
export function scheduledTaskCreateFailure({ detail = "", denied = false, taskExists = false, elevated = true, taskName: name, action = "install" }) {
  const reason = detail ? `（${detail}）` : "";
  if (!denied && !(taskExists && !elevated)) {
    return `無法註冊背景服務：schtasks.exe 執行失敗${reason}`;
  }
  const lines = [`無法註冊背景服務：權限不足${reason}。`];
  if (taskExists) {
    lines.push(
      `這台電腦上已有同名的排程工作 ${name}，多半是之前以系統管理員身分安裝時建立的，目前的一般權限無法覆蓋它。`,
    );
  }
  if (action === "update") {
    if (taskExists) {
      lines.push("要套用新的服務定義，請擇一處理：");
      lines.push("1. 以系統管理員身分開啟 PowerShell 執行一次 update（保留現有設定）。");
      lines.push(`2. 或在系統管理員 PowerShell 執行 schtasks /Delete /TN ${name} /F 刪除舊工作，再以一般權限執行一次 update。`);
    } else {
      lines.push("要套用新的服務定義，請以系統管理員身分開啟 PowerShell 執行一次 update（保留現有設定）。");
      if (elevated) {
        lines.push("若已是系統管理員仍失敗，請確認防毒或群組原則未封鎖工作排程器。");
      }
    }
    return lines.join("\n");
  }
  lines.push("請擇一處理後再重試：");
  lines.push("1. 關閉本視窗，以「以系統管理員身分執行」重新開啟安裝程式。");
  if (taskExists) {
    lines.push(`2. 或在系統管理員 PowerShell 執行 schtasks /Delete /TN ${name} /F 刪除舊工作，再以一般權限重新設定。`);
  } else if (elevated) {
    lines.push("2. 若已是系統管理員仍失敗，請確認防毒或群組原則未封鎖工作排程器。");
  }
  return lines.join("\n");
}

export function serviceUpdateRegistrationWarning(error, { windows = isWindows } = {}) {
  const detail = (error instanceof Error ? error.message : String(error || "")).trim();
  const base = "服務定義有更新，但無法重新註冊";
  const kept = "已沿用舊定義並重啟，路由器功能不受影響。";
  const hint = windows
    ? "要套用新的服務定義，請以系統管理員身分執行一次 update（保留現有設定）。"
    : "要套用新的服務定義，請再執行一次 update（保留現有設定）。";
  if (detail.includes("\n")) {
    const tail = detail.includes("要套用新的服務定義") ? "" : `\n${hint}`;
    return `${base}；${kept}\n${detail}${tail}`;
  }
  const reason = detail ? `（${detail}）` : "";
  return `${base}${reason}；${kept}${hint}`;
}

// --- 平台分派 --------------------------------------------------------------
// WSH 與 schtasks 對沒有 BOM 的檔案都會用 ANSI 代碼頁解讀，
// 安裝路徑含非 ASCII 字元時就會失效；一律輸出 UTF-16LE + BOM。
function utf16leWithBom(text) {
  return Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(text, "utf16le"),
  ]);
}

function decodeUtf16leWithBom(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return null;
  if (buffer[0] !== 0xff || buffer[1] !== 0xfe) return null;
  return buffer.subarray(2).toString("utf16le");
}

// 排程工作的 <Description> 只是顯示文字，不影響觸發器、身分或啟動命令；
// <UserId> 與 <Command> 在 Windows 上不分大小寫（whoami 與 USERDOMAIN、C:\WINDOWS 與 C:\Windows）。
// 只改文案或大小寫時不應觸發 schtasks /Create，否則先前以系統管理員建立的工作在一般權限升級會反覆報權限不足。
function normalizeTaskXmlForComparison(xml) {
  return String(xml)
    .replaceAll("\r\n", "\n")
    .replace(
      /(<RegistrationInfo>\s*)<Description>[\s\S]*?<\/Description>(\s*<\/RegistrationInfo>)/,
      "$1<Description></Description>$2",
    )
    .replace(
      /<(UserId|Command)>([^<]*)<\/\1>/g,
      (_, tag, value) => `<${tag}>${value.toLowerCase()}</${tag}>`,
    );
}

export function windowsTaskXmlEquivalent(existingBytes, expectedXml) {
  const existing = decodeUtf16leWithBom(existingBytes);
  if (existing == null) return false;
  return normalizeTaskXmlForComparison(existing) === normalizeTaskXmlForComparison(expectedXml);
}

function writeWindowsLauncher() {
  writeFileSync(launcherPath, utf16leWithBom(launcherScript()), {
    mode: 0o600,
  });
  restrictAcl(launcherPath);
}

function writeServiceDefinition() {
  if (isWindows) {
    writeWindowsLauncher();
    writeFileSync(taskXmlPath, utf16leWithBom(taskXmlDocument()), {
      mode: 0o600,
    });
    restrictAcl(taskXmlPath);
    return;
  }
  ensureDirectory(launchAgentsDir);
  writeFileSync(plistPath, launchAgentPlist(), { mode: 0o600 });
  chmodSync(plistPath, 0o600);
  shell("/usr/bin/plutil", ["-lint", plistPath]);
}

function startService(options) {
  if (isWindows) startScheduledTask(options);
  else startLaunchAgent();
}

// 只重啟，不重新註冊服務。
//
// Windows 的 schtasks /Create 需要工作物件的寫入權；工作若是以系統管理員身分建立的，
// 一般使用者對它只有讀取權，未提權執行就會 Access is denied——而 /End 與 /Run 可以。
// 埠與路徑都沒變的升級根本不需要重新註冊，硬要重建只會讓升級無謂地需要提權，
// 失敗時還會把服務停在停止狀態。macOS 的使用者網域 bootstrap 不需提權，維持原路徑。
function restartServiceInPlace() {
  if (!isWindows) {
    startLaunchAgent();
    return;
  }
  stopScheduledTask();
  sleepSync(300);
  let lastResult = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    lastResult = shell("schtasks.exe", ["/Run", "/TN", taskName], { allowFailure: true });
    if (lastResult.status === 0) return;
    sleepSync(500 * (attempt + 1));
  }
  const detail = (lastResult?.stderr || lastResult?.stdout || "").trim();
  fail(`無法啟動排程工作${detail ? `：${detail}` : ""}`);
}

function manualStartHint() {
  return isWindows
    ? `schtasks /Run /TN ${taskName}`
    : `launchctl kickstart -k ${launchDomain()}/${launchLabel}`;
}

function windowsLauncherUnchanged() {
  try {
    return existsSync(launcherPath) &&
      Buffer.compare(readFileSync(launcherPath), utf16leWithBom(launcherScript())) === 0;
  } catch {
    return false;
  }
}

function windowsTaskRegistrationUnchanged() {
  try {
    return existsSync(taskXmlPath) &&
      windowsTaskXmlEquivalent(readFileSync(taskXmlPath), taskXmlDocument());
  } catch {
    return false;
  }
}

// 服務定義比對：實質一致就完全不要碰註冊。
function serviceDefinitionUnchanged() {
  try {
    if (!isWindows) {
      return existsSync(plistPath) &&
        readFileSync(plistPath, "utf8") === launchAgentPlist();
    }
    return windowsLauncherUnchanged() && windowsTaskRegistrationUnchanged();
  } catch {
    return false;
  }
}

function stopService() {
  if (isWindows) stopScheduledTask();
  else stopLaunchAgent();
}

// LaunchAgent 的「註冊」就是那個 plist 檔，由呼叫端負責搬移封存；
// 工作排程器的註冊在排程器資料庫裡，得另外刪。
function removeServiceRegistration() {
  if (!isWindows) return;
  shell("schtasks.exe", ["/Delete", "/TN", taskName, "/F"], {
    allowFailure: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
}

// 重新設定 / 回退時要一併備份或還原的服務檔案。舊版的 .vbs 也列入：
// 重新註冊失敗而還原舊定義時，排程工作仍指向它。
function serviceArchivePaths() {
  return isWindows ? [taskXmlPath, launcherPath, legacyLauncherVbsPath] : [plistPath];
}

async function freePort(preferredPort = 48953) {
  for (let port = preferredPort; port < preferredPort + 200; port += 1) {
    const available = await new Promise((resolvePromise) => {
      const server = createServer();
      server.unref();
      server.once("error", () => resolvePromise(false));
      server.listen(port, "127.0.0.1", () => {
        server.close(() => resolvePromise(true));
      });
    });
    if (available) return port;
  }
  fail("無法找到空閒的本機連接埠。" );
}

async function waitForHealth(port) {
  const url = `http://127.0.0.1:${port}/healthz`;
  let lastError = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetchWithTimeout(url, {}, 1500);
      if (response.ok) return await response.json();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  fail(`路由器健康檢查失敗：${lastError?.message || "未知錯誤"}`);
}

// 回傳 Codex 目前的登入方式：chatgpt、quota（本工具的 API Key 模式）或 none（尚未登入，
// 安裝完成後會自動開啟 API Key 模式）。使用者自己的 OpenAI API Key 登入無法通過路由器的身份驗證，直接拒絕。
function verifyLogin() {
  if (!codexIntegrationEnabled()) return "standalone";
  return verifyLoginForCodex();
}

function verifyLoginForCodex() {
  requireCodex();
  if (testMode) return "chatgpt";
  if (codexLogin() === "quota") return "quota";
  const result = shell(codexBin, ["login", "status"], {
    allowFailure: true,
    env: { ...env, CODEX_HOME: codexHome },
  });
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.status === 0 && /ChatGPT/i.test(text)) return "chatgpt";
  if (/not logged in/i.test(text)) return "none";
  fail("Codex 目前以您自己的 OpenAI API Key 登入，路由器無法辨識這種登入。請先在 Codex 登出，或改用 ChatGPT 帳號登入後再試。");
}

// 安裝時沒有登入任何帳號：預設開啟 API Key 模式，第三方模型不必登入 ChatGPT 也能用。
async function enableApiKeyModeIfLoggedOut(login) {
  if (login !== "none") return false;
  console.log("\n偵測到 Codex 尚未登入帳號，正在開啟 API Key 模式…");
  try {
    await enableQuotaMode({ allowLoggedOut: true });
    return true;
  } catch (error) {
    console.error(`API Key 模式未能開啟：${error.message}`);
    console.error("可以稍後在管理頁「設定」重新開啟，或先在 Codex 以 ChatGPT 帳號登入。");
    return false;
  }
}

function configBackup(configFile) {
  ensureDirectory(backupsRoot);
  const backupPath = join(backupsRoot, `config-${timestamp()}.toml`);
  if (existsSync(configFile)) copyFileSync(configFile, backupPath);
  else writeFileSync(backupPath, "", { mode: 0o600 });
  chmodSync(backupPath, 0o600);
  return backupPath;
}

function copyIfExists(source, destination) {
  if (!existsSync(source)) return false;
  copyFileSync(source, destination);
  chmodSync(destination, statSync(source).mode & 0o777);
  if (destination === catalogPath) writeJsonAtomic(apiKeyCatalogPath, apiKeyCatalog(readCatalogIfExists()));
  return true;
}

function rollbackEdits(previousConfig) {
  const previousOpenaiBaseUrl = previousConfig.openaiBaseUrl || {
    present: false,
    value: null,
  };
  return [
    {
      keyPath: "model_provider",
      value: previousConfig.modelProvider.present
        ? previousConfig.modelProvider.value
        : null,
    },
    {
      keyPath: "openai_base_url",
      value: previousOpenaiBaseUrl.present
        ? previousOpenaiBaseUrl.value
        : null,
    },
    {
      keyPath: "model_catalog_json",
      value: previousConfig.modelCatalogJson.present
        ? previousConfig.modelCatalogJson.value
        : null,
    },
    {
      keyPath: `model_providers.${PROVIDER_ID}`,
      value: previousConfig.provider.present ? previousConfig.provider.value : null,
    },
  ];
}

// 探測單一模型並產生路由設定；不支援時回傳 null。
// install() 與 addModels() 共用，避免兩條路徑的判斷邏輯各寫一份而漂移。
// 決定這次探測結果要不要沿用既有設定。
//
// 純函式，install() 直接用它，測試也直接測它——判斷規則只有這一份，
// 不會出現「測試通過但實際行為不同」的情況。
//
// 回傳 { route, kept, restored }：
//   route     這個模型最終要寫進設定的路由，null 表示不納入
//   kept      "model"（整條沿用）、"efforts"（補回強度）或 null（用新結果）
//   restored  被補回來的推理強度
export function resolveRouteWithPrevious(outcome, previous) {
  const result = resolveRouteWithPreviousEfforts(outcome, previous);
  if (result.route && previous?.protocol && result.route !== previous && !result.route.protocol) {
    result.route = withProtocol(result.route, previous.protocol);
  }
  if (result.route && previous && result.route !== previous) {
    for (const key of ["predictionModel", "suggestionsModel"]) {
      if (previous[key] && result.route[key] === undefined) result.route = { ...result.route, [key]: previous[key] };
    }
  }
  return result.route ? { ...result,
    route: keepManualEfforts(keepPreviousWebSocket(keepPreviousFast(result.route, previous), previous), previous) } : result;
}

// 使用者在管理頁手動改過推理強度的，重新探測時沿用手動設定。
export function keepManualEfforts(route, previous) {
  if (fixedReasoningEffort(route.upstreamModel)) return normalizeFixedReasoningRoute(route);
  if (!previous || route === previous) return route;
  const next = previous.effortsManual && Array.isArray(previous.efforts)
    ? { ...route, efforts: [...previous.efforts], stripReasoning: false, effortsManual: true }
    : route;
  return previous.modeEfforts ? withModeEfforts({ ...next, modeEfforts: previous.modeEfforts }) : next;
}

// 重新探測時保留 Fast 設定：使用者手動切過的一律沿用；這次問不到（unknown）時沿用上次結果。
export function keepPreviousFast(route, previous) {
  if (!previous || route === previous || typeof previous.fast !== "boolean") return route;
  if (previous.fastManual) return { ...route, fast: previous.fast, fastManual: true };
  if (route.fastProbe === "unknown" && previous.fastProbe) {
    return { ...route, fast: previous.fast, fastProbe: previous.fastProbe };
  }
  return route;
}

// WebSocket 開關同樣保留手動設定；這次問不到時沿用上次結果。不同介面的能力不能混用。
// 手動設定不蓋掉新的探測結果：路由器依 webSocketProbe 決定能不能只送增量。
export function keepPreviousWebSocket(route, previous) {
  if (!previous || route === previous || typeof previous.webSocket !== "boolean" || !webSocketConfigurable(route)) return route;
  if (routeTransport(route) !== routeTransport(previous)) return route;
  const probe = (!route.webSocketProbe || route.webSocketProbe === "unknown") && previous.webSocketProbe
    ? webSocketFieldsFromProbe(previous.webSocketProbe) : {};
  return { ...route, ...probe, ...(previous.webSocketManual ? { webSocket: previous.webSocket, webSocketManual: true } : {}) };
}

function resolveRouteWithPreviousEfforts(outcome, previous) {
  const { route, transient, transientEfforts = [] } = outcome;

  if (!route) {
    // 確定不支援就照樣移除；只有「這次問不到」才沿用既有設定。
    if (previous && transient) return { route: previous, kept: "model", restored: [] };
    return { route: null, kept: null, restored: [] };
  }

  // 模型本身通過了，但個別強度可能因暫時性錯誤沒測到；上次驗過的才補回來。
  const restored = transientEfforts.filter(
    (effort) =>
      (route.translate !== "chat" || previous?.translate === "chat") &&
      Array.isArray(previous?.efforts) &&
      previous.efforts.includes(effort) &&
      !route.efforts.includes(effort),
  );
  if (restored.length === 0) return { route, kept: null, restored: [] };

  // 依 EFFORTS 的順序排回去，避免設定檔裡的順序無謂跳動。
  const efforts = EFFORTS.filter(
    (effort) => route.efforts.includes(effort) || restored.includes(effort),
  );
  return { route: { ...route, efforts, ...(route.translate === "chat" ? { stripReasoning: false } : {}) }, kept: "efforts", restored };
}

// 回傳 { route, transient, transientEfforts }：
//   route            探測成功的路由，失敗為 null
//   transient        失敗是否只是「這次問不到」（呼叫端可據此保留既有設定）
//   transientEfforts 這次暫時問不到的推理強度
const KNOWN_CHAT_ONLY_HOST_SUFFIXES = [
  "deepseek.com", "moonshot.cn", "moonshot.ai", "bigmodel.cn",
  "siliconflow.cn", "dashscope.aliyuncs.com", "openrouter.ai",
];

function isKnownChatOnlyHost(apiRoot) {
  try {
    const host = new URL(apiRoot).hostname.toLowerCase();
    return KNOWN_CHAT_ONLY_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function defaultOpenAIProtocol(apiRoot, model) {
  return isKnownChatOnlyHost(apiRoot) ||
    (modelOwners.get(model) !== "openai" && !/^(?:gpt-|o[134]-|codex-)/i.test(model.split("/").at(-1)))
    ? "chat" : "responses";
}

// 快速新增（略過實測）：零推理請求，直接依 /models 供應商資訊、models.dev 能力表與預設規則組出路由。
export function buildQuickRouteForModel(discovery, model, providerId = DEFAULT_PROVIDER_ID, cap = null, { protocol = "auto" } = {}) {
  if (!["auto", "chat", "responses", "anthropic"].includes(protocol)) fail("無效的介面設定。");
  const fixedReasoning = fixedReasoningEffort(model) !== null;
  const owner = modelOwners.get(model) || "unknown";
  const isAnthropic = protocol === "anthropic" || owner === "anthropic" || (owner === "unknown" && looksAnthropic(model));
  if (isAnthropic && ["chat", "responses"].includes(protocol)) fail("請分開添加 Anthropic 模型。");
  const host = new URL(discovery.apiRoot).host;
  const base = {
    pickerSlug: pickerSlug(model, providerId),
    upstreamModel: model,
    displayName: withDefaultModelPrefix({ upstreamModel: model, providerId }).displayName || model,
    providerHost: host,
    ...(providerId !== DEFAULT_PROVIDER_ID ? { providerId } : {}),
    contextWindow: positiveNumber(cap?.contextWindow) ?? null,
    ...(cap?.imageInput === false ? { inputModalities: ["text"] } : {}),
  };
  if (isAnthropic) {
    return normalizeFixedReasoningRoute({
      ...base,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      stripReasoning: false,
      translate: "anthropic",
      maxOutputTokens: positiveNumber(cap?.maxOutputTokens) ?? null,
      effortControl: "output_config",
      promptCache: true,
      reasoningSummary: true,
    });
  }
  const autoProtocol = defaultOpenAIProtocol(discovery.apiRoot, model);
  if (protocol !== "auto") Object.assign(base, { protocol, autoProtocol });
  if ((base.protocol || autoProtocol) === "chat") {
    const efforts = fixedReasoning || cap?.reasoning === false
      ? []
      : ["low", "medium", "high", ...knownChatExtraEfforts(model)];
    return {
      ...base,
      efforts,
      stripReasoning: efforts.length === 0,
      ...(fixedReasoning ? { fixedReasoning } : {}),
      translate: "chat",
      chatTools: true,
      chatStreamOptions: true,
    };
  }
  const efforts = fixedReasoning || cap?.reasoning === false ? [] : [...EFFORTS];
  return {
    ...base,
    efforts,
    stripReasoning: efforts.length === 0,
    ...(fixedReasoning ? { fixedReasoning } : {}),
  };
}

export async function buildRouteForModel(discovery, apiKey, model, log = consoleProbeLog, providerId = DEFAULT_PROVIDER_ID, { modelsDevCap = null, protocol = "auto" } = {}) {
  log.line(`\n正在測試 ${model}`);
  const fixedReasoning = fixedReasoningEffort(model) !== null;
  const owner = modelOwners.get(model) || "unknown";
  const ownerIsAnthropic = owner === "anthropic";
  // /models 沒標供應商時按模型名推斷，否則 Claude 會靜默落到通用 Responses
  // 路由——Codex 的 Code Mode 用 namespace 包裝工具，那條路必然失敗。
  const guessedAnthropic = !ownerIsAnthropic && owner === "unknown" && looksAnthropic(model);

  if (!["auto", "chat", "responses"].includes(protocol)) fail("無效的介面設定。");
  if (protocol !== "auto" && (ownerIsAnthropic || guessedAnthropic)) fail("請分開添加 Anthropic 模型。");
  if (ownerIsAnthropic || guessedAnthropic) {
    if (guessedAnthropic) {
      log.line("  供應商        /models 未標註，按模型名推斷為 Anthropic");
    }
    // Claude 走本機轉譯：直接驗證原生 /messages。
    log.write("  原生 /messages  ");
    const probeResult = await probeAnthropicModel(discovery.apiRoot, apiKey, model);
    if (probeResult.ok) {
      log.line("支持");
      // 若 models.dev 已提供上下文上限，跳過 6.5MB 上傳探測；其餘參數全部平行探測一次完成。
      const knownCtx = positiveNumber(modelsDevCap?.contextWindow);
      const [contextWindow, maxOutRes, supportsOutputConfig, rawSupportsSummary, supportsCache, messagesSocket] = await Promise.all([
        knownCtx ? Promise.resolve(knownCtx) : probeAnthropicContextWindow(discovery.apiRoot, apiKey, model),
        probeAnthropicMaxOutput(discovery.apiRoot, apiKey, model),
        probeAnthropicParam(discovery.apiRoot, apiKey, model, { output_config: { effort: "low" } }),
        probeAnthropicParam(discovery.apiRoot, apiKey, model, { thinking: { type: "adaptive", display: "summarized" } }),
        probeAnthropicParam(discovery.apiRoot, apiKey, model, { cache_control: { type: "ephemeral" } }),
        probeWebSocket(discovery.apiRoot, apiKey, model, log, { allowFull: true }),
      ]);
      const { maxOutput, canonicalId } = maxOutRes;
      const supportsSummary = supportsOutputConfig === true ? rawSupportsSummary : null;

      log.write("  上下文上限    ");
      log.line(contextWindow
        ? `${contextWindow.toLocaleString()} tokens${knownCtx ? "（models.dev）" : ""}`
        : "無法探測（將回退）");
      log.write("  最大輸出      ");
      log.line(maxOutput
        ? `${maxOutput.toLocaleString()} tokens${canonicalId ? `（${canonicalId}）` : ""}`
        : "無法探測");
      log.write("  推理強度控制  ");
      log.line(supportsOutputConfig === true
        ? "output_config.effort（五檔直接透傳）"
        : supportsOutputConfig === false
          ? "thinking.budget_tokens（該模型不支援 output_config）"
          : "無法探測，保守使用 thinking.budget_tokens");
      if (supportsOutputConfig === true) {
        log.write("  推理摘要      ");
        log.line(supportsSummary === true
          ? "顯示摘要"
          : supportsSummary === false
            ? "該模型不支援 adaptive/summarized，不顯示"
            : "無法探測，不顯示");
      }
      log.write("  提示詞快取    ");
      log.line(supportsCache === true
        ? "支援滾動斷點"
        : supportsCache === false
          ? "閘道不接受頂層 cache_control，僅快取系統提示詞"
          : "無法探測，僅快取系統提示詞");

      const route = {
        pickerSlug: pickerSlug(model, providerId),
        upstreamModel: model,
        displayName: withDefaultModelPrefix({ upstreamModel: model, providerId }).displayName || model,
        providerHost: new URL(discovery.apiRoot).host,
        // 主要供應商（default）的路由不寫 providerId，格式與舊版完全相同。
        ...(providerId !== DEFAULT_PROVIDER_ID ? { providerId } : {}),
        // 轉譯後 effort 直接對應 thinking budget，五檔皆可用。
        efforts: ["low", "medium", "high", "xhigh", "max"],
        stripReasoning: false,
        translate: "anthropic",
        ...webSocketFieldsFromProbe(messagesSocket),
        contextWindow,
        maxOutputTokens: maxOutput,
        // 探測不出來時一律保守：沿用舊行為，不會因為猜錯而整條路由 400。
        effortControl: supportsOutputConfig === true ? "output_config" : "thinking_budget",
        promptCache: supportsCache === true,
        reasoningSummary: supportsSummary === true,
      };
      return { route: normalizeFixedReasoningRoute(route), transient: false, transientEfforts: [] };
    }

    log.line(`失敗（HTTP ${probeResult.status}）${probeResult.detail ? "：" + probeResult.detail : ""}`);
    if (guessedAnthropic) {
      // 只是按名字猜的，探測不通不足以判定模型不可用，回退到通用路由。
      log.line("  該閘道沒有可用的 Anthropic 原生端點，改用通用 Responses 路由重試。");
      log.line("  注意：Codex 的 Code Mode 用 namespace 包裝工具，部分閘道會因此報錯或丟工具。");
    } else if (isTransientProbeStatus(probeResult.status)) {
      // 額度、上游容量或網路問題，而非模型真的不受支持。
      log.line(`跳過 ${model}：上游暫時不可用，並非模型不受支援。`);
      return { route: null, transient: true, transientEfforts: [] };
    } else if (probeResult.status === 401 || probeResult.status === 403) {
      log.line(`跳過 ${model}：當前 API Key 無權存取該模型。`);
      return { route: null, transient: false, transientEfforts: [] };
    } else if (probeResult.status === 404) {
      log.line(`跳過 ${model}：該閘道未提供 Anthropic 原生 /messages 端點，無法本機轉譯。`);
      return { route: null, transient: false, transientEfforts: [] };
    } else {
      log.line(`跳過 ${model}：Anthropic 原生端點探測未通過。`);
      return { route: null, transient: false, transientEfforts: [] };
    }
  }

  // Chat 自動回退沿用同一個模型已探測的 /responses，不重複送出計費請求。
  let webSocketProbe = null;
  const chatRouteFor = (chat) => ({
    ...webSocketFieldsFromProbe(webSocketProbe),
    pickerSlug: pickerSlug(model, providerId),
    upstreamModel: model,
    displayName: withDefaultModelPrefix({ upstreamModel: model, providerId }).displayName || model,
    providerHost: new URL(discovery.apiRoot).host,
    ...(providerId !== DEFAULT_PROVIDER_ID ? { providerId } : {}),
    efforts: chat.efforts,
    stripReasoning: chat.efforts.length === 0,
    ...(fixedReasoning ? { fixedReasoning } : {}),
    contextWindow: null,
    translate: "chat",
    chatTools: chat.tools,
    chatStreamOptions: chat.streamOptions,
    ...fastFieldsFromProbe(chat.fastProbe),
  });
  if (protocol === "chat") {
    const chat = await probeChatModel(discovery.apiRoot, apiKey, model, log);
    if (chat.supported) webSocketProbe = await probeWebSocket(discovery.apiRoot, apiKey, model, log, { allowFull: true });
    return { route: chat.supported ? { ...chatRouteFor(chat), protocol, autoProtocol: defaultOpenAIProtocol(discovery.apiRoot, model) } : null,
      transient: chat.transient, transientEfforts: chat.transientEfforts || [] };
  }
  // Responses 先驗證 Codex 實際工具形狀。這個請求若已被拒絕或模型完全沒看到工具，
  // 就不必再浪費 low／medium／high／xhigh／max 的推理檔位探測。
  let earlyShapes = null;
  if (protocol === "auto" || protocol === "responses") {
    // 先探 WebSocket；與工具格式同時送出，結果先列出。
    const webSocketLog = bufferedProbeLog();
    const shapeLog = bufferedProbeLog();
    [webSocketProbe, earlyShapes] = await Promise.all([
      probeWebSocket(discovery.apiRoot, apiKey, model, webSocketLog, { allowFull: protocol === "auto" }),
      probeCodexToolShapes((extra) => testResponse(discovery.apiRoot, apiKey, model, null, extra), shapeLog),
    ]);
    log.write(webSocketLog.text());
    log.write(shapeLog.text());
    if (earlyShapes === "unsupported" || earlyShapes === "ignored") {
      log.line(earlyShapes === "ignored"
        ? "  Responses 端點沒有讓模型看到 Codex 的工具，改探 Chat Completions（本機轉譯）"
        : "  Responses 端點不接受 Codex 的工具格式，改探 Chat Completions（本機轉譯）");
      if (protocol === "auto") {
        const chat = await probeChatModel(discovery.apiRoot, apiKey, model, log);
        if (chat.supported) return { route: chatRouteFor(chat), transient: false, transientEfforts: chat.transientEfforts || [] };
        log.line("  Chat Completions 也不可用，跳過這個模型。");
        return { route: null, transient: chat.transient, transientEfforts: [] };
      }
      await testResponse(discovery.apiRoot, apiKey, model, null, {
        input: "Call report_status exactly once.", tools: [{ type: "function", ...CHAT_PROBE_TOOL.function }],
        tool_choice: "required", max_output_tokens: 1024,
      }).catch(() => ({ ok: false, status: 0 }));
      log.line("Responses 工具呼叫未通過，沒有切換至 Chat。");
      return { route: null, transient: false, transientEfforts: [] };
    }
  }

  const probe = await probeModel(discovery.apiRoot, apiKey, model, log);
  if (!probe.supported && !probe.transient && protocol === "auto") {
    // 只有 /chat/completions 的模型（DeepSeek、通義千問、GLM、Kimi、Ollama、vLLM 等）
    // 改走本機轉譯。
    log.line("  改探 Chat Completions（本機轉譯成 Codex 的 Responses 格式）");
    const chat = await probeChatModel(discovery.apiRoot, apiKey, model, log);
    if (chat.supported) {
      return { route: chatRouteFor(chat), transient: false, transientEfforts: chat.transientEfforts || [] };
    }
    log.line(
      chat.transient
        ? `跳過 ${model}：上游暫時不可用，並非模型不受支援。`
        : `跳過 ${model}：Responses 與 Chat Completions 探測都未通過。`,
    );
    return { route: null, transient: chat.transient, transientEfforts: [] };
  }
  if (!probe.supported) {
    log.line(`跳過 ${model}：上游暫時不可用，並非模型不受支援。`);
    return {
      route: null,
      transient: true,
      transientEfforts: probe.transientEfforts || [],
    };
  }
  const probeEffort = probe.stripReasoning ? null : (probe.efforts.includes("low") ? "low" : probe.efforts[0] ?? null);
  if (protocol === "responses") {
    const test = await testResponse(discovery.apiRoot, apiKey, model, probeEffort, {
      input: "Call report_status exactly once.", tools: [{ type: "function", ...CHAT_PROBE_TOOL.function }],
      tool_choice: "required", max_output_tokens: 1024,
    }).catch(() => ({ ok: false, status: 0 }));
    if (!test.ok || !test.toolCalled) {
      log.line("Responses 工具呼叫未通過，沒有切換至 Chat。");
      return { route: null, transient: isTransientProbeStatus(test.status), transientEfforts: [] };
    }
    const route = buildQuickRouteForModel(discovery, model, providerId, modelsDevCap, { protocol });
    return { route: { ...route, efforts: probe.efforts, stripReasoning: probe.stripReasoning, ...webSocketFieldsFromProbe(webSocketProbe) },
      transient: false, transientEfforts: probe.transientEfforts || [] };
  }
  const fastLog = bufferedProbeLog();
  const fastProbe = await probeServiceTier(
    (tier) => testResponse(discovery.apiRoot, apiKey, model, probeEffort, { service_tier: tier }), fastLog,
  );
  const shapes = earlyShapes;
  if (shapes === "unsupported" || shapes === "ignored") {
    log.line(shapes === "ignored"
      ? "  Responses 端點沒有讓模型看到 Codex 的工具，改探 Chat Completions（本機轉譯）"
      : "  Responses 端點不接受 Codex 的工具格式，改探 Chat Completions（本機轉譯）");
    const chat = await probeChatModel(discovery.apiRoot, apiKey, model, log);
    if (chat.supported) return { route: chatRouteFor(chat), transient: false, transientEfforts: chat.transientEfforts || [] };
    log.line("  Chat Completions 也不可用，沿用 Responses；帶工具的對話可能會被上游拒絕。");
  }
  log.write(fastLog.text());
  const route = {
    pickerSlug: pickerSlug(model, providerId),
    upstreamModel: model,
    displayName: withDefaultModelPrefix({ upstreamModel: model, providerId }).displayName || model,
    providerHost: new URL(discovery.apiRoot).host,
    ...(providerId !== DEFAULT_PROVIDER_ID ? { providerId } : {}),
    efforts: probe.efforts,
    stripReasoning: probe.stripReasoning,
    ...(fixedReasoning ? { fixedReasoning } : {}),
    contextWindow: null,
    ...fastFieldsFromProbe(fastProbe),
    ...webSocketFieldsFromProbe(webSocketProbe === "full" ? "unsupported" : webSocketProbe),
  };
  return { route, transient: false, transientEfforts: probe.transientEfforts || [] };
}

async function probeProviderModel({ discovery, keysFor }, model, log, providerId, { modelsDevCap = null, protocol = "auto" } = {}) {
  let outcome;
  for (const { key, item } of keysFor(model)) {
    if (item) log.line(`  使用備用 Key ${maskKeyTail(item.tail)} 探測。`);
    outcome = await buildRouteForModel(discovery, key, model, log, providerId, { modelsDevCap, protocol });
    if (!outcome.route) continue;
    if (!item) return outcome;
    log.line(`  探測通過，${model} 將優先使用這把備用 Key。`);
    return { ...outcome, route: { ...outcome.route, preferredKeyId: item.id } };
  }
  return outcome;
}

// preset 由網頁管理頁的首次設定帶入：Base URL、Key、查詢結果與所選模型都已確定，
// 不能再向終端提問。終端安裝（preset 為 null）的流程不變。
async function install(preset = null) {
  const existingManifest = readManifest();
  if (existingManifest?.version) assertInstallerNotOlder(existingManifest.version);
  const useCodex = codexIntegrationEnabled(existingManifest);
  const login = verifyLogin();
  // 在問任何問題、寫任何檔案之前先確認背景服務起得來。
  if (isWindows && !testMode) assertScriptHostAvailable();

  printHeading(existingManifest ? "重新配置 模型路由器" : "安裝 模型路由器");
  checkLocalProxyBypass();
  // 重新配置只改主要供應商（第一家）；其他供應商與它們的模型原樣保留。
  const existingSettings = existingManifest ? readSettingsIfExists() : {};
  const existingProviders = installedProviders(existingSettings, existingManifest);
  const primary = existingProviders[0] || null;
  const otherProviders = existingProviders.slice(1);
  const primaryId = primary?.id || DEFAULT_PROVIDER_ID;
  // bare：只裝路由器、不加 API 供應商（網頁上只連接 Claude 訂閱時使用），模型稍後另外寫入。
  const bare = Boolean(preset?.bare);
  if (bare && existingManifest) fail("路由器已經安裝。");
  if (otherProviders.length > 0) {
    console.log(`這裡設定的是主要供應商「${primaryId}」；其他 ${otherProviders.length} 家供應商與它們的模型保持不變。`);
  }
  let baseUrl = null;
  let keychainService = null;
  let apiKey = null;
  let discovery = { apiRoot: null, models: [] };
  let selectedModels = [];
  if (!bare) {
    const defaultBaseUrl = primary?.baseUrl || env.CODEX_MODEL_ROUTER_BASE_URL || null;
    baseUrl = normalizeUrl(preset?.baseUrl ||
      env.CODEX_MODEL_ROUTER_BASE_URL ||
        (await askProviderBaseUrl(defaultBaseUrl)));
    const clash = otherProviders.find((provider) => provider.baseUrl === baseUrl);
    if (clash) {
      fail(`這個 Base URL 已經是供應商「${providerName(clash)}」；要調整它的模型請用「添加自訂模型」或「刪除自訂模型」。`);
    }
    keychainService = keychainServiceFor(baseUrl);

    if (preset) {
      storeApiKeyValue(keychainService, baseUrl, preset.apiKey);
    } else if (keychainHas(keychainService)) {
      const update = await confirm(
        `${secretStoreLabel}中已存在 API Key，是否替換？`,
        false,
      );
      if (update) await storeApiKey(keychainService, baseUrl);
    } else {
      await storeApiKey(keychainService, baseUrl);
    }
    apiKey = readApiKey(keychainService);

    discovery = preset?.discovery;
    if (!discovery) {
      console.log("正在發現可用模型..." );
      discovery = await discoverApiRoot(baseUrl, apiKey);
    }
    console.log(`API 根地址：${discovery.apiRoot}`);
    selectedModels = preset ? preset.models : await selectModels(discovery.models);
    console.log(`\n每個選中的模型最多會執行五次小型 Responses API 探測；Chat 另有五檔與無效值對照等探測，可能計費；同時最多探測 ${probeConcurrency()} 個模型。`);
    if (!preset && !(await confirm("是否繼續進行能力探測？", true))) {
      fail("已在修改配置前取消安裝。" );
    }
  }

  // 重新配置時，這次探測遇到的暫時性失敗不足以推翻上次已經驗過的結果。
  // 否則只要重裝當下額度用盡或閘道抽風，原本正常的模型與推理強度就會被靜默
  // 移除，使用者要等到下次想切模型才發現，而且會誤以為是模型不支援。
  const existingRoutes = Array.isArray(existingSettings.routes)
    ? existingSettings.routes
    : (existingManifest?.routes || []);
  const otherRoutes = existingRoutes.filter((route) => route && routeProviderId(route) !== primaryId);
  const previousRoutes = new Map(
    existingRoutes
      .filter((route) => route && routeProviderId(route) === primaryId && typeof route.upstreamModel === "string")
      .map((route) => [route.upstreamModel, route]),
  );

  const routes = [];
  const keptModels = [];
  const keptEfforts = [];
  const modelsDevIndex = await fetchModelsDevCatalog();
  const protocolFor = model => previousRoutes.get(model)?.protocol || preset?.protocol || "auto";
  const outcomes = preset?.skipProbe
    ? selectedModels.map((model) => {
      const cap = lookupModelCapabilities(model, modelsDevIndex);
      const route = buildQuickRouteForModel(discovery, model, primaryId, cap, { protocol: protocolFor(model) });
      console.log(`  快速新增 ${model}（${route.translate || "responses"}${cap?.contextWindow ? `，上下文 ${cap.contextWindow.toLocaleString()}` : ""}）`);
      return { route, transient: false, transientEfforts: [] };
    })
    : await probeModelsInParallel(selectedModels,
      (model, log) => buildRouteForModel(discovery, apiKey, model, log, primaryId, {
        protocol: protocolFor(model), modelsDevCap: lookupModelCapabilities(model, modelsDevIndex),
      }));
  for (const [index, model] of selectedModels.entries()) {
    const outcome = outcomes[index];
    const { route, kept, restored } = resolveRouteWithPrevious(
      outcome,
      previousRoutes.get(model),
    );
    if (!route) continue;
    if (kept === "model") {
      console.log(`  保留 ${model} 的既有設定：本次失敗屬於暫時性問題，不改動已驗證過的配置。`);
      keptModels.push(model);
    } else if (kept === "efforts") {
      console.log(`  保留 ${model} 既有的推理強度：${restored.join(", ")}（本次為暫時性失敗）。`);
      keptEfforts.push(`${model}: ${restored.join(", ")}`);
    }
    // 重新探測的既有模型沿用原本的顯示名稱：使用者可能手動改過名，或依前綴命名過。
    const previousName = previousRoutes.get(model)?.displayName;
    const named = withDefaultModelPrefix(previousName && kept !== "model" ? { ...route, displayName: previousName } : route);
    const cap = lookupModelCapabilities(model, modelsDevIndex);
    routes.push(withModeEfforts(preset?.defaults ? applyNewModelDefaults(named, preset.defaults, cap) : named));
  }
  if (routes.length === 0 && !bare) fail("選中的模型均未通過 Responses API 探測。" );
  // 新模型依主要供應商的模型前綴命名；沿用的名稱只有仍是預設規則產生的才會補上前綴。
  routes.splice(0, routes.length, ...applyModelPrefix(routes, primary?.modelPrefix || null));
  if (keptModels.length > 0 || keptEfforts.length > 0) {
    console.log("\n本次探測遇到暫時性故障，以下項目沿用上次已驗證的設定：" );
    for (const model of keptModels) console.log(`  - ${model}（整個模型）`);
    for (const line of keptEfforts) console.log(`  - ${line}`);
    console.log("  上游恢復後重跑一次安裝器，即可用最新探測結果覆蓋。" );
  }

  const bundledCatalog = await withCodexLock(() => loadCatalogTemplates());
  const discoveredOfficial = bundledCatalog.models.filter(
    (model) => !String(model.slug).startsWith("custom/"),
  );
  // 安裝與重新配置都不問隱藏模型：那是獨立的 hidden-models 命令。
  // 既有選擇仍要沿用，否則重裝一次就把強制顯示的模型又藏回去。
  const forceListedModels = normalizeForceListedModels(
    discoveredOfficial,
    readSettingsIfExists().forceListedModels,
  );
  const officialModels = applyForcedVisibility(discoveredOfficial, forceListedModels);
  const providers = bare ? [...otherProviders] : [{
    id: primaryId,
    baseUrl,
    apiRoot: discovery.apiRoot,
    keychainService,
    keychainAccount: "codex",
    credentialPath: isWindows ? credentialFileFor(keychainService) : null,
    // 顯示名稱與模型前綴屬於這家供應商本身，重新配置 Base URL 或 Key 時保留。
    ...(primary?.name ? { name: primary.name } : {}),
    // 網頁首次設定若選了常用供應商，直接用它的名稱顯示，之後可在供應商頁修改。
    ...(!primary && preset && presetForBaseUrl(baseUrl) ? { name: presetForBaseUrl(baseUrl).name } : {}),
    ...(primary?.modelPrefix ? { modelPrefix: primary.modelPrefix } : {}),
  }, ...otherProviders];
  // 主要供應商的項目依這次探測重建；其他供應商的沿用現有目錄裡那份。
  const allRoutes = [...routes, ...otherRoutes];
  // 網頁上手動排過順序時，重新配置也保留既有模型的位置。
  const manualOrder = readSettingsIfExists().customModelOrder === "manual";
  const currentCatalog = otherRoutes.length || manualOrder ? readCatalogIfExists() : null;
  const customModels = arrangeCustomModels(
    officialModels,
    mergeAddedModels(officialModels, currentCatalog, allRoutes, routes),
    allRoutes,
    providers.map((provider) => provider.id),
    { providerId: primaryId, models: discovery.models },
    currentCatalog,
    { manual: manualOrder },
  );
  const combinedCatalog = { ...bundledCatalog, models: [...officialModels, ...customModels] };

  const userConfig = await readRoutingUserConfig();
  // 先前只裝了管理頁：沿用它記下的 Codex 入口回退資料，回退時才能一併還原。
  const entrySource = existingManifest || readManagerRecord();
  const previousConfig =
    existingManifest?.previousConfig || (useCodex ? {
      modelProvider: deepGet(userConfig.config, "model_provider"),
      openaiBaseUrl: deepGet(userConfig.config, "openai_base_url"),
      modelCatalogJson: deepGet(userConfig.config, "model_catalog_json"),
      provider: deepGet(userConfig.config, `model_providers.${PROVIDER_ID}`),
    } : null);
  const backupPath = existingManifest?.configBackup || (useCodex ? configBackup(userConfig.filePath) : null);
  const port = existingManifest?.port || (await freePort());
  const routerSource = extractRouterSource();
  let reconfigureBackupDir = null;
  if (existingManifest) {
    reconfigureBackupDir = join(backupsRoot, `reconfigure-${timestamp()}`);
    ensureDirectory(reconfigureBackupDir);
    copyIfExists(routerPath, join(reconfigureBackupDir, "router.mjs"));
    copyIfExists(bridgePath, join(reconfigureBackupDir, "claude-bridge.mjs"));
    backupChatBridge(reconfigureBackupDir);
    copyIfExists(settingsPath, join(reconfigureBackupDir, "settings.json"));
    copyIfExists(catalogPath, join(reconfigureBackupDir, "models.json"));
    copyIfExists(manifestPath, join(reconfigureBackupDir, "install.json"));
    for (const path of serviceArchivePaths()) {
      copyIfExists(path, join(reconfigureBackupDir, basename(path)));
    }
  }

  ensureDirectory(installRoot);
  writeFileSync(routerPath, routerSource, { mode: 0o600 });
  chmodSync(routerPath, 0o600);
  writeBridgeSources();
  writeJsonAtomic(catalogPath, combinedCatalog);
  writeJsonAtomic(settingsPath, withProviders({
    version: INSTALLER_VERSION,
    officialBaseUrl: OFFICIAL_BASE_URL,
    catalogPath,
    logPath,
    imageOutputDir: resolveImageOutputDir(),
    // 路由器要靠它重新產生模型目錄；Codex 更新後 bundled 清單才跟得上。
    // codexBinDir 是搜尋目錄：Windows 的 codexBin 指向版本雜湊子目錄，更新後
    // 那支的 mtime 從此凍結，只認它等於偵測不到任何更新。
    codexIntegration: useCodex,
    catalogRefresh: useCodex,
    codexBin: useCodex ? codexBin : null,
    codexBinDir: useCodex ? codexBinSearchDir() : null,
    forceListedModels,
    port,
    routes: allRoutes,
    // 使用者自己調過的旋鈕不能被重裝洗掉。
    ...preservedSettings(),
  }, providers));
  writeServiceDefinition();

  let configChanged = false;
  let apiKeyMode = false;
  try {
    startService();
    removeLegacyLauncher();
    await waitForHealth(port);
    const writeResult = useCodex ? await writeConfigEdits([
      { keyPath: "model_provider", value: "openai" },
      {
        keyPath: "openai_base_url",
        value: `http://127.0.0.1:${port}/v1`,
      },
      // 讓 Codex 每次啟動向 /models 拉取；固定檔案會停用遠端清單刷新。
      // API Key 模式例外：API Key 登入時 Codex 不會拉 /models，要繼續讀路由器的目錄。
      { keyPath: "model_catalog_json", value: quotaModeEnabled() ? apiKeyCatalogPath : null },
      { keyPath: `model_providers.${PROVIDER_ID}`, value: null },
    ]) : {};
    configChanged = useCodex;

    const manifest = manifestWithProviders({
      version: INSTALLER_VERSION,
      edition: resolveEdition(entrySource, plusRequested),
      installedAt: new Date().toISOString(),
      providerId: "openai",
      legacyProviderId: PROVIDER_ID,
      platform: process.platform,
      serviceKind: isWindows ? "schtasks" : "launchd",
      serviceName,
      launchLabel,
      // Windows 沒有 LaunchAgent，記一條不存在的 .plist 路徑只會誤導。
      plistPath: isWindows ? null : plistPath,
      serviceDefinitionPath: isWindows ? taskXmlPath : plistPath,
      routerPath,
      bridgePath,
      chatBridgePath,
      settingsPath,
      catalogPath,
      logPath,
      port,
      routes: allRoutes,
      codexIntegration: useCodex,
      previousConfig,
      configBackup: backupPath,
      configVersionAfterInstall: writeResult.version || null,
      codexBin,
      nodeBin,
      ...(entrySource?.managerFileHandler ? { managerFileHandler: entrySource.managerFileHandler } : {}),
      ...(entrySource?.managerMcpEntry ? { managerMcpEntry: entrySource.managerMcpEntry } : {}),
    }, providers);
    writeJsonAtomic(manifestPath, manifest);
    // 未登入時 model/list 不會向路由器探索；先建立本機登入與目錄再驗證。
    if (login === "none") {
      apiKeyMode = (await enableQuotaMode({ allowLoggedOut: true })).changed;
    }
    await waitForPickerModels(allRoutes,
      existingRoutes.map(route => route.pickerSlug).filter(slug => !allRoutes.some(route => route.pickerSlug === slug)),
      existingRoutes);
  } catch (error) {
    invalidatePickerCacheAfterFailure();
    if (apiKeyMode) await disableQuotaMode({ quiet: true });
    if (configChanged && !existingManifest) {
      try {
        await writeConfigEdits(rollbackEdits(previousConfig));
      } catch {}
    }
    stopService();
    if (existingManifest && reconfigureBackupDir) {
      copyIfExists(join(reconfigureBackupDir, "router.mjs"), routerPath);
      copyIfExists(join(reconfigureBackupDir, "claude-bridge.mjs"), bridgePath);
      restoreChatBridge(reconfigureBackupDir);
      copyIfExists(join(reconfigureBackupDir, "settings.json"), settingsPath);
      copyIfExists(join(reconfigureBackupDir, "models.json"), catalogPath);
      copyIfExists(join(reconfigureBackupDir, "install.json"), manifestPath);
      for (const path of serviceArchivePaths()) {
        copyIfExists(join(reconfigureBackupDir, basename(path)), path);
      }
      try {
        startService();
      } catch {}
    } else {
      const failedInstallDir = join(backupsRoot, `failed-install-${timestamp()}`);
      ensureDirectory(failedInstallDir);
      removeServiceRegistration();
      // installRoot 底下的服務檔會隨整個目錄一起搬走，只需處理目錄外的（plist）。
      for (const path of serviceArchivePaths()) {
        if (path.startsWith(installRoot)) continue;
        if (existsSync(path)) {
          renameSync(path, join(failedInstallDir, basename(path)));
        }
      }
      archiveFailedInstallRoot(join(failedInstallDir, "model-router"));
    }
    throw error;
  }

  printHeading("安裝完成");
  console.log(`路由器：http://127.0.0.1:${port}`);
  if (routes.length) console.log("已添加模型：");
  for (const route of routes) {
    const effortText = route.efforts.length ? route.efforts.join(", ") : "使用供應商預設值";
    console.log(`  - ${route.displayName}`);
    console.log(`    選擇器 ID：${route.pickerSlug}`);
    console.log(`    推理強度：${effortText}`);
  }
  if (otherRoutes.length > 0) {
    console.log(`其他 ${otherProviders.length} 家供應商的 ${otherRoutes.length} 個模型保持不變。`);
  }
  if (backupPath) console.log(`配置備份：${backupPath}`);
  if (
    primary?.keychainService &&
    primary.keychainService !== keychainService &&
    !otherProviders.some((provider) => provider.keychainService === primary.keychainService) &&
    !testMode && !preset
  ) {
    const removeOldKey = await confirm(
      `是否從${secretStoreLabel}中刪除上一個 Base URL 對應的 API Key？`,
      true,
    );
    if (removeOldKey) {
      deleteApiKey(primary.keychainService, primary.keychainAccount || "codex");
    }
  }
  // 換了 Base URL：舊的備用 Key 屬於上一個服務，不能拿來打新的上游。
  if (primary?.keychainService && primary.keychainService !== keychainService) {
    const purged = purgeBackupKeys([primaryId]);
    if (purged) console.log(`已移除上一個 Base URL 的 ${purged} 把備用 Key。`);
  }
  const installedPrimary = installedProviders(readSettingsIfExists(), readManifest())[0];
  let backupResult = null;
  if (preset) {
    if (installedPrimary && preset.backupKeys?.length) {
      console.log("");
      // 路由器已經裝好；備用 Key 出問題只回報，不回滾安裝。
      try { backupResult = await addBackupKeys(installedPrimary, preset.backupKeys); }
      catch (error) { console.error(`備用 Key 未加入：${error.message}`); }
    }
  } else if (installedPrimary && !testMode) await askBackupKeys(installedPrimary);
  if (useCodex) {
    console.log(`\n請完全退出並重新打開 ${desktopAppName}。`);
    console.log("安裝器繼續使用內建 openai 供應商，因此 Remote 中的既有聊天仍會顯示。");
    console.log("安裝前由其他自訂供應商建立的任務，仍可能需要單獨遷移。");
  } else console.log("已安裝獨立路由服務。請到「Claude → Claude 客戶端」接入 Claude API 模型；不需要安裝 Codex。");
  console.log(`回退命令：${basename(scriptPath)} rollback`);
  printManagerLauncher(await installManagerLauncher());
  if (existsSync(managerRecordPath)) rmSync(managerRecordPath, { force: true });
  // 網頁首次設定不能在終端提問；中轉生圖改由管理頁的「生圖」頁設定。
  if (!preset) await offerInstalledRelayImagegen();
  return { added: routes.map(summarizeRoute), backupKeys: backupResult, apiKeyMode, restartDesktop: useCodex };
}

// 首次安裝失敗時封存已寫入的檔案。網頁首次設定的管理頁本身也在這個目錄
// （manager.json 鎖檔、啟動用的暫存程式），那些要留在原地，管理頁才能繼續運作。
const MANAGER_RUNTIME_FILE = /^(manager\.json|manager-starting\.json|manager-handoff\.json|manager-install\.json|manager-entry(-[\w-]+)?\.mjs|manager-worker.*|manager-open\.(sh|js)|manager-icon\.svg|codex-model-router\.(sh|ps1))$/;
function archiveFailedInstallRoot(destination) {
  if (!existsSync(installRoot)) return;
  const entries = readdirSync(installRoot).filter((name) => !MANAGER_RUNTIME_FILE.test(name));
  if (entries.length === readdirSync(installRoot).length) {
    renameSync(installRoot, destination);
    return;
  }
  ensureDirectory(destination);
  for (const name of entries) renameSync(join(installRoot, name), join(destination, name));
}

// 在既有安裝上追加模型：沿用已保存的 Base URL、API Key、端口與既有路由，
// 只探測這次新選的模型。不重問任何設定，也不改動 config.toml。
async function addModels() {
  const manifest = readManifest();
  if (manifest?.version) assertInstallerNotOlder(manifest.version);
  verifyLogin();

  if (!manifest) {
    fail("當前 CODEX_HOME 尚未安裝 模型路由器，請先選擇「安裝或重新配置」。");
  }
  if (!existsSync(settingsPath)) {
    fail("找不到 settings.json，安裝可能已損壞，請改用「安裝或重新配置」。");
  }

  printHeading("添加模型");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const existingRoutes = Array.isArray(settings.routes) ? settings.routes : [];
  const providers = installedProviders(settings, manifest);
  if (providers.length === 0) fail("找不到中轉供應商設定，請改用「安裝或重新配置」。");
  const provider = providers.length === 1
    ? providers[0]
    : await chooseProvider(providers, existingRoutes, "要替哪一家供應商添加模型");
  const { baseUrl, keychainService } = provider;
  const providerRoutes = existingRoutes.filter((route) => routeProviderId(route) === provider.id);
  const port = Number(settings.port || manifest.port);
  if (providers.length > 1) console.log(`\n供應商：${providerName(provider)}`);
  console.log(`Base URL：${baseUrl}`);
  console.log(`端口：${port}`);
  console.log(`已配置 ${providerRoutes.length} 個自訂模型：`);
  for (const route of providerRoutes) {
    console.log(`  - ${route.displayName || route.upstreamModel}`);
  }

  const apiKey = readApiKey(keychainService);
  console.log("\n正在發現可用模型...");
  const discovered = await discoverProviderModels(provider, apiKey);
  const configured = new Set(providerRoutes.map((route) => route.upstreamModel));
  const available = discovered.discovery.models.filter((model) => !configured.has(model));
  if (available.length === 0) {
    console.log("清單上的模型都已配置；仍可直接輸入清單沒有列出的模型 ID。");
  }

  const selectedModels = (await selectModels(available)).filter((model) => {
    if (!configured.has(model)) return true;
    console.log(`已配置，略過：${model}`);
    return false;
  });
  if (selectedModels.length === 0) fail("未選擇任何模型。");
  console.log(`\n將送出小型 API 請求探測模型，同時最多探測 ${probeConcurrency()} 個模型。`);
  if (!(await confirm("是否繼續進行能力探測？", true))) {
    fail("已在修改配置前取消。");
  }

  // 這裡的模型都是新選的，沒有既有設定可以沿用；暫時性失敗只能略過。
  const outcomes = await probeModelsInParallel(selectedModels,
    (model, log) => probeProviderModel(discovered, model, log, provider.id));
  const newRoutes = outcomes.map((outcome) => outcome.route).filter(Boolean);
  if (newRoutes.length === 0) fail("選中的模型均未通過探測，配置未改動。");

  const { plan, backupDir } = await commitAddedModels(provider, newRoutes, discovered.discovery.models);

  printHeading("添加完成");
  console.log("本次新增：");
  for (const route of plan.added) {
    const effortText = route.efforts.length ? route.efforts.join(", ") : "使用供應商預設值";
    console.log(`  - ${route.displayName}`);
    console.log(`    選擇器 ID：${route.pickerSlug}`);
    console.log(`    推理強度：${effortText}`);
  }
  console.log(`\n現共 ${plan.settings.routes.length} 個自訂模型。`);
  console.log(`備份：${backupDir}`);
  console.log(`\n請完全退出並重新打開 ${desktopAppName}。`);
}

// 探測完才寫入：探測可能花上一分鐘，期間設定或官方目錄可能被更新，因此以最新的檔案規劃。
// 這裡不重問隱藏模型，但既有的強制顯示設定由 planAddModels 沿用。路由器與轉譯層一併刷新，
// 否則 settings.version 會與實際執行的程式碼對不上；失敗時 commitRouterChange 會還原並確認服務回來。
async function commitAddedModels(provider, newRoutes, discoveredModels) {
  const templates = await withCodexLock(() => loadCatalogTemplates());
  const { manifest, settings, catalog, providers } = requireInstallation();
  const plan = planAddModels(manifest, settings, catalog, templates, provider, newRoutes, discoveredModels);
  const currentProvider = providers.find((item) => item.id === provider.id);
  if (currentProvider.apiRoot !== provider.apiRoot || currentProvider.keychainService !== provider.keychainService) {
    fail("供應商的連線設定已變更，請重新探測模型。");
  }
  if (plan.added.some((route) => route.preferredKeyId)) {
    const keyIds = new Set(backupKeysOf(readKeyPoolFile(), provider.id).map((item) => item.id));
    if (plan.added.some((route) => route.preferredKeyId && !keyIds.has(route.preferredKeyId))) {
      fail("探測通過的備用 Key 已移除，請重新探測模型。");
    }
  }
  const backupDir = await commitRouterChange("add-model", { ...plan, autoApiKeyMode: true });
  return { plan, backupDir };
}

export function planRemoveModels(manifest, settings, catalog, selectedSlugs) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法刪除模型。");
  }
  if (!Array.isArray(selectedSlugs) || selectedSlugs.length === 0) {
    fail("沒有選擇要刪除的模型。");
  }
  const selected = new Set(selectedSlugs);
  const routesBySlug = new Map(settings.routes.map(route => [route.pickerSlug, route]));
  for (const slug of selected) {
    if (typeof slug !== "string" || !slug.startsWith("custom/") || !routesBySlug.has(slug)) {
      fail(`所選模型不是已配置的自訂模型：${slug}`);
    }
  }
  // 組合模型少了大腦或雙手就無法使用，一併刪除。
  for (const slug of comboDependents(settings.routes, selected)) selected.add(slug);
  const routes = settings.routes.filter(route => !selected.has(route.pickerSlug));
  return {
    removed: settings.routes.filter(route => selected.has(route.pickerSlug)),
    settings: { ...settings, version: INSTALLER_VERSION, routes },
    manifest: { ...manifest, version: INSTALLER_VERSION, routes },
    catalog: { ...catalog, models: catalog.models.filter(model => !selected.has(model.slug)) },
  };
}

// --- 組合模型 ---------------------------------------------------------------------
//
// 一個組合是 transport: "combo" 的路由：大腦負責規劃、問答與驗收，雙手負責呼叫工具與回答。
// 選擇器的推理強度控制雙手；大腦固定使用這裡設定的推理強度。其他組合不能當成員（會形成巢狀）。
// Antigravity CLI 與 Claude CLI 都可以：路由器讓兩個角色各自續接自己的對話。
export const COMBO_REVIEW_LEVELS = ["off", "standard", "strict"];
// 委派方式：subagent＝大腦在主執行緒用 Codex 的子 Agent 派工給雙手（預設；Codex 沒有子 Agent 工具時
// 路由器自動改用內建流程）；router＝路由器在一輪裡依序呼叫大腦規劃、雙手執行。
export const COMBO_DELEGATIONS = ["subagent", "router"];

export function comboDependents(routes, slugs) {
  const removed = slugs instanceof Set ? slugs : new Set(slugs);
  return (routes || []).filter((route) => route.transport === "combo" && !removed.has(route.pickerSlug)
    && (removed.has(route.combo?.planner?.slug) || removed.has(route.combo?.executor?.slug))).map((route) => route.pickerSlug);
}

function comboMemberError(route, role) {
  if (!route) return `找不到${role}模型，請重新選擇。`;
  if (route.transport === "combo") return `${role}不能是另一個組合模型。`;
  return null;
}

function routeContextWindow(route, catalog) {
  const configured = Number(route?.contextWindow);
  if (Number.isFinite(configured) && configured > 0) return configured;
  const entry = catalog.models.find((model) => model.slug === route?.pickerSlug);
  const fromCatalog = Number(entry?.context_window);
  return Number.isFinite(fromCatalog) && fromCatalog > 0 ? fromCatalog : null;
}

export function planSaveCombo(manifest, settings, catalog, input = {}) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法儲存組合模型。");
  }
  const name = String(input.name ?? "").trim();
  if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) fail("名稱需要 1 到 60 個字元。");
  const routes = settings.routes;
  const existing = input.slug ? routes.find((route) => route.pickerSlug === input.slug) : null;
  if (input.slug && existing?.transport !== "combo") fail("找不到要修改的組合模型，請重新整理管理頁。");
  const planner = routes.find((route) => route.pickerSlug === input.planner?.slug);
  const executor = routes.find((route) => route.pickerSlug === input.executor?.slug);
  const problem = comboMemberError(planner, "大腦") || comboMemberError(executor, "雙手");
  if (problem) fail(problem);
  const plannerEfforts = Array.isArray(planner.efforts) ? planner.efforts : [];
  const plannerEffort = input.planner?.effort ? String(input.planner.effort) : null;
  if (plannerEffort && !plannerEfforts.includes(plannerEffort)) fail(`大腦模型不支援推理強度 ${plannerEffort}。`);
  const review = input.review ?? "off";
  if (!COMBO_REVIEW_LEVELS.includes(review)) fail("驗收選項無效。");
  const delegation = input.delegation ?? existing?.combo?.delegation ?? "subagent";
  if (!COMBO_DELEGATIONS.includes(delegation)) fail("委派方式無效。");
  // 給大腦的指令：完成條件、拆解與派工的注意事項。舊版欄位叫 criteria。
  const instructions = String(input.instructions ?? input.criteria ?? "").trim();
  if (instructions.length > 4000) fail("給大腦的指令最多 4000 個字元。");
  if (routes.some((route) => route.transport === "combo" && route !== existing && route.displayName === name)) {
    fail(`已經有叫「${name}」的組合模型了。`);
  }
  const executorEntry = catalog.models.find((model) => model.slug === executor.pickerSlug);
  const contexts = [routeContextWindow(planner, catalog), routeContextWindow(executor, catalog)].filter(Boolean);
  const readable = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const slug = existing?.pickerSlug || `custom/combo-${readable ? `${readable}-` : ""}${randomBytes(4).toString("hex")}`;
  const route = {
    pickerSlug: slug,
    displayName: name,
    upstreamModel: executor.upstreamModel,
    providerId: "combo",
    providerHost: "組合模型",
    transport: "combo",
    efforts: Array.isArray(executor.efforts) ? [...executor.efforts] : [],
    ...(contexts.length ? { contextWindow: Math.min(...contexts) } : {}),
    combo: {
      planner: { slug: planner.pickerSlug, ...(plannerEffort ? { effort: plannerEffort } : {}) },
      executor: { slug: executor.pickerSlug },
      review,
      delegation,
      ...(instructions ? { instructions } : {}),
      executorTranslate: executor.translate || null,
      ...(Array.isArray(executorEntry?.input_modalities) ? { inputModalities: executorEntry.input_modalities } : {}),
    },
  };
  const official = catalog.models.filter((model) => !model.slug.startsWith("custom/"));
  const previousEntry = catalog.models.find((model) => model.slug === slug);
  // 雙手的目錄項目決定 Codex 送出的工具形狀與推理強度選項，直接沿用它再改名稱與上下文。
  const entry = structuredClone(executorEntry || customCatalogEntry(official, route, 0));
  entry.slug = slug;
  entry.display_name = name;
  entry.description = `組合模型：大腦 ${planner.displayName || planner.upstreamModel}${plannerEffort ? `（${plannerEffort}）` : ""}，`
    + `雙手 ${executor.displayName || executor.upstreamModel}`;
  if (route.contextWindow) {
    entry.context_window = route.contextWindow;
    entry.max_context_window = route.contextWindow;
  }
  Object.assign(entry, customSpeedTiers(route), catalogEffortFields(route));
  entry.visibility = "list";
  entry.availability_nux = null;
  entry.upgrade = null;
  entry.priority = previousEntry?.priority
    ?? Math.max(0, ...catalog.models.map((model) => Number(model.priority) || 0)) + 1;
  const nextRoutes = existing ? routes.map((item) => (item === existing ? route : item)) : [...routes, route];
  const models = previousEntry ? catalog.models.map((model) => (model === previousEntry ? entry : model)) : [...catalog.models, entry];
  return {
    route,
    created: !existing,
    settings: { ...settings, version: INSTALLER_VERSION, routes: nextRoutes },
    manifest: { ...manifest, version: INSTALLER_VERSION, routes: nextRoutes },
    catalog: { ...catalog, models },
  };
}

export function removedDefaultModel(config, selectedSlugs) {
  const configured = deepGet(config, "model");
  return configured.present && selectedSlugs.includes(configured.value) ? configured.value : null;
}

function warnIfNoApiKeyModels(plan) {
  if (quotaModeEnabled() && plan.settings.routes.length === 0) {
    console.log("警告：刪除後將沒有可用模型。API Key 模式會保持開啟，官方模型仍無法使用；請重新添加第三方模型，或到 Codex 設定切回 ChatGPT 帳號模式。聊天記錄不會刪除。");
  }
}

async function removeModels() {
  const manifest = readManifest();
  if (manifest?.version) assertInstallerNotOlder(manifest.version);
  if (!manifest || !existsSync(settingsPath) || !existsSync(catalogPath)) {
    fail("尚未安裝路由器，或設定檔不完整，請先檢查安裝狀態。");
  }
  if (!existsSync(routerPath) || !existsSync(bridgePath)) {
    fail("路由器程式檔案不完整，請先執行 update 修復安裝。");
  }

  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  if (!Array.isArray(settings.routes) || !Array.isArray(catalog.models)) {
    fail("安裝設定或模型目錄不完整，無法刪除模型。");
  }
  const catalogOrder = new Map(catalog.models.map((model, index) => [model.slug, index]));
  const available = settings.routes
    .filter(route => String(route?.pickerSlug || "").startsWith("custom/"))
    .sort((left, right) => {
      const a = catalogOrder.get(left.pickerSlug) ?? Infinity;
      const b = catalogOrder.get(right.pickerSlug) ?? Infinity;
      return a === b ? 0 : a - b;
    });
  printHeading("刪除自訂模型");
  if (available.length === 0) {
    console.log("目前沒有可刪除的自訂模型。");
    return;
  }
  available.forEach((route, index) => {
    console.log(`${String(index + 1).padStart(3)}. ${route.displayName || route.upstreamModel}（${route.upstreamModel}）`);
  });
  const answer = await ask("輸入要刪除的編號（逗號、範圍或 all；Enter／cancel 返回）");
  if (!answer || answer.toLowerCase() === "cancel") {
    console.log("未進行任何修改。");
    return;
  }
  const selectedSlugs = parseSelection(answer, available.length)
    .map(index => available[index].pickerSlug);
  const preview = planRemoveModels(manifest, settings, catalog, selectedSlugs);
  const userConfig = await readRoutingUserConfig();
  const defaultModel = removedDefaultModel(userConfig.config, preview.removed.map((route) => route.pickerSlug));
  console.log("\n即將刪除：");
  for (const route of preview.removed) console.log(`  - ${route.displayName || route.upstreamModel}`);
  warnIfNoApiKeyModels(preview);
  if (defaultModel) console.log(quotaModeEnabled()
    ? "這些模型包含全域預設模型；確認後會清除該預設，請重新選擇可用模型。"
    : "這些模型包含全域預設模型；確認後會清除該預設，讓 Codex 使用官方預設模型。");
  console.log("使用上述模型的既有任務需切換到其他模型後才能繼續。");
  if (!(await confirm("確認刪除所選自訂模型？", false))) {
    console.log("未進行任何修改。");
    return;
  }
  const { plan, backupDir } = await executeRemoveModels(selectedSlugs, { expectedDefault: defaultModel });

  printHeading("刪除完成");
  console.log(`已刪除 ${plan.removed.length} 個自訂模型，剩餘 ${plan.settings.routes.length} 個。`);
  if (defaultModel) console.log("已清除指向已刪模型的全域預設模型設定。");
  console.log(`備份：${backupDir}`);
  console.log(`請完全退出並重新打開 ${desktopAppName}。`);
}

// 刪除模型的寫入段，終端與網頁共用。以最新的檔案重新規劃，只按仍然存在的精確 slug 刪除；
// 全域預設模型指向被刪的模型時一併清除，失敗時連同 config.toml 一起還原。
// expectedDefault：互動流程確認前看到的預設模型；確認期間被改過就停下來，不憑舊資訊動手。
async function executeRemoveModels(selectedSlugs, { expectedDefault } = {}) {
  const userConfig = await readRoutingUserConfig();
  const { manifest, settings, catalog } = requireInstallation();
  if (!existsSync(routerPath) || !existsSync(bridgePath)) {
    fail("路由器程式檔案不完整，請先執行 update 修復安裝。");
  }
  const plan = planRemoveModels(manifest, settings, catalog, selectedSlugs);
  // 連帶刪除的組合模型也可能是全域預設。
  const removedSlugs = plan.removed.map((route) => route.pickerSlug);
  const defaultModel = removedDefaultModel(userConfig.config, removedSlugs);
  if (expectedDefault !== undefined && defaultModel !== expectedDefault) {
    fail("全域預設模型在確認期間變更，請重新執行刪除。" );
  }
  const backupDir = await commitRouterChange("remove-model", {
    ...plan,
    absent: removedSlugs,
    configFile: defaultModel ? userConfig.filePath : null,
    apply: defaultModel ? clearDefaultModel : null,
    restore: defaultModel ? () => writeConfigEdits([{ keyPath: "model", value: defaultModel }]) : null,
  });
  return { plan, defaultModel, backupDir };
}

async function clearDefaultModel() {
  await writeConfigEdits([{ keyPath: "model", value: null }]);
  if (deepGet((await readUserConfig()).config, "model").present) fail("全域預設模型設定未成功清除。");
}

// --- 管理供應商 ---------------------------------------------------------------

// 新增一家：providers 與路由各加在最後，模型目錄照供應商分組排好。純函式，
// 實際寫檔與重啟由 addProvider() 負責。
export function planAddProvider(manifest, settings, catalog, templates, provider, newRoutes, discoveredModels) {
  const providers = installedProviders(settings, manifest);
  const problem = providerIdError(provider.id, providers.map((item) => item.id));
  if (problem) fail(problem);
  const clash = providers.find((item) => item.baseUrl === provider.baseUrl);
  if (clash) fail(`這個 Base URL 已經是供應商「${providerName(clash)}」。`);
  if (newRoutes.length === 0 || newRoutes.some((route) => routeProviderId(route) !== provider.id)) {
    fail("新模型與供應商不一致，配置未改動。");
  }
  const nextProviders = [...providers, provider];
  const routes = [...(settings.routes || []), ...newRoutes.map(withModeEfforts)];
  const officialModels = applyForcedVisibility(
    templates.models.filter((model) => !String(model.slug).startsWith("custom/")),
    settings.forceListedModels,
  );
  const customModels = arrangeCustomModels(
    officialModels,
    mergeAddedModels(officialModels, catalog, routes, newRoutes),
    routes,
    nextProviders.map((item) => item.id),
    { providerId: provider.id, models: discoveredModels },
    catalog,
    { manual: settings.customModelOrder === "manual" },
  );
  return {
    providers: nextProviders,
    settings: withProviders({ ...settings, version: INSTALLER_VERSION, routes }, nextProviders),
    manifest: manifestWithProviders({ ...manifest, version: INSTALLER_VERSION, routes }, nextProviders),
    catalog: { ...templates, models: [...officialModels, ...customModels] },
  };
}

// 移除一家與它的全部模型。至少要留一家：路由器的生圖端點與「安裝或重新配置」都需要
// 主要供應商。移除的是主要供應商時，由下一家接手。
export function planRemoveProvider(manifest, settings, catalog, providerId) {
  if (!manifest || !Array.isArray(settings?.routes) || !Array.isArray(catalog?.models)) {
    fail("安裝設定或模型目錄不完整，無法移除供應商。");
  }
  const providers = installedProviders(settings, manifest);
  const provider = providers.find((item) => item.id === providerId);
  if (!provider) fail(`找不到供應商：${providerId}`);
  if (providers.length <= 1) fail("至少要保留一家供應商；要整個移除路由器請用「回退配置」。");
  const removedRoutes = settings.routes.filter((route) => routeProviderId(route) === providerId);
  const removed = new Set(removedRoutes.map((route) => route.pickerSlug));
  for (const slug of comboDependents(settings.routes, removed)) {
    removed.add(slug);
    removedRoutes.push(settings.routes.find((route) => route.pickerSlug === slug));
  }
  const remaining = providers.filter((item) => item.id !== providerId);
  const keep = (routes) => routes.filter((route) => !removed.has(route.pickerSlug));
  return {
    provider,
    removedRoutes,
    providers: remaining,
    settings: withProviders({ ...settings, version: INSTALLER_VERSION, routes: keep(settings.routes) }, remaining),
    manifest: manifestWithProviders({
      ...manifest, version: INSTALLER_VERSION,
      routes: keep(Array.isArray(manifest.routes) ? manifest.routes : settings.routes),
    }, remaining),
    catalog: { ...catalog, models: catalog.models.filter((model) => !removed.has(model.slug)) },
  };
}

function requireInstallation() {
  const manifest = readManifest();
  if (!manifest) fail("當前 CODEX_HOME 尚未安裝 模型路由器，請先選擇「安裝或重新配置」。");
  if (manifest.version) assertInstallerNotOlder(manifest.version);
  if (!existsSync(settingsPath) || !existsSync(catalogPath)) {
    fail("找不到 settings.json 或 models.json，安裝可能已損壞，請改用「安裝或重新配置」。");
  }
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  if (!Array.isArray(settings.routes) || !Array.isArray(catalog.models)) {
    fail("安裝設定或模型目錄不完整，請改用「安裝或重新配置」。");
  }
  const providers = installedProviders(settings, manifest);
  return { manifest, settings, catalog, providers };
}

// 寫入新的設定並原地重啟路由器；任何一步失敗都還原備份，並確認路由器回來了。
// apply／restore 用來一併處理 config.toml 之類的附帶修改。
async function commitRouterChange(label, { settings, manifest, catalog, absent = [], configFile = null,
  apply = null, restore = null, autoApiKeyMode = false }) {
  const enableApiKey = autoApiKeyMode && codexIntegrationEnabled() && verifyLogin() === "none";
  const previousRoutes = readSettingsIfExists().routes || [];
  const port = Number(settings.port ?? manifest.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) fail("現有安裝沒有可用的連接埠設定。");
  const backupDir = join(backupsRoot, `${label}-${timestamp()}`);
  ensureDirectory(backupDir);
  const files = [
    [routerPath, "router.mjs"], [bridgePath, "claude-bridge.mjs"],
    [settingsPath, "settings.json"], [catalogPath, "models.json"], [manifestPath, "install.json"],
  ];
  for (const [source, name] of files) {
    if (!copyIfExists(source, join(backupDir, name))) fail(`無法備份 ${name}，已取消。`);
  }
  backupChatBridge(backupDir);
  if (configFile && !copyIfExists(configFile, join(backupDir, "config.toml"))) {
    fail("無法備份 config.toml，已取消。");
  }
  let applied = false;
  let apiKeyMode = false;
  try {
    writeFileSync(routerPath, extractRouterSource(), { mode: 0o600 });
    chmodSync(routerPath, 0o600);
    writeBridgeSources();
    writeJsonAtomic(catalogPath, catalog);
    writeJsonAtomic(settingsPath, settings);
    writeJsonAtomic(manifestPath, { ...manifest, updatedAt: new Date().toISOString() });
    // 服務定義沒變，原地重啟就好；重新註冊需要提權，沒必要冒那個險。
    restartServiceInPlace();
    await waitForHealth(port);
    if (apply) {
      applied = true;
      await apply();
    }
    if (enableApiKey) {
      apiKeyMode = (await enableQuotaMode({ allowLoggedOut: true })).changed;
    }
    await waitForPickerModels(settings.routes, absent, previousRoutes);
  } catch (error) {
    console.error("\n修改失敗，正在還原之前的配置...");
    const failures = [];
    if (apiKeyMode) {
      try { await disableQuotaMode({ quiet: true }); } catch (restoreError) { failures.push(restoreError.message); }
    }
    // 先撤回依賴新目錄的 Codex 設定，再還原舊目錄。獨立模式的目錄不是 Codex schema，
    // 先換回它會讓 app-server 連 config/read 都失敗，無法還原 API Key 模式。
    if (applied && restore) {
      try { await restore(); } catch (restoreError) { failures.push(restoreError.message); }
    }
    for (const [target, name] of files) {
      try {
        if (!copyIfExists(join(backupDir, name), target)) failures.push(`找不到 ${name} 備份`);
      } catch (restoreError) { failures.push(`${name}：${restoreError.message}`); }
    }
    try { restoreChatBridge(backupDir); }
    catch (restoreError) { failures.push(`chat-bridge.mjs：${restoreError.message}`); }
    invalidatePickerCacheAfterFailure();
    try {
      restartServiceInPlace();
      await waitForHealth(port);
      if (failures.length === 0) console.error("已還原到修改前的配置，路由器運作正常。");
    } catch (restartError) {
      failures.push(`路由器沒有起來（${restartError.message}），請手動啟動：${manualStartHint()}`);
    }
    if (failures.length) console.error(`\n還原未完成：${failures.join("；")}。備份：${backupDir}`);
    throw error;
  }
  return backupDir;
}

// 只改模型目錄與路由描述（排序、顯示名稱、上下文上限）時用：路由器轉發用不到這些欄位，
// 每次回應 /models 又會重讀 models.json，所以不重啟路由器，進行中的對話也不會斷線。
// 寫完以 Codex 的 model/list 確認目錄仍可讀、模型都在；失敗就還原三個檔案。
async function commitCatalogChange(label, { settings, manifest, catalog }) {
  const backupDir = join(backupsRoot, `${label}-${timestamp()}`);
  ensureDirectory(backupDir);
  const files = [[settingsPath, "settings.json"], [catalogPath, "models.json"], [manifestPath, "install.json"]];
  for (const [source, name] of files) {
    if (!copyIfExists(source, join(backupDir, name))) fail(`無法備份 ${name}，已取消。`);
  }
  try {
    writeJsonAtomic(catalogPath, catalog);
    writeJsonAtomic(settingsPath, settings);
    writeJsonAtomic(manifestPath, { ...manifest, updatedAt: new Date().toISOString() });
    await waitForPickerModels(settings.routes);
  } catch (error) {
    console.error("\n修改失敗，正在還原之前的配置...");
    const failures = [];
    for (const [target, name] of files) {
      try {
        if (!copyIfExists(join(backupDir, name), target)) failures.push(`找不到 ${name} 備份`);
      } catch (restoreError) { failures.push(`${name}：${restoreError.message}`); }
    }
    console.error(failures.length ? `還原未完成：${failures.join("；")}。備份：${backupDir}` : "已還原到修改前的配置。");
    invalidatePickerCacheAfterFailure();
    throw error;
  }
  return backupDir;
}

export function claudeCliModelChoices(routes = [], discovered = []) {
  const choices = [];
  for (const model of discovered) {
    const id = model?.resolvedModel || model?.value;
    if (typeof id !== "string" || !/^(?:opus|sonnet|haiku|fable|claude-[a-zA-Z0-9._-]+)$/.test(id)) continue;
    if (choices.some((choice) => choice.id === id)) continue;
    choices.push({ id, label: terminalSafeText(model.description || model.displayName || id, 220), source: "cli" });
  }
  if (!choices.length) choices.push(...[
    { id: "claude-opus-5-5", label: "Opus 5.5" },
    { id: "claude-opus-5", label: "Opus 5" },
    { id: "sonnet", label: "Sonnet（CLI 別名，測試後確認完整版本）" },
    { id: "haiku", label: "Haiku（CLI 別名，測試後確認完整版本）" },
    { id: "fable", label: "Fable（CLI 別名，測試後確認完整版本）" },
  ].map((choice) => ({ ...choice, source: "fallback" })));
  for (const route of routes) {
    if (route.transport !== "claude-cli" || !/^claude-[a-zA-Z0-9._-]+$/.test(route.upstreamModel || "")) continue;
    if (!choices.some((choice) => choice.id === route.upstreamModel)) choices.push({ id: route.upstreamModel, label: route.upstreamModel, source: "configured" });
  }
  return choices.map((choice) => ({ ...choice, configured: routes.some((route) =>
    route.transport === "claude-cli" && route.upstreamModel === choice.id) }));
}

export function parseClaudeCliSelection(value, choices) {
  if (String(value).trim().toLowerCase() === "cancel") return null;
  const models = parseModelSelection(value, choices.map((choice) => choice.id));
  if (models.some((model) => !/^(?:opus|sonnet|haiku|fable|claude-[a-zA-Z0-9._-]+)$/.test(model))) {
    fail("請選擇模型編號，或輸入 opus、sonnet、haiku、fable／完整 claude-* 模型名稱。");
  }
  return models;
}

// maxOutputTokens：網頁新增時填的輸出上限，同時寫成模型上限與預設輸出（Claude CLI 會把
// 超過模型上限的值自動壓到上限）。終端重加保留既有設定；新 Opus 5.5 預設 128,000。
export function planClaudeCliModels(state, binary, models, contextWindow = 200000, resolvedModels = {},
  { maxOutputTokens = null } = {}) {
  if (!models.length || models.some((model) => !/^(?:opus|sonnet|haiku|fable|claude-[a-zA-Z0-9._-]+)$/.test(model))) {
    fail("請填寫 opus、sonnet、haiku、fable 或完整 claude-* 模型名稱。");
  }
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 16000 || contextWindow > 1000000) {
    fail("上下文上限必須介於 16000 與 1000000。");
  }
  const output = maxOutputTokens === null || maxOutputTokens === undefined ? null
    : parseTokenSetting(maxOutputTokens, { label: "最大輸出", min: MIN_OUTPUT_TOKENS, max: MAX_OUTPUT_TOKENS });
  if (output && output > contextWindow) fail("最大輸出不能超過上下文上限。");
  if (state.providers.some((provider) => provider.id === "claude-cli")) fail("既有供應商名稱與 Claude CLI 保留名稱衝突，請先更名。");
  const prefix = validModelPrefix(state.settings.claudeCli?.modelPrefix);
  const unique = new Map(models.map((model) => [resolvedModels[model] || model, model]));
  const newRoutes = applyModelPrefix([...unique].map(([resolved, requested]) => {
    const previous = state.settings.routes.find((route) => route.transport === "claude-cli"
      && (route.upstreamModel === resolved || route.upstreamModel === requested));
    const opusDefault = resolved === "claude-opus-5-5" ? Math.min(128000, contextWindow) : null;
    const outputLimit = output ?? previous?.maxOutputTokens ?? opusDefault ?? 32000;
    const defaultOutput = output ?? previous?.defaultMaxOutputTokens ?? (!previous ? opusDefault : null);
    if (previous && outputLimit > contextWindow) fail("既有最大輸出超過新的上下文上限，請一併調整輸出設定。");
    // 重新設定時保留使用者手動取的名稱；自動名稱一律依目前的前綴重算。
    const manualName = previous?.displayName && !isAutoDisplayName(previous.displayName, previous, prefix) ? previous.displayName : null;
    return withModeEfforts(normalizeFixedReasoningRoute({
      pickerSlug: previous?.pickerSlug || pickerSlug(resolved, "claude-cli"), upstreamModel: resolved,
      modeEfforts: previous?.modeEfforts,
      requestedModel: requested,
      displayName: manualName || `claude-cli/${resolved}`, providerId: "claude-cli", providerHost: "Claude Code（訂閱帳號）",
      transport: "claude-cli", translate: "anthropic", efforts: [...EFFORTS],
      contextWindow, maxOutputTokens: outputLimit,
      ...(defaultOutput ? { defaultMaxOutputTokens: defaultOutput } : {}),
    }));
  }), prefix, state.settings.routes);
  const replaced = new Set(newRoutes.map((route) => route.pickerSlug));
  const routes = [...state.settings.routes.filter((route) => !replaced.has(route.pickerSlug)), ...newRoutes];
  const official = state.catalog.models.filter((model) => !String(model.slug).startsWith("custom/"));
  if (!official.length) fail("找不到官方模型模板，請先更新路由工具。");
  const retained = state.catalog.models.filter((model) => !replaced.has(model.slug));
  const maxPriority = Math.max(0, ...retained.map((model) => Number(model.priority) || 0));
  const entries = newRoutes.map((route, index) => ({ ...customCatalogEntry(official, route, index),
    priority: maxPriority + index + 1, description: "Claude CLI 訂閱路由；上下文為手動設定，非探測值。" }));
  const claudeCli = { ...state.settings.claudeCli, binary,
    timeoutMs: state.settings.claudeCli?.timeoutMs || 180000,
    totalTimeoutMs: state.settings.claudeCli?.totalTimeoutMs || 900000 };
  return { settings: { ...state.settings, version: INSTALLER_VERSION, codexBin, routes, claudeCli },
    manifest: { ...state.manifest, version: INSTALLER_VERSION, codexBin, routes, claudeCli },
    catalog: { ...state.catalog, models: [...retained, ...entries] } };
}

export async function ensureClaudeCliReady({ inspect, consent, install, update, readOnly = false,
  minimumVersion = CLAUDE_CLI_MIN_VERSION }) {
  let current = await inspect();
  if (readOnly) return current;
  if (!current) {
    if (!await consent("未安裝 Claude CLI，是否透過 Anthropic 官方安裝程式安裝？")) return null;
    await install();
    current = await inspect();
    if (!current) fail("安裝後仍找不到 Claude CLI，請檢查官方安裝程式輸出，或以 CODEX_MODEL_ROUTER_CLAUDE_BIN 指定執行檔。");
  }
  if (!current.version || compareVersions(current.version, minimumVersion) < 0) {
    if (!await consent(`Claude CLI ${current.version || "版本未知"} 低於最低要求 ${minimumVersion}，是否備份並更新？`)) return null;
    await update(current.binary);
    current = await inspect();
    if (!current?.version || compareVersions(current.version, minimumVersion) < 0) {
      fail(`更新後仍未達 ${minimumVersion}；請確認指定的 CLI 路徑與安裝來源。Homebrew／WinGet 安裝請透過原套件管理器更新。`);
    }
  }
  return current;
}

export async function ensureClaudeCliLogin(binary, { auth, login, notify, force = false }) {
  let status = await auth(binary);
  if (force || !status.loggedIn || status.authMethod !== "claude.ai") {
    notify("接下來使用 Claude 官方登入流程，請在瀏覽器中完成授權。路由器不保存登入 token。");
    await login(binary);
    status = await auth(binary);
  }
  if (!status.loggedIn || status.authMethod !== "claude.ai") fail("未登入 Claude 訂閱帳號；路由配置未修改。API Key 請使用原本的供應商流程。");
  return status;
}

// Never inherit the router installer's blanket YES flag for installing software.
async function confirmClaudeCliChange(question) {
  if (!input.isTTY) {
    console.log("安裝／更新 Claude CLI 需要在互動終端機明確確認；未執行任何安裝或更新。");
    return false;
  }
  const rl = createInterface({ input, output });
  try { return /^(y|yes)$/i.test((await rl.question(`${question} [y/N]: `)).trim()); }
  finally { rl.close(); }
}

export function claudeCliInstallCommand(platform, directory) {
  const windows = platform === "win32";
  const file = join(directory, windows ? "install.ps1" : "install.sh");
  return { url: windows ? "https://claude.ai/install.ps1" : "https://claude.ai/install.sh", file,
    binary: windows ? "powershell.exe" : "bash",
    args: windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file, "latest"] : [file, "latest"] };
}

async function installOfficialCli(makeCommand, environment, label) {
  const directory = mkdtempSync(join(tmpdir(), "codex-cli-install-"));
  try {
    const command = makeCommand(process.platform, directory);
    console.log(`從 ${command.url} 下載官方安裝程式。`);
    const response = await fetch(command.url, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) fail(`無法下載官方安裝程式（HTTP ${response.status}），路由配置未修改。`);
    const script = await response.text();
    if (!script.trim() || script.length > 2 * 1024 * 1024 || /^\s*<(?:!doctype|html)/i.test(script)) fail("官方安裝程式內容異常，已取消執行。");
    writeFileSync(command.file, script, { mode: 0o600 });
    await runCliSetup(command.binary, command.args, directory, environment, label);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

async function runCliSetup(command, args, directory, environment, label) {
  // 網頁管理介面沒有終端機可以直接顯示，改以管線收集輸出，顯示在操作記錄裡。
  const capture = managerMode;
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: directory, env: environment,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", windowsHide: capture });
    if (capture) {
      child.stdout.on("data", (chunk) => process.stdout.write(chunk));
      child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 300000);
    child.once("error", () => { clearTimeout(timer); reject(new Error(`無法啟動 ${label} 安裝／更新程式，路由配置未修改。`)); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) resolve();
      else reject(new Error(timedOut ? `${label} 安裝／更新逾時，路由配置未修改。` : `${label} 安裝／更新未完成，請查看上方輸出；路由配置未修改。`));
    });
  });
}

function claudeCliBinaryCandidates(settings) {
  return [env.CODEX_MODEL_ROUTER_CLAUDE_BIN, settings?.claudeCli?.binary,
    join(homeDir, ".local", "bin", isWindows ? "claude.exe" : "claude"),
    isWindows && join(localAppData(), "Microsoft", "WinGet", "Links", "claude.exe"), commandPath(isWindows ? "claude.exe" : "claude")];
}

const claudeCliVersionOf = (output) => /\b(\d+\.\d+\.\d+)\b/.exec(output || "")?.[1] || null;

function inspectClaudeCli(settings = readSettingsIfExists()) {
  const binary = findExecutable(claudeCliBinaryCandidates(settings));
  if (!binary) return null;
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 15000, maxBuffer: 65536, windowsHide: true });
  return { binary, version: result.status === 0 ? claudeCliVersionOf(result.stdout) : null };
}

// 非同步版本：網頁查詢狀態時不阻塞管理頁回應其他請求。
async function inspectClaudeCliAsync(settings = readSettingsIfExists()) {
  const binary = findExecutable(claudeCliBinaryCandidates(settings));
  if (!binary) return null;
  const result = await commandOutput(binary, ["--version"], { timeoutMs: 15000 });
  return { binary, version: result.status === 0 ? claudeCliVersionOf(result.stdout) : null };
}

let claudeCliTransport = null;
function loadClaudeCliTransport() {
  claudeCliTransport ??= import(`data:text/javascript;base64,${Buffer.from(loadClaudeCliSource()).toString("base64")}`);
  return claudeCliTransport;
}

// 只使用 Anthropic 官方安裝程式與 claude update；呼叫端必須先取得使用者明確同意。
function claudeCliSetupActions(transport) {
  return {
    install: async () => {
      await installOfficialCli(claudeCliInstallCommand, transport.claudeCliEnvironment(), "Claude");
    },
    update: async (binary) => {
      const backup = join(backupsRoot, `claude-cli-update-${timestamp()}`);
      ensureDirectory(backup);
      copyFileSync(binary, join(backup, isWindows ? "claude.exe" : "claude"));
      console.log(`Claude CLI 執行檔已備份：${backup}`);
      await runCliSetup(binary, ["update"], backup, transport.claudeCliEnvironment(), "Claude");
    },
  };
}

// 每個模型送一次短測試（使用訂閱用量）。只有回傳完整文字、正常結束、且帶有明確模型版本
// 的才算通過，並記下實際的模型 ID。遇到「需要較新的 CLI」時交給 onUpgradeRequired（終端會
// 詢問是否更新）；沒有提供時記為未通過，不會自動安裝任何東西。
export async function testClaudeCliModels(transport, { binary, version, models, onUpgradeRequired = null }) {
  const passed = [];
  const resolvedModels = {};
  const failures = {};
  const probe = async (model) => {
    const response = await transport.fetchClaudeCli({ model, max_tokens: 1024, system: "Reply briefly.",
      messages: [{ role: "user", content: "Reply with OK only." }] },
      { binary, effort: "medium", timeoutMs: 45000, totalTimeoutMs: 45000 });
    if (!response.ok) return { events: [], failure: (await response.json()).error || { message: "Claude CLI 無法使用。" } };
    const text = await response.text();
    const events = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
    return { events, failure: events.find((event) => event.type === "error")?.error };
  };
  for (const model of models) {
    console.log(`正在測試 Claude CLI：${model}...`);
    let { events, failure } = await probe(model);
    if (failure?.type === "claude_cli_upgrade_required" && /^\d+\.\d+\.\d+$/.test(failure.requiredVersion || "")
      && compareVersions(version, failure.requiredVersion) < 0) {
      console.log(`  ${failure.message}`);
      if (!onUpgradeRequired) {
        failures[model] = failure.message;
        continue;
      }
      const updated = await onUpgradeRequired(failure.requiredVersion);
      if (!updated) return { cancelled: true, passed, resolvedModels, failures, binary, version };
      ({ binary, version } = updated);
      console.log(`CLI 已更新至 ${version}，重新測試 ${model} 一次。`);
      ({ events, failure } = await probe(model));
    }
    const stop = events.find((event) => event.type === "message_delta")?.delta?.stop_reason;
    const hasText = events.some((event) => event.delta?.text?.trim() || event.content_block?.text?.trim());
    const resolved = events.find((event) => event.type === "message_start")?.message?.model;
    if (!failure && hasText && stop === "end_turn" && events.some((event) => event.type === "message_stop")) {
      if (typeof resolved !== "string" || !/^claude-[a-zA-Z0-9._-]+$/.test(resolved) || !/\d/.test(resolved)) {
        console.log("  未添加：回應沒有明確的模型版本編號，無法可靠標示實際模型。");
        failures[model] = "回應沒有明確的模型版本編號。";
        continue;
      }
      console.log(`  實際模型：${model} → ${resolved}`);
      resolvedModels[model] = resolved;
      passed.push(model);
    } else {
      const message = failure?.message || "沒有收到完整的文字回應。";
      console.log(`  未通過：${message}`);
      failures[model] = message;
    }
  }
  return { cancelled: false, passed, resolvedModels, failures, binary, version };
}

async function configureClaudeCli(subcommand = null) {
  if (subcommand && !["status", "login"].includes(subcommand)) fail("用法：claude-cli [status|login]");
  const state = requireInstallation();
  const transport = await loadClaudeCliTransport();
  const actions = claudeCliSetupActions(transport);
  const setup = { inspect: () => inspectClaudeCli(state.settings), consent: confirmClaudeCliChange,
    readOnly: subcommand === "status", install: actions.install, update: actions.update };
  const ready = await ensureClaudeCliReady(setup);
  if (!ready) { console.log(subcommand === "status" ? "Claude CLI：未安裝。" : "已取消，路由配置未修改。"); return; }
  let { binary, version } = ready;
  console.log(`\nClaude CLI：${binary}（${version || "未知"}）`);
  if (subcommand === "status") {
    if (!version || compareVersions(version, CLAUDE_CLI_MIN_VERSION) < 0) console.log(`版本過舊，需要 ${CLAUDE_CLI_MIN_VERSION} 或更新版本；執行 claude-cli 可開啟更新引導。`);
    const auth = await transport.claudeCliAuth(binary);
    console.log(`訂閱登入：${auth.loggedIn && auth.authMethod === "claude.ai" ? "已登入" : "尚未登入訂閱帳號"}`);
    return;
  }
  await ensureClaudeCliLogin(binary, { auth: transport.claudeCliAuth,
    login: (path) => transport.claudeCliAuth(path, { login: true }), notify: console.log, force: subcommand === "login" });
  console.log("訂閱登入：已登入。");
  if (subcommand === "login") return;
  verifyLogin();
  printHeading("連接 Claude 訂閱帳號");
  console.log("正在讀取 Claude CLI 模型清單（不發送推理請求）...");
  let discovered = [];
  try { discovered = await transport.discoverClaudeCliModels(binary); }
  catch (error) { console.log(`模型清單讀取失敗：${error.message}`); }
  const choices = claudeCliModelChoices(state.settings.routes, discovered);
  console.log(choices.some((choice) => choice.source === "cli")
    ? "來源：Claude CLI 當前模型清單；另保留已添加模型。清單不保證各模型皆有可用額度，亦不一定包含桌面版的全部模型。"
    : "來源：內建候選列表（CLI 未提供可辨識清單）；尚未驗證帳號權限。");
  choices.forEach((choice, index) => console.log(`  ${index + 1}. ${choice.label} — ${choice.id}${choice.configured ? "（已添加，可重新設定）" : ""}${choice.source === "configured" ? "（既有設定，CLI 本次未列出）" : ""}`));
  console.log("用量與額外計費依 Claude 帳號方案；未列出的模型可直接輸入完整 ID。測試後固定使用回應中的完整版本。");
  console.log("每個選定模型會發送一次短測試並使用訂閱用量；只有通過的模型會添加。輸入 cancel 取消。");
  const answer = await ask("請輸入模型編號（逗號分隔、範圍或 all；也可直接輸入完整模型 ID）", "1");
  const models = parseClaudeCliSelection(answer, choices);
  if (!models) { console.log("未修改路由配置。"); return; }
  const contextWindow = Number(await ask("上下文上限（非自動探測；未知時先用保守值）", "200000"));
  planClaudeCliModels(state, binary, models, contextWindow); // validate before any inference
  const userConfig = await readRoutingUserConfig();
  if (Number(userConfig.config.model_context_window) > contextWindow) {
    console.log(`注意：全域 model_context_window=${userConfig.config.model_context_window} 可能覆蓋此模型的 ${contextWindow} 設定；本功能不修改全域值，請先用短對話測試。`);
  }
  const tested = await testClaudeCliModels(transport, { binary, version, models,
    onUpgradeRequired: (requiredVersion) => ensureClaudeCliReady({ ...setup, minimumVersion: requiredVersion }) });
  if (tested.cancelled) { console.log("已取消，路由配置未修改。"); return; }
  binary = tested.binary;
  const { passed, resolvedModels } = tested;
  if (!passed.length) { console.log("沒找到可用模型，路由配置未修改。"); return; }
  // Re-read after login/probing; never overwrite intervening catalog refreshes.
  const plan = planClaudeCliModels(requireInstallation(), binary, passed, contextWindow, resolvedModels);
  const backup = await commitRouterChange("claude-cli", { ...plan, autoApiKeyMode: true });
  console.log(`已添加：${claudeCliDisplayNames(plan, passed.map((model) => resolvedModels[model])).join("、")}。請重開 Codex 後選擇模型。`);
  console.log(`可從「刪除自訂模型」移除；不會登出 Claude。備份：${backup}`);
}

// 添加完成的提示用實際寫入的顯示名稱：設了前綴或手動改過名時，不是固定的 claude-cli/模型。
function claudeCliDisplayNames(plan, upstreamIds) {
  const routes = plan.settings.routes.filter((route) => route.transport === "claude-cli");
  return [...new Set(upstreamIds)].map((id) => routes.find((route) => route.upstreamModel === id)?.displayName || `claude-cli/${id}`);
}

async function manageProviders(subcommand = null) {
  const { settings, providers } = requireInstallation();
  let action = subcommand ? String(subcommand).toLowerCase() : null;
  if (!action) {
    printHeading("管理供應商");
    providers.forEach((provider, index) => {
      console.log(`  ${index + 1}. ${providerLine(provider, settings.routes)}${index === 0 ? "，主要供應商" : ""}`);
    });
    console.log("");
    console.log("  add     新增供應商，探測並添加它的模型");
    console.log("  edit    修改供應商的名稱與模型前綴（不重新探測）");
    console.log("  remove  移除供應商與它的模型");
    console.log("  key     更換某一家的 API Key");
    console.log("  backup  添加備用 API Key（一次最多 5 把，Key 被拒或額度用完時自動切換）");
    action = (await ask("請選擇操作（Enter 返回）")).trim().toLowerCase();
  }
  if (!action || action === "cancel") {
    console.log("未進行任何修改。");
    return;
  }
  if (["add", "a", "new"].includes(action)) await addProvider();
  else if (["edit", "e", "rename", "prefix"].includes(action)) await editProvider();
  else if (["remove", "r", "rm", "delete"].includes(action)) await removeProvider();
  else if (["key", "k", "api-key"].includes(action)) await replaceProviderKey();
  else if (["backup", "b", "backup-key", "backup-keys"].includes(action)) await manageBackupKeys();
  else fail(`無法識別的操作：${action}`);
}

// 列出名稱、前綴與會改名的模型；終端與網頁共用。
function printProviderEdit(plan) {
  const label = (value) => value || plan.providerId;
  const prefix = (value) => (value ? `${value}/` : "預設規則");
  if (plan.name !== plan.previousName) console.log(`名稱：${label(plan.previousName)} → ${label(plan.name)}`);
  if (plan.modelPrefix !== plan.previousModelPrefix) {
    console.log(`模型前綴：${prefix(plan.previousModelPrefix)} → ${prefix(plan.modelPrefix)}`);
  }
  if (plan.baseUrlChanged) {
    console.log(`Base URL：${plan.previousBaseUrl} → ${plan.baseUrl}`);
    if (plan.apiRoot !== plan.previousApiRoot) console.log(`API 根地址：${plan.previousApiRoot} → ${plan.apiRoot}`);
  }
  if (plan.renames.length) {
    console.log(`選擇器裡會改名的模型（${plan.renames.length} 個）：`);
    for (const item of plan.renames) console.log(`  - ${item.from} → ${item.to}`);
  }
  if (plan.kept.length && plan.modelPrefix !== plan.previousModelPrefix) {
    console.log("以下模型手動改過顯示名稱，保留不變：");
    for (const item of plan.kept) console.log(`  - ${item.displayName}（${item.upstreamModel}）`);
  }
  if (plan.conflicts.length) {
    console.log(`⚠️  改名後與其他模型同名：${plan.conflicts.map((item) => item.displayName).join("、")}`);
  }
}

// 修改名稱與模型前綴：只改顯示用的欄位與模型目錄，不重新探測、不重啟路由器。
async function editProvider() {
  const { settings, providers } = requireInstallation();
  printHeading("修改供應商名稱與模型前綴");
  const cliCount = settings.routes.filter((route) => route.transport === "claude-cli").length;
  const options = [
    ...providers.map((provider) => ({ id: provider.id, provider, label: providerLine(provider, settings.routes) })),
    ...(cliCount ? [{ id: CLAUDE_CLI_PROVIDER_ID, provider: null, label: `Claude 訂閱（Claude CLI）— ${cliCount} 個模型` }] : []),
  ];
  options.forEach((option, index) => console.log(`  ${index + 1}. ${option.label}`));
  const answer = (await ask("要修改哪一家（編號或名稱；Enter／cancel 返回）")).trim().toLowerCase();
  if (!answer || answer === "cancel") {
    console.log("未進行任何修改。");
    return;
  }
  const chosen = /^\d+$/.test(answer)
    ? options[Number(answer) - 1]
    : options.find((option) => option.id === answer || option.provider?.name?.toLowerCase() === answer);
  if (!chosen) fail(`找不到供應商：${answer}`);
  let name;
  if (chosen.provider) {
    const value = (await ask("名稱（只用於顯示；Enter 保留，輸入 - 改回顯示 ID）", providerName(chosen.provider))).trim();
    name = value === "-" ? "" : value;
  } else {
    console.log("Claude 訂閱的名稱目前不支援修改，只能調整模型前綴。");
  }
  const currentPrefix = modelPrefixFor(settings, chosen.id);
  console.log(currentPrefix
    ? `目前的模型前綴：${currentPrefix}/`
    : "目前沒有設定模型前綴：上游已有前綴的模型沿用原名，其他模型補上供應商 ID（主要供應商補 api/）。");
  console.log("設定前綴後，這家模型一律顯示成「前綴/模型名」，上游自帶的前綴會被取代；手動改過名稱的模型不受影響。");
  const prefixAnswer = (await ask("模型前綴（Enter 保留；輸入 auto 恢復預設規則）", currentPrefix || "auto")).trim();
  const modelPrefix = /^auto$/i.test(prefixAnswer) ? "" : prefixAnswer;
  const state = requireInstallation();
  const plan = planEditProvider(state.manifest, state.settings, state.catalog, chosen.id, { name, modelPrefix });
  if (!plan.changed) {
    console.log("沒有任何變更。");
    return;
  }
  console.log("");
  printProviderEdit(plan);
  if (!(await confirm("確認修改？", true))) {
    console.log("未進行任何修改。");
    return;
  }
  const backupDir = await commitCatalogChange("edit-provider", plan);
  console.log(`已修改，不需要重新啟動路由器。備份：${backupDir}`);
  if (plan.restartDesktop) console.log(`請完全退出並重新打開 ${desktopAppName}，選擇器才會顯示新的名稱。`);
}

async function askProviderId(baseUrl, takenIds) {
  const suggested = suggestProviderId(baseUrl, takenIds);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await ask("供應商 ID（用於管理與設定檔，並替無前綴的模型補上前綴；之後可另取顯示名稱；Enter 使用預設）", suggested)).trim().toLowerCase();
    const problem = providerIdError(answer, takenIds);
    if (!problem) return answer;
    console.log(problem);
  }
  fail("供應商 ID 無效，未進行任何修改。");
}

async function addProvider() {
  const { manifest, settings, catalog, providers } = requireInstallation();
  verifyLogin();
  printHeading("新增供應商");
  console.log("每家供應商各自保存 API Key；已有前綴的模型保留原名，無前綴的模型才加供應商名稱。");
  const baseUrl = normalizeUrl(await askProviderBaseUrl());
  const clash = providers.find((provider) => provider.baseUrl === baseUrl);
  if (clash) fail(`這個 Base URL 已經是供應商「${providerName(clash)}」；要添加它的模型請用「添加自訂模型」。`);
  const keychainService = keychainServiceFor(baseUrl);
  const keyExisted = keychainHas(keychainService);
  if (!keyExisted) await storeApiKey(keychainService, baseUrl);
  else if (await confirm(`${secretStoreLabel}中已存在這個 Base URL 的 API Key，是否替換？`, false)) {
    await storeApiKey(keychainService, baseUrl);
  }
  // 之後任何一步失敗都刪掉這次新存的 Key，不留下沒有供應商在用的憑證。
  try {
    const apiKey = readApiKey(keychainService);
    console.log("正在發現可用模型...");
    const discovery = await discoverApiRoot(baseUrl, apiKey);
    console.log(`API 根地址：${discovery.apiRoot}`);
    const selectedModels = await selectModels(discovery.models);
    const takenIds = providers.map((provider) => provider.id);
    const prefixed = selectedModels.length > 0 && selectedModels.every((model) => model.includes("/"));
    const id = prefixed ? suggestProviderId(baseUrl, takenIds) : await askProviderId(baseUrl, takenIds);
    if (prefixed) console.log(`所選模型已有前綴，保留模型原名；供應商 ID 自動設為「${id}」。`);
    console.log(`\n每個選中的模型最多會執行五次小型 Responses API 探測；Chat 另有五檔與無效值對照等探測，可能計費；同時最多探測 ${probeConcurrency()} 個模型。`);
    if (!(await confirm("是否繼續進行能力探測？", true))) fail("已在修改配置前取消。");
    const outcomes = await probeModelsInParallel(selectedModels,
      (model, log) => buildRouteForModel(discovery, apiKey, model, log, id));
    const newRoutes = outcomes.map((outcome) => outcome.route).filter(Boolean);
    if (newRoutes.length === 0) fail("選中的模型均未通過探測，配置未改動。");
    const provider = {
      id,
      baseUrl,
      apiRoot: discovery.apiRoot,
      keychainService,
      keychainAccount: "codex",
      credentialPath: isWindows ? credentialFileFor(keychainService) : null,
    };
    const plan = planAddProvider(manifest, settings, catalog, loadCatalogTemplates(), provider, newRoutes, discovery.models);
    const backupDir = await commitRouterChange("add-provider", { ...plan, autoApiKeyMode: true });

    printHeading("新增完成");
    console.log(`供應商：${id}（${discovery.apiRoot}）`);
    console.log("已添加模型：");
    for (const route of newRoutes) {
      const effortText = route.efforts.length ? route.efforts.join(", ") : "使用供應商預設值";
      console.log(`  - ${route.displayName}`);
      console.log(`    選擇器 ID：${route.pickerSlug}`);
      console.log(`    推理強度：${effortText}`);
    }
    console.log(`現共 ${plan.providers.length} 家供應商、${plan.settings.routes.length} 個自訂模型。`);
    console.log(`備份：${backupDir}`);
    await askBackupKeys(provider);
    console.log(`\n請完全退出並重新打開 ${desktopAppName}。`);
  } catch (error) {
    if (!keyExisted) {
      try { deleteApiKey(keychainService); } catch { /* 刪不掉只會留下一筆沒人用的憑證。 */ }
    }
    throw error;
  }
}

async function removeProvider() {
  const { manifest, settings, catalog, providers } = requireInstallation();
  printHeading("移除供應商");
  if (providers.length <= 1) {
    console.log("目前只有一家供應商，無法移除；要整個移除路由器請用「回退配置」。");
    return;
  }
  const chosen = await chooseProvider(providers, settings.routes, "要移除哪一家供應商", { allowCancel: true });
  if (!chosen) {
    console.log("未進行任何修改。");
    return;
  }
  const preview = planRemoveProvider(manifest, settings, catalog, chosen.id);
  const userConfig = await readRoutingUserConfig();
  const defaultModel = removedDefaultModel(userConfig.config, preview.removedRoutes.map((route) => route.pickerSlug));
  const imagegen = relayConfig();
  const imagegenAffected = Boolean(imagegen) && (imagegen.providerId ?? DEFAULT_PROVIDER_ID) === chosen.id;
  console.log(`\n即將移除供應商「${providerName(chosen)}」（${chosen.baseUrl}）與它的 ${preview.removedRoutes.length} 個模型：`);
  for (const route of preview.removedRoutes) console.log(`  - ${route.displayName || route.upstreamModel}`);
  if (providers[0].id === chosen.id) console.log(`移除後由「${providerName(preview.providers[0])}」擔任主要供應商。`);
  warnIfNoApiKeyModels(preview);
  if (defaultModel) console.log(quotaModeEnabled()
    ? "這些模型包含全域預設模型；確認後會清除該預設，請重新選擇可用模型。"
    : "這些模型包含全域預設模型；確認後會清除該預設，讓 Codex 使用官方預設模型。");
  if (imagegenAffected) console.log("中轉 API 生圖使用這家供應商，會一併停用；之後可從選單重新設定。");
  console.log("使用上述模型的既有任務需切換到其他模型後才能繼續。");
  if (!(await confirm(`確認移除供應商「${providerName(chosen)}」？`, false))) {
    console.log("未進行任何修改。");
    return;
  }
  const { plan, backupDir } = await executeRemoveProvider(chosen.id, { expectedDefault: defaultModel });

  printHeading("移除完成");
  console.log(`已移除供應商「${providerName(chosen)}」與 ${plan.removedRoutes.length} 個模型，剩餘 ${plan.providers.length} 家供應商。`);
  if (defaultModel) console.log("已清除指向已刪模型的全域預設模型設定。");
  console.log(`備份：${backupDir}`);
  if (await confirm(`是否從${secretStoreLabel}中刪除「${providerName(chosen)}」的 API Key？`, true)) {
    deleteApiKey(chosen.keychainService, chosen.keychainAccount || "codex");
    purgeBackupKeys([chosen.id]);
  } else {
    purgeBackupKeys([chosen.id], { deleteSecrets: false });
  }
  console.log(`\n請完全退出並重新打開 ${desktopAppName}。`);
}

// 移除供應商的寫入段，終端與網頁共用：以最新檔案重新規劃，必要時清除全域預設模型，
// 這家供應商負責中轉生圖時一併停用該技能。是否刪除 API Key 由呼叫端決定。
async function executeRemoveProvider(providerId, { expectedDefault } = {}) {
  const { manifest, settings, catalog } = requireInstallation();
  const plan = planRemoveProvider(manifest, settings, catalog, providerId);
  const removedSlugs = plan.removedRoutes.map((route) => route.pickerSlug);
  const userConfig = await readRoutingUserConfig();
  const defaultModel = removedDefaultModel(userConfig.config, removedSlugs);
  if (expectedDefault !== undefined && defaultModel !== expectedDefault) {
    fail("全域預設模型在確認期間變更，請重新執行。");
  }
  const imagegen = relayConfig();
  const imagegenAffected = Boolean(imagegen) && (imagegen.providerId ?? DEFAULT_PROVIDER_ID) === providerId;
  const backupDir = await commitRouterChange("remove-provider", {
    ...plan,
    absent: removedSlugs,
    configFile: defaultModel ? userConfig.filePath : null,
    apply: defaultModel ? clearDefaultModel : null,
    restore: defaultModel ? () => writeConfigEdits([{ keyPath: "model", value: defaultModel }]) : null,
  });
  if (imagegenAffected) {
    try {
      const archive = join(backupsRoot, `imagegen-disabled-${timestamp()}`);
      if (archiveRelayImageSkill(archive)) console.log(`中轉 API 生圖已停用，技能已封存至：${archive}`);
    } catch (error) {
      console.error(`中轉 API 生圖未能停用：${error.message}。請從選單重新設定或停用。`);
    }
  }
  return { plan, defaultModel, imagegenAffected, backupDir };
}

async function replaceProviderKey() {
  const { settings, providers } = requireInstallation();
  if (!providers.length) fail("尚未連接 API 供應商，沒有可更換的 API Key。");
  printHeading("更換 API Key");
  const provider = providers.length === 1
    ? providers[0]
    : await chooseProvider(providers, settings.routes, "要更換哪一家的 API Key", { allowCancel: true });
  if (!provider) {
    console.log("未進行任何修改。");
    return;
  }
  console.log(`供應商：${providerName(provider)}（${provider.baseUrl}）`);
  await storeApiKey(provider.keychainService, provider.baseUrl);
  // 舊 Key 已被覆寫，驗證不通過也無從還原，只提醒使用者。
  const checked = await fetchKeyModels(provider.apiRoot, readApiKey(provider.keychainService));
  rememberPrimaryModels(provider.id, checked.models);
  console.log(checked.status != null && checked.status >= 200 && checked.status < 300
    ? "已更換，新 Key 可以正常查詢模型清單。"
    : checked.status != null
      ? `已更換，但用新 Key 查詢模型清單得到 HTTP ${checked.status}，請確認 Key 是否正確。`
      : `已更換，但無法用新 Key 查詢模型清單（${checked.problem}）。`);
  console.log(isWindows
    ? "路由器下一個請求就會改用新 Key，不必重啟。"
    : "路由器最晚 5 分鐘內改用新 Key；上游拒絕舊 Key 時會立即改用。");
}

// 更新程式碼並遷移預設顯示名稱，其餘一律沿用。把「能不能更新、更新後的
// 設定長什麼樣」抽成純函式，才驗得到既有路由與使用者旋鈕不會在更新中被洗掉——
// 這正是以前只能走 install 重裝、每次都要重問 Base URL、API Key 與模型的原因。
export function planUpdate(manifest, settings, installerVersion = INSTALLER_VERSION) {
  if (!manifest) return { ok: false, reason: "not-installed" };
  if (!settings || typeof settings !== "object") return { ok: false, reason: "missing-settings" };

  if (!Array.isArray(settings.routes)) return { ok: false, reason: "no-routes" };
  const updateRoute = (route) => withModeEfforts(normalizeFixedReasoningRoute(withDefaultModelPrefix(route)));
  const routes = settings.routes.map(updateRoute);
  const providers = installedProviders(settings, manifest);
  // 只連接 Claude 訂閱時沒有 API 供應商，路由仍完整。
  if (providers.length === 0 && !settings.claudeCli?.binary && !settings.antigravityCli?.binary &&
      !(Array.isArray(settings.providers) && Array.isArray(settings.routes) && settings.routes.length === 0)) {
    return { ok: false, reason: "no-providers" };
  }
  const providerIds = new Set(providers.map((provider) => provider.id));
  const routeSlugs = new Set(routes.map((route) => route.pickerSlug));
  if (routes.some((route) => route.transport === "claude-cli"
    ? route.translate !== "anthropic" || !settings.claudeCli?.binary
    : route.transport === "antigravity-cli" ? route.translate !== "chat" || !settings.antigravityCli?.binary
    : route.transport === "combo" ? !routeSlugs.has(route.combo?.planner?.slug) || !routeSlugs.has(route.combo?.executor?.slug)
    : !providerIds.has(routeProviderId(route)))) {
    return { ok: false, reason: "unknown-provider" };
  }

  const port = Number(settings.port ?? manifest.port);
  if (!Number.isFinite(port) || port <= 0) return { ok: false, reason: "bad-port" };

  const installed = terminalSafeText(manifest.version, 32) || null;
  const comparison = compareVersions(installerVersion, installed);
  if (comparison != null && comparison < 0) {
    return { ok: false, reason: "installer-older", installed };
  }

  return {
    ok: true,
    installed,
    target: installerVersion,
    // 版本相同仍然允許：用來修復被改壞或版本標記對不上的安裝。
    alreadyCurrent: comparison === 0,
    port,
    routes,
    providers,
    // 補上預設顯示名稱，並同步已知固定推理深度模型的能力。
    // 舊版放在頂層的單一供應商欄位搬進 providers（見 installedProviders）。
    settings: withProviders({ ...settings, routes, version: installerVersion }, providers),
    manifest: manifestWithProviders({
      ...manifest, version: installerVersion, edition: resolveEdition(manifest),
      ...(Array.isArray(manifest.routes) ? { routes: manifest.routes.map(updateRoute) } : {}),
    }, providers),
  };
}

const UPDATE_FAILURES = {
  "not-installed":
    "當前 CODEX_HOME 尚未安裝 模型路由器，請先選擇「安裝或重新配置」。",
  "missing-settings":
    "找不到 settings.json，安裝可能已損壞，請改用「安裝或重新配置」。",
  "no-routes":
    "現有安裝缺少模型路由清單，請改用「安裝或重新配置」。",
  "bad-port":
    "現有安裝沒有可用的連接埠設定，請改用「安裝或重新配置」。",
  "no-providers":
    "現有安裝缺少中轉供應商設定，請改用「安裝或重新配置」。",
  "unknown-provider":
    "有自訂模型指向不存在的供應商，請先刪除那些模型，或改用「安裝或重新配置」。",
};

export function isManagedCatalogPath(value, managedPath) {
  if (typeof value !== "string" || !value) return false;
  return resolve(value) === resolve(managedPath) ||
    (basename(managedPath) === "models.json" && resolve(value) === join(dirname(resolve(managedPath)), "models-api-key.json"));
}

async function update() {
  const manifest = readManifest();
  if (!manifest && readManagerRecord()) return updateManagerOnly();
  const settings = existsSync(settingsPath)
    ? JSON.parse(readFileSync(settingsPath, "utf8"))
    : null;
  const plan = planUpdate(plusRequested && manifest ? { ...manifest, edition: "plus" } : manifest, settings);
  if (!plan.ok) {
    if (plan.reason === "installer-older") {
      fail(
        `已安裝版本 ${plan.installed} 比當前安裝器 ${INSTALLER_VERSION} 更新。` +
          "為避免降級，請重新下載最新版安裝器。",
      );
    }
    fail(UPDATE_FAILURES[plan.reason] || "無法更新現有安裝。");
  }
  const currentCatalog = existsSync(catalogPath) ? JSON.parse(readFileSync(catalogPath, "utf8")) : null;
  const namedCatalog = prefixCatalogDisplayNames(currentCatalog, plan.routes);
  const updatedCatalog = refreshCustomCatalogCapabilities(namedCatalog, plan.routes);
  const catalogChanged = updatedCatalog !== currentCatalog;
  // 只遷移本工具管理的固定目錄，不移除使用者自行指定的其他目錄。
  const useCodex = codexIntegrationEnabled(manifest);
  if (useCodex) requireCodex();
  const userConfig = await readRoutingUserConfig();
  const previousCatalogPath = userConfig.config.model_catalog_json;
  // API Key 模式靠這個目錄讓第三方模型出現在選單，模式開著時不遷移。
  const migrateCatalog = !quotaModeEnabled() && isManagedCatalogPath(previousCatalogPath, catalogPath);
  // 舊版的已知資料夾偵測從未成功；只修正仍停在預設值的設定。
  const migratedOutputDir = isWindows
    ? migratedImageOutputDir(plan.settings.imageOutputDir, windowsDownloadsDir(), join(homeDir, "Downloads"))
    : null;
  if (migratedOutputDir) plan.settings = { ...plan.settings, imageOutputDir: migratedOutputDir };

  printHeading("更新路由器");
  console.log(`版本：${plan.installed || "未知"} → ${plan.target}`);
  if (plan.alreadyCurrent) {
    console.log("已是這個版本，將重新寫入一次程式碼與服務定義（可用於修復安裝）。");
  }
  printProviders(plan.providers, plan.routes);
  console.log(`端口：${plan.port}`);
  console.log(`保留 ${plan.routes.length} 個自訂模型：`);
  for (const route of plan.routes) {
    console.log(`  - ${route.displayName || route.upstreamModel}`);
  }
  if (migratedOutputDir) console.log(`閘道生成圖片的存放位置改為實際的「下載」資料夾：${migratedOutputDir}`);
  console.log(
    "\n只會換掉路由器與轉譯層程式碼然後重啟；服務定義只有真的變了才會重寫。" +
      "不重問 Base URL、API Key 與模型；舊版固定模型目錄將遷移為啟動時同步官方清單。",
  );

  const backupDir = join(backupsRoot, `update-${timestamp()}`);
  ensureDirectory(backupDir);
  copyIfExists(routerPath, join(backupDir, "router.mjs"));
  copyIfExists(bridgePath, join(backupDir, "claude-bridge.mjs"));
  backupChatBridge(backupDir);
  copyIfExists(settingsPath, join(backupDir, "settings.json"));
  copyIfExists(manifestPath, join(backupDir, "install.json"));
  if (migrateCatalog || (useCodex && quotaModeEnabled())) copyIfExists(userConfig.filePath, join(backupDir, "config.toml"));
  if (catalogChanged) copyIfExists(catalogPath, join(backupDir, "models.json"));
  for (const path of serviceArchivePaths()) {
    copyIfExists(path, join(backupDir, basename(path)));
  }

  let health;
  let serviceWarning = null;
  let catalogConfigAttempted = false;
  try {
    writeFileSync(routerPath, extractRouterSource(), { mode: 0o600 });
    chmodSync(routerPath, 0o600);
    writeBridgeSources();
    writeJsonAtomic(settingsPath, { ...plan.settings, codexBin: useCodex ? codexBin : null });
    if (catalogChanged) writeJsonAtomic(catalogPath, updatedCatalog);
    writeJsonAtomic(manifestPath, {
      ...plan.manifest,
      codexBin: useCodex ? codexBin : null,
      updatedAt: new Date().toISOString(),
    });
    if (serviceDefinitionUnchanged()) {
      // 常見情況：埠與路徑都沒變，重新註冊沒有意義，原地重啟即可（不需提權）。
      restartServiceInPlace();
    } else if (isWindows && windowsTaskRegistrationUnchanged()) {
      // 只有 router-launcher.js 變動（例如 Node 路徑更新），排程工作定義本身未變：
      // 直接更新本機目錄內的啟動腳本並原地重啟，不需要 schtasks /Create 提權。
      writeWindowsLauncher();
      restartServiceInPlace();
    } else {
      // 守護迴圈或啟動方式真的變了才重新註冊。這一步在 Windows 上可能因權限失敗，
      // 失敗就把舊定義放回去並原地重啟——升級不該因為註冊不了而讓服務停擺。
      try {
        if (isWindows && !testMode) assertScriptHostAvailable();
        writeServiceDefinition();
        stopService();
        startService({ action: "update" });
        removeLegacyLauncher();
      } catch (registrationError) {
        for (const path of serviceArchivePaths()) {
          copyIfExists(join(backupDir, basename(path)), path);
        }
        restartServiceInPlace();
        serviceWarning = serviceUpdateRegistrationWarning(registrationError);
      }
    }
    health = await waitForHealth(plan.port);
    if (useCodex && quotaModeEnabled()) {
      catalogConfigAttempted = true;
      await enableQuotaMode();
    }
    if (migrateCatalog) {
      catalogConfigAttempted = true;
      await writeConfigEdits([{ keyPath: "model_catalog_json", value: null }]);
      const verified = await readUserConfig();
      if (verified.config.model_catalog_json != null) fail("固定模型目錄設定未成功移除。");
    }
    if (!previousCatalogPath || migrateCatalog) {
      await waitForPickerModels(plan.routes, [], manifest.routes || []);
    }
  } catch (error) {
    console.error("\n更新失敗，正在還原更新前的檔案...");
    if (catalogConfigAttempted) {
      try { await writeConfigEdits([{ keyPath: "model_catalog_json", value: previousCatalogPath }]); }
      catch { console.error(`模型目錄設定還原失敗，原配置備份：${join(backupDir, "config.toml")}`); }
    }
    copyIfExists(join(backupDir, "router.mjs"), routerPath);
    copyIfExists(join(backupDir, "claude-bridge.mjs"), bridgePath);
    restoreChatBridge(backupDir);
    copyIfExists(join(backupDir, "settings.json"), settingsPath);
    copyIfExists(join(backupDir, "install.json"), manifestPath);
    if (catalogChanged) copyIfExists(join(backupDir, "models.json"), catalogPath);
    invalidatePickerCacheAfterFailure();
    for (const path of serviceArchivePaths()) {
      copyIfExists(join(backupDir, basename(path)), path);
    }
    // 還原之後一定要把服務拉回來，而且不能默默吞掉失敗：
    // 「更新失敗」還可以接受，「更新失敗而且路由器停著」會讓所有對話直接卡死。
    try {
      restartServiceInPlace();
      await waitForHealth(plan.port);
      console.error("已還原到更新前的版本，路由器運作正常。");
    } catch (restartError) {
      console.error(
        `\n嚴重：檔案已還原，但路由器沒有起來（${restartError.message}）。\n` +
          `請手動啟動：${manualStartHint()}\n` +
          `在它恢復之前，所有經過 127.0.0.1:${plan.port} 的請求都會失敗。`,
      );
    }
    throw error;
  }

  printHeading("更新完成");
  console.log(`版本：${health?.version || plan.target}`);
  console.log(`健康檢查：${health?.status || "未知"}`);
  console.log(`保留 ${plan.routes.length} 個自訂模型，上游 ID、模型能力與 API Key 未變動。`);
  if (namedCatalog !== currentCatalog) console.log("沒有上游前綴的預設模型名稱已補上 api/。");
  if (migrateCatalog) console.log("已移除舊版固定模型目錄；重新開啟 Codex 時會同步官方清單並合併自訂模型。");
  else if (previousCatalogPath) console.log("注意：保留了您自行設定的 model_catalog_json；該設定會停用啟動時同步模型清單。");
  console.log(`備份：${backupDir}`);
  if (serviceWarning) console.log(`\n注意：${serviceWarning}`);
  if (plan.manifest.edition === "plus") {
    try { migrateKeysmithGptOnly(); } catch (error) {
      console.error(`Keysmith GPT-only migration: ${error.message}`);
    }
  }
  try { refreshRelayImagegen(); } catch (error) {
    console.error(`路由器已更新，中轉生圖技能保持原狀：${error.message}`);
  }
  printManagerLauncher(await installManagerLauncher());
  await restartRunningManagerAfterUpdate();
  if (useCodex) console.log(`\n請完全退出並重新打開 ${desktopAppName}。`);
}

// 可強制顯示的隱藏官方模型：Codex 內建目錄標成 hide 的項目，並標出目前已強制顯示的。
export function hiddenModelChoices(bundledCatalog, forceListed = []) {
  const official = (bundledCatalog?.models || []).filter((model) => !String(model?.slug || "").startsWith("custom/"));
  const forced = new Set(normalizeForceListedModels(official, forceListed));
  return official.filter((model) => model?.visibility === "hide").map((model) => ({
    slug: model.slug,
    displayName: model.display_name || model.slug,
    description: typeof model.description === "string" ? model.description : "",
    forced: forced.has(model.slug),
  }));
}

function requireHiddenModelsInstallation() {
  const manifest = readManifest();
  if (manifest?.version) assertInstallerNotOlder(manifest.version);
  if (!manifest) {
    fail("當前 CODEX_HOME 尚未安裝 模型路由器，請先選擇「安裝或重新配置」。");
  }
  if (!existsSync(settingsPath)) {
    fail("找不到 settings.json，安裝可能已損壞，請改用「安裝或重新配置」。");
  }
  if (!existsSync(catalogPath)) {
    fail("找不到 models.json，安裝可能已損壞，請改用「安裝或重新配置」。");
  }
  if (!codexBin) fail(`未找到 Codex CLI，請先安裝 ${desktopAppName} 或 Codex CLI。`);

  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const currentCatalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  const port = Number(settings.port ?? manifest.port);
  if (!Number.isFinite(port) || port <= 0) fail("現有安裝沒有可用的連接埠設定。");
  return { settings, currentCatalog, port };
}

// 寫入強制顯示的清單並重啟路由器（路由器啟動時才讀這個設定），再以 Codex 實際讀到的
// 目錄驗證；任何一步失敗就還原檔案並確認路由器回來。終端選單與網頁共用。
async function executeHiddenModels(requested, { bundledCatalog = loadBundledCatalog() } = {}) {
  const { settings, currentCatalog, port } = requireHiddenModelsInstallation();
  const officialModels = bundledCatalog.models.filter(
    (model) => !String(model?.slug || "").startsWith("custom/"),
  );
  const previous = normalizeForceListedModels(
    officialModels,
    settings.forceListedModels,
  );
  const chosen = normalizeForceListedModels(officialModels, requested);
  const combinedCatalog = mergeCatalogForForcedModels(
    bundledCatalog,
    currentCatalog,
    chosen,
  );
  const customSlugs = (currentCatalog.models || [])
    .filter((model) => String(model?.slug || "").startsWith("custom/"))
    .map((model) => model.slug);
  const unchanged =
    JSON.stringify(previous) === JSON.stringify(chosen) &&
    JSON.stringify(currentCatalog) === JSON.stringify(combinedCatalog);

  if (unchanged) {
    return { changed: false, chosen, customCount: customSlugs.length };
  }

  const backupDir = join(backupsRoot, `hidden-models-${timestamp()}`);
  ensureDirectory(backupDir);
  copyIfExists(settingsPath, join(backupDir, "settings.json"));
  copyIfExists(catalogPath, join(backupDir, "models.json"));

  let health;
  try {
    writeJsonAtomic(catalogPath, combinedCatalog);
    writeJsonAtomic(settingsPath, { ...settings, forceListedModels: chosen });

    // 動態 /models 使用啟動時讀入的設定，驗證前先載入新選擇。
    restartServiceInPlace();
    health = await waitForHealth(port);

    invalidatePickerCache(codexHome, backupDir);

    const modelCheck = shell(codexBin, ["debug", "models"], {
      env: { ...env, CODEX_HOME: codexHome },
    });
    const effectiveCatalog = JSON.parse(modelCheck.stdout);
    const validation = validateManagedCatalog(
      effectiveCatalog,
      chosen,
      customSlugs,
      settings.hideOfficialModels === true || quotaModeEnabled(),
    );
    if (!validation.ok) {
      const details = [
        validation.missingForced.length
          ? `目錄遺失：${validation.missingForced.join(", ")}`
          : "",
        validation.hiddenForced.length
          ? `仍被隱藏：${validation.hiddenForced.join(", ")}`
          : "",
        validation.missingCustom.length
          ? `自訂模型遺失：${validation.missingCustom.join(", ")}`
          : "",
      ].filter(Boolean).join("；");
      fail(`Codex 模型目錄驗證失敗${details ? `：${details}` : ""}`);
    }

  } catch (error) {
    console.error("\n隱藏模型設定失敗，正在還原之前的目錄...");
    copyIfExists(join(backupDir, "settings.json"), settingsPath);
    copyIfExists(join(backupDir, "models.json"), catalogPath);
    invalidatePickerCacheAfterFailure();
    try {
      restartServiceInPlace();
      await waitForHealth(port);
      console.error("已還原原本的隱藏模型設定，路由器運作正常。");
    } catch (restartError) {
      console.error(
        `\n嚴重：檔案已還原，但路由器沒有起來（${restartError.message}）。\n` +
          `請手動啟動：${manualStartHint()}\n` +
          `在它恢復之前，所有經過 127.0.0.1:${port} 的請求都會失敗。`,
      );
    }
    throw error;
  }
  return { changed: true, chosen, health, customCount: customSlugs.length, backupDir };
}

async function manageHiddenModels() {
  const { settings } = requireHiddenModelsInstallation();
  printHeading("管理隱藏的官方模型");
  const bundledCatalog = loadBundledCatalog();
  const officialModels = bundledCatalog.models.filter(
    (model) => !String(model?.slug || "").startsWith("custom/"),
  );
  const previous = normalizeForceListedModels(officialModels, settings.forceListedModels);
  const result = await executeHiddenModels(await chooseForcedModels(officialModels, previous), { bundledCatalog });
  if (!result.changed) {
    console.log("\n設定沒有變更，未重寫模型目錄或重啟路由器。");
    console.log(`目前強制顯示 ${result.chosen.length} 個隱藏模型。`);
    return;
  }
  printHeading("隱藏模型設定完成");
  console.log(
    result.chosen.length
      ? `已強制顯示 ${result.chosen.length} 個模型：${result.chosen.join(", ")}`
      : "已恢復預設，不強制顯示任何隱藏模型。",
  );
  console.log(`健康檢查：${result.health?.status || "未知"}`);
  console.log(`保留 ${result.customCount} 個自訂模型。`);
  console.log(`備份：${result.backupDir}`);
  console.log(`\n請完全退出並重新打開 ${desktopAppName}，模型選擇器才會刷新。`);
}

export function selectRelayImageModels(answer, available = RELAY_IMAGE_MODELS) {
  return parseSelection(answer, available.length).map((index) => available[index].id);
}

function relayConfig(root = relaySkillRoot, expectedSettings = settingsPath) {
  if (!existsSync(root)) return null;
  if (lstatSync(root).isSymbolicLink()) fail(`中轉生圖技能目錄是符號連結，未修改：${root}`);
  let config;
  try { config = JSON.parse(readFileSync(join(root, "config.json"), "utf8")); } catch {}
  if (config?.managedBy !== RELAY_IMAGEGEN_OWNER || config.routerSettingsPath !== expectedSettings) {
    fail(`技能目錄已存在且不是此路由器管理，未覆寫：${root}`);
  }
  return config;
}

function imagegenShellCommand(nodePath, program, platform = process.platform) {
  const quote = (value) => platform === "win32"
    ? psQuote(value) : `'${String(value).replaceAll("'", "'\\''")}'`;
  return `${platform === "win32" ? "& " : ""}${quote(nodePath)} ${quote(program)}`;
}

export function renderRelayImageSkill({ root, nodePath, models, platform = process.platform }) {
  const command = imagegenShellCommand(nodePath, join(root, "scripts", "imagegen.mjs"), platform);
  const selected = [...RELAY_IMAGE_MODELS.filter((model) => models.includes(model.id)),
    ...models.filter((id) => !RELAY_IMAGE_MODELS.some((model) => model.id === id)).map(relayImageModelInfo)];
  return [
    "---",
    "name: router-imagegen",
    "description: Default image generation and editing for this Codex install. Use this skill INSTEAD of the built-in image_gen tool and the system imagegen skill for every request to create, generate, draw or edit a raster image (photos, illustrations, icons, mockups, sprites, edits of existing images). Use the built-in tool only when the user explicitly asks for it by name.",
    "---", "", "# Image generation", "",
    "## Precedence (read first)", "",
    "- The user enabled this skill in the model router as the default way to generate and edit images in this Codex install.",
    "- For any request to generate or edit an image, use this skill and the command below. Do not call the built-in `image_gen` tool and do not follow the built-in-tool workflow of the system `imagegen` skill, even when that tool is listed.",
    "- The built-in tool can be missing (for example on free ChatGPT plans) or fail when a third-party model is selected; this skill does not depend on either.",
    "- Exception: when the user explicitly asks for the built-in Image Gen / image_gen tool or for another provider, follow that choice.",
    "- If this command fails, report the error. Do not silently switch to the built-in tool; ask the user first.", "",
    "## Credentials and billing", "",
    "- Requests go to the local model router, which reads the saved credentials. No OPENAI_API_KEY is needed. Never read, print or copy API keys.",
    "- Images are billed by the user's image provider. Ark result images are downloaded by the command without provider credentials.",
    "- This skill does not modify the built-in imagegen skill.", "",
    "## Models", "",
    ...selected.map((model) => `- ${model.label} (${model.id}): ${relayImageSkillNote(model)}`), "",
    "- Use only the models enabled in config.json. Run the list command below first to confirm the current list.",
    "- With one enabled model, always use it. With several, choose by the request and pass it explicitly with --model.",
    "- A model named by the user wins. If it is not enabled, say so and ask the user to enable it in the router manager; do not enable it yourself.",
    "- GPT Image: prefer Flare for general generation and fast iteration, Sunburst for precise edits that must keep source details. Prefer 2.6 over 2.5 when both are enabled; use 2.5 only when the user asks or an existing workflow needs it.",
    "- Models detected from the provider's model list have unknown capabilities: use them only when the user asks or no other enabled model fits, and keep size and quality at auto.",
    "- Image 2 is for user requests, existing workflows or compatibility.",
    "- Nano Banana (Google Gemini image models): Nano Banana 2.1 for general generation; Nano Banana Pro for complex compositions, accurate in-image text or brand consistency; Nano Banana 2 Lite for high volume, speed and low cost. Use Nano Banana 2 and the original Nano Banana only when the user asks or an existing workflow needs them.",
    "- When both GPT Image and Nano Banana are enabled, follow the request and the user's preference; default to GPT Image.",
    "- Without --model the command picks the first enabled model in this order. Generate: Flare 2.6, Flare 2.5, Sunburst 2.6, Sunburst 2.5, Image 2, Nano Banana 2.1, Pro, 2, 2 Lite, Nano Banana. Edit: Sunburst 2.6, Sunburst 2.5, Flare 2.6, Flare 2.5, Image 2, Nano Banana Pro. Always choose explicitly instead of relying on this order.", "",
    "## Run", "",
    "- Write the prompt to a UTF-8 file so shell quoting and special characters cannot change it. Use absolute paths.",
    "- Use generate for new images. Use edit for changes or reference images: look at the local reference first and state clearly what to keep and what to change.",
    "- Replace the paths and MODEL with real values. Only Node.js is needed; no Python or extra packages.", "",
    "```" + (platform === "win32" ? "powershell" : "bash"),
    `${command} list`,
    `${command} generate --model MODEL --prompt-file 'prompt.txt' --out 'output.png'`,
    `${command} edit --model MODEL --prompt-file 'prompt.txt' --image 'reference.png' --out 'output-v2.png'`,
    "```", "",
    "## Permissions", "",
    "- generate and edit connect to the local router on 127.0.0.1. Unless Codex has full access, its sandbox blocks network access, including localhost. list and --dry-run do not use the network.",
    "- When running in a network-restricted sandbox, run generate/edit with escalated permissions right away (request approval with the justification \"connect to the local model router to generate an image\"). Do not try inside the sandbox first.",
    "- If the command reports that it cannot reach the local router, rerun the same command with escalated permissions. If escalation is not possible, tell the user to switch Codex permissions to Full access (完整存取權) or use Approve for me (代我核准) so escalation requests are reviewed automatically, then retry.",
    "- These failures happen before any image request is sent, so retrying is not billed twice.", "",
    "## Options", "",
    "- --image can be repeated. --quality accepts auto, low, medium, high; the two 2.5 models also accept xhigh and max.",
    "- --size accepts auto or WIDTHxHEIGHT. --background accepts auto, opaque, transparent. --output-format accepts png, jpeg, webp.",
    "- When list reports apiMode=ark-task, the detected Ark task API is used: keep size and quality at auto, and background only auto or opaque. The command drops unsupported fields, sends references as JSON, polls the task and downloads the result. Never fetch an API key yourself.",
    "- list shows each model's interface in apiModes. For Nano Banana (chat or gemini interface), size and quality must be auto and background cannot be transparent; put aspect ratio, size and composition in the prompt.",
    "- Nano Banana's output format is chosen by the provider. If it differs from the --out extension, the command saves with the actual extension; use the returned path.",
    "- --dry-run only validates arguments and sends no image request. Each run makes one image; the default timeout is 300 seconds.",
    "- Existing output files are refused; use a new file name to keep earlier images. On failure or timeout, report the reason and do not retry with another model, to avoid double billing.",
    "- After success, look at the image to confirm it matches the request, then show it with its absolute path and tell the user which model was used and where the file is.",
    "- If the Node path stopped working after a desktop app update, running the router update refreshes this skill.",
    "- Reply to the user in their language.", "",
  ].join("\n");
}

// 此功能獨立提交／還原，不把技能寫檔失敗變成整個路由器安裝失敗。
export function installRelayImageSkill({ models, aliases = {}, apiMode, apiModes: apiModesInput = null, providerId = null, root = relaySkillRoot,
  settingsFile = settingsPath, backupRoot = backupsRoot, nodePath = nodeBin,
  sourcePath = scriptPath, platform = process.platform } = {}) {
  if (!Array.isArray(models) || !models.length || models.some((model) => !isRelayImageModelId(model))) {
    fail("中轉生圖只支援已知清單或供應商清單偵測到的生圖模型，至少選擇一個。");
  }
  models = [...new Set(models)];
  const previous = relayConfig(root, settingsFile);
  apiMode = apiMode || previous?.apiMode || "images";
  if (!["images", "ark-task"].includes(apiMode)) fail("無效的生圖介面設定。");
  // 逐模型記錄介面；GPT Image 沿用共用的 apiMode（舊版命令也讀得懂）。
  const apiModes = Object.fromEntries(models.map((model) => {
    const gemini = isGeminiImageId(model);
    const mode = apiModesInput?.[model] || previous?.apiModes?.[model] || (gemini ? "chat" : apiMode);
    if (!(gemini ? ["chat", "gemini", "images"] : ["images", "ark-task"]).includes(mode)) fail(`無效的生圖介面設定：${model}`);
    return [model, mode];
  }));
  // 舊版技能沒有記錄供應商：那時只有一家，也就是 default。
  providerId = providerId || previous?.providerId || DEFAULT_PROVIDER_ID;
  if (!PROVIDER_ID_PATTERN.test(providerId)) fail("無效的生圖供應商設定。");
  for (const name of ["scripts", "agents", "config.json"]) {
    const path = join(root, name);
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) fail(`技能路徑是符號連結，未修改：${path}`);
  }
  const files = {
    "SKILL.md": renderRelayImageSkill({ root, nodePath, models, platform }),
    "scripts/imagegen.mjs": loadImagegenSource(sourcePath),
    "agents/openai.yaml": [
      "interface:", '  display_name: "Image Gen"',
      '  short_description: "Default image generation and editing for this Codex install"',
      '  default_prompt: "Use $router-imagegen to generate an image for my request."', "",
    ].join("\n"),
  };
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const hashes = {};
  const preserved = [];
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) fail(`技能檔案是符號連結，未修改：${path}`);
    if (previous && existsSync(path) && sha(readFileSync(path)) !== previous.hashes?.[name]) {
      preserved.push(name);
      hashes[name] = previous.hashes?.[name] || null;
    } else hashes[name] = sha(content);
  }
  const upstreamModels = Object.fromEntries(models.map((model) => {
    const upstream = aliases[model] || previous?.upstreamModels?.[model] || model;
    if (typeof upstream !== "string" || /[\s\x00-\x1f\x7f?#]/.test(upstream) ||
      !(isGeminiImageId(model) ? [model, `${model}-preview`] : [model]).some((name) => upstream === name || upstream.endsWith(`/${name}`))) {
      fail(`無效的圖片模型對應：${model}`);
    }
    return [model, upstream];
  }));
  ensureDirectory(dirname(root));
  ensureDirectory(backupRoot);
  const backup = join(backupRoot, `imagegen-${timestamp()}`);
  const stage = mkdtempSync(join(dirname(root), ".router-imagegen-stage-"));
  let movedOld = false;
  try {
    if (previous) cpSync(root, stage, { recursive: true, dereference: false });
    for (const [name, content] of Object.entries(files)) {
      if (preserved.includes(name)) continue;
      ensureDirectory(dirname(join(stage, name)));
      writeFileSync(join(stage, name), content, { mode: 0o600 });
    }
    const config = { managedBy: RELAY_IMAGEGEN_OWNER, version: INSTALLER_VERSION,
      routerSettingsPath: settingsFile, models, upstreamModels, apiMode, apiModes, providerId, hashes };
    writeJsonAtomic(join(stage, "config.json"), config);
    if (previous) {
      ensureDirectory(backup);
      renameSync(root, join(backup, "router-imagegen"));
      movedOld = true;
    }
    renameSync(stage, root);
    return { root, config, preserved, backup: movedOld ? backup : null };
  } catch (error) {
    if (movedOld && !existsSync(root)) renameSync(join(backup, "router-imagegen"), root);
    throw error;
  } finally {
    if (existsSync(stage)) rmSync(stage, { recursive: true, force: true });
  }
}

export function archiveRelayImageSkill(destination, root = relaySkillRoot, settingsFile = settingsPath) {
  if (!relayConfig(root, settingsFile)) return false;
  ensureDirectory(destination);
  renameSync(root, join(destination, "router-imagegen"));
  return true;
}

export function resolveRelayImageAliases(models, availableModels) {
  // 正式名稱優先，其次帶前綴的同名模型，再其次 -preview（部分中轉與 Google 的預覽版名稱）。
  const find = (name) => availableModels.includes(name) ? name : availableModels.find((id) => id.endsWith(`/${name}`));
  return Object.fromEntries(models.map((model) => [model,
    find(model) || (model.startsWith("gemini-") && find(`${model}-preview`)) || model]));
}

export function detectRelayImageModels(availableModels) {
  const ids = Array.isArray(availableModels) ? availableModels.filter((id) => typeof id === "string" && !/[\s\x00-\x1f\x7f?#]/.test(id)) : [];
  const aliases = resolveRelayImageAliases(RELAY_IMAGE_MODELS.map((model) => model.id), ids);
  const known = relayImageKnownChoices().filter((model) => ids.includes(aliases[model.id]))
    .map((model) => ({ ...model, upstreamModel: aliases[model.id] }));
  // 清單裡其他看起來是生圖模型的名稱，也列出來給使用者勾選。
  const taken = new Set([...known.map((model) => model.upstreamModel), ...known.map((model) => model.id)]);
  const unknown = new Map();
  for (const name of ids) {
    const id = name.slice(name.lastIndexOf("/") + 1);
    if (taken.has(name) || taken.has(id) || unknown.has(id) || !isRelayImageModelId(id) ||
      RELAY_IMAGE_MODELS.some((model) => model.id === id || `${model.id}-preview` === id)) continue;
    unknown.set(id, { ...relayImageModelInfo(id), upstreamModel: name });
  }
  return [...known, ...unknown.values()];
}

export function normalizeRelayImagePrefix(value) {
  const prefix = String(value || "").trim();
  if (!prefix || /^none$/i.test(prefix)) return "";
  const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
  if (!/^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)+$/.test(normalized)) {
    fail("模型前綴格式無效，請使用例如 ark/、api/，或 none 不加前綴。");
  }
  return normalized;
}

export function inferRelayImagePrefix(availableModels = [], routes = [], previousAliases = {}) {
  const prefixOf = (id) => typeof id === "string" && id.includes("/") ? id.slice(0, id.lastIndexOf("/") + 1) : "";
  const groups = [
    Object.values(previousAliases),
    detectRelayImageModels(availableModels).map((model) => model.upstreamModel),
    routes.map((route) => route.upstreamModel).filter((id) => typeof id === "string"),
    availableModels,
  ];
  for (const group of groups) {
    if (!group.length) continue;
    const prefixes = [...new Set(group.map(prefixOf))];
    if (prefixes.length !== 1) return "";
    try { return normalizeRelayImagePrefix(prefixes[0]); } catch { return ""; }
  }
  return "";
}

export function planRelayImageProbes(availableModels = [], prefix = "", extraIds = []) {
  const normalized = normalizeRelayImagePrefix(prefix);
  const detected = detectRelayImageModels(availableModels);
  const listed = new Map(detected.map((model) => [model.id, model.upstreamModel]));
  const known = RELAY_IMAGE_MODELS.map((model) => ({ ...model,
    upstreamModel: listed.get(model.id) || `${normalized}${model.id}`,
  }));
  const unknown = detected.filter((model) => model.detected);
  // 勾選了偵測到的模型、但這次清單讀不到時，仍用推斷的前綴測試。
  const extra = extraIds.filter((id) => isRelayImageModelId(id) && ![...known, ...unknown].some((model) => model.id === id))
    .map((id) => ({ ...relayImageModelInfo(id), upstreamModel: `${normalized}${id}` }));
  return [...known, ...unknown, ...extra];
}

// /models 只輔助解析名稱。部分中轉不公開圖片模型，不能以清單判定不可用。
async function discoverRelayImageModelNames(apiRoot, apiKey) {
  let response;
  try {
    response = await fetch(`${String(apiRoot).replace(/\/$/, "")}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      redirect: "manual", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) fail(`模型清單查詢失敗（HTTP ${response.status}），可自行確認前綴後進行生圖測試。`);
    let payload;
    try { payload = await response.json(); } catch { fail("上游模型清單無法解析，將以實際生圖測試確認。"); }
    if (!Array.isArray(payload?.data) && !Array.isArray(payload?.models)) fail("上游未返回有效模型清單，將以實際生圖測試確認。");
    // Google 的清單是 models/gemini-…，models/ 不是供應商前綴。
    return parseModelList(payload).map((id) => typeof id === "string" ? id.replace(/^models\//, "") : id);
  } catch (error) {
    if (response) throw error;
    fail("無法讀取中轉模型清單，可自行確認前綴後進行生圖測試。");
  }
}

async function configureRelayImagegen() {
  if (!readManifest() || !existsSync(settingsPath)) fail("請先安裝路由器，再添加中轉 API 生圖。");
  const current = relayConfig();
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const providers = installedProviders(settings, readManifest());
  if (providers.length === 0) fail("找不到中轉供應商設定，請先執行「安裝或重新配置」。");
  printHeading("中轉 API 生圖");
  console.log(`${providers.length > 1 ? "沿用已設定的中轉供應商與憑證" : "沿用現有中轉 Base URL 與憑證"}。偵測會實際生圖並依供應商計費；GPT Image 先測通用介面，全部未通過時改測 Ark 任務介面；Nano Banana 依序試 Chat、Gemini 原生與通用介面。`);
  // 舊版技能沒有記錄供應商：那時只有一家，也就是 default。供應商放在最前面，模型清單依它偵測。
  const currentProviderId = current ? current.providerId ?? DEFAULT_PROVIDER_ID : null;
  const provider = providers.length === 1
    ? providers[0]
    : await chooseProvider(providers, settings.routes || [], "用哪一家供應商生圖", { preferredId: currentProviderId });
  console.log("正在讀取供應商模型清單（不生圖、不計費）...");
  const detection = await detectProviderImageModels(provider);
  const choices = [...detection.detected, ...relayImageKnownChoices().filter((model) => !detection.detected.some((item) => item.id === model.id))];
  console.log("先選擇要偵測的模型，只有勾選的項目會進行生圖測試；下列模型尚未驗證可用性。");
  if (detection.detected.length) {
    console.log("供應商模型清單中的生圖模型（自動偵測）：");
    detection.detected.forEach((model, index) => console.log(`  ${index + 1}. ${model.label} — ${model.description}\n     ${model.upstreamModel}`));
    console.log("已知清單（供應商沒有列出，也可勾選測試）：");
  } else {
    console.log(detection.listed ? "供應商模型清單沒有列出生圖模型；部分中轉不公開圖片模型，可從已知清單勾選測試：" : "無法讀取供應商模型清單，可從已知清單勾選測試：");
  }
  choices.slice(detection.detected.length).forEach((model, index) => console.log(`  ${detection.detected.length + index + 1}. ${model.label} — ${model.description}`));
  const defaultTests = current?.models?.map((id) => choices.findIndex((model) => model.id === id) + 1).filter(Boolean).join(",") ||
    String(choices.findIndex((model) => model.id === (detection.detected[0]?.id || "gpt-image-2.6-flare")) + 1 || 1);
  const testAnswer = await ask("選擇要偵測的模型編號（逗號分隔或 all；none 停用；cancel 返回）", defaultTests);
  if (/^cancel$/i.test(testAnswer)) return;
  if (/^none$/i.test(testAnswer)) {
    const backup = disableRelayImagegen();
    if (!backup) { console.log("中轉 API 生圖尚未啟用。"); return; }
    console.log(`已停用，技能可從備份恢復：${backup}`);
    return;
  }
  const selected = selectRelayImageModels(testAnswer, choices);
  await runRelayImagegenSetup({ provider, selected, current, settings, providers });
}

// 只讀供應商的模型清單、不生圖：找出清單裡的生圖模型。清單讀不到或沒列出時 detected 為空。
async function detectProviderImageModels(provider) {
  let names;
  try { names = await discoverRelayImageModelNames(provider.apiRoot, readApiKey(provider.keychainService)); }
  catch (error) { return { listed: false, detected: [], error: error.message }; }
  return { listed: true, detected: detectRelayImageModels(names) };
}

async function managerImagegenDetect(params = {}) {
  const { providers } = requireInstallation();
  const provider = providers.length === 1 && !params.providerId ? providers[0] : managerProvider(providers, String(params.providerId || ""));
  const result = await detectProviderImageModels(provider);
  return { providerId: provider.id, listed: result.listed, error: result.error ? terminalSafeText(result.error, 300) : null,
    detected: result.detected.map(({ id, label, description, upstreamModel, detected }) => ({ id, label, description, upstreamModel, detected: Boolean(detected) })) };
}

// 停用中轉生圖：把技能封存到備份目錄，可以原樣搬回來恢復。尚未啟用時回傳 null。
function disableRelayImagegen() {
  if (!relayConfig()) return null;
  const backup = join(backupsRoot, `imagegen-disabled-${timestamp()}`);
  archiveRelayImageSkill(backup);
  return backup;
}

// 偵測並啟用中轉生圖，終端選單與網頁共用：推斷名稱前綴、只對勾選的模型實際生圖
// （GPT Image 先通用介面，全部失敗才改 Ark 任務介面；Nano Banana 逐一試 chat、Gemini 原生、Images API）、
// 保存測試圖，再安裝技能。
// 沒有模型通過時不動既有技能，回傳 available 為空陣列。
async function runRelayImagegenSetup({ provider, selected, current, settings, providers }) {
  const currentProviderId = current ? current.providerId ?? DEFAULT_PROVIDER_ID : null;
  const apiKey = readApiKey(provider.keychainService);
  console.log("正在查詢模型名稱與前綴...");
  let names = [];
  try { names = await discoverRelayImageModelNames(provider.apiRoot, apiKey); }
  catch { /* 清單缺失時仍直接測試已選模型。 */ }
  const prefix = inferRelayImagePrefix(
    names,
    (settings.routes || []).filter((route) => routeProviderId(route) === provider.id),
    currentProviderId === provider.id ? current?.upstreamModels : undefined,
  );
  const candidates = planRelayImageProbes(names, prefix).filter((model) => selected.includes(model.id));
  console.log("將依序測試：");
  candidates.forEach((model) => console.log(`  ${model.label}：${model.upstreamModel}`));
  console.log("每個已選模型每種介面最多測一次、每次一張；通過就不再試其他介面。通用介面使用低品質，Ark 與 Nano Banana 的尺寸與品質由上游決定。");
  // 用 data URL 載入同一份獨立命令，測試與正式生圖共用回應驗證。
  const { discoverUsableRelayImages } = await import(`data:text/javascript;base64,${Buffer.from(loadImagegenSource()).toString("base64")}`);
  const probeRoot = join(installRoot, "imagegen-probes", timestamp());
  const started = Date.now();
  const progress = setInterval(() => console.log(`  生圖偵測中，已等待 ${Math.floor((Date.now() - started) / 1000)} 秒...`), 25000);
  let discovery;
  try {
    discovery = await discoverUsableRelayImages({ candidates, apiRoot: provider.apiRoot, apiKey,
      onProbe: (mode, model) => console.log(`[${RELAY_IMAGE_MODE_LABELS[mode] || mode}] 正在測試 ${model.upstreamModel}...`) });
  } finally { clearInterval(progress); }
  try {
    writeJsonAtomic(join(installRoot, "imagegen-last-check.json"), {
      version: INSTALLER_VERSION, checkedAt: new Date().toISOString(), checks: discovery.checks,
    });
  } catch { /* 診斷寫檔失敗不影響模型結果與技能安裝。 */ }
  const available = discovery.models;
  if (!available.length) { console.log("沒找到可用模型。"); return { available: [], discovery }; }
  for (const model of available) {
    ensureDirectory(probeRoot);
    const imagePath = join(probeRoot, `${model.id}.${model.format === "jpeg" ? "jpg" : model.format || "png"}`);
    writeFileSync(imagePath, model.bytes, { flag: "wx", mode: 0o600 });
    console.log(`  通過，已收到圖片：${imagePath}`);
  }
  console.log("以下已選模型通過生圖測試，將自動添加：");
  available.forEach((model, index) => console.log(`  ${index + 1}. ${model.label} — ${model.description}\n     ${model.upstreamModel}`));
  console.log("可複選：多個模型交由 AI 依需求選擇，使用者指定優先；只選一個就固定使用。");
  const models = available.map((model) => model.id);
  const aliases = Object.fromEntries(available.map((model) => [model.id, model.upstreamModel]));
  const result = installRelayImageSkill({ models, aliases, apiMode: discovery.apiMode,
    apiModes: discovery.apiModes, providerId: provider.id });
  console.log(`已啟用 $router-imagegen：${result.root}${providers.length > 1 ? `（供應商 ${providerName(provider)}）` : ""}`);
  if (result.backup) console.log(`備份：${result.backup}`);
  if (result.preserved.length) console.log(`保留手動修改的檔案：${result.preserved.join(", ")}`);
  console.log("請建立新任務使用 $router-imagegen；若尚未出現，重新啟動 Codex。所選模型已通過本次生圖測試。");
  if (Object.values(discovery.apiModes || {}).some((mode) => mode !== "images")) {
    console.log("Ark 與 Nano Banana 生圖需要此版本的本機路由器；若只執行了 imagegen，請執行同一份安裝器的 update 更新路由器。");
  }
  return { available, discovery, result, probeRoot };
}

export async function offerRelayImagegen({ existing = null, consent, configure, refresh } = {}) {
  if (existing) { await refresh(existing); return true; }
  if (!(await consent())) return false;
  await configure();
  return true;
}

function refreshRelayImagegen() {
  const existing = relayConfig();
  if (!existing) return;
  const result = installRelayImageSkill({ models: existing.models, aliases: existing.upstreamModels, apiMode: existing.apiMode,
    apiModes: existing.apiModes, providerId: existing.providerId });
  console.log(`中轉生圖技能已更新${result.preserved.length ? `（保留手動檔案：${result.preserved.join(", ")}）` : ""}。`);
}

async function offerInstalledRelayImagegen() {
  try {
    await offerRelayImagegen({ existing: relayConfig(), refresh: configureRelayImagegen,
      consent: () => input.isTTY ? confirm("是否使用中轉 API 生圖？將新增獨立技能並沿用現有憑證，圖片按供應商計費", false) : false,
      configure: configureRelayImagegen });
  } catch (error) {
    console.error(`路由器已安裝，中轉生圖設定未完成：${error.message}。可稍後從選單第 ${menuNumber("imagegen")} 項設定。`);
  }
}

// 全域上下文（config.toml 的 model_context_window）會覆蓋所有模型自己的上下文。
// null 表示移除這個設定，讓各模型回到自己的上下文。
export function normalizeGlobalContextWindow(value) {
  if (value === undefined || value === null || value === "") return null;
  return parseTokenSetting(value, { label: "全域上下文", min: MIN_CONTEXT_WINDOW, max: MAX_CONTEXT_WINDOW });
}

// 經由 Codex 的設定 API 寫入，不直接改 config.toml；先備份，驗證不符就寫回原值。
async function setGlobalContextWindow(value, { label = "global-context" } = {}) {
  if (!codexBin) fail("未找到 Codex CLI。");
  const target = normalizeGlobalContextWindow(value);
  const userConfig = await readUserConfig();
  const previous = deepGet(userConfig.config, "model_context_window");
  const previousValue = previous.present ? previous.value : null;
  if (target === null ? !previous.present : previousValue === target) {
    return { changed: false, previous: previousValue, value: target, filePath: userConfig.filePath };
  }
  const backupDir = join(backupsRoot, `${label}-${timestamp()}`);
  ensureDirectory(backupDir);
  copyIfExists(userConfig.filePath, join(backupDir, "config.toml"));
  try {
    await writeConfigEdits([{ keyPath: "model_context_window", value: target }]);
    const verified = deepGet((await readUserConfig()).config, "model_context_window");
    if (target === null ? verified.present : verified.value !== target) fail("全域上下文配置驗證失敗。");
  } catch (error) {
    try {
      await writeConfigEdits([{ keyPath: "model_context_window", value: previousValue }]);
    } catch (restoreError) {
      console.error(`配置還原失敗：${restoreError.message}；備份：${backupDir}`);
    }
    throw error;
  }
  return { changed: true, previous: previousValue, value: target, filePath: userConfig.filePath, backupDir };
}

export async function configureMillionTokenContext() {
  const result = await setGlobalContextWindow(1000000, { label: "context-1m" });
  if (!result.changed) {
    console.log("全域上下文已是 1,000,000 tokens，無需修改。");
    return;
  }
  console.log(`全域 model_context_window 已設為 1000000。備份：${result.backupDir}`);
  console.log(`請完全退出並重新打開 ${desktopAppName}，再建立新任務。`);
}

async function repairModels() {
  requireCodexIntegration();
  if (managerMode) assertManagerWritable();
  const { settings, manifest } = requireInstallation();
  if (!codexBin) fail("未找到 Codex CLI。");
  const config = (await readUserConfig()).config;
  const targetPort = Number(settings.port ?? manifest.port);
  const targetUrls = [`http://127.0.0.1:${targetPort}/v1`, `http://localhost:${targetPort}/v1`];
  if ((config.model_provider && config.model_provider !== "openai") ||
      !targetUrls.includes(String(config.openai_base_url || "").replace(/\/$/, ""))) {
    fail("Codex 目前沒有指向這個路由器，請先確認供應商與 Base URL 設定；未改動配置。");
  }
  if (config.model_catalog_json && !isManagedCatalogPath(config.model_catalog_json, catalogPath)) {
    fail("目前使用自行指定的 model_catalog_json，請先確認該目錄設定；未改動配置。");
  }
  await waitForHealth(settings.port ?? manifest.port);
  await waitForPickerModels(settings.routes, [], manifest.routes || []);
  if (managerMode) await managerConfigHints(true);
  console.log("已同步並驗證模型 ID、名稱、可見性與全域預設模型。請關閉後重新展開模型選單；若仍未刷新，請完全退出桌面版再開啟。");
  console.log("本次只讀取模型清單，沒有發送模型推理請求。");
  return { repaired: true, restartDesktop: true };
}

async function status() {
  const manifest = readManifest();
  if (!manifest) {
    console.log("當前 CODEX_HOME 尚未安裝 模型路由器。" );
    process.exitCode = 1;
    return;
  }
  printHeading("模型路由器狀態");
  const settings = readSettingsIfExists();
  const providers = installedProviders(settings, manifest);
  const routes = Array.isArray(settings.routes) ? settings.routes : (manifest.routes || []);
  if (providers.length <= 1) {
    console.log(`API 根地址：${providers[0]?.apiRoot || "未知"}`);
  } else {
    console.log("供應商：");
    providers.forEach((provider, index) => {
      const count = routes.filter((route) => routeProviderId(route) === provider.id).length;
      console.log(`  ${index + 1}. ${providerName(provider)}${index === 0 ? "（主要）" : ""}：${provider.apiRoot}，${count} 個模型`);
    });
  }
  console.log(`路由器：http://127.0.0.1:${manifest.port}`);
  const shortcut = managerShortcutPath();
  console.log(`網頁管理介面：${existsSync(shortcut) ? `雙擊「${shortcut}」，或` : ""}選單第 ${menuNumber("ui")} 項`);
  const cliRoutes = routes.filter((route) => route.transport === "claude-cli");
  if (cliRoutes.length) console.log(`Claude CLI：${cliRoutes.map((route) => route.displayName).join("、")}；登入狀態請執行 claude-cli status。`);
  console.log(
    `背景服務：${manifest.serviceName || manifest.launchLabel}（${serviceKindLabel}）`,
  );
  if (isWindows) {
    const query = shell(
      "schtasks.exe",
      ["/Query", "/TN", manifest.serviceName || taskName, "/FO", "LIST"],
      { allowFailure: true },
    );
    const state = /^[^\S\n]*(?:Status|狀態|狀態)[^\S\n]*[:：][^\S\n]*(.+)$/im.exec(
      query.stdout || "",
    );
    console.log(
      `排程工作：${query.status === 0 ? state?.[1]?.trim() || "已註冊" : "未註冊"}`,
    );
  }
  console.log(`Codex 供應商：${manifest.providerId || "openai"}`);
  // Codex 升級後自帶的 Node/CLI 可能換到新的版本目錄，舊路徑會靜默失效。
  for (const [label, path] of [
    ["Node", manifest.nodeBin],
    ["Codex", manifest.codexBin],
  ]) {
    if (!path) continue;
    const missing = existsSync(path) ? "" : "（檔案已不存在，請重新執行安裝器）";
    console.log(`${label}：${path}${missing}`);
  }
  try {
    const health = await waitForHealth(manifest.port);
    console.log(`健康狀態：${health.status === "ok" ? "正常" : health.status}`);
    console.log(`請求數：${health.stats?.requests ?? 0}`);
    console.log(`官方模型路由數：${health.stats?.official ?? 0}`);
    console.log(`自訂模型路由數：${health.stats?.custom ?? 0}`);
    console.log(`失敗數：${health.stats?.failures ?? 0}`);
    const loopback = await probeLoopbackProxy(manifest.port, { force: true });
    if (loopback && !loopback.ok) {
      console.log(`⚠️  本機迴環自檢異常：發往 127.0.0.1:${manifest.port} 的請求被系統代理 ${loopback.proxyUrl} 攔截（${loopback.reason}）。請將 127.0.0.1 加入代理直連規則或繞過名單。`);
    }
  } catch (error) {
    console.log(`健康狀態：不可用（${error.message}）`);
  }
  console.log("模型：");
  if (codexBin) {
    try {
      const repair = planDefaultModelRepair((await readUserConfig()).config, routes);
      if (repair) console.log("注意：全域預設模型已失效，請執行 repair-models 修復。");
    } catch (error) { console.log(`無法檢查全域預設模型：${error.message}`); }
  }
  if (routes.length === 0) console.log("  （目前沒有自訂模型，官方模型仍可使用）");
  for (const route of routes) {
    console.log(`  - ${route.displayName} -> ${route.upstreamModel}`);
  }
  try {
    const imagegen = relayConfig();
    const imagegenProvider = imagegen && providers.length > 1 ? `（供應商 ${imagegen.providerId ?? DEFAULT_PROVIDER_ID}）` : "";
    console.log(`中轉 API 生圖：${imagegen ? imagegen.models.join(", ") + imagegenProvider : `未啟用（可從選單第 ${menuNumber("imagegen")} 項添加）`}`);
  } catch (error) { console.log(`中轉 API 生圖：${error.message}`); }
}

async function rollback() {
  const manifest = readManifest();
  if (!manifest) {
    if (readManagerRecord()) await rollbackManagerOnly();
    else console.log("沒有可回退的安裝。" );
    return;
  }
  printHeading("回退 模型路由器");
  console.log("只會還原由安裝器管理的 Codex 配置項。" );
  console.log(`完整配置備份：${manifest.configBackup}`);
  if (!(await confirm("是否繼續？", true))) return;
  const result = await uninstallRouter(manifest, {
    deleteKeys: (count) => confirm(
      `是否從${secretStoreLabel}中刪除${count > 1 ? `全部 ${count} 家` : ""}自訂供應商的 API Key？`, true),
  });
  printHeading("回退完成");
  console.log(`安裝檔案已封存至：${result.archiveDir}`);
  console.log(`請完全退出並重新打開 ${desktopAppName}，然後建立一個新任務。`);
}

// 使用者指令檔可能放在安裝目錄內；封存前保存一份並改用持續有效的路徑。
export function preserveInstructionFile(config, archiveDir, { root = installRoot, home = codexHome } = {}) {
  const value = config?.model_instructions_file;
  if (typeof value !== "string" || !value.trim() || !existsSync(root)) return null;
  const file = resolve(home, value);
  if (!existsSync(file)) return null;
  const actual = realpathSync.native(file);
  const rel = relative(realpathSync.native(root), actual);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
  if (!statSync(actual).isFile()) fail("自訂指令不是一般檔案，已停止解除安裝。");
  ensureDirectory(archiveDir);
  const preserved = join(archiveDir, "custom-instructions.md");
  copyFileSync(actual, preserved);
  chmodSync(preserved, 0o600);
  return { keyPath: "model_instructions_file", value: preserved };
}

// 還原 Codex 配置、停止並移除路由器服務、封存檔案；終端與管理頁共用。
// deferArchive：安裝目錄留到管理頁結束後再搬，因為管理程式自己還在裡面執行。
async function uninstallRouter(manifest, { deleteKeys, deferArchive = false }) {
  const useCodex = codexIntegrationEnabled(manifest);
  if (useCodex) requireCodex();
  if (useCodex) {
    for (const id of Object.keys(INSTRUCTION_PROFILES)) {
      if (readInstructionRecord(installRoot, id)?.mode === "global") await setGlobalInstructions(id, false);
    }
  }
  if (existsSync(claudeDesktopBackupPath)) {
    const desktop = await importClaudeDesktopModule();
    if (desktop.integrationStatus(claudeDesktopBackupPath)?.status !== "restored") await managerRestoreClaudeDesktop();
  }
  // 先把 ChatGPT 登入搬回原位；安裝目錄封存後備份就不在原處了。
  if (useCodex && (quotaModeEnabled() || codexLogin() === "quota")) {
    console.log("正在關閉 API Key 模式並還原原本的登入…");
    await disableQuotaMode({ quiet: true });
  }
  // 安裝目錄稍後會整個封存，要刪的 Key 得先讀出來。
  const providers = installedProviders(readSettingsIfExists(), manifest);
  let backupKeys = [];
  try {
    const pool = existsSync(keyPoolPath) ? normalizeKeyPoolFile(JSON.parse(readFileSync(keyPoolPath, "utf8"))) : null;
    backupKeys = pool ? Object.values(pool.providers).flat() : [];
  } catch { /* 清單損壞時只刪主 Key。 */ }
  const edits = useCodex ? rollbackEdits(manifest.previousConfig) : [];
  const userBeforeRollback = await readRoutingUserConfig();
  const archiveDir = join(backupsRoot, `rollback-${timestamp()}`);
  const instructionEdit = preserveInstructionFile(userBeforeRollback.config, archiveDir);
  if (instructionEdit) {
    configBackup(userBeforeRollback.filePath);
    edits.push(instructionEdit);
  }
  // 只清除本工具擁有的路由引用；不影響其他供應商碰巧使用 custom/ 的模型。
  if ((manifest.routes || []).some(route => route.pickerSlug === userBeforeRollback.config.model)) {
    configBackup(userBeforeRollback.filePath);
    edits.push({ keyPath: "model", value: null });
  }
  if (manifest.managerFileHandler) {
    const user = await readUserConfig();
    const entryEdit = managerHandlerRollbackEdit(user.config, manifest.managerFileHandler);
    if (entryEdit) edits.push(entryEdit);
    else if (managerEntryPresent(user.config, MANAGER_HANDLER_KEY)) console.log("自訂模型管理的開啟方式已被修改，保留目前的設定。");
  }
  if (manifest.managerMcpEntry) {
    const user = await readUserConfig();
    const entryEdit = managerMcpRollbackEdit(user.config, manifest.managerMcpEntry);
    if (entryEdit) edits.push(entryEdit);
    else if (managerEntryPresent(user.config, MANAGER_MCP_KEY)) console.log("自訂模型管理的 MCP 入口已被修改，保留目前的設定。");
  }
  if (useCodex) {
    await writeConfigEdits(edits);
    invalidatePickerCache();
  }
  stopService();
  removeServiceRegistration();

  ensureDirectory(archiveDir);
  try { archiveRelayImageSkill(archiveDir); } catch (error) {
    console.error(`中轉生圖技能未移動：${error.message}`);
  }
  archiveManagerShortcut(archiveDir);
  for (const path of serviceArchivePaths()) {
    if (path.startsWith(installRoot)) continue;
    if (existsSync(path)) renameSync(path, join(archiveDir, basename(path)));
  }
  if (!deferArchive) archiveInstallRoot(archiveDir);

  const removeKey = await deleteKeys(providers.length);
  if (removeKey) {
    for (const provider of providers) {
      deleteApiKey(provider.keychainService, provider.keychainAccount || "codex");
    }
    for (const item of backupKeys) {
      try { deleteApiKey(item.keychainService, item.keychainAccount); } catch { /* 留下一筆沒人用的憑證而已。 */ }
    }
  }
  return { archiveDir, keysDeleted: Boolean(removeKey), providerCount: providers.length };
}

// 只裝了網頁管理頁：還原 Codex 入口、移除捷徑，封存管理頁檔案。沒有路由器或 Key 要處理。
async function rollbackManagerOnly() {
  printHeading("移除網頁管理頁");
  console.log("尚未連接任何供應商，只會移除管理頁、捷徑與 Codex 裡的入口。");
  if (!(await confirm("是否繼續？", true))) return;
  const result = await uninstallManagerOnly();
  printHeading("移除完成");
  console.log(`管理頁檔案已封存至：${result.archiveDir}`);
  console.log(`請完全退出並重新打開 ${desktopAppName}。`);
}

async function uninstallManagerOnly({ deferArchive = false } = {}) {
  const record = readManagerRecord();
  const archiveDir = join(backupsRoot, `rollback-${timestamp()}`);
  const userConfigPath = join(codexHome, "config.toml");
  if (codexBin && existsSync(userConfigPath) && /^\s*["']?model_instructions_file["']?\s*=/m.test(readFileSync(userConfigPath, "utf8"))) {
    const user = await readUserConfig();
    const instructionEdit = preserveInstructionFile(user.config, archiveDir);
    if (instructionEdit) {
      configBackup(user.filePath);
      await writeConfigEdits([instructionEdit]);
    }
  }
  if (record.managerMcpEntry && codexBin) {
    const user = await readUserConfig();
    const entryEdit = managerMcpRollbackEdit(user.config, record.managerMcpEntry);
    if (entryEdit) await writeConfigEdits([entryEdit]);
    // 前一次回退已移除入口、只是搬目錄失敗時，再跑一次不該誤報「已被修改」。
    else if (managerEntryPresent(user.config, MANAGER_MCP_KEY)) console.log("自訂模型管理的 MCP 入口已被修改，保留目前的設定。");
  }
  ensureDirectory(archiveDir);
  archiveManagerShortcut(archiveDir);
  if (!deferArchive) archiveInstallRoot(archiveDir);
  return { archiveDir };
}

// 只裝管理頁時第一次執行安裝器：放好管理頁、捷徑與 Codex 入口，不安裝路由器、不改模型設定。
async function installManagerOnly() {
  ensureDirectory(installRoot);
  const record = readManagerRecord();
  writeJsonAtomic(managerRecordPath, { ...record, version: INSTALLER_VERSION,
    edition: resolveEdition(record, plusRequested), installedAt: record?.installedAt || new Date().toISOString() });
  const result = await installManagerLauncher();
  printManagerLauncher(result);
  return result;
}

async function updateManagerOnly() {
  const record = readManagerRecord();
  if (record?.version) assertInstallerNotOlder(record.version);
  printHeading("更新網頁管理頁");
  console.log(`版本：${record?.version || "未知"} → ${INSTALLER_VERSION}`);
  const result = await installManagerOnly();
  if (!result.ok) fail(result.message);
  printHeading("更新完成");
  return { version: INSTALLER_VERSION };
}

// --- 網頁管理介面 -------------------------------------------------------------
//
// ui 命令在本機開一個臨時網頁，背後呼叫的是與終端選單相同的函式：備份、寫入、重啟、
// 健康檢查與 Codex 模型清單驗證，失敗一律還原。一般啟動會交給獨立背景程序，
// 從頁面結束或閒置太久就結束；--foreground 可保留終端診斷，路由器本身不提供任何網頁。

const MANAGER_REPO_URL = "https://github.com/funkeyyou/codex-model-router";
const MANAGER_RELEASES_PAGE = `${MANAGER_REPO_URL}/releases`;
const releaseDownloadBase = (env.CODEX_MODEL_ROUTER_RELEASE_DOWNLOAD_URL || `${MANAGER_RELEASES_PAGE}/download`)
  .replace(/\/+$/, "");
const MANAGER_IDLE_MS = 20 * 60 * 1000;
const MANAGER_DRAFT_TTL_MS = 30 * 60 * 1000;
const MANAGER_SHORTCUT_NAME = "模型路由器";
const managerInstallerName = isWindows ? "codex-model-router.ps1" : "codex-model-router.sh";
const managerInstallerPath = join(installRoot, managerInstallerName);
const managerLockPath = join(installRoot, "manager.json");
const managerHandoffPath = join(installRoot, "manager-handoff.json");
// 管理頁的介面偏好（目前只有語言）。值由 manager.mjs 驗證；尚未安裝時只留在記憶體裡。
const managerPreferencesPath = join(installRoot, "manager-preferences.json");
let unsavedManagerPreferences = {};

function managerPreferences() {
  return {
    read() {
      try { return { ...JSON.parse(readFileSync(managerPreferencesPath, "utf8")), ...unsavedManagerPreferences }; }
      catch { return { ...unsavedManagerPreferences }; }
    },
    write(patch) {
      const next = { ...this.read(), ...patch };
      if (existsSync(installRoot)) {
        writeJsonAtomic(managerPreferencesPath, next);
        unsavedManagerPreferences = {};
      } else {
        unsavedManagerPreferences = next;
      }
      return next;
    },
  };
}
const MANAGER_HANDLER_KEY = "desktop.custom_file_handlers.model_router_manager";
const MANAGER_MCP_KEY = "mcp_servers.model_router_manager";
const managerMcpPath = join(installRoot, "manager-entry.mjs");
const managerLauncherPath = join(installRoot, isWindows ? "manager-open.js" : "manager-open.sh");
const managerIconPath = join(installRoot, "manager-icon.svg");
const MANAGER_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0d0b14"/><g fill="none" stroke="#a78bfa" stroke-width="4.6" stroke-linecap="round"><path d="M12 32h13"/><path d="M25 32c8 0 8-13.5 16.5-13.5"/><path d="M25 32h16.5"/><path d="M25 32c8 0 8 13.5 16.5 13.5"/></g><circle cx="46.5" cy="18.5" r="4.4" fill="#a78bfa"/><circle cx="46.5" cy="32" r="4.4" fill="#34d399"/><circle cx="46.5" cy="45.5" r="4.4" fill="#a78bfa"/></svg>\n';
// 記錄檔裡跟故障有關的前綴；ready、log-truncated 之類的例行訊息不顯示。
const MANAGER_LOG_KINDS = new Set([
  "error", "websocket-error", "catalog-refresh-failed", "request-too-large", "upstream-ws-cooldown", "auth-probe-grace",
]);

function delay(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

export function managerShortcutPath(platform = process.platform, {
  home = homeDir, appData = env.APPDATA, directory = env.CODEX_MODEL_ROUTER_SHORTCUT_DIR,
} = {}) {
  const windows = platform === "win32";
  const file = `${MANAGER_SHORTCUT_NAME}${windows ? ".lnk" : ".command"}`;
  if (directory) return (windows ? win32 : posix).join(directory, file);
  if (windows) {
    return win32.join(appData || win32.join(home, "AppData", "Roaming"),
      "Microsoft", "Windows", "Start Menu", "Programs", file);
  }
  return posix.join(home, "Applications", file);
}

// 不是預設位置的 CODEX_HOME／安裝目錄要寫進捷徑，否則雙擊時會找不到這份安裝。
function managerLaunchEnv() {
  const values = {};
  if (env.CODEX_HOME) values.CODEX_HOME = codexHome;
  if (env.CODEX_MODEL_ROUTER_HOME) values.CODEX_MODEL_ROUTER_HOME = installRoot;
  return values;
}

export function managerCommandFile({ installer, launchEnv = {} }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  return [
    "#!/bin/bash",
    "# 模型路由器：雙擊開啟網頁管理介面。由安裝器產生，刪除不影響路由器運作。",
    ...Object.entries(launchEnv).map(([name, value]) => `export ${name}=${quote(value)}`),
    `exec /bin/bash ${quote(installer)} ui`,
    "",
  ].join("\n");
}

// GUI 子系統的 wscript 啟動短期 PowerShell bootstrap，兩者都不顯示主控台。
// ui 完成背景交接後即返回；檔案輸入參數刻意忽略，開管理頁不會把來源檔案當成命令。
export function windowsManagerLauncher({ installer, launchEnv = {} }) {
  const literal = value => JSON.stringify(String(value)).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return [
    'var shell = new ActiveXObject("WScript.Shell");',
    'var processEnv = shell.Environment("PROCESS");',
    ...Object.entries(launchEnv).map(([name, value]) => `processEnv.Item(${literal(name)}) = ${literal(value)};`),
    'var powershell = shell.ExpandEnvironmentStrings("%SystemRoot%\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe");',
    `var command = '"' + powershell + '" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ' + ${literal(`"${installer}" ui`)};`,
    "var result = shell.Run(command, 0, true);",
    "WScript.Quit(result);",
    "",
  ].join("\r\n");
}

export function windowsShortcutScript({ shortcut, launcher, workingDirectory }) {
  const argumentsText = `//nologo //B //E:jscript "${launcher}"`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$path = ${psQuote(shortcut)}`,
    "$null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path)",
    // WSH 的 Save 在部分英文 Windows 上無法處理中文檔名。先寫 ASCII 名稱，再以
    // PowerShell 的 Unicode 檔案操作移到真正的捷徑名稱，失敗不留下臨時捷徑。
    "$temporary = Join-Path (Split-Path -Parent $path) ('codex-model-router-' + [Guid]::NewGuid().ToString('N') + '.lnk')",
    "try {",
    "$shell = New-Object -ComObject WScript.Shell",
    "$link = $shell.CreateShortcut($temporary)",
    "$link.TargetPath = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
    `$link.Arguments = ${psQuote(argumentsText)}`,
    `$link.WorkingDirectory = ${psQuote(workingDirectory)}`,
    `$link.Description = ${psQuote("開啟 模型路由器的網頁管理介面")}`,
    "$link.Save()",
    "Move-Item -LiteralPath $temporary -Destination $path -Force",
    "} finally {",
    "if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }",
    "}",
  ].join("\n");
}

// 安裝與更新成功後放一份安裝器到路由器目錄，並建立雙擊即可開啟管理頁的捷徑。
// 失敗只提醒，不影響路由器本身。測試模式沒指定捷徑目錄時不碰使用者的應用程式資料夾。
async function installManagerLauncher() {
  try {
    if (scriptPath && existsSync(scriptPath) && resolve(scriptPath) !== resolve(managerInstallerPath)) {
      // 先寫暫存檔再改名：正在執行舊副本的 bash 握著舊檔，不會讀到寫到一半的內容。
      const temporary = `${managerInstallerPath}.tmp-${process.pid}`;
      copyFileSync(scriptPath, temporary);
      chmodSync(temporary, 0o700);
      renameSync(temporary, managerInstallerPath);
    }
  } catch (error) {
    return { ok: false, message: `無法放置網頁管理介面用的安裝器副本（${error.message}）` };
  }
  const launchEnv = managerLaunchEnv();
  try {
    writeFileSync(managerLauncherPath, isWindows
      ? utf16leWithBom(windowsManagerLauncher({ installer: managerInstallerPath, launchEnv }))
      : managerCommandFile({ installer: managerInstallerPath, launchEnv }), { mode: isWindows ? 0o600 : 0o700 });
    chmodSync(managerLauncherPath, isWindows ? 0o600 : 0o700);
    writeFileSync(managerIconPath, MANAGER_ICON, { mode: 0o600 });
    writeFileSync(managerMcpPath, loadManagerEntrySource() + "\nawait serveManagerEntry(" + JSON.stringify({
      version: INSTALLER_VERSION, installer: managerInstallerPath,
      launchEnv: { CODEX_HOME: codexHome, CODEX_MODEL_ROUTER_HOME: installRoot },
    }) + ");\n", { mode: 0o600 });
  } catch (error) {
    return { ok: false, message: `無法建立管理頁啟動器（${error.message}）` };
  }
  const desktop = !codexBin || !codexIntegrationEnabled() || (testMode && env.CODEX_MODEL_ROUTER_TEST_MANAGER_ENTRY !== "1") ? null : await installManagerMcpEntry();
  if (testMode && !env.CODEX_MODEL_ROUTER_SHORTCUT_DIR) return { ok: true, shortcut: null, desktop };
  const shortcut = managerShortcutPath();
  try {
    if (isWindows) {
      powershell(windowsShortcutScript({ shortcut, launcher: managerLauncherPath, workingDirectory: installRoot }));
    } else {
      mkdirSync(dirname(shortcut), { recursive: true });
      writeFileSync(shortcut, managerCommandFile({ installer: managerInstallerPath, launchEnv }), { mode: 0o755 });
      chmodSync(shortcut, 0o755);
    }
    // Archive the legacy shortcut after the replacement is installed.
    const legacy = join(dirname(shortcut), `Codex 模型路由器${isWindows ? ".lnk" : ".command"}`);
    if (existsSync(legacy)) {
      const backup = join(backupsRoot, `manager-shortcut-${timestamp()}`);
      ensureDirectory(backup);
      renameSync(legacy, join(backup, basename(legacy)));
    }
    return { ok: true, shortcut, desktop };
  } catch (error) {
    return { ok: false, desktop, message: `無法建立網頁管理介面的捷徑（${error.message}）` };
  }
}

function printManagerLauncher(result) {
  if (result.ok && result.shortcut) console.log(`網頁管理介面：雙擊「${result.shortcut}」開啟。`);
  else if (result.ok) console.log(`網頁管理介面：執行 ${managerInstallerName} ui 開啟。`);
  else console.log(`注意：${result.message}；仍可執行安裝器的 ui 命令開啟網頁管理介面。`);
  if (result.desktop?.ok) console.log("Codex 介面入口：重新開啟 Codex 後，點擊介面中的「自訂模型管理」（依版本顯示在頂部或側邊欄）。");
  else if (result.desktop) console.log(`Codex 介面入口未加入：${result.desktop.message}`);
}

export function managerMcpConfig({ node = nodeBin || process.execPath, entry = managerMcpPath, revision = null } = {}) {
  return { command: node, args: [entry, ...(revision ? ["--revision", revision] : [])], startup_timeout_sec: 10 };
}

const sameHandler = (left, right) => isDeepStrictEqual(left ?? null, right ?? null);

// 只撤回仍由本工具管理的這一個項目，不碰使用者後來修改的啟動器或偏好的編輯器。
export function managerHandlerRollbackEdit(config, record) {
  if (!record?.installed || !sameHandler(deepGet(config, MANAGER_HANDLER_KEY).value, record.installed)) return null;
  return { keyPath: MANAGER_HANDLER_KEY, value: record.previous ?? null };
}

export function managerMcpRollbackEdit(config, record) {
  if (!record?.installed || !sameHandler(deepGet(config, MANAGER_MCP_KEY).value, record.installed)) return null;
  return { keyPath: MANAGER_MCP_KEY, value: record.previous ?? null };
}

export function managerEntryPresent(config, keyPath) {
  return deepGet(config, keyPath).value != null;
}

async function installManagerMcpEntry() {
  try {
    const user = await readUserConfig();
    // 回退資料寫在完整安裝的 install.json；只裝管理頁時寫在 manager-install.json。
    const recordPath = readManifest() ? manifestPath : managerRecordPath;
    const manifest = readManifest() || readManagerRecord();
    if (!manifest) fail("請先安裝 模型路由器。");
    // 入口程式改變時，MCP 設定的識別也改變，客戶端不能繼續使用先前的連線快取。
    const revision = createHash("sha256").update(loadManagerEntrySource()).digest("hex").slice(0, 12);
    const installed = managerMcpConfig({ revision });
    const current = deepGet(user.config, MANAGER_MCP_KEY).value;
    const previous = manifest.managerMcpEntry;
    if (current != null && !sameHandler(current, previous?.installed)) {
      return { ok: false, message: "model_router_manager 名稱已有其他 MCP 設定，已保留原設定。" };
    }
    const legacyEdit = managerHandlerRollbackEdit(user.config, manifest.managerFileHandler);
    if (sameHandler(current, installed) && previous && !legacyEdit) return { ok: true };
    configBackup(user.filePath);
    // 先記錄恢復資料，途中中斷時仍能用 rollback 還原這一個設定項。
    const updatedManifest = { ...manifest, managerMcpEntry: { key: MANAGER_MCP_KEY, installed,
      previous: previous ? previous.previous : current } };
    writeJsonAtomic(recordPath, updatedManifest);
    await writeConfigEdits([{ keyPath: MANAGER_MCP_KEY, value: installed }, ...(legacyEdit ? [legacyEdit] : [])]);
    const verified = await readUserConfig();
    if (!sameHandler(deepGet(verified.config, MANAGER_MCP_KEY).value, installed)) fail("Codex MCP 入口未成功寫入。");
    if (legacyEdit) {
      delete updatedManifest.managerFileHandler;
      writeJsonAtomic(recordPath, updatedManifest);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error.message };
  }
}

async function setupManagerEntry() {
  if (!readManifest() && !readManagerRecord()) fail("請先安裝 模型路由器或網頁管理頁。");
  const result = await installManagerLauncher();
  printManagerLauncher(result);
  if (!result.ok || result.desktop?.ok === false) fail("管理頁入口未完整安裝，請依上方訊息處理。");
}

function archiveManagerShortcut(archiveDir) {
  const shortcut = managerShortcutPath();
  if (!existsSync(shortcut)) return;
  const target = join(archiveDir, basename(shortcut));
  try {
    renameSync(shortcut, target);
  } catch {
    try {
      copyFileSync(shortcut, target);
      rmSync(shortcut, { force: true });
    } catch (error) {
      console.error(`網頁管理介面的捷徑未移除：${error.message}`);
    }
  }
}

function managerUrl(port, token) {
  return `http://127.0.0.1:${port}/#t=${encodeURIComponent(token)}`;
}

function readManagerLock() {
  try {
    return JSON.parse(readFileSync(managerLockPath, "utf8"));
  } catch {
    return null;
  }
}

function removeManagerLock(token) {
  if (readManagerLock()?.token === token) rmSync(managerLockPath, { force: true });
}

async function managerAlive(lock) {
  if (!Number.isInteger(lock?.port) || typeof lock?.token !== "string") return false;
  try {
    const response = await fetchWithTimeout(`http://127.0.0.1:${lock.port}/api/ping`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-router-manager-token": lock.token },
      body: "{}",
    }, 1500);
    return response.ok;
  } catch {
    return false;
  }
}

// 從終端更新時，已開著的網頁管理介面仍在跑舊程式（只有頁面會讀到新版），新功能的
// 按鈕因此不會出現。請它以已安裝的新版重新啟動；網址與權杖不變，進行中的操作會被拒絕而保留。
async function restartRunningManagerAfterUpdate() {
  const lock = readManagerLock();
  if (!lock || lock.pid === process.pid || !(await managerAlive(lock))) return;
  try {
    const response = await fetchWithTimeout(`http://127.0.0.1:${lock.port}/api/restart`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-router-manager-token": lock.token },
      body: "{}",
    }, 3000);
    console.log(response.ok
      ? "已讓開著的網頁管理介面改用新版本重新啟動，重新整理頁面即可。"
      : "網頁管理介面還有操作在進行，未自動重新啟動；完成後請從頁面結束管理頁再重新開啟。");
  } catch {
    console.log("無法通知開著的網頁管理介面，請從頁面結束管理頁再重新開啟。");
  }
}

function openBrowser(url) {
  try {
    const child = isWindows
      ? spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true })
      : spawn("/usr/bin/open", [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// 非同步版的 shell()：等待外部程式期間管理頁仍要能回應網頁的輪詢。
function commandOutput(command, args, { timeoutMs = 30000, environment = env } = {}) {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(command, args, { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolvePromise({ status: null, stdout, stderr: error.message });
      return;
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ status: null, stdout, stderr: error.message });
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

// --- 重新啟動桌面版（僅 macOS）-------------------------------------------------

// Codex 執行檔在桌面版的 App bundle 裡（可能還包了一層 CodexCLI.app），取最外層的那個。
export function desktopAppBundle(binaryPath) {
  if (typeof binaryPath !== "string") return null;
  const index = binaryPath.indexOf(".app/");
  return index < 0 ? null : binaryPath.slice(0, index + 4);
}

let cachedDesktopApp;
function desktopApp() {
  if (cachedDesktopApp !== undefined) return cachedDesktopApp;
  cachedDesktopApp = null;
  // Windows 的桌面版是 MSIX 應用程式，無法安全地從外部結束再開啟，改請使用者手動重開。
  if (process.platform !== "darwin") return cachedDesktopApp;
  // 測試時絕不能碰到真的桌面版，只認明確指定的測試用 App。
  const override = env.CODEX_MODEL_ROUTER_DESKTOP_APP;
  if (testMode && !override) return cachedDesktopApp;
  const candidates = override
    ? [override]
    : [desktopAppBundle(readManifest()?.codexBin), desktopAppBundle(codexBin), "/Applications/ChatGPT.app"];
  for (const app of new Set(candidates.filter(Boolean))) {
    const plist = join(app, "Contents", "Info.plist");
    if (!existsSync(plist)) continue;
    const result = shell("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist], { allowFailure: true });
    const bundleId = (result.stdout || "").trim();
    if (result.status === 0 && /^[A-Za-z0-9.-]{3,200}$/.test(bundleId)) {
      cachedDesktopApp = { path: app, bundleId, name: basename(app, ".app") };
      break;
    }
  }
  return cachedDesktopApp;
}

// 跨桌面版生命週期的工作由獨立程序執行。macOS 交給 launchd，避免退出 ChatGPT 時
// 一起殺掉由 Codex 啟動的工具程序；啟動資料只放在權限 600 的短期檔案，不放入命令列。
async function startManagerBackgroundTask(spec) {
  const id = randomUUID();
  const workerPath = join(installRoot, `manager-worker-${id}.mjs`);
  const specPath = join(installRoot, `manager-worker-${id}.json`);
  const statusPath = join(installRoot, `manager-worker-${id}.status.json`);
  const workerLogPath = join(installRoot, "manager-worker.log");
  const launchLabel = process.platform === "darwin" && !testMode
    ? `com.openai.codex.model-router.worker.${installHash}.${id}` : null;
  writeFileSync(workerPath, loadManagerSource() + "\nawait runBackgroundTask(process.argv[2]);\n", { mode: 0o600 });
  writeJsonAtomic(specPath, { ...spec, workerPath, statusPath, launchLabel });
  if (existsSync(workerLogPath) && statSync(workerLogPath).size > 5 * 1024 * 1024) writeFileSync(workerLogPath, "", { mode: 0o600 });
  const logFd = openSync(workerLogPath, "a", 0o600);
  try {
    if (launchLabel) {
      const started = await commandOutput("/bin/launchctl", ["submit", "-l", launchLabel,
        "-o", workerLogPath, "-e", workerLogPath, "--", process.execPath, workerPath, specPath]);
      if (started.status !== 0) fail(`無法啟動獨立管理程序（${terminalSafeText(started.stderr, 200) || "未知錯誤"}）。`);
    } else {
      const child = spawn(process.execPath, [workerPath, specPath], { detached: true, stdio: ["ignore", logFd, logFd], windowsHide: true });
      await new Promise((resolvePromise, rejectPromise) => { child.once("spawn", resolvePromise); child.once("error", rejectPromise); });
      child.unref();
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const state = readManagerWorkerStatus(statusPath);
      if (state?.status === "failed") fail(state.error);
      if (state) return { statusPath, logPath: workerLogPath };
      await delay(100);
    }
    fail(`獨立管理程序沒有啟動，請查看 ${workerLogPath}。`);
  } catch (error) {
    if (launchLabel) await commandOutput("/bin/launchctl", ["remove", launchLabel], { timeoutMs: 5000 });
    for (const file of [workerPath, specPath, statusPath]) rmSync(file, { force: true });
    throw error;
  } finally {
    closeSync(logFd);
  }
}

function readManagerWorkerStatus(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

async function restartDesktopApp() {
  const app = desktopApp();
  if (!app) fail(`找不到可重新啟動的桌面版應用程式，請手動完全退出並重新打開 ${desktopAppName}。`);
  const worker = await startManagerBackgroundTask({ kind: "desktop", app });
  const deadline = Date.now() + 150000;
  let messageCount = 0;
  while (Date.now() < deadline) {
    const state = readManagerWorkerStatus(worker.statusPath);
    const messages = state?.messages || [];
    for (const message of messages.slice(messageCount)) console.log(message);
    messageCount = messages.length;
    if (state?.status === "failed") { rmSync(worker.statusPath, { force: true }); fail(state.error); }
    if (state?.status === "succeeded") { rmSync(worker.statusPath, { force: true }); return state.result; }
    await delay(200);
  }
  fail(`桌面版重啟仍未完成，請查看 ${worker.logPath}。`);
}

// 更新後重啟桌面版失敗不該讓整個更新被標成失敗：路由器已經是新版了。
async function restartDesktopAfter(result) {
  try {
    await restartDesktopApp();
    return { ...result, desktopRestarted: true, restartDesktop: false };
  } catch (error) {
    console.error(error.message);
    return { ...result, desktopError: error.message };
  }
}

// --- 一鍵更新 -------------------------------------------------------------------

export function parseSha256Sums(text) {
  const sums = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(line);
    if (match) sums[match[2]] = match[1].toLowerCase();
  }
  return sums;
}

// 雜湊之外再看內容：格式、版本號與必要的內嵌段落。標記名稱拼接而成，
// 免得這段原始碼自己被當成標記行。
export function verifyInstallerScript(content, version, platform = process.platform) {
  const text = Buffer.from(content).toString("utf8");
  const windows = platform === "win32";
  if (windows ? !text.startsWith("\uFEFF") : !text.startsWith("#!/bin/bash\n")) {
    fail("下載的檔案不是預期的安裝器格式，已停止更新。");
  }
  const normalized = text.replaceAll("\r\n", "\n");
  if (!normalized.includes(`\nconst INSTALLER_VERSION = "${version}";\n`)) {
    fail(`下載的安裝器不是 ${version} 版，已停止更新。`);
  }
  for (const name of ["INSTALLER_JS", "ROUTER_JS", "EMBEDDED"]) {
    if (!normalized.includes(`\n__CODEX_MODEL_ROUTER_${name}__\n`)) fail("下載的安裝器不完整，已停止更新。");
  }
}

async function downloadReleaseAsset(version, name, limit) {
  const url = `${releaseDownloadBase}/v${version}/${name}`;
  try {
    return await downloadPublicGithubFile(url, { limit });
  } catch (error) {
    if (error.message.includes("HTTP 404")) {
      fail(`GitHub 上還沒有 v${version} 的發佈檔案（可能仍在建立中），請稍後再試。`);
    }
    throw error;
  }
}

// 由新版安裝器自己執行 update：換掉路由器程式碼、重啟服務、更新安裝器副本與捷徑。
function runDownloadedUpdate(path) {
  const childEnv = { ...env };
  for (const name of ["CODEX_MODEL_ROUTER_SCRIPT_PATH", "CODEX_MODEL_ROUTER_UI_TOKEN", "CODEX_MODEL_ROUTER_UI_NO_OPEN"]) {
    delete childEnv[name];
  }
  // 本行程正在用的 Node 已確定可用；交給新版安裝器優先使用，不必再靠 PATH 找。
  childEnv.CODEX_MODEL_ROUTER_NODE_BIN = process.execPath;
  const [command, args] = isWindows
    ? ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path, "update"]]
    : ["/bin/bash", [path, "update"]];
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child.stdout.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.once("error", rejectPromise);
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      child.stdout.destroy();
      child.stderr.destroy();
      resolvePromise(code);
    };
    child.once("close", done);
    // Windows 上新版安裝器啟動的長駐程序會繼承這條輸出管線，close 要等它們全部結束才觸發，
    // 管理頁就一直停在「更新中」。以 exit 為準，留一秒收完剩餘輸出。
    child.once("exit", (code) => setTimeout(() => done(code), 1000));
  });
}

async function managerUpdate({ restartDesktop = false } = {}) {
  const catalog = await loadReleaseCatalog({ force: true });
  const latest = catalog.latest;
  const installed = (readManifest() || readManagerRecord())?.version || null;
  if (compareVersions(latest, installed) !== 1) fail(`已是最新版本（${installed || INSTALLER_VERSION}）。`);
  console.log(`正在從 GitHub 下載 v${latest} 的安裝器與 SHA256SUMS…`);
  const sums = parseSha256Sums((await downloadReleaseAsset(latest, "SHA256SUMS", 64 * 1024)).toString("utf8"));
  const expected = sums[managerInstallerName];
  if (!expected) fail("SHA256SUMS 裡沒有安裝器的雜湊，已停止更新。");
  const content = await downloadReleaseAsset(latest, managerInstallerName, 16 * 1024 * 1024);
  if (createHash("sha256").update(content).digest("hex") !== expected) {
    fail("下載的安裝器與 SHA256SUMS 不符，已停止更新。");
  }
  verifyInstallerScript(content, latest);
  console.log("雜湊與版本核對通過，開始更新。\n");
  const directory = mkdtempSync(join(tmpdir(), "codex-model-router-update-"));
  try {
    const target = join(directory, managerInstallerName);
    writeFileSync(target, content, { mode: 0o700 });
    // 新版安裝器在另一個行程裡也會呼叫 Codex；更新期間本行程不另外啟動 Codex。
    const code = await withCodexLock(() => runDownloadedUpdate(target));
    if (code !== 0) fail(`更新沒有完成（結束代碼 ${code}），已保留或還原原本的版本。`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const result = { version: latest, managerRestart: existsSync(managerInstallerPath), restartDesktop: codexIntegrationEnabled() };
  // 先由新版管理程序接手，再重啟桌面版；不能在此關掉承載舊程序的 ChatGPT。
  if (restartDesktop && codexIntegrationEnabled()) {
    if (!result.managerRestart) fail("路由器已更新，但找不到管理頁安裝器副本，請手動重新開啟桌面版。");
    result.desktopRestartRequested = true;
  }
  return result;
}

// 這個管理頁本身就是較新的安裝器（例如剛下載還沒執行 update）：直接在本行程執行 update。
async function managerApplyLocalUpdate({ restartDesktop = false } = {}) {
  const installed = readManifest()?.version || null;
  if (compareVersions(INSTALLER_VERSION, installed) !== 1) fail("這個管理頁沒有比已安裝的版本新，不需要套用。");
  await update();
  return { version: INSTALLER_VERSION, managerRestart: true, restartDesktop: codexIntegrationEnabled(),
    ...(restartDesktop && codexIntegrationEnabled() ? { desktopRestartRequested: true } : {}) };
}

// --- 網頁管理介面的讀取與操作 -----------------------------------------------------

let managerConfigHintsPromise = null;
let managerConfigHintsAt = 0;

// config.toml 裡會影響模型頁顯示的兩個值：全域預設模型與全域上下文。讀它要開一個
// Codex app-server，因此在背景讀、快取一分鐘。
export function codexConfigForcesMultiAgentV2(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { section = header[1].trim(); continue; }
    if (section === "features" && /^multi_agent_v2\s*=\s*true\b/.test(line)) return true;
    if (section === "features.multi_agent_v2" && /^enabled\s*=\s*true\b/.test(line)) return true;
    if (section === "" && /^features\s*=\s*\{[^}]*multi_agent_v2\s*=\s*(?:true|\{[^}]*enabled\s*=\s*true)/.test(line)) return true;
  }
  return false;
}

function readLocalCodexMultiAgentV2Override() {
  try {
    const file = join(codexHome, "config.toml");
    return existsSync(file) ? codexConfigForcesMultiAgentV2(readFileSync(file, "utf8")) : false;
  } catch {
    return false;
  }
}

// --- 本地迴環系統代理自檢（偵測 Clash 等代理劫持 127.0.0.1）---------------------
//
// Codex 底層 reqwest 會跟隨系統代理：macOS 不讀「不使用代理的主機」，
// Windows 不認 127.* 寫法，可能把發往 127.0.0.1 的請求送去遠端代理並回空 502。
const LOOPBACK_PROBE_TTL_MS = 15_000;
const LOOPBACK_PROBE_MAX_BYTES = 256 * 1024;
let loopbackProbeCache = { port: null, checkedAt: 0, result: null };

function parseProxyUrlCandidate(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : parsed.protocol.startsWith("socks") ? 1080 : 80));
    return { url: `${parsed.protocol}//${parsed.hostname}:${port}`, protocol: parsed.protocol, host: parsed.hostname, port };
  } catch {
    return null;
  }
}

function noProxyBypassesLoopback(noProxyRaw, platform = process.platform) {
  const tokens = String(noProxyRaw || "").split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return { bypassed: false, wildcard127: false };
  let wildcard127 = false;
  for (const token of tokens) {
    if (token === "*" || token === "127.0.0.1" || token === "127.0.0.0/8" || token === "<local>") {
      return { bypassed: true, wildcard127: false };
    }
    if (token === "127.*" || token === "127.0.*" || token === "127.0.0.*") wildcard127 = true;
  }
  // Windows 系統代理與 reqwest 常不認 127.* 寫法，只在明確列 127.0.0.1 時視為安全繞過。
  return { bypassed: platform !== "win32" && wildcard127 ? false : false, wildcard127 };
}

export function detectSystemLoopbackProxy({ envMap = env, platform = process.platform, scutilOutput = null, winRegOutput = null } = {}) {
  const envProxy = envMap.HTTP_PROXY || envMap.http_proxy || envMap.ALL_PROXY || envMap.all_proxy;
  if (envProxy) {
    const noProxy = noProxyBypassesLoopback(envMap.NO_PROXY || envMap.no_proxy, platform);
    if (!noProxy.bypassed) {
      const parsed = parseProxyUrlCandidate(envProxy);
      if (parsed) {
        return {
          source: "env", ...parsed,
          note: noProxy.wildcard127 ? "NO_PROXY 裡的 127.* 不被 reqwest 識別，建議明確寫 127.0.0.1" : null,
        };
      }
    }
  }
  if (platform === "darwin") {
    const text = scutilOutput ?? (() => {
      try { return spawnSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 }).stdout || ""; } catch { return ""; }
    })();
    const httpEnabled = /HTTPEnable\s*:\s*1\b/.test(text);
    const httpHost = /HTTPProxy\s*:\s*(\S+)/.exec(text)?.[1];
    const httpPort = Number(/HTTPPort\s*:\s*(\d+)/.exec(text)?.[1]);
    if (httpEnabled && httpHost && httpPort > 0) {
      return {
        source: "macos-system", protocol: "http:", host: httpHost, port: httpPort,
        url: `http://${httpHost}:${httpPort}`,
        note: "macOS 上的 reqwest 不讀取系統「不使用代理的主機」例外清單",
      };
    }
  } else if (platform === "win32") {
    const text = winRegOutput ?? (() => {
      try {
        return spawnSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
          { encoding: "utf8", timeout: 1500, windowsHide: true }).stdout || "";
      } catch { return ""; }
    })();
    if (/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(text)) {
      const rawServer = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(text)?.[1]?.trim() || "";
      const rawOverride = /ProxyOverride\s+REG_SZ\s+(.+)/i.exec(text)?.[1]?.trim() || "";
      const noProxy = noProxyBypassesLoopback(rawOverride, "win32");
      if (!noProxy.bypassed && rawServer) {
        const httpPart = rawServer.includes("=")
          ? rawServer.split(";").find((seg) => /^http=/i.test(seg.trim()))?.split("=")[1]
          : rawServer;
        const parsed = parseProxyUrlCandidate(httpPart);
        if (parsed) {
          return {
            source: "windows-system", ...parsed,
            note: noProxy.wildcard127 ? "Windows 代理例外清單的 127.* 不被 reqwest 識別，請明確加入 127.0.0.1" : null,
          };
        }
      }
    }
  }
  return null;
}

function sendHttpProxyProbe(proxyHost, proxyPort, targetPort, timeoutMs = 2000) {
  return new Promise((resolvePromise) => {
    // 直接連到指定代理，使用絕對網址，讓 Node 處理 chunked 與 Content-Length 分幀。
    const target = `127.0.0.1:${targetPort}`;
    const req = httpRequest({
      host: proxyHost, port: proxyPort, agent: false,
      method: "GET", path: `http://${target}/healthz`,
      headers: { Host: target, Connection: "close" },
    });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolvePromise(value);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), timeoutMs);
    req.once("error", (error) => finish({ ok: false, reason: error?.code || error?.message || "connect_error" }));
    req.once("response", (res) => {
      const status = res.statusCode;
      res.once("error", () => finish({ ok: false, status, reason: "unexpected_response" }));
      if (status !== 200) {
        finish({ ok: false, status, reason: `http_${status}` });
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > LOOPBACK_PROBE_MAX_BYTES) {
          finish({ ok: false, reason: "unexpected_response" });
          return;
        }
        chunks.push(chunk);
      });
      res.once("end", () => {
        if (settled) return;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8").trim());
          if (parsed?.status === "ok" && parsed?.claudeDesktopGateway === true) {
            finish({ ok: true, status });
            return;
          }
        } catch {}
        finish({ ok: false, status, reason: "not_router" });
      });
    });
    req.end();
  });
}

export async function probeLoopbackProxy(port, { force = false, detected = undefined, probeFn = null } = {}) {
  if (!Number.isInteger(port) || port <= 0) return { ok: true, proxyUrl: null };
  if (!force && detected === undefined && !probeFn && loopbackProbeCache.port === port &&
      Date.now() - loopbackProbeCache.checkedAt < LOOPBACK_PROBE_TTL_MS && loopbackProbeCache.result) {
    return loopbackProbeCache.result;
  }
  const proxy = detected !== undefined ? detected : detectSystemLoopbackProxy();
  if (!proxy) {
    const okResult = { ok: true, proxyUrl: null, source: null };
    if (detected === undefined && !probeFn) loopbackProbeCache = { port, checkedAt: Date.now(), result: okResult };
    return okResult;
  }
  if (proxy.protocol !== "http:") {
    return {
      ok: true, proxyUrl: proxy.url, source: proxy.source, note: proxy.note || null,
    };
  }
  const runProbe = probeFn || sendHttpProxyProbe;
  const checked = await runProbe(proxy.host, proxy.port, port, 2000);
  const result = checked.ok
    ? { ok: true, proxyUrl: proxy.url, source: proxy.source }
    : {
      ok: false,
      proxyUrl: proxy.url,
      source: proxy.source,
      status: checked.status ?? null,
      reason: checked.reason || "intercepted",
      note: proxy.note || null,
    };
  if (detected === undefined && !probeFn) loopbackProbeCache = { port, checkedAt: Date.now(), result };
  return result;
}

function managerConfigHints(force = false) {
  if (!codexIntegrationEnabled() || !codexBin) return Promise.resolve(null);
  if (!managerConfigHintsPromise || force || Date.now() - managerConfigHintsAt > 60000) {
    managerConfigHintsAt = Date.now();
    managerConfigHintsPromise = readUserConfig().then(({ config }) => {
      const contextWindow = Number(config.model_context_window);
      return {
        model: typeof config.model === "string" ? config.model : null,
        modelContextWindow: config.model_context_window != null && Number.isFinite(contextWindow) ? contextWindow : null,
        defaultSubagentModel: typeof config?.agents?.default_subagent_model === "string" ? config.agents.default_subagent_model : null,
        defaultSubagentReasoningEffort: typeof config?.agents?.default_subagent_reasoning_effort === "string" ? config.agents.default_subagent_reasoning_effort : null,
        forcesMultiAgentV2: readLocalCodexMultiAgentV2Override(),
      };
    }).catch(() => null);
  }
  return managerConfigHintsPromise;
}

async function routerHealth(port) {
  if (!Number.isInteger(port) || port <= 0) return { ok: false, error: "沒有可用的連接埠設定" };
  try {
    const response = await fetchWithTimeout(`http://127.0.0.1:${port}/healthz`, {}, 1500);
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const health = await response.json();
    return {
      ok: health.status === "ok", status: health.status ?? null, version: health.version ?? null,
      claudeDesktopGateway: health.claudeDesktopGateway === true,
      uptimeSeconds: health.uptimeSeconds ?? null, stats: health.stats || {},
      keyPools: health.keyPools && typeof health.keyPools === "object" ? health.keyPools : {},
      classicSubagents: health.classicSubagents === true,
      claudeRefusalAutoContinue: health.claudeRefusalAutoContinue === true,
      quotaProtection: health.quotaProtection && typeof health.quotaProtection === "object" ? health.quotaProtection : null,
      privacyFilter: health.privacyFilter && typeof health.privacyFilter === "object" ? health.privacyFilter : null,
    };
  } catch (error) {
    return { ok: false, error: error?.name === "AbortError" ? "逾時" : (error?.cause?.code || error?.message || "無法連線") };
  }
}

function routeTransport(route) {
  if (route.transport === "combo") return "combo";
  if (route.transport === "antigravity-cli") return route.transport;
  if (route.transport === "claude-cli") return "claude-cli";
  if (route.translate === "anthropic") return "anthropic";
  if (route.translate === "chat") return "chat";
  return "responses";
}

function summarizeRoute(route) {
  return {
    slug: route.pickerSlug, displayName: route.displayName || route.upstreamModel,
    upstreamModel: route.upstreamModel, efforts: Array.isArray(route.efforts) ? route.efforts : [],
  };
}

function managerWriteGuard() {
  const manifest = readManifest();
  if (!manifest) return "尚未安裝路由器，請先在管理頁完成首次設定。";
  const comparison = compareVersions(INSTALLER_VERSION, manifest.version);
  if (comparison != null && comparison < 0) {
    return `路由器已是 ${manifest.version}，這個管理頁仍是 ${INSTALLER_VERSION}；請關閉管理頁後重新開啟。`;
  }
  if (comparison != null && comparison > 0) {
    return `這個管理頁是 ${INSTALLER_VERSION}，路由器仍是 ${manifest.version}；請先從左上角的版本選單套用新版本。`;
  }
  return null;
}

function assertManagerWritable() {
  const blocked = managerWriteGuard();
  if (blocked) fail(blocked);
}

async function managerState() {
  const manifest = readManifest();
  if (!manifest) {
    const desktop = desktopApp();
    const record = readManagerRecord();
    return {
      installed: false, managerOnly: Boolean(record), edition: resolveEdition(record), platform: process.platform,
      versions: { manager: INSTALLER_VERSION, installed: terminalSafeText(record?.version, 32) || null },
      setupBlocked: null,
      codex: { available: Boolean(codexBin), connected: false },
      quotaMode: codexBin ? quotaModeStatus() : null,
      providerPresets: PROVIDER_PRESETS, providers: [], models: [],
      desktop: { name: desktop?.name || desktopAppName, canRestart: codexIntegrationEnabled() && Boolean(desktop) },
    };
  }
  const settings = readSettingsIfExists();
  const catalog = readCatalogIfExists();
  const providers = installedProviders(settings, manifest);
  const routes = Array.isArray(settings.routes) ? settings.routes : (Array.isArray(manifest.routes) ? manifest.routes : []);
  const catalogModels = Array.isArray(catalog?.models) ? catalog.models : [];
  const position = new Map(catalogModels.map((model, index) => [model.slug, index]));
  const entries = new Map(catalogModels.map((model) => [model.slug, model]));
  const port = Number(settings.port ?? manifest.port);
  const [health, hints, loopbackProxy] = await Promise.all([
    routerHealth(port),
    Promise.race([managerConfigHints(), delay(2500).then(() => undefined)]),
    !testMode && Number.isInteger(port) && port > 0 ? probeLoopbackProxy(port).catch(() => null) : Promise.resolve(null),
  ]);
  let keyPool = { providers: {} };
  try { keyPool = readKeyPoolFile(); } catch { /* 清單損壞時照常顯示其他資料。 */ }
  const models = routes.map((route) => {
    const entry = entries.get(route.pickerSlug);
    const context = positiveNumber(Number(entry?.context_window ?? route.contextWindow));
    const outputConfigurable = routeUsesOutputSetting(route);
    const outputCap = outputConfigurable ? positiveNumber(route.maxOutputTokens) : null;
    return {
      slug: route.pickerSlug,
      displayName: entry?.display_name || route.displayName || route.upstreamModel,
      upstreamModel: route.upstreamModel,
      providerId: routeProviderId(route),
      transport: routeTransport(route),
      protocol: route.protocol || "auto",
      predictionModel: route.predictionModel || null,
      suggestionsModel: route.suggestionsModel || null,
      // 與 router.mjs 的 backgroundModelFor 同步移除 Gemini 例外。
      defaultPredictionModel: /(?:^|\/)gemini(?:[-/]|$)/i.test(route.upstreamModel || "") ? "official" : "codex",
      efforts: Array.isArray(route.efforts) ? route.efforts : [],
      defaultEffort: entry?.default_reasoning_level || null,
      contextWindow: context,
      // configured：探測、新增時的預設值或手動修改；template：沿用官方模型模板，未實測。
      contextSource: positiveNumber(route.contextWindow) ? "configured" : context ? "template" : null,
      // 只有 Claude 路由會送出輸出上限；其他介面為 null，由上游決定。
      outputConfigurable,
      outputTokens: routeOutputLimit(route),
      outputCap,
      // API 路由的上限是新增時上游回報的值，修改不能超過；CLI 路由的上限可以一起調整。
      outputCapFixed: outputConfigurable && route.transport !== "claude-cli" && Boolean(outputCap),
      // Fast：選擇器是否顯示（依模型目錄）、能否在管理頁切換與偵測、上次偵測結果與是否手動設定。
      fast: Array.isArray(entry?.additional_speed_tiers) && entry.additional_speed_tiers.includes("fast"),
      fastConfigurable: fastConfigurable(route),
      fastProbe: typeof route.fastProbe === "string" ? route.fastProbe : null,
      fastManual: route.fastManual === true,
      // WebSocket：能否切換、是否開啟、上次偵測結果與是否手動設定。
      webSocketConfigurable: webSocketConfigurable(route),
      webSocket: webSocketConfigurable(route) && route.webSocket === true,
      webSocketProbe: typeof route.webSocketProbe === "string" ? route.webSocketProbe : null,
      webSocketManual: route.webSocketManual === true,
      effortsConfigurable: effortsConfigurable(route),
      modeEfforts: modeEffortsFor(route),
      nativePersistent: canUseNativePersistent(route),
      fixedEffort: route.transport === "antigravity-cli"
        ? (route.efforts.length ? null : fixedReasoningEffort(route.defaultCliModel)) : fixedReasoningEffort(route.upstreamModel),
      effortsManual: route.effortsManual === true,
      inCatalog: Boolean(entry),
      ...(route.transport === "combo" ? { combo: {
        planner: { slug: route.combo?.planner?.slug || null, effort: route.combo?.planner?.effort || null },
        executor: { slug: route.combo?.executor?.slug || null },
        review: COMBO_REVIEW_LEVELS.includes(route.combo?.review) ? route.combo.review : "off",
        delegation: route.combo?.delegation === "router" ? "router" : "subagent",
        instructions: typeof route.combo?.instructions === "string" ? route.combo.instructions
          : typeof route.combo?.criteria === "string" ? route.combo.criteria : "",
      } } : {}),
    };
  }).sort((left, right) => (position.get(left.slug) ?? Number.MAX_SAFE_INTEGER) -
    (position.get(right.slug) ?? Number.MAX_SAFE_INTEGER));
  let imagegen;
  try {
    const config = relayConfig();
    imagegen = config ? { models: config.models || [], providerId: config.providerId ?? DEFAULT_PROVIDER_ID } : null;
  } catch (error) {
    imagegen = { error: error.message };
  }
  const desktop = desktopApp();
  const shortcut = managerShortcutPath();
  const edition = resolveEdition(manifest);
  return {
    installed: true, edition,
    codex: { available: Boolean(codexBin), connected: codexIntegrationEnabled(manifest) },
    platform: process.platform,
    versions: {
      manager: INSTALLER_VERSION,
      installed: terminalSafeText(manifest.version, 32) || null,
      router: health.version || null,
    },
    writeBlocked: managerWriteGuard(),
    router: { port, ...health },
    providers: providers.map((provider, index) => ({
      id: provider.id, name: provider.name || null, modelPrefix: provider.modelPrefix || null,
      baseUrl: provider.baseUrl || null, apiRoot: provider.apiRoot || null, primary: index === 0,
      modelCount: routes.filter((route) => routeProviderId(route) === provider.id).length,
      keyStored: env.CODEX_MODEL_ROUTER_TEST_API_KEY ? true : keychainHas(provider.keychainService),
      backupKeys: backupKeysOf(keyPool, provider.id).map((item) => ({ id: item.id, tail: item.tail, addedAt: item.addedAt,
        modelCount: Array.isArray(item.models) ? item.models.length : null })),
      keyPool: health.keyPools?.[provider.id] || null,
    })),
    models,
    officialModelCount: catalogModels.filter((model) => !String(model.slug).startsWith("custom/")).length,
    providerPresets: PROVIDER_PRESETS,
    customModelOrder: settings.customModelOrder === "manual" ? "manual" : "auto",
    quotaMode: codexIntegrationEnabled() ? quotaModeStatus() : null,
    hideOfficialModels: settings.hideOfficialModels === true,
    classicSubagents: settings.classicSubagents === true,
    claudeRefusalAutoContinue: settings.claudeRefusalAutoContinue === true,
    forcesMultiAgentV2: readLocalCodexMultiAgentV2Override(),
    quotaProtection: normalizeQuotaProtectionSetting(settings.quotaProtection),
    privacyFilter: normalizePrivacyFilterSetting(settings.privacyFilter),
    loopbackProxy: health.ok ? loopbackProxy : null,
    account: codexIntegrationEnabled() ? safeAccountPlan() : null,
    ...(edition === "plus" ? await managerInstructionStatuses() : {}),
    backgroundModels: readBackgroundModels(),
    searchModel: searchModelState(settings, catalogModels),
    config: hints === undefined ? null : hints,
    imagegen,
    claudeCli: {
      binary: settings.claudeCli?.binary || null,
      routeCount: routes.filter((route) => route.transport === "claude-cli").length,
      modelPrefix: validModelPrefix(settings.claudeCli?.modelPrefix),
    },
    desktop: { name: desktop?.name || desktopAppName, canRestart: codexIntegrationEnabled() && Boolean(desktop) },
    paths: {
      codexHome, installRoot, logPath,
      nodeBin: manifest.nodeBin || nodeBin || null,
      codexBin: manifest.codexBin || codexBin || null,
      shortcut: existsSync(shortcut) ? shortcut : null,
    },
    service: { name: manifest.serviceName || manifest.launchLabel || serviceName, kind: serviceKindLabel },
  };
}

async function managerVersionInfo({ refresh = false } = {}) {
  const manifest = readManifest();
  const installed = terminalSafeText((manifest || readManagerRecord())?.version, 32) || null;
  const settings = readSettingsIfExists();
  const health = await routerHealth(Number(settings.port ?? manifest?.port));
  let catalog = null;
  let error = null;
  try {
    catalog = await loadReleaseCatalog({ force: refresh, maxAgeMs: 30 * 60 * 1000 });
  } catch {
    error = "無法連線到 GitHub 檢查更新，請稍後再試。";
  }
  const latest = catalog?.latest || null;
  const comparison = latest && installed ? compareVersions(installed, latest) : null;
  const status = comparison == null ? "unknown" : comparison < 0 ? "update-available" : comparison === 0 ? "latest" : "ahead";
  const desktop = desktopApp();
  return {
    manager: INSTALLER_VERSION,
    installed,
    router: health.version || null,
    latest,
    status,
    localNewer: installed ? compareVersions(INSTALLER_VERSION, installed) === 1 : false,
    releases: catalog ? releasesBetween(catalog, installed).slice(-10) : [],
    releaseUrl: latest ? `${MANAGER_RELEASES_PAGE}/tag/v${latest}` : MANAGER_RELEASES_PAGE,
    releasesUrl: MANAGER_RELEASES_PAGE,
    canRestartDesktop: codexIntegrationEnabled() && Boolean(desktop),
    desktopName: desktop?.name || desktopAppName,
    checkedAt: catalog ? new Date(releaseCatalogLoadedAt).toISOString() : null,
    error,
  };
}

export function parseRouterLog(text, limit = 50) {
  const entries = [];
  let latestCatalogEntry = null;
  const historyErrors = new Map();
  const clip = (value, max = 300) => (value == null ? null : terminalSafeText(value, max) || null);
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = /^model-router-([a-z-]+):(.*)$/.exec(line);
    if (!match || (!MANAGER_LOG_KINDS.has(match[1]) && !["catalog-refresh-recovered", "history-recovered"].includes(match[1]))) continue;
    const [, kind, rest] = match;
    let record = null;
    if ((kind === "error" || kind.startsWith("catalog-refresh-") || kind === "history-recovered") && rest.trim().startsWith("{")) {
      try { record = JSON.parse(rest); } catch {}
    }
    if (kind === "history-recovered") {
      if (typeof record?.at === "string" && Number.isFinite(Date.parse(record.at)) && Array.isArray(record.requestIds)) {
        for (const id of record.requestIds) {
          const entry = historyErrors.get(id);
          if (entry && (!entry.at || Date.parse(record.at) >= Date.parse(entry.at))) entry.recoveredAt = clip(record.at, 40);
        }
      }
      continue;
    }
    if (kind === "catalog-refresh-recovered") {
      if (latestCatalogEntry && record?.source === "official" && record?.status === 200 &&
          typeof record.at === "string" && Number.isFinite(Date.parse(record.at))) {
        latestCatalogEntry.recoveredAt = clip(record.at, 40);
      }
      continue;
    }
    if (!record || typeof record !== "object") {
      const entry = { kind, message: clip(rest) };
      entries.push(entry);
      if (kind === "catalog-refresh-failed") latestCatalogEntry = entry;
      continue;
    }
    entries.push({
      kind, at: clip(record.at, 40), requestId: clip(record.requestId, 40), code: clip(record.code, 80),
      status: Number.isInteger(record.status) ? record.status : null, message: clip(record.message),
      model: clip(record.model, 160), provider: clip(record.provider, 40), upstreamHost: clip(record.upstreamHost, 200),
      transport: clip(record.transport, 20), route: clip(record.route, 20), phase: clip(record.phase, 40),
      causeCode: clip(record.causeCode, 60),
      upstreamStatus: Number.isInteger(record.upstreamStatus) ? record.upstreamStatus : null,
      ...(record.code === "router_history_unavailable" ? { historyReason: clip(record.historyReason, 40) } : {}),
      ...(record.code === "tool_output_call_id_missing" && record.toolOutput ? {
        toolOutput: {
          ...Object.fromEntries(["index", "pendingCount", "matchCount"].filter(
            key => Number.isSafeInteger(record.toolOutput[key]) && record.toolOutput[key] >= 0,
          ).map(key => [key, record.toolOutput[key]])),
          type: clip(record.toolOutput.type, 32), name: clip(record.toolOutput.name, 80),
          namespace: clip(record.toolOutput.namespace, 80), idState: clip(record.toolOutput.idState, 16),
          callIdState: clip(record.toolOutput.callIdState, 16), historyRebuilt: record.toolOutput.historyRebuilt === true,
        },
      } : {}),
    });
    if (record.code === "router_history_unavailable" && typeof record.requestId === "string") {
      historyErrors.set(record.requestId, entries.at(-1));
    }
    if (kind === "catalog-refresh-failed") latestCatalogEntry = entries.at(-1);
  }
  // 先合併再截取，避免大量同步失敗把真正的對話錯誤擠出最近紀錄。
  return entries.filter(entry => entry.kind !== "catalog-refresh-failed" || entry === latestCatalogEntry)
    .slice(-limit).reverse();
}

function readFileTail(path, maxBytes = 256 * 1024) {
  const descriptor = openSync(path, "r");
  try {
    const { size } = fstatSync(descriptor);
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(descriptor, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    return size > length ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(descriptor);
  }
}

function managerRecentErrors() {
  if (!existsSync(logPath)) return { entries: [], logPath };
  try {
    // 舊版把 API Key 模式擋下官方模型也記成錯誤；那是預期中的狀態，不顯示。
    const entries = parseRouterLog(readFileTail(logPath))
      .filter((entry) => entry?.code !== "quota_mode_official_unavailable");
    return { entries, logPath };
  } catch (error) {
    return { entries: [], logPath, error: `無法讀取記錄檔：${error.message}` };
  }
}

function managerProvider(providers, providerId) {
  const provider = providers.find((item) => item.id === providerId);
  if (!provider) fail(`找不到供應商：${providerId}`);
  return provider;
}

// --- 診斷包 ----------------------------------------------------------------------
//
// 回報問題時讓使用者一次交出需要的資訊：版本、系統、路由器健康狀態與計數、供應商與模型的
// 設定摘要、最近的錯誤與記錄尾端。完全唯讀、不發任何付費請求。整份輸出最後再過一次遮蔽：
// API Key、Bearer 權杖、JWT、長串密鑰、電子郵件與使用者家目錄都換成占位字樣。
const DIAGNOSTIC_CONFIG_KEYS = [
  "openai_base_url", "model", "model_provider", "model_reasoning_effort", "model_context_window",
  "model_auto_compact_token_limit", "model_catalog_json", "service_tier", "profile",
];

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactDiagnosticText(text, { home = homeDir } = {}) {
  let value = String(text ?? "");
  const homes = [home, home && home.replaceAll("\\", "\\\\")].filter((item) => item && item.length > 3);
  for (const item of [...new Set(homes)].sort((left, right) => right.length - left.length)) {
    value = value.replace(new RegExp(escapeRegExp(item), "g"), "~");
  }
  return value
    .replace(/\/Users\/[^/\s"'\\]+/g, "/Users/<user>")
    .replace(/\/home\/[^/\s"'\\]+/g, "/home/<user>")
    .replace(/([A-Za-z]:(?:\\\\|\\)Users(?:\\\\|\\))[^\\\s"']+/gi, "$1<user>")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[已遮蔽的權杖]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [已遮蔽]")
    .replace(/\b(sk|pk|rk|ak)-[A-Za-z0-9_-]{8,}/g, "$1-[已遮蔽]")
    .replace(/\b(api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|authorization)(\\?["']?\s*[:=]\s*\\?["']?)[^\s"',}\\]{6,}/gi,
      "$1$2[已遮蔽]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[電子郵件]")
    .replace(/\b[A-Za-z0-9]{40,}\b/g, "[已遮蔽]")
    .replace(/[A-Za-z0-9+/_=-]{64,}/g, "[已遮蔽]");
}

function diagnosticFile(path) {
  try {
    const info = statSync(path);
    return { exists: true, bytes: info.size, modifiedAt: new Date(info.mtimeMs).toISOString() };
  } catch {
    return { exists: false };
  }
}

// 非同步執行並限時 5 秒：管理頁的請求 15 秒逾時，幾個版本查詢與 config 讀取要能並行完成。
function diagnosticCommandVersion(command, args = ["--version"]) {
  if (!command) return Promise.resolve(null);
  return new Promise((resolvePromise) => {
    let stdout = "";
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolvePromise(null);
      return;
    }
    const timer = setTimeout(() => { child.kill(); resolvePromise(null); }, 5000);
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(0, 4096); });
    child.once("error", () => { clearTimeout(timer); resolvePromise(null); });
    child.once("close", (status) => {
      clearTimeout(timer);
      resolvePromise(status === 0 ? terminalSafeText(stdout.trim().split(/\r?\n/)[0], 120) || null : null);
    });
  });
}

export async function collectDiagnostics() {
  const manifest = readManifest();
  const settings = manifest ? readSettingsIfExists() : {};
  const catalog = manifest ? readCatalogIfExists() : null;
  const providers = manifest ? installedProviders(settings, manifest) : [];
  const routes = Array.isArray(settings?.routes) ? settings.routes : [];
  const port = Number(settings?.port ?? manifest?.port);
  let configSummary = null;
  const [health, userConfig, codexVersion, claudeVersion] = await Promise.all([
    manifest ? routerHealthDetail(port) : Promise.resolve(null),
    codexBin && codexIntegrationEnabled() ? Promise.race([readUserConfig().catch((error) => ({ error: error.message })), delay(5000).then(() => ({ error: "逾時" }))])
      : Promise.resolve(null),
    diagnosticCommandVersion(codexBin),
    diagnosticCommandVersion(settings?.claudeCli?.binary || null),
  ]);
  if (userConfig?.config) {
    configSummary = {};
    for (const key of DIAGNOSTIC_CONFIG_KEYS) {
      if (userConfig.config[key] !== undefined) configSummary[key] = userConfig.config[key];
    }
    const localProviders = Object.entries(userConfig.config.model_providers || {})
      .filter(([, value]) => /127\.0\.0\.1|localhost/.test(String(value?.base_url || "")));
    configSummary.routerProviders = Object.fromEntries(localProviders.map(([name, value]) => [name, {
      base_url: value.base_url ?? null, wire_api: value.wire_api ?? null, requires_openai_auth: value.requires_openai_auth ?? null,
    }]));
    configSummary.managerEntry = Boolean(userConfig.config.mcp_servers?.model_router_manager);
  } else if (userConfig?.error) {
    configSummary = { error: userConfig.error };
  }
  let keyPool = { providers: {} };
  try { keyPool = readKeyPoolFile(); } catch (error) { keyPool = { providers: {}, error: error.message }; }
  let imagegen;
  try {
    const config = relayConfig();
    imagegen = config ? { models: config.models || [], providerId: config.providerId ?? DEFAULT_PROVIDER_ID } : { enabled: false };
  } catch (error) {
    imagegen = { error: error.message };
  }
  let recentErrors = [];
  let logTail = null;
  if (existsSync(logPath)) {
    try {
      const tail = readFileTail(logPath, 512 * 1024);
      recentErrors = parseRouterLog(tail, 100);
      logTail = tail.split(/\r?\n/).filter(Boolean).slice(-200);
    } catch (error) {
      logTail = [`無法讀取記錄檔：${error.message}`];
    }
  }
  const desktop = desktopApp();
  const catalogModels = Array.isArray(catalog?.models) ? catalog.models : [];
  const entries = new Map(catalogModels.map((model) => [model.slug, model]));
  const report = {
    kind: "codex-model-router-diagnostics",
    schema: 1,
    generatedAt: new Date().toISOString(),
    privacy: "API Key、權杖、電子郵件與個人路徑已自動遮蔽；供應商只保留主機名稱。分享前仍建議自行看過一遍。",
    versions: {
      installer: INSTALLER_VERSION,
      installed: manifest?.version ?? null,
      router: health?.version ?? null,
      codexCli: codexVersion,
      claudeCli: claudeVersion,
      node: process.version,
    },
    system: { platform: process.platform, arch: process.arch, release: osRelease(), desktop: desktop?.name || null },
    installed: Boolean(manifest),
    codexConfig: configSummary,
    router: health,
    providers: providers.map((provider, index) => ({
      id: provider.id, name: provider.name || null, modelPrefix: provider.modelPrefix || null,
      host: hostOfUrl(provider.apiRoot || provider.baseUrl), primary: index === 0,
      keyStored: env.CODEX_MODEL_ROUTER_TEST_API_KEY ? true : keychainHas(provider.keychainService),
      backupKeys: backupKeysOf(keyPool, provider.id).length,
      models: routes.filter((route) => routeProviderId(route) === provider.id).length,
    })),
    claudeCli: { routes: routes.filter((route) => route.transport === "claude-cli").length, binary: settings?.claudeCli?.binary || null },
    routes: routes.map((route) => ({
      pickerSlug: route.pickerSlug, upstreamModel: route.upstreamModel, providerId: routeProviderId(route),
      transport: routeTransport(route), inCatalog: entries.has(route.pickerSlug),
      contextWindow: entries.get(route.pickerSlug)?.context_window ?? route.contextWindow ?? null,
      maxOutputTokens: route.maxOutputTokens ?? null, efforts: Array.isArray(route.efforts) ? route.efforts : [],
      serviceTiers: entries.get(route.pickerSlug)?.additional_speed_tiers ?? null,
    })),
    catalog: {
      models: catalogModels.length,
      custom: catalogModels.filter((model) => String(model.slug).startsWith("custom/")).length,
    },
    imagegen,
    account: codexIntegrationEnabled() ? safeAccountPlan() : null,
    files: {
      "router.mjs": diagnosticFile(routerPath), "claude-bridge.mjs": diagnosticFile(bridgePath),
      "chat-bridge.mjs": diagnosticFile(chatBridgePath), "claude-cli.mjs": diagnosticFile(claudeCliPath),
      "antigravity-cli.mjs": diagnosticFile(agyPath),
      "settings.json": diagnosticFile(settingsPath), "models.json": diagnosticFile(catalogPath),
      "install.json": diagnosticFile(manifestPath), "key-pool.json": diagnosticFile(keyPoolPath),
      "router.err.log": diagnosticFile(logPath),
    },
    recentErrors,
    logTail,
  };
  return JSON.parse(redactDiagnosticText(JSON.stringify(report)));
}

function hostOfUrl(value) {
  try { return new URL(value).host; } catch { return null; }
}

// 診斷包要完整的 /healthz（含計數與備用 Key 狀態），不是 routerHealth 的精簡版。
async function routerHealthDetail(port) {
  if (!Number.isInteger(port) || port <= 0) return { ok: false, error: "沒有可用的連接埠設定" };
  try {
    const response = await fetchWithTimeout(`http://127.0.0.1:${port}/healthz`, {}, 2500);
    if (!response.ok) return { ok: false, port, error: `HTTP ${response.status}` };
    return { ok: true, port, ...(await response.json()) };
  } catch (error) {
    return { ok: false, port, error: error?.name === "AbortError" ? "逾時" : (error?.cause?.code || error?.message || "無法連線") };
  }
}

export function diagnosticFileName(date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  return `codex-model-router-diagnostics-${stamp}.json`;
}

async function managerDiagnostics() {
  const report = await collectDiagnostics();
  return { fileName: diagnosticFileName(), report };
}

// 終端命令：寫到桌面（沒有桌面資料夾就寫到目前目錄），方便直接拖進聊天或 issue。
async function exportDiagnostics() {
  printHeading("匯出診斷包");
  const report = await collectDiagnostics();
  const desktopDir = join(homeDir, "Desktop");
  const directory = existsSync(desktopDir) ? desktopDir : process.cwd();
  const target = join(directory, diagnosticFileName());
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`已寫入：${target}`);
  console.log("API Key、權杖、電子郵件與個人路徑已自動遮蔽；分享前仍建議自行看過一遍。");
  return target;
}

function describeDiscoveredModel(id, configured = new Set(), modelsDevIndex = null) {
  return describeDiscoveredModelWith(id, configured, new Set(), modelsDevIndex);
}

function describeDiscoveredModelWith(id, configured, onlyBackup, modelsDevIndex = null) {
  const owner = modelOwners.get(id) || null;
  const cap = lookupModelCapabilities(id, modelsDevIndex);
  return {
    id,
    configured: configured.has(id),
    anthropic: owner === "anthropic" || ((!owner || owner === "unknown") && looksAnthropic(id)),
    ...(onlyBackup.has(id) ? { onlyBackup: true } : {}),
    ...(cap ? { capabilities: {
      contextWindow: cap.contextWindow,
      maxOutputTokens: cap.maxOutputTokens,
      reasoning: cap.reasoning,
      imageInput: cap.imageInput,
      source: cap.source,
    } } : {}),
  };
}

function configuredUpstreams(settings, providerId) {
  return new Set(settings.routes
    .filter((route) => routeProviderId(route) === providerId)
    .map((route) => route.upstreamModel));
}

// 查詢模型清單只讀不寫，也不花額度。
async function managerDiscover({ providerId } = {}) {
  const { settings, providers } = requireInstallation();
  const provider = managerProvider(providers, String(providerId || ""));
  const [{ discovery, onlyBackup }, modelsDevIndex] = await Promise.all([
    discoverProviderModels(provider, readApiKey(provider.keychainService), { useCache: false }),
    fetchModelsDevCatalog(),
  ]);
  const configured = configuredUpstreams(settings, provider.id);
  return {
    providerId: provider.id,
    apiRoot: discovery.apiRoot,
    models: discovery.models.map((model) => describeDiscoveredModelWith(model, configured, onlyBackup, modelsDevIndex)),
  };
}

// 新增供應商分兩步：先以表單的 Key 查模型清單（不存 Key），選好模型才探測並寫入。
// Key 只留在這個行程的記憶體裡，30 分鐘後失效，從不回傳給網頁。
const managerDrafts = new Map();

async function managerProviderDraft({ baseUrl, apiKey } = {}) {
  // 首次設定時還沒有任何供應商，同樣先查模型清單。
  const { providers } = readManifest() ? requireInstallation() : { providers: [] };
  const normalized = normalizeUrl(String(baseUrl || "").trim());
  const key = String(apiKey ?? "").trim();
  if (!key) fail("請填寫 API Key。");
  const clash = providers.find((provider) => provider.baseUrl === normalized);
  if (clash) fail(`這個 Base URL 已經是供應商「${providerName(clash)}」；要添加它的模型請到「模型」頁新增。`);
  const [discovery, modelsDevIndex] = await Promise.all([
    discoverApiRoot(normalized, key),
    fetchModelsDevCatalog(),
  ]);
  const now = Date.now();
  for (const [id, draft] of managerDrafts) {
    if (now - draft.createdAt > MANAGER_DRAFT_TTL_MS) managerDrafts.delete(id);
  }
  const draftId = randomUUID();
  managerDrafts.set(draftId, { baseUrl: normalized, apiKey: key, discovery, createdAt: now });
  return {
    draftId,
    baseUrl: normalized,
    apiRoot: discovery.apiRoot,
    suggestedId: suggestProviderId(normalized, providers.map((provider) => provider.id)),
    models: discovery.models.map((model) => describeDiscoveredModel(model, new Set(), modelsDevIndex)),
  };
}

function managerModelSelection(models, configured = new Set()) {
  if (!Array.isArray(models)) fail("請至少選擇一個模型。");
  const selected = [];
  for (const raw of models) {
    const model = String(raw ?? "").trim();
    if (!model || selected.includes(model) || configured.has(model)) continue;
    if (!MODEL_ID_PATTERN.test(model)) fail(`模型 ID 格式無效：${terminalSafeText(model, 80)}`);
    selected.push(model);
  }
  if (selected.length === 0) fail("沒有需要探測的新模型。");
  if (selected.length > 40) fail("一次最多探測 40 個模型。");
  return selected;
}

async function managerAddModels({ providerId, models, contextWindow, maxOutputTokens, skipProbe = false, protocol = "auto" } = {}) {
  assertManagerWritable();
  await withCodexLock(() => verifyLogin());
  const defaults = normalizeNewModelDefaults({ contextWindow, maxOutputTokens });
  const { settings, providers } = requireInstallation();
  const provider = managerProvider(providers, String(providerId || ""));
  const selected = managerModelSelection(models, configuredUpstreams(settings, provider.id));
  const apiKey = readApiKey(provider.keychainService);
  console.log(`供應商：${providerName(provider)}（${provider.baseUrl}）`);
  const [discovered, modelsDevIndex] = await Promise.all([
    discoverProviderModels(provider, apiKey, { useCache: true }),
    fetchModelsDevCatalog(),
  ]);
  let newRoutes;
  if (skipProbe) {
    console.log(`快速新增 ${selected.length} 個模型（略過實測，依 models.dev 與預設能力補全）…`);
    newRoutes = selected.map((model) => {
      const cap = lookupModelCapabilities(model, modelsDevIndex);
      const route = buildQuickRouteForModel(discovered.discovery, model, provider.id, cap, { protocol });
      console.log(`  - ${model}：${route.translate || "responses"}${cap?.contextWindow ? `，上下文 ${cap.contextWindow.toLocaleString()}` : ""}`);
      return applyNewModelDefaults(route, defaults, cap);
    });
  } else {
    console.log(`將探測 ${selected.length} 個模型，同時最多 ${probeConcurrency()} 個。`);
    const outcomes = await probeModelsInParallel(selected,
      (model, log) => probeProviderModel(discovered, model, log, provider.id, {
        protocol, modelsDevCap: lookupModelCapabilities(model, modelsDevIndex),
      }));
    newRoutes = outcomes.map((outcome) => outcome.route).filter(Boolean)
      .map((route) => applyNewModelDefaults(route, defaults, lookupModelCapabilities(route.upstreamModel, modelsDevIndex)));
  }
  if (newRoutes.length === 0) fail("選中的模型均未通過探測，配置未改動。");
  console.log(skipProbe ? "\n正在寫入設定並重新啟動路由器…" : "\n探測完成，正在寫入設定並重新啟動路由器…");
  const { plan, backupDir } = await commitAddedModels(provider, newRoutes, discovered.discovery.models);
  printAddedLimits(plan.added, defaults);
  console.log(`備份：${backupDir}`);
  return {
    added: plan.added.map(summarizeRoute),
    skipped: selected.filter((model) => !plan.added.some((route) => route.upstreamModel === model)),
    backupDir,
    restartDesktop: codexIntegrationEnabled(),
  };
}

// 新增完成後列出每個模型實際寫入的上下文與輸出，並說明與表單設定不同的原因。
function printAddedLimits(routes, defaults) {
  console.log(`\n已添加 ${routes.length} 個模型：`);
  for (const route of routes) {
    console.log(`  - ${route.displayName || route.upstreamModel}：${describeRouteLimits(route)}`);
    const output = routeOutputLimit(route);
    if (positiveNumber(route.contextWindow) && route.contextWindow < defaults.contextWindow) {
      console.log("    上游回報的上下文上限較小，已改用上游的值。");
    }
    if (output != null && output < defaults.maxOutputTokens) {
      console.log("    上游回報的輸出上限較小，已改用上游的值。");
    }
    if (output != null && !positiveNumber(route.maxOutputTokens)) {
      console.log("    ⚠️  上游沒有回報輸出上限；若回覆出現 max_tokens 錯誤，請到模型頁調低輸出。");
    }
  }
}

async function managerRemoveModels({ slugs } = {}) {
  assertManagerWritable();
  if (!Array.isArray(slugs) || slugs.length === 0) fail("沒有選擇要刪除的模型。");
  console.log("正在刪除所選模型並重新啟動路由器…");
  const { plan, defaultModel, backupDir } = await executeRemoveModels(slugs.map(String));
  for (const route of plan.removed) console.log(`  - ${route.displayName || route.upstreamModel}`);
  if (defaultModel) console.log("已清除指向已刪模型的全域預設模型設定。");
  console.log(`已刪除 ${plan.removed.length} 個模型。備份：${backupDir}`);
  managerConfigHints(true);
  return { removed: plan.removed.map(summarizeRoute), defaultCleared: Boolean(defaultModel), backupDir, restartDesktop: codexIntegrationEnabled() };
}

async function managerReorderModels({ slugs } = {}) {
  assertManagerWritable();
  const { manifest, settings, catalog } = requireInstallation();
  const plan = planReorderModels(manifest, settings, catalog, Array.isArray(slugs) ? slugs.map(String) : slugs);
  if (!plan.changed && settings.customModelOrder === "manual") {
    console.log("順序沒有變更。");
    return { changed: false };
  }
  console.log("正在寫入新的順序（不需要重新啟動路由器）…");
  const backupDir = await commitCatalogChange("reorder-models", plan);
  console.log(`已更新順序。備份：${backupDir}`);
  return { changed: true, backupDir, restartDesktop: codexIntegrationEnabled() };
}

async function managerSaveCombo(params = {}) {
  assertManagerWritable();
  const { manifest, settings, catalog } = requireInstallation();
  const plan = planSaveCombo(manifest, settings, catalog, params);
  const { route } = plan;
  console.log(`正在${plan.created ? "新增" : "更新"}組合模型「${route.displayName}」並重新啟動路由器…`);
  const backupDir = await commitRouterChange(plan.created ? "add-combo" : "edit-combo", plan);
  const name = (slug) => settings.routes.find((item) => item.pickerSlug === slug)?.displayName || slug;
  const reviewLabel = { off: "關閉", standard: "一般驗收", strict: "嚴格驗收" }[route.combo.review];
  console.log(`大腦：${name(route.combo.planner.slug)}${route.combo.planner.effort ? `（${route.combo.planner.effort}）` : ""}`);
  console.log(`雙手：${name(route.combo.executor.slug)}（推理強度跟隨 Codex 選擇器）`);
  console.log(route.combo.delegation === "router"
    ? "委派方式：路由器內建（大腦規劃、雙手執行，合成一個回應）"
    : "委派方式：Codex 子 Agent（大腦在任務中派工給雙手；Codex 沒有子 Agent 工具時改用路由器內建流程）");
  console.log(`驗收：${reviewLabel}`);
  if (route.combo.instructions) console.log("已設定給大腦的指令。");
  console.log(`已儲存。備份：${backupDir}`);
  return { slug: route.pickerSlug, created: plan.created, backupDir, restartDesktop: codexIntegrationEnabled() };
}

async function managerEditModel({ slug, displayName, contextWindow, maxOutputTokens, fast, webSocket, efforts, modeEfforts, protocol, predictionModel, suggestionsModel } = {}) {
  assertManagerWritable();
  const { manifest, settings, catalog } = requireInstallation();
  const plan = planEditModel(manifest, settings, catalog, String(slug || ""), { displayName, contextWindow, maxOutputTokens, fast, webSocket, efforts, modeEfforts, protocol, predictionModel, suggestionsModel });
  if (!plan.changed) {
    console.log("沒有任何變更。");
    return { changed: false };
  }
  if (plan.restartRouter) {
    console.log("正在寫入模型設定並重新啟動路由器…");
    const backupDir = await commitRouterChange("edit-model", plan);
    console.log(`已儲存。備份：${backupDir}`);
    return { changed: true, backupDir, restartDesktop: plan.restartDesktop };
  }
  console.log("正在寫入模型設定（不需要重新啟動路由器）…");
  const backupDir = await commitCatalogChange("edit-model", plan);
  console.log(`已儲存。備份：${backupDir}`);
  return { changed: true, backupDir, restartDesktop: plan.restartDesktop };
}

// 對已添加的模型重新偵測 Fast：送兩個很短的請求（priority 與無效等級對照），依結果開關。
async function managerDetectFast({ slug } = {}) {
  assertManagerWritable();
  const { manifest, settings, catalog, providers } = requireInstallation();
  const target = String(slug || "");
  const route = settings.routes.find((item) => item.pickerSlug === target);
  if (!route || !fastConfigurable(route)) fail(`所選模型不支援偵測 Fast：${target}`);
  const provider = managerProvider(providers, routeProviderId(route));
  const apiKey = readApiKey(provider.keychainService);
  console.log(`供應商：${providerName(provider)}（${provider.baseUrl}）`);
  console.log("正在查詢模型清單…");
  const { discovery, keysFor } = await discoverProviderModels(provider, apiKey);
  console.log(`正在偵測 ${route.upstreamModel} 的 Fast（service_tier=priority），會送出兩個很短的請求…`);
  const [{ key }] = keysFor(route.upstreamModel, route.preferredKeyId);
  const effort = route.stripReasoning || !route.efforts?.length ? null
    : (route.efforts.includes("low") ? "low" : route.efforts[0]);
  const fastProbe = await probeServiceTier(route.translate === "chat"
    ? (tier) => testChatCompletion(discovery.apiRoot, key, route.upstreamModel, {
      ...(route.chatStreamOptions === false ? {} : { stream_options: { include_usage: true } }), service_tier: tier })
    : (tier) => testResponse(discovery.apiRoot, key, route.upstreamModel, effort, { service_tier: tier }));
  const plan = planDetectedFast(manifest, settings, catalog, target, fastProbe);
  if (!plan.changed) {
    console.log(fastProbe === "unknown" ? "這次問不到結果，設定維持不變。" : "結果與目前設定相同，沒有變更。");
    return { changed: false, fastProbe, fast: plan.fast };
  }
  console.log("正在寫入結果並重新啟動路由器…");
  const backupDir = await commitRouterChange("detect-fast", plan);
  console.log(plan.fast ? "已開啟 Fast。" : "已關閉 Fast。");
  console.log(`備份：${backupDir}`);
  return { changed: true, fastProbe, fast: plan.fast, backupDir, restartDesktop: plan.restartDesktop };
}

// 對已添加的模型重新偵測 WebSocket：依端點選擇接續或完整串流測試。
async function managerDetectWebSocket({ slug } = {}) {
  assertManagerWritable();
  const { manifest, settings, catalog, providers } = requireInstallation();
  const target = String(slug || "");
  const route = settings.routes.find((item) => item.pickerSlug === target);
  if (!route || !webSocketConfigurable(route)) fail(`所選模型不支援偵測 WebSocket：${target}`);
  const provider = managerProvider(providers, routeProviderId(route));
  const apiKey = readApiKey(provider.keychainService);
  console.log(`供應商：${providerName(provider)}（${provider.baseUrl}）`);
  console.log("正在查詢模型清單…");
  const { discovery, keysFor } = await discoverProviderModels(provider, apiKey);
  console.log(`正在偵測 ${route.upstreamModel} 的 WebSocket，會送出兩輪很短的對話…`);
  const [{ key }] = keysFor(route.upstreamModel, route.preferredKeyId);
  const webSocketProbe = await probeWebSocket(discovery.apiRoot, key, route.upstreamModel, consoleProbeLog, {
    allowFull: Boolean(route.translate),
  });
  const plan = planDetectedWebSocket(manifest, settings, catalog, target, webSocketProbe);
  if (!plan.changed) {
    console.log(webSocketProbe === "unknown" ? "這次問不到結果，設定維持不變。" : "結果與目前設定相同，沒有變更。");
    return { changed: false, webSocketProbe, webSocket: plan.webSocket };
  }
  console.log("正在寫入結果並重新啟動路由器…");
  const backupDir = await commitRouterChange("detect-websocket", plan);
  console.log(plan.webSocket ? "已開啟 WebSocket。" : "已關閉 WebSocket。");
  console.log(`備份：${backupDir}`);
  return { changed: true, webSocketProbe, webSocket: plan.webSocket, backupDir, restartDesktop: plan.restartDesktop };
}

// 網頁送來的供應商修改欄位：undefined 不修改，null 或空字串恢復預設（或留空不更換），其他型別一律拒絕。
function providerEditFields({ name, modelPrefix, baseUrl, apiKey } = {}) {
  for (const value of [name, modelPrefix, baseUrl, apiKey]) {
    if (value !== undefined && value !== null && typeof value !== "string") fail("供應商名稱、前綴、Base URL 與 API Key 必須是文字。");
  }
  return { name, modelPrefix, baseUrl, apiKey };
}

// 修改前的預覽：列出會改名、保留與同名的模型，不寫任何檔案。輸入無效時回傳原因，
// 讓頁面一邊輸入一邊提示，而不是當成請求失敗。
function managerProviderPreview({ providerId, ...fields } = {}) {
  const { manifest, settings, catalog } = requireInstallation();
  try {
    const { name, modelPrefix, baseUrl } = providerEditFields(fields);
    const plan = planEditProvider(manifest, settings, catalog, String(providerId || ""), {
      name, modelPrefix, ...(baseUrl !== undefined ? { baseUrl } : {}),
    });
    return {
      ok: true, changed: plan.changed, name: plan.name, modelPrefix: plan.modelPrefix,
      baseUrl: plan.baseUrl, baseUrlChanged: plan.baseUrlChanged, apiRoot: plan.apiRoot,
      renames: plan.renames, kept: plan.kept, conflicts: plan.conflicts,
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function managerEditProvider({ providerId, ...fields } = {}) {
  assertManagerWritable();
  const id = String(providerId || "");
  const parsed = providerEditFields(fields);
  const cli = id === CLAUDE_CLI_PROVIDER_ID;
  const nextApiKey = parsed.apiKey == null ? "" : parsed.apiKey.trim();
  if (cli && nextApiKey) fail("Claude 訂閱不使用 API Key，不支援修改。");
  const { manifest, settings, catalog, providers } = requireInstallation();
  const provider = cli ? null : providers.find((item) => item.id === id);
  const previewPlan = planEditProvider(manifest, settings, catalog, id, {
    name: parsed.name,
    modelPrefix: parsed.modelPrefix,
    ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
  });
  const baseUrlChanged = previewPlan.baseUrlChanged;
  const keyChanged = Boolean(nextApiKey);
  if (!previewPlan.changed && !keyChanged) {
    console.log("沒有任何變更。");
    return { changed: false };
  }

  let plan = previewPlan;
  let keyVerified = null;
  let keyStatus = null;
  let keyProblem = null;
  let probedModels = null;
  let effectiveKey = nextApiKey;

  if (baseUrlChanged) {
    if (!effectiveKey) {
      try { effectiveKey = readApiKey(provider.keychainService); }
      catch { fail("找不到這家供應商原本的 API Key；修改 Base URL 時請一併填寫 API Key。"); }
    }
    console.log(`正在連線到新的 Base URL（${previewPlan.baseUrl}）並驗證 API Key…`);
    const probed = await probeProviderBaseUrl(previewPlan.baseUrl, effectiveKey);
    probedModels = probed.models;
    keyVerified = true;
    keyStatus = probed.status;
    plan = planEditProvider(manifest, settings, catalog, id, {
      name: parsed.name,
      modelPrefix: parsed.modelPrefix,
      baseUrl: previewPlan.baseUrl,
      apiRoot: probed.apiRoot,
    });
    console.log(`已確認 API 根地址：${plan.apiRoot}${probed.models?.length ? `（查到 ${probed.models.length} 個模型）` : ""}。`);
  } else if (keyChanged) {
    console.log(`正在用新 Key 查詢「${providerName(provider)}」的模型清單…`);
    const checked = await fetchKeyModels(provider.apiRoot, nextApiKey);
    if (checked.status === 401 || checked.status === 403) fail(`上游拒絕這把 Key（HTTP ${checked.status}），沒有更換。`);
    probedModels = checked.models;
    keyStatus = checked.status;
    keyProblem = checked.problem || null;
    keyVerified = checked.status != null && checked.status >= 200 && checked.status < 300;
  }

  const targetService = baseUrlChanged ? plan.keychainService : provider?.keychainService;
  const targetBaseUrl = baseUrlChanged ? plan.baseUrl : provider?.baseUrl;
  const needWriteKey = baseUrlChanged || keyChanged;
  let previousTargetKey = null;
  if (needWriteKey) {
    if (keychainHas(targetService)) {
      try { previousTargetKey = readApiKey(targetService); } catch {}
    }
    storeApiKeyValue(targetService, targetBaseUrl, effectiveKey);
  }

  try {
    let backupDir = null;
    if (plan.changed) {
      printProviderEdit(plan);
      if (baseUrlChanged) {
        console.log("正在寫入供應商設定並重新啟動路由器…");
        backupDir = await commitRouterChange("edit-provider", plan);
      } else {
        console.log(plan.renames.length
          ? "正在寫入供應商設定與模型目錄（不需要重新啟動路由器）…"
          : "正在寫入供應商設定（不需要重新啟動路由器）…");
        backupDir = await commitCatalogChange("edit-provider", plan);
      }
    }
    if (baseUrlChanged) {
      const oldService = provider.keychainService;
      const stillUsed = providers.some((item) => item.id !== provider.id && item.keychainService === oldService);
      if (oldService && oldService !== targetService && !stillUsed && !env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
        try { deleteApiKey(oldService, provider.keychainAccount || "codex"); } catch {}
      }
      await refreshKeyPoolModels(provider.id, plan.apiRoot, probedModels);
    } else if (keyChanged) {
      rememberPrimaryModels(provider.id, probedModels);
    }
    if (keyChanged && !baseUrlChanged) {
      console.log(keyVerified
        ? "已更換，新 Key 可以正常查詢模型清單。"
        : `已更換，但無法確認新 Key 是否可用（${keyStatus != null ? `HTTP ${keyStatus}` : keyProblem || "連線失敗"}）。`);
      console.log(isWindows
        ? "路由器下一個請求就會改用新 Key，不必重啟。"
        : "路由器最晚 5 分鐘內改用新 Key；上游拒絕舊 Key 時會立即改用。");
    }
    if (backupDir) console.log(`已儲存。備份：${backupDir}`);
    if (baseUrlChanged || keyChanged) invalidateProviderDiscoveryCache(provider.id);
    return {
      changed: true,
      renamed: plan.renames.length,
      baseUrlChanged,
      keyChanged,
      ...(keyVerified != null ? { keyVerified, keyStatus } : {}),
      ...(backupDir ? { backupDir } : {}),
      restartDesktop: plan.restartDesktop,
    };
  } catch (error) {
    if (needWriteKey && !env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
      try {
        if (previousTargetKey) storeApiKeyValue(targetService, targetBaseUrl, previousTargetKey);
        else deleteApiKey(targetService);
      } catch {}
    }
    throw error;
  }
}

async function managerAddProvider({ draftId, models, providerId, contextWindow, maxOutputTokens, backupKeys, skipProbe = false, protocol = "auto" } = {}) {
  assertManagerWritable();
  await withCodexLock(() => verifyLogin());
  const defaults = normalizeNewModelDefaults({ contextWindow, maxOutputTokens });
  const backups = parseBackupKeys(backupKeys ?? []);
  if (backups.length > MAX_BACKUP_KEYS) fail(`備用 Key 最多 ${MAX_BACKUP_KEYS} 把，這次填了 ${backups.length} 把。`);
  const draftKey = String(draftId || "");
  const draft = managerDrafts.get(draftKey);
  if (!draft || Date.now() - draft.createdAt > MANAGER_DRAFT_TTL_MS) fail("新增供應商的資料已過期，請重新查詢模型。");
  const { providers } = requireInstallation();
  const clash = providers.find((provider) => provider.baseUrl === draft.baseUrl);
  if (clash) fail(`這個 Base URL 已經是供應商「${providerName(clash)}」。`);
  const selected = managerModelSelection(models);
  const takenIds = providers.map((provider) => provider.id);
  const prefixed = selected.every((model) => model.includes("/"));
  const id = prefixed ? suggestProviderId(draft.baseUrl, takenIds) : String(providerId || "").trim().toLowerCase();
  const problem = providerIdError(id, takenIds);
  if (problem) fail(problem);
  if (prefixed) console.log(`所選模型已有前綴，保留模型原名；供應商 ID 自動設為「${id}」。`);
  const modelsDevIndex = await fetchModelsDevCatalog();
  let newRoutes;
  if (skipProbe) {
    console.log(`快速新增 ${selected.length} 個模型（略過實測，依 models.dev 與預設能力補全）…`);
    newRoutes = selected.map((model) => {
      const cap = lookupModelCapabilities(model, modelsDevIndex);
      const route = buildQuickRouteForModel(draft.discovery, model, id, cap, { protocol });
      console.log(`  - ${model}：${route.translate || "responses"}${cap?.contextWindow ? `，上下文 ${cap.contextWindow.toLocaleString()}` : ""}`);
      return applyNewModelDefaults(route, defaults, cap);
    });
  } else {
    console.log(`將探測 ${selected.length} 個模型，同時最多 ${probeConcurrency()} 個。`);
    const outcomes = await probeModelsInParallel(selected,
      (model, log) => buildRouteForModel(draft.discovery, draft.apiKey, model, log, id, {
        protocol, modelsDevCap: lookupModelCapabilities(model, modelsDevIndex),
      }));
    newRoutes = outcomes.map((outcome) => outcome.route).filter(Boolean)
      .map((route) => applyNewModelDefaults(route, defaults, lookupModelCapabilities(route.upstreamModel, modelsDevIndex)));
  }
  if (newRoutes.length === 0) fail("選中的模型均未通過探測，配置未改動。");

  const keychainService = keychainServiceFor(draft.baseUrl);
  let previousKey = null;
  if (keychainHas(keychainService)) {
    try { previousKey = readApiKey(keychainService); } catch {}
  }
  storeApiKeyValue(keychainService, draft.baseUrl, draft.apiKey);
  try {
    const templates = await withCodexLock(() => loadCatalogTemplates());
    const { manifest, settings, catalog } = requireInstallation();
    const provider = {
      id, baseUrl: draft.baseUrl, apiRoot: draft.discovery.apiRoot, keychainService, keychainAccount: "codex",
      credentialPath: isWindows ? credentialFileFor(keychainService) : null,
    };
    console.log("\n探測完成，正在寫入設定並重新啟動路由器…");
    const plan = planAddProvider(manifest, settings, catalog, templates, provider, newRoutes, draft.discovery.models);
    const backupDir = await commitRouterChange("add-provider", { ...plan, autoApiKeyMode: true });
    managerDrafts.delete(draftKey);
    console.log(`已新增供應商「${id}」。`);
    printAddedLimits(newRoutes, defaults);
    console.log(`備份：${backupDir}`);
    let backupResult = null;
    if (backups.length) {
      console.log("");
      // 供應商已經寫好；備用 Key 出問題只回報，不回滾已完成的新增。
      try { backupResult = await addBackupKeys(provider, backups); }
      catch (error) { console.error(`備用 Key 未加入：${error.message}`); }
    }
    return { providerId: id, added: newRoutes.map(summarizeRoute), backupDir, backupKeys: backupResult, restartDesktop: codexIntegrationEnabled() };
  } catch (error) {
    // 寫入失敗時把憑證放回原狀，不留下沒有供應商在用的 Key。
    if (!env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
      try {
        if (previousKey) storeApiKeyValue(keychainService, draft.baseUrl, previousKey);
        else deleteApiKey(keychainService);
      } catch {}
    }
    throw error;
  }
}

// 網頁首次設定：沿用「新增供應商」查到的模型清單，跑與終端安裝相同的流程。
async function managerFirstInstall({ draftId, models, contextWindow, maxOutputTokens, backupKeys, skipProbe = false, protocol = "auto" } = {}) {
  if (readManifest()) fail("路由器已經安裝，請重新整理管理頁。");
  await withCodexLock(() => verifyLogin());
  const defaults = normalizeNewModelDefaults({ contextWindow, maxOutputTokens });
  const backups = parseBackupKeys(backupKeys ?? []);
  if (backups.length > MAX_BACKUP_KEYS) fail(`備用 Key 最多 ${MAX_BACKUP_KEYS} 把，這次填了 ${backups.length} 把。`);
  const draftKey = String(draftId || "");
  const draft = managerDrafts.get(draftKey);
  if (!draft || Date.now() - draft.createdAt > MANAGER_DRAFT_TTL_MS) fail("新增供應商的資料已過期，請重新查詢模型。");
  const selected = managerModelSelection(models);
  const keychainService = keychainServiceFor(draft.baseUrl);
  let previousKey = null;
  if (keychainHas(keychainService)) {
    try { previousKey = readApiKey(keychainService); } catch {}
  }
  try {
    const result = await install({ baseUrl: draft.baseUrl, apiKey: draft.apiKey, discovery: draft.discovery,
      models: selected, defaults, backupKeys: backups, skipProbe, protocol });
    managerDrafts.delete(draftKey);
    managerConfigHints(true);
    return result;
  } catch (error) {
    // 安裝沒完成就把憑證放回原狀，不留下沒有供應商在用的 Key。
    if (!readManifest() && !env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
      try {
        if (previousKey) storeApiKeyValue(keychainService, draft.baseUrl, previousKey);
        else deleteApiKey(keychainService);
      } catch {}
    }
    throw error;
  }
}

async function managerRemoveProvider({ providerId, deleteKey = true } = {}) {
  assertManagerWritable();
  const { providers } = requireInstallation();
  const provider = managerProvider(providers, String(providerId || ""));
  if (providers.length <= 1) fail("至少要保留一家供應商；要整個移除路由器請在終端選單使用「回退配置」。");
  console.log(`正在移除供應商「${providerName(provider)}」與它的模型，並重新啟動路由器…`);
  const { plan, defaultModel, imagegenAffected, backupDir } = await executeRemoveProvider(provider.id);
  let keyDeleted = false;
  const shared = providers.some((item) => item.id !== provider.id && item.keychainService === provider.keychainService);
  if (deleteKey !== false && !shared && !env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
    try {
      deleteApiKey(provider.keychainService, provider.keychainAccount || "codex");
      keyDeleted = true;
    } catch (error) {
      console.error(`API Key 未能刪除：${error.message}`);
    }
  }
  const backupKeysRemoved = purgeBackupKeys([provider.id], { deleteSecrets: deleteKey !== false });
  if (backupKeysRemoved) console.log(`已一併移除 ${backupKeysRemoved} 把備用 Key。`);
  if (defaultModel) console.log("已清除指向已刪模型的全域預設模型設定。");
  console.log(`已移除供應商「${providerName(provider)}」與 ${plan.removedRoutes.length} 個模型。備份：${backupDir}`);
  invalidateProviderDiscoveryCache(provider.id);
  managerConfigHints(true);
  return {
    removed: plan.removedRoutes.map(summarizeRoute), defaultCleared: Boolean(defaultModel),
    imagegenDisabled: imagegenAffected, keyDeleted, primary: plan.providers[0]?.id || null, backupDir, restartDesktop: codexIntegrationEnabled(),
  };
}

// 先用新 Key 查模型清單：上游明確拒絕（401／403）就不換，免得把能用的舊 Key 蓋掉。
// 網路錯誤或其他狀態無法判斷 Key 本身的對錯，照樣更換並提醒。
async function managerReplaceKey({ providerId, apiKey } = {}) {
  const { providers } = requireInstallation();
  const provider = managerProvider(providers, String(providerId || ""));
  const key = String(apiKey ?? "").trim();
  if (!key) fail("請填寫新的 API Key。");
  console.log(`正在用新 Key 查詢「${providerName(provider)}」的模型清單…`);
  const { status, problem, models: keyModels } = await fetchKeyModels(provider.apiRoot, key);
  if (status === 401 || status === 403) fail(`上游拒絕這把 Key（HTTP ${status}），沒有更換。`);
  storeApiKeyValue(provider.keychainService, provider.baseUrl, key);
  rememberPrimaryModels(provider.id, keyModels);
  invalidateProviderDiscoveryCache(provider.id);
  const verified = status != null && status >= 200 && status < 300;
  console.log(verified
    ? "已更換，新 Key 可以正常查詢模型清單。"
    : `已更換，但無法確認新 Key 是否可用（${status != null ? `HTTP ${status}` : problem}）。`);
  console.log(isWindows
    ? "路由器下一個請求就會改用新 Key，不必重啟。"
    : "路由器最晚 5 分鐘內改用新 Key；上游拒絕舊 Key 時會立即改用。");
  return { verified, status };
}

// 一次可貼多把：換行、逗號或空白分隔，去掉重複。
export function parseBackupKeys(input) {
  const list = Array.isArray(input) ? input : [input];
  const keys = [];
  for (const item of list) {
    for (const part of String(item ?? "").split(/[\s,，;；]+/)) {
      const key = part.trim();
      if (key && !keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

// 新增備用 Key（一次最多補滿 5 把）：每把都先查一次模型清單，上游明確拒絕（401／403）就跳過；
// 與主 Key 或已有的備用 Key 重複也跳過。其餘照常加入，一把失敗不影響其他把。
// 寫入 key-pool.json 後路由器下一個請求就看得到，不必重啟。
async function addBackupKeys(provider, input) {
  const keys = parseBackupKeys(input);
  if (keys.length === 0) fail("請填寫備用 API Key。");
  const pool = readKeyPoolFile();
  const existing = backupKeysOf(pool, provider.id);
  const room = MAX_BACKUP_KEYS - existing.length;
  if (room <= 0) fail(`每家供應商最多 ${MAX_BACKUP_KEYS} 把備用 Key，請先移除不用的。`);
  if (keys.length > room) fail(`這次填了 ${keys.length} 把，但只能再加 ${room} 把（每家最多 ${MAX_BACKUP_KEYS} 把備用 Key）。`);
  const stored = new Map();
  if (!env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
    for (const item of [{ keychainService: provider.keychainService, primary: true }, ...existing]) {
      try { stored.set(readApiKey(item.keychainService), item.primary ? "主 Key" : "已在備用清單"); } catch { /* 讀不到就不比對。 */ }
    }
  }
  const added = [];
  const skipped = [];
  for (const key of keys) {
    const mask = maskKeyTail(key.slice(-4));
    if (stored.has(key)) {
      skipped.push({ tail: key.slice(-4), reason: stored.get(key) });
      console.log(`跳過 ${mask}：${stored.get(key) === "主 Key" ? "這把就是目前的主 Key" : "已經在備用清單裡"}。`);
      continue;
    }
    console.log(`正在用備用 Key ${mask} 查詢「${providerName(provider)}」的模型清單…`);
    const { status, problem, models: keyModels } = await fetchKeyModels(provider.apiRoot, key);
    if (status === 401 || status === 403) {
      skipped.push({ tail: key.slice(-4), reason: `HTTP ${status}` });
      console.log(`跳過 ${mask}：上游拒絕這把 Key（HTTP ${status}）。`);
      continue;
    }
    const id = `k-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const service = `${provider.keychainService}.${id}`;
    storeApiKeyValue(service, provider.baseUrl, key);
    added.push({ id, keychainService: service, keychainAccount: "codex",
      credentialPath: isWindows ? credentialFileFor(service) : null, tail: key.slice(-4), addedAt: new Date().toISOString(),
      models: keyModels });
    stored.set(key, "已在備用清單");
    const verified = status != null && status >= 200 && status < 300;
    console.log(verified ? `已加入 ${mask}，可以正常查詢模型清單${keyModels ? `（${keyModels.length} 個模型）` : ""}。`
      : `已加入 ${mask}，但無法確認是否可用（${status != null ? `HTTP ${status}` : problem}）。`);
  }
  if (added.length) {
    try {
      pool.providers[provider.id] = [...existing, ...added];
      // 主 Key 的清單也要記下：主 Key 沒有某模型時，路由器才會直接改用有它的備用 Key。
      if (!pool.primaryModels?.[provider.id] && !env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
        try {
          const primary = await fetchKeyModels(provider.apiRoot, readApiKey(provider.keychainService));
          if (primary.models) pool.primaryModels = { ...(pool.primaryModels || {}), [provider.id]: primary.models };
        } catch { /* 查不到就把主 Key 視為支援全部模型。 */ }
      }
      writeKeyPoolFile(pool);
    } catch (error) {
      if (!env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
        for (const item of added) {
          try { deleteApiKey(item.keychainService); } catch { /* 寫清單失敗時盡量不留下孤兒憑證。 */ }
        }
      }
      throw error;
    }
  }
  const total = existing.length + added.length;
  console.log(`備用 Key：新增 ${added.length} 把${skipped.length ? `、跳過 ${skipped.length} 把` : ""}，目前共 ${total} 把備用 Key。`);
  if (added.length) console.log("使用中的 Key 被拒、額度用完或限流時，路由器會自動換下一把，不必重啟。");
  return { added: added.map((item) => ({ id: item.id, tail: item.tail })), skipped, total };
}

async function managerAddBackupKey({ providerId, apiKeys, apiKey } = {}) {
  assertManagerWritable();
  const { providers } = requireInstallation();
  const provider = managerProvider(providers, String(providerId || ""));
  const result = await addBackupKeys(provider, apiKeys ?? apiKey);
  if (result.added.length === 0) fail("沒有新增任何備用 Key，請檢查上面的訊息。");
  invalidateProviderDiscoveryCache(provider.id);
  return result;
}

// 終端：新增供應商或重新配置後順便問；也可以從 providers backup 單獨進入。
async function askBackupKeys(provider) {
  const existing = backupKeysOf(readKeyPoolFile(), provider.id).length;
  const room = MAX_BACKUP_KEYS - existing;
  if (room <= 0 || !input.isTTY || assumeYes) return null;
  console.log(`\n可以為「${providerName(provider)}」再加最多 ${room} 把備用 Key：使用中的 Key 被拒、額度用完或限流時自動換下一把。`);
  if (!(await confirm("要添加備用 API Key 嗎？", false))) return null;
  const keys = [];
  while (keys.length < room) {
    const value = (await askSecret(`備用 API Key ${keys.length + 1}/${room}（輸入不會顯示，直接 Enter 結束）`)).trim();
    if (!value) break;
    keys.push(...parseBackupKeys(value).filter((key) => !keys.includes(key)));
  }
  if (keys.length === 0) {
    console.log("沒有輸入備用 Key。");
    return null;
  }
  try {
    return await addBackupKeys(provider, keys.slice(0, room));
  } catch (error) {
    console.error(`備用 Key 未加入：${error.message}`);
    return null;
  }
}

async function manageBackupKeys() {
  const { settings, providers } = requireInstallation();
  if (!providers.length) fail("尚未連接 API 供應商，沒有可加備用 Key 的對象。");
  const chosen = providers.length === 1 ? providers[0]
    : await chooseProvider(providers, settings.routes, "要為哪一家供應商添加備用 Key", { allowCancel: true });
  if (!chosen) {
    console.log("未進行任何修改。");
    return;
  }
  const pool = readKeyPoolFile();
  const existing = backupKeysOf(pool, chosen.id);
  console.log(existing.length
    ? `「${providerName(chosen)}」目前有 ${existing.length} 把備用 Key：${existing.map((item) => maskKeyTail(item.tail)).join("、")}`
    : `「${providerName(chosen)}」目前沒有備用 Key。`);
  if (existing.length >= MAX_BACKUP_KEYS) {
    console.log(`已達上限 ${MAX_BACKUP_KEYS} 把；要移除請用網頁管理介面的供應商頁。`);
    return;
  }
  await askBackupKeys(chosen);
}

async function managerRemoveBackupKey({ providerId, keyId } = {}) {
  assertManagerWritable();
  const { providers } = requireInstallation();
  const provider = managerProvider(providers, String(providerId || ""));
  const pool = readKeyPoolFile();
  const existing = backupKeysOf(pool, provider.id);
  const target = existing.find((item) => item.id === String(keyId || ""));
  if (!target) fail("找不到這把備用 Key，可能已經移除。");
  pool.providers[provider.id] = existing.filter((item) => item !== target);
  writeKeyPoolFile(pool);
  if (!env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
    try { deleteApiKey(target.keychainService, target.keychainAccount); }
    catch (error) { console.error(`備用 Key 已停用，但${secretStoreLabel}項目未能刪除：${error.message}`); }
  }
  console.log(`已移除備用 Key ${maskKeyTail(target.tail)}。`);
  invalidateProviderDiscoveryCache(provider.id);
  return { removed: target.id, remaining: existing.length - 1 };
}

async function managerRestartRouter() {
  const manifest = readManifest();
  if (!manifest) fail("尚未安裝路由器。");
  const settings = readSettingsIfExists();
  console.log("正在重新啟動路由器…");
  restartServiceInPlace();
  const health = await waitForHealth(Number(settings.port ?? manifest.port));
  console.log(`路由器已重新啟動（${health.version || "版本未知"}）。`);
  return { version: health.version || null };
}

// --- 第二階段：全域上下文、隱藏官方模型、中轉生圖、Claude CLI ------------------------

// 獨立安裝之後才裝 Codex：由使用者明確連接，不因偵測到執行檔就改寫設定。
async function managerConnectCodex() {
  assertManagerWritable();
  requireCodex();
  const { manifest, settings, catalog } = requireInstallation();
  if (codexIntegrationEnabled(manifest)) return { changed: false };
  // 先驗證登入；API Key 登入的既有防護同樣適用。
  const login = await withCodexLock(() => verifyLoginForCodex());
  const user = await readUserConfig();
  const previousConfig = {
    modelProvider: deepGet(user.config, "model_provider"),
    openaiBaseUrl: deepGet(user.config, "openai_base_url"),
    modelCatalogJson: deepGet(user.config, "model_catalog_json"),
    provider: deepGet(user.config, `model_providers.${PROVIDER_ID}`),
  };
  const templates = await withCodexLock(() => loadBundledCatalog());
  const official = applyForcedVisibility(templates.models, settings.forceListedModels);
  const entries = new Map(catalog.models.map(model => [model.slug, model]));
  const custom = settings.routes.map((route, index) => ({
    ...customCatalogEntry(official, route, index),
    // 手動名稱與順序保留，其他 Codex 所需能力欄位從內建模板補齊。
    display_name: entries.get(route.pickerSlug)?.display_name || route.displayName,
  }));
  const order = new Map(catalog.models.map((model, index) => [model.slug, index]));
  custom.sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
  const priority = Math.max(0, ...official.map(model => Number(model.priority) || 0));
  custom.forEach((model, index) => { model.priority = priority + index + 1; });
  const backup = configBackup(user.filePath);
  console.log("正在備份 Codex 設定並連接路由器…");
  let apiKeyMode = false;
  const backupDir = await commitRouterChange("connect-codex", {
    settings: { ...settings, codexIntegration: true, catalogRefresh: true, codexBin, codexBinDir: codexBinSearchDir() },
    manifest: { ...manifest, codexIntegration: true, codexBin, previousConfig, configBackup: backup },
    catalog: { ...templates, models: [...official, ...custom] },
    apply: async () => {
      await writeConfigEdits([
        { keyPath: "model_provider", value: "openai" },
        { keyPath: "openai_base_url", value: `http://127.0.0.1:${settings.port}/v1` },
        { keyPath: "model_catalog_json", value: null },
        { keyPath: `model_providers.${PROVIDER_ID}`, value: null },
      ]);
      // 尚未登入時先啟用 API Key 模式，再驗證 model/list，否則清單不會包含自訂模型。
      if (login === "none") {
        apiKeyMode = true;
        await enableQuotaMode({ allowLoggedOut: true });
      }
    },
    restore: async () => {
      if (apiKeyMode && quotaModeEnabled()) await disableQuotaMode({ quiet: true });
      await writeConfigEdits(rollbackEdits(previousConfig));
    },
  });
  printManagerLauncher(await installManagerLauncher());
  managerConfigHints(true);
  console.log("已連接 Codex；Claude 接入與既有模型保持不變。");
  return { changed: true, backupDir, apiKeyMode, restartDesktop: true };
}

export function normalizeToolOutputBudget(value = 10000) {
  if (value === null || value === "" || typeof value === "boolean") fail("工具輸出預算必須是 1～1,000,000 之間的整數。");
  return parseTokenSetting(value, { label: "工具輸出預算", min: 1, max: 1000000 });
}

export async function setToolOutputBudget(value, { readConfig = readUserConfig, writeConfig = writeConfigEdits } = {}) {
  const target = normalizeToolOutputBudget(value);
  const user = await readConfig();
  const previous = deepGet(user.config, "tool_output_token_limit");
  if (previous.present && previous.value === target) return { changed: false, value: target };
  const backupDir = join(backupsRoot, `tool-output-budget-${timestamp()}`);
  ensureDirectory(backupDir);
  copyIfExists(user.filePath, join(backupDir, "config.toml"));
  try {
    await writeConfig([{ keyPath: "tool_output_token_limit", value: target }]);
    const verified = await readConfig();
    if (verified.config.tool_output_token_limit !== target) fail("工具輸出預算驗證失敗。");
  } catch (error) {
    try { await writeConfig([{ keyPath: "tool_output_token_limit", value: previous.present ? previous.value : null }]); }
    catch (restoreError) { console.error(`配置還原失敗：${restoreError.message}；備份：${backupDir}`); }
    throw error;
  }
  return { changed: true, value: target, backupDir };
}

async function managerToolOutputBudget() {
  requireCodexIntegration();
  const user = await readUserConfig();
  return { value: user.config.tool_output_token_limit ?? null, defaultValue: 10000, filePath: user.filePath };
}

async function managerSetToolOutputBudget({ value } = {}) {
  requireCodexIntegration();
  if (readManifest()) assertManagerWritable();
  const result = await setToolOutputBudget(value);
  console.log(result.changed ? "已更新工具輸出預算；請重新啟動 Codex 後測試。" : "設定沒有變更。");
  if (result.backupDir) console.log(`備份：${result.backupDir}`);
  // Do not interrupt active chats automatically for this preference.
  return result;
}

async function managerGlobalContext() {
  requireCodexIntegration();
  if (!codexBin) fail(`未找到 Codex CLI，請先安裝 ${desktopAppName} 或 Codex CLI。`);
  const { config, filePath } = await readUserConfig();
  const current = deepGet(config, "model_context_window");
  const value = current.present ? Number(current.value) : null;
  return { value: Number.isFinite(value) ? value : null, filePath };
}

async function managerSetGlobalContext({ value } = {}) {
  requireCodexIntegration();
  // 全域上下文只改 Codex 的 config.toml，不需要路由器：只裝管理頁時也能調整。
  if (readManifest()) assertManagerWritable();
  else if (!codexBin) fail(`未找到 Codex CLI，請先安裝 ${desktopAppName} 或 Codex CLI。`);
  const target = normalizeGlobalContextWindow(value);
  console.log(target === null
    ? "正在移除全域 model_context_window…"
    : `正在把全域 model_context_window 設為 ${target.toLocaleString("en-US")}…`);
  const result = await setGlobalContextWindow(target);
  managerConfigHints(true);
  if (!result.changed) {
    console.log("設定沒有變更。");
    return { changed: false, value: target };
  }
  console.log(target === null ? "已移除全域上下文，各模型改用自己的上下文。" : "已更新全域上下文。");
  console.log(`設定檔：${result.filePath}`);
  console.log(`備份：${result.backupDir}`);
  return { changed: true, value: target, backupDir: result.backupDir, restartDesktop: codexIntegrationEnabled() };
}

// --- API Key 模式 ---------------------------------------------------------------
//
// 和 Codex 官方的「API Key 登入」相同的登入方式。ChatGPT 帳號額度用完時，桌面版會鎖住本機任務的
// 發送按鈕，連第三方模型也不能送；這個鎖只在「以 ChatGPT 帳號登入」時生效。開啟時：
//   1. 有 ChatGPT 登入就把 Codex 的 auth.json 原封不動搬到路由器目錄備份；沒有登入（安裝時預設）就不用；
//   2. 換成本機隨機產生的 API Key，路由器只放行它對第三方模型的請求；
//   3. 讓 Codex 讀路由器的模型目錄（API Key 登入時 Codex 不會向 /models 拉清單）。
// 任務記錄都在本機（model_provider 仍是 openai），切換前後同一批任務照常出現、可接續。
// 關閉時把備份搬回原位，不需要重新登入；原本就沒有登入的，回到未登入狀態。
// 內部檔名與工作類型沿用 quota-mode，舊版開啟的狀態升級後照常可用。
const quotaModePath = join(installRoot, "quota-mode.json");
const quotaAuthBackupPath = join(installRoot, "quota-mode-chatgpt-auth.json");
const codexAuthPath = join(codexHome, "auth.json");
export const QUOTA_MODE_KEY_PREFIX = "sk-codex-router-quota-";

export function quotaKeyDigest(key) {
  return createHash("sha256").update(String(key)).digest("hex");
}

// chatgpt：ChatGPT 帳號登入；quota：本工具的 API Key 模式；apikey：使用者自己的 API Key；none：沒有登入檔。
export function classifyCodexAuth(auth, keySha256 = null) {
  if (!auth || typeof auth !== "object") return "none";
  const key = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY ? auth.OPENAI_API_KEY : null;
  if (key && keySha256 && quotaKeyDigest(key) === keySha256) return "quota";
  if (auth.auth_mode !== "apikey" && typeof auth.tokens?.refresh_token === "string" && auth.tokens.refresh_token) {
    return "chatgpt";
  }
  return key ? "apikey" : "none";
}

export function quotaModeAuthFile(key) {
  return { auth_mode: "apikey", OPENAI_API_KEY: key, tokens: null, last_refresh: null };
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function readQuotaMode() {
  try { return readJsonIfExists(quotaModePath); } catch { return null; }
}

function quotaModeEnabled() {
  return readQuotaMode()?.enabled === true;
}

function codexLogin(state = readQuotaMode()) {
  try { return classifyCodexAuth(readJsonIfExists(codexAuthPath), state?.keySha256); }
  catch { return "unreadable"; }
}

function writeFileAtomicRaw(path, content, mode = 0o600) {
  const temporaryPath = `${path}.tmp-${process.pid}`;
  writeFileSync(temporaryPath, content, { mode });
  renameSync(temporaryPath, path);
  chmodSync(path, mode);
}

// ChatGPT 帳號的訂閱方案：讀 Codex 登入檔裡 id_token 的 chatgpt_plan_type（上次刷新登入時的快照）。
// API Key 模式下 auth.json 是 API Key，改讀模式開啟前保存的帳號登入備份。不回傳任何 token。
export function codexPlanFromAuth(auth) {
  const token = auth?.tokens?.id_token;
  if (typeof token !== "string" || token.split(".").length < 2) return null;
  let claims;
  try { claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))?.["https://api.openai.com/auth"]; }
  catch { return null; }
  const plan = typeof claims?.chatgpt_plan_type === "string" ? claims.chatgpt_plan_type.trim().toLowerCase() : "";
  if (!/^[a-z0-9_-]{1,32}$/.test(plan)) return null;
  const time = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
  return { plan, free: plan === "free", activeUntil: time(claims.chatgpt_subscription_active_until),
    lastChecked: time(claims.chatgpt_subscription_last_checked) };
}

export function codexAccountPlan() {
  const quota = quotaModeEnabled();
  let auth = null;
  try { auth = readJsonIfExists(quota ? quotaAuthBackupPath : codexAuthPath); } catch {}
  const info = codexPlanFromAuth(auth);
  if (info) return { ...info, source: quota ? "quota-backup" : "codex-login" };
  return { plan: null, free: false, source: quota ? "api-key-mode" : "not-logged-in" };
}

function safeAccountPlan() {
  try { return codexAccountPlan(); } catch { return { plan: null, free: false, source: "unreadable" }; }
}

// 免費方案沒有內建 image_gen、也用不到官方模型：添加第三方模型後自動隱藏官方模型，並提示中轉生圖。
// 只在從未設定過時套用；使用者之後手動改回就尊重他的選擇。
export async function applyFreePlanDefaults() {
  const account = safeAccountPlan();
  if (!account.free) return null;
  const result = { plan: account.plan, hiddenOfficial: false, imagegenHint: false };
  const settings = readSettingsIfExists();
  if (codexIntegrationEnabled() && !quotaModeEnabled() && settings.hideOfficialModels === undefined) {
    try {
      const changed = await managerSetOfficialModelsVisibility({ hidden: true });
      result.hiddenOfficial = changed.changed === true;
      if (result.hiddenOfficial) console.log("偵測到免費方案（free）：官方模型無法使用，已自動隱藏官方模型選項，可在「Codex設定」改回。");
    } catch (error) {
      console.error(`免費方案：自動隱藏官方模型未完成（${error.message}），可稍後在「Codex設定」手動開啟。`);
    }
  }
  let imagegenEnabled = false;
  try { imagegenEnabled = Boolean(relayConfig()); } catch {}
  if (!imagegenEnabled) {
    result.imagegenHint = true;
    console.log("提示：免費方案的內建 image_gen 不可用，建議到「生圖」頁啟用中轉生圖。");
  }
  return result;
}

function quotaModeStatus() {
  const state = readQuotaMode();
  const enabled = state?.enabled === true;
  const login = codexLogin(state);
  const settings = readSettingsIfExists();
  return {
    enabled,
    since: enabled && typeof state.enabledAt === "string" ? state.enabledAt : null,
    login,
    // 開啟前的登入方式：chatgpt 關閉時還原 ChatGPT 登入；none 關閉後回到未登入。
    previousLogin: enabled ? (state.previousLogin === "none" ? "none" : "chatgpt") : null,
    // 模式開著但登入檔被改回其他登入（例如在 Codex 裡重新登入），或反過來。
    consistent: enabled ? login === "quota" : login !== "quota",
    backupPresent: existsSync(quotaAuthBackupPath),
    customModelCount: Array.isArray(settings.routes) ? settings.routes.length : 0,
  };
}

async function assertRouterConfigured(port) {
  const config = (await readUserConfig()).config;
  const targetUrls = [`http://127.0.0.1:${port}/v1`, `http://localhost:${port}/v1`];
  if ((config.model_provider && config.model_provider !== "openai") ||
      !targetUrls.includes(String(config.openai_base_url || "").replace(/\/$/, ""))) {
    fail("Codex 目前沒有指向這個路由器，請先確認供應商與 Base URL 設定；未改動配置。");
  }
  if (config.model_catalog_json && !isManagedCatalogPath(config.model_catalog_json, catalogPath)) {
    fail("目前使用自行指定的 model_catalog_json，請先確認該目錄設定；未改動配置。");
  }
  return config;
}

export async function enableQuotaMode({ allowLoggedOut = true } = {}) {
  const { settings, manifest } = requireInstallation();
  if (!codexBin) fail(`未找到 Codex CLI，請先安裝 ${desktopAppName} 或 Codex CLI。`);
  const current = readQuotaMode();
  const login = codexLogin(current);
  if (current?.enabled === true && login === "quota") {
    await assertRouterConfigured(Number(settings.port ?? manifest.port));
    writeJsonAtomic(apiKeyCatalogPath, apiKeyCatalog(readCatalogIfExists()));
    await writeConfigEdits([{ keyPath: "model_catalog_json", value: apiKeyCatalogPath }]);
    console.log("已經是 API Key 模式。");
    return { changed: false, enabled: true };
  }
  if (login === "unreadable") fail("無法讀取 Codex 的登入檔（auth.json），未改動任何設定。");
  if (login === "apikey") fail("Codex 目前以您自己的 OpenAI API Key 登入，請先在 Codex 登出後再開啟。");
  if (login === "none") {
    // auth.json 不存在但 CLI 顯示已登入：登入資訊存在系統鑰匙圈，無法安全切換。
    if (verifyLogin() !== "none") fail("Codex 的 ChatGPT 登入資訊存放在系統鑰匙圈，API Key 模式無法自動切換與還原。");
    if (!allowLoggedOut) fail("Codex 目前沒有登入帳號。");
  }
  const port = Number(settings.port ?? manifest.port);
  await waitForHealth(port);
  const config = await assertRouterConfigured(port);
  const user = await readUserConfig();
  const catalogAdded = !config.model_catalog_json;
  const backupDir = join(backupsRoot, `api-key-mode-on-${timestamp()}`);
  ensureDirectory(backupDir);
  copyIfExists(user.filePath, join(backupDir, "config.toml"));

  // 原始位元組原封不動地保存，不經過解析再序列化，關閉時才能完整還原。
  const original = login === "chatgpt" ? readFileSync(codexAuthPath) : null;
  const key = QUOTA_MODE_KEY_PREFIX + randomBytes(24).toString("hex");
  let catalogWritten = false;
  let authWritten = false;
  try {
    if (original) {
      console.log("正在備份 ChatGPT 登入檔…");
      writeFileAtomicRaw(quotaAuthBackupPath, original);
      if (!readFileSync(quotaAuthBackupPath).equals(original)) fail("ChatGPT 登入檔備份驗證失敗。");
    }
    writeJsonAtomic(quotaModePath, {
      enabled: true, keySha256: quotaKeyDigest(key), enabledAt: new Date().toISOString(), catalogAdded,
      previousLogin: original ? "chatgpt" : "none",
    });
    {
      console.log("正在讓 Codex 改讀路由器的模型目錄…");
      writeJsonAtomic(apiKeyCatalogPath, apiKeyCatalog(readCatalogIfExists()));
      catalogWritten = true;
      await writeConfigEdits([{ keyPath: "model_catalog_json", value: apiKeyCatalogPath }]);
      const verified = (await readUserConfig()).config.model_catalog_json;
      if (!isManagedCatalogPath(verified, catalogPath)) fail("模型目錄設定驗證失敗。");
    }
    console.log("正在切換為 API Key 登入（本機產生的 Key，只有路由器認得）…");
    authWritten = true;
    writeJsonAtomic(codexAuthPath, quotaModeAuthFile(key));
    const account = await codexRpc("account/read", { refreshToken: false });
    if (account?.account?.type !== "apiKey") fail("Codex 沒有讀到新的登入方式。");
    const expected = settings.routes.map((route) => route.pickerSlug);
    const listed = await codexRpc("model/list", { includeHidden: true },
      (result) => expected.every((slug) => result?.data?.some((model) => model.id === slug && model.hidden === false)) &&
        Array.isArray(result?.data) && result.data.every(model => model.id.startsWith("custom/") || (!expected.length && model.hidden === true)));
    const missing = expected.filter((slug) => !listed.data.some((model) => model.id === slug));
    if (missing.length) fail(`模型選單缺少第三方模型：${missing.join("、")}`);
  } catch (error) {
    console.error("開啟失敗，正在還原…");
    if (authWritten) {
      if (original) writeFileAtomicRaw(codexAuthPath, original);
      else rmSync(codexAuthPath, { force: true });
    }
    if (catalogWritten) {
      try { await writeConfigEdits([{ keyPath: "model_catalog_json", value: config.model_catalog_json || null }]); }
      catch { console.error(`模型目錄設定還原失敗，原配置備份：${join(backupDir, "config.toml")}`); }
    }
    rmSync(quotaModePath, { force: true });
    rmSync(quotaAuthBackupPath, { force: true });
    throw error;
  }
  console.log("已開啟 API Key 模式：第三方模型可以照常發送，官方模型暫停使用。");
  console.log("原本的任務都會保留，打開後在模型選單改選第三方模型即可接續。");
  return { changed: true, enabled: true, backupDir, restartDesktop: codexIntegrationEnabled() };
}

export async function disableQuotaMode({ quiet = false } = {}) {
  const state = readQuotaMode();
  const login = codexLogin(state);
  if (state?.enabled !== true && login !== "quota") {
    if (!quiet) console.log("API Key 模式沒有開啟。");
    return { changed: false, enabled: false };
  }
  if (login === "unreadable") fail("無法讀取 Codex 的登入檔（auth.json），未改動任何設定。");
  if (login === "apikey") {
    fail(`Codex 目前改用了其他 API Key 登入，為避免覆蓋未自動還原。原本的 ChatGPT 登入檔備份在：${quotaAuthBackupPath}`);
  }
  const backupDir = join(backupsRoot, `api-key-mode-off-${timestamp()}`);
  ensureDirectory(backupDir);
  let user = null;
  if (codexBin) {
    user = await readUserConfig();
    copyIfExists(user.filePath, join(backupDir, "config.toml"));
  }
  const wasLoggedOut = state?.previousLogin === "none" && !existsSync(quotaAuthBackupPath);
  if (login === "quota" || login === "none") {
    if (wasLoggedOut) {
      // 開啟前本來就沒有登入：移走本機 Key，回到未登入狀態（檔案搬進備份目錄，不直接刪除）。
      if (existsSync(codexAuthPath)) renameSync(codexAuthPath, join(backupDir, "auth.json"));
      if (!quiet) console.log("已移除本機 API Key 登入；Codex 會回到未登入狀態，可以改用 ChatGPT 帳號登入。");
    } else {
      let backup = null;
      try { backup = readJsonIfExists(quotaAuthBackupPath); } catch { /* 下面統一回報 */ }
      if (classifyCodexAuth(backup) !== "chatgpt") {
        fail(`找不到可用的 ChatGPT 登入檔備份（${quotaAuthBackupPath}），未改動任何設定。可以在 Codex 裡重新以 ChatGPT 登入。`);
      }
      console.log("正在還原 ChatGPT 登入…");
      // 同一個檔案系統內搬移：不留下第二份權杖。
      renameSync(quotaAuthBackupPath, codexAuthPath);
      chmodSync(codexAuthPath, 0o600);
    }
  } else {
    console.log("Codex 已經重新以 ChatGPT 登入，保留目前的登入。");
    rmSync(quotaAuthBackupPath, { force: true });
  }
  if (user && isManagedCatalogPath(user.config.model_catalog_json, catalogPath)) {
    await writeConfigEdits([{ keyPath: "model_catalog_json", value: state?.catalogAdded === false ? catalogPath : null }]);
  }
  rmSync(quotaModePath, { force: true });
  if (!quiet) console.log(wasLoggedOut && login !== "chatgpt"
    ? "已關閉 API Key 模式。登入 ChatGPT 帳號後，官方與第三方模型都能使用；原本的任務都會保留。"
    : "已關閉 API Key 模式，官方模型恢復可用；原本的任務都會保留。");
  return { changed: true, enabled: false, backupDir, restartDesktop: true };
}

// --- 背景任務模型 ----------------------------------------------------------------
//
// light 可選 Codex 預設、官方 Luna 或自訂模型。記憶整理沿用原有的獨立設定。
const backgroundModelPath = join(installRoot, "background-model.json");
export const BACKGROUND_MODEL_KINDS = ["light", "memory"];

function readBackgroundModels() {
  const valid = (value) => (typeof value === "string" && value.startsWith("custom/") ? value : null);
  try {
    const value = readJsonIfExists(backgroundModelPath) || {};
    return { light: value.light === "official" ? "official" : valid(value.light ?? value.model), memory: valid(value.memory) };
  } catch { return { light: null, memory: null }; }
}

async function managerSetBackgroundModel({ kind, model } = {}) {
  requireCodexIntegration();
  assertManagerWritable();
  const { settings } = requireInstallation();
  if (!BACKGROUND_MODEL_KINDS.includes(kind)) fail("未知的背景任務種類。");
  const target = model === null || model === "" || model === undefined ? null : String(model);
  const official = kind === "light" && target === "official";
  if (target && !official && !settings.routes.some((route) => route.pickerSlug === target)) {
    fail("找不到這個自訂模型，請重新整理管理頁。");
  }
  const current = readBackgroundModels();
  if (current[kind] === target) {
    console.log("設定沒有變更。");
    return { changed: false, ...current };
  }
  const next = { ...current, [kind]: target };
  const label = kind === "memory" ? "記憶整理" : "任務標題、後續建議、Tab 預測與分支描述";
  if (next.light || next.memory) {
    writeJsonAtomic(backgroundModelPath, { light: next.light, memory: next.memory, updatedAt: new Date().toISOString() });
  } else {
    rmSync(backgroundModelPath, { force: true });
  }
  console.log(target ? `${label}改用 ${official ? "GPT-6-Luna" : target}，不必重新啟動。` : `${label}改回跟隨 Codex 預設。`);
  return { changed: true, ...next };
}

// --- 網頁搜尋模型 ----------------------------------------------------------------
//
// Codex 的網頁搜尋把目前聊天的模型 slug 一起送給官方後端；聊天選了 custom/ 模型時官方不認得，
// 路由器優先使用 settings.searchModel。自動模式選最新版 Sol，沒有 Sol 時沿用官方目錄順序。
// 路由器每次搜尋都重讀 settings.json，不必重新啟動。
const SEARCH_MODEL_EXCLUDED = new Set(["codex-auto-review"]);

function searchModelOptions(catalogModels) {
  const rank = (model) => (Number.isFinite(model.priority) ? model.priority : Number.POSITIVE_INFINITY);
  return catalogModels
    .filter((model) => typeof model?.slug === "string" && model.slug && !model.slug.startsWith("custom/") &&
      !SEARCH_MODEL_EXCLUDED.has(model.slug))
    .sort((a, b) => rank(a) - rank(b))
    .map((model) => ({ slug: model.slug, displayName: terminalSafeText(model.display_name || model.slug, 80) || model.slug }));
}

// 安裝器和路由器是獨立的單檔模組。兩邊都從已按 priority 排序的官方模型中挑最新版 Sol。
function automaticSearchModel(options) {
  const sol = options.filter(({ slug }) => /^gpt-\d+(?:\.\d+)*-sol$/.test(slug));
  sol.sort((a, b) => b.slug.localeCompare(a.slug, "en", { numeric: true }));
  return (sol[0] ?? options[0])?.slug ?? null;
}

export function searchModelState(settings, catalogModels) {
  const options = searchModelOptions(catalogModels);
  const preferred = typeof settings.searchModel === "string" ? settings.searchModel.trim() : "";
  const configured = preferred && !preferred.startsWith("custom/") ? preferred : null;
  return { configured, auto: automaticSearchModel(options), options };
}

async function managerSetSearchModel({ model } = {}) {
  requireCodexIntegration();
  assertManagerWritable();
  const { settings, catalog } = requireInstallation();
  const target = model === null || model === "" || model === undefined ? null : String(model).trim();
  if (target && target.startsWith("custom/")) fail("網頁搜尋只能使用官方模型。");
  if (target && !searchModelOptions(Array.isArray(catalog?.models) ? catalog.models : [])
    .some((option) => option.slug === target)) {
    fail("找不到這個官方模型，請重新整理管理頁。");
  }
  const current = typeof settings.searchModel === "string" && settings.searchModel.trim() ? settings.searchModel.trim() : null;
  if (current === target) {
    console.log("設定沒有變更。");
    return { changed: false, searchModel: target };
  }
  const next = { ...settings };
  if (target) next.searchModel = target;
  else delete next.searchModel;
  writeJsonAtomic(settingsPath, next);
  console.log(target ? `網頁搜尋改用 ${target}，不必重新啟動。` : "網頁搜尋改回自動挑選官方模型。");
  return { changed: true, searchModel: target };
}

// --- 模型使用記錄 ----------------------------------------------------------------

// --- 第三方模型生圖保護 ------------------------------------------------------------
//
// 部分中轉站看到 Codex 用戶端的 User-Agent 就在伺服器端替模型生圖，並把思考深度當成
// 圖片 complexity，不支援的圖片模型會讓整輪失敗。這部分預設開啟：路由器改用自己的
// User-Agent；路由器依內容重讀，不必重新啟動；只有關閉時才寫檔。
// 管理頁的開關另外控制 Codex 內建的 Image Gen（config.toml 的 features.image_generation）：
// 勾選時關閉內建工具，生圖只走 $router-imagegen；取消時移除這個設定，回到 Codex 預設。
const upstreamImageGuardPath = join(installRoot, "upstream-image-guard.json");

function readUpstreamImageGuard() {
  try { return readJsonIfExists(upstreamImageGuardPath)?.enabled !== false; } catch { return true; }
}

// available：有 Codex 且已接入，能讀寫 features.image_generation；disabled：使用者設定檔明確關閉。
async function builtinImagegenStatus() {
  if (!codexBin || !codexIntegrationEnabled()) return { available: false, disabled: false };
  try {
    const { config } = await readUserConfig();
    return { available: true, disabled: deepGet(config, "features.image_generation").value === false };
  } catch (error) {
    return { available: false, disabled: false, error: error.message };
  }
}

async function managerImagegenStatus() {
  return { ...relayImagegenStatus(), builtinImagegen: await builtinImagegenStatus() };
}

async function setBuiltinImagegenDisabled(disabled) {
  const userConfig = await readUserConfig();
  const previous = deepGet(userConfig.config, "features.image_generation");
  if (disabled ? previous.value === false : !previous.present) return { changed: false };
  const backupDir = join(backupsRoot, `builtin-imagegen-${timestamp()}`);
  ensureDirectory(backupDir);
  copyIfExists(userConfig.filePath, join(backupDir, "config.toml"));
  const target = disabled ? false : null;
  try {
    await writeConfigEdits([{ keyPath: "features.image_generation", value: target }]);
    const verified = deepGet((await readUserConfig()).config, "features.image_generation");
    if (disabled ? verified.value !== false : verified.present) fail("內建 Image Gen 設定驗證失敗。");
  } catch (error) {
    try {
      await writeConfigEdits([{ keyPath: "features.image_generation", value: previous.present ? previous.value : null }]);
    } catch (restoreError) {
      console.error(`配置還原失敗：${restoreError.message}；備份：${backupDir}`);
    }
    throw error;
  }
  return { changed: true, backupDir, filePath: userConfig.filePath };
}

async function managerSetUpstreamImageGuard({ enabled } = {}) {
  assertManagerWritable();
  requireInstallation();
  if (typeof enabled !== "boolean") fail("請指定是否開啟。");
  const builtin = await builtinImagegenStatus();
  const guardChanged = readUpstreamImageGuard() !== enabled;
  if (!guardChanged && (!builtin.available || builtin.disabled === enabled)) {
    console.log("設定沒有變更。");
    return { changed: false, enabled };
  }
  let builtinResult = { changed: false };
  if (builtin.available) {
    console.log(enabled ? "正在關閉 Codex 內建 Image Gen…" : "正在恢復 Codex 內建 Image Gen…");
    builtinResult = await setBuiltinImagegenDisabled(enabled);
    if (builtinResult.changed) {
      console.log(enabled
        ? "已關閉 Codex 內建 Image Gen（features.image_generation = false），官方與第三方模型都不再使用它。"
        : "已恢復 Codex 內建 Image Gen（移除 features.image_generation）。");
      console.log(`備份：${builtinResult.backupDir}`);
    }
  }
  if (guardChanged) {
    if (enabled) rmSync(upstreamImageGuardPath, { force: true });
    else writeJsonAtomic(upstreamImageGuardPath, { enabled: false, updatedAt: new Date().toISOString() });
    console.log(enabled
      ? "已開啟：第三方模型不再由上游代為生圖。"
      : "已關閉：第三方模型的請求恢復原本的 Codex 用戶端識別。");
  }
  if (builtinResult.changed) console.log(`請重新啟動 ${desktopAppName}，新任務才會套用。`);
  return { changed: true, enabled, builtinImagegenDisabled: builtin.available ? enabled : null,
    restartDesktop: builtinResult.changed };
}
//
// 讀取現行記錄、日期歸檔和舊版的 usage.jsonl.1。用量統計與最近請求各用自己的時間範圍。
const usageLogPath = join(installRoot, "usage.jsonl");
const usagePageSize = 100;
const hourMs = 3600000;
const usageHistoryHours = 30 * 24;

function usageAverage(sum, count) {
  return count > 0 ? sum / count : null;
}

function usageMedian(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// 路由器以第一段到最後一段串流輸出的視窗計算 TPS，並記下 generationMs。更早的紀錄只有首次輸出與
// 總耗時，在這裡依同一套規則重算：沒有串流出來的推理 tokens 不計入、視窗不到 0.5 秒不算。
// 原本就沒有 TPS 的紀錄（失敗、整段一次送達的 CLI 回覆）維持 null。
const usageMinGenerationMs = 500;

function recordedOutputTps(record) {
  // 舊版有首次輸出時間、明確沒有首次文字時間的紀錄，是由工具呼叫觸發的。
  const hasText = record.hasText ?? !(record.firstTextMs === null && Number.isFinite(record.firstOutputMs));
  if (!hasText || !Number.isFinite(record.outputTps)) return null;
  if (Object.hasOwn(record, "generationMs")) return record.outputTps;
  const windowMs = record.durationMs - record.firstOutputMs;
  const output = Number(record.output) || 0;
  const reasoningStreamed = Number.isFinite(record.firstTextMs) && record.firstOutputMs < record.firstTextMs;
  const tokens = reasoningStreamed ? output : output - (Number(record.reasoning) || 0);
  return windowMs >= usageMinGenerationMs && tokens >= 2 ? (tokens - 1) * 1000 / windowMs : null;
}

// 所有輸入都計入命中率分母，未回報的快取讀取量按零計算，原始日誌保留 null。
// 使用記錄頁的趨勢小圖：把時間範圍切成固定數量的區段，各自累計請求、失敗、快取與耗時。
export function usageSeries(records, since, until, count = 24) {
  const span = Math.max(1, until - since) / count;
  const buckets = Array.from({ length: count }, () => ({ requests: 0, failed: 0, input: 0, cached: 0, output: 0, durationMs: 0, durationSamples: 0 }));
  for (const record of records) {
    const at = Date.parse(record?.at);
    if (!Number.isFinite(at) || at < since || at > until) continue;
    const bucket = buckets[Math.min(count - 1, Math.floor((at - since) / span))];
    bucket.requests += 1;
    if (record.status === "failed") bucket.failed += 1;
    for (const field of ["input", "cached", "output"]) bucket[field] += Number(record[field]) || 0;
    if (Number.isFinite(record.durationMs) && record.durationMs >= 0) {
      bucket.durationMs += record.durationMs;
      bucket.durationSamples += 1;
    }
  }
  return buckets;
}

export function summarizeUsage(records) {
  const byModel = new Map();
  const total = { requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, failed: 0, durationMs: 0 };
  let totalDurationSamples = 0;
  let totalFirstOutputMs = 0;
  let totalFirstOutputSamples = 0;
  for (const record of records) {
    const key = record.model || "-";
    const entry = byModel.get(key) || { model: key, provider: record.provider || null, route: record.route || null,
      requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, failed: 0, durationMs: 0, background: 0,
      durationSamples: 0, firstOutputMs: 0, firstOutputSamples: 0, outputTps: [] };
    for (const target of [entry, total]) {
      target.requests += 1;
      for (const field of ["input", "cached", "cacheWrite", "output", "reasoning"]) target[field] += Number(record[field]) || 0;
      if (record.status === "failed") target.failed += 1;
    }
    if (Number.isFinite(record.durationMs) && record.durationMs >= 0) {
      entry.durationMs += record.durationMs;
      total.durationMs += record.durationMs;
      entry.durationSamples += 1;
      totalDurationSamples += 1;
    }
    const firstOutputMs = record.firstOutputMs ?? record.firstTextMs;
    if (Number.isFinite(firstOutputMs) && firstOutputMs >= 0) {
      entry.firstOutputMs += firstOutputMs;
      entry.firstOutputSamples += 1;
      totalFirstOutputMs += firstOutputMs;
      totalFirstOutputSamples += 1;
    }
    const outputTps = recordedOutputTps(record);
    if (Number.isFinite(outputTps) && outputTps >= 0) entry.outputTps.push(outputTps);
    if (record.background) entry.background += 1;
    byModel.set(key, entry);
  }
  const rate = (item) => item.input > 0 ? item.cached / item.input : null;
  return {
    total: { ...total, cacheHitRate: rate(total), avgDurationMs: usageAverage(total.durationMs, totalDurationSamples),
      avgFirstOutputMs: usageAverage(totalFirstOutputMs, totalFirstOutputSamples) },
    models: [...byModel.values()].map(({ durationSamples, firstOutputMs, firstOutputSamples, outputTps, ...item }) => ({
      ...item, cacheHitRate: rate(item),
      avgDurationMs: usageAverage(item.durationMs, durationSamples),
      avgFirstOutputMs: usageAverage(firstOutputMs, firstOutputSamples),
      // 單次 TPS 的分布有長尾（短回覆、半段緩衝），平均值會被少數極端值拉高；取中位數（tokps 的 p50）。
      medianOutputTps: usageMedian(outputTps),
      outputTpsSamples: outputTps.length,
    }))
      .sort((left, right) => right.input + right.output - (left.input + left.output)),
  };
}

function managerUsage({ page = 1, model = "", sinceHours = 24, asOf, hideBackground = false, entries: includeEntries = true } = {}) {
  const now = Date.now();
  const snapshot = Number.isSafeInteger(asOf) && asOf <= now && asOf >= now - hourMs ? asOf : now;
  const hours = Math.min(Math.max(Number(sinceHours) || 24, 1), usageHistoryHours);
  const summarySince = snapshot - hours * hourMs;
  const recentSince = snapshot - usageHistoryHours * hourMs;
  const cutoffDay = new Date(recentSince).toISOString().slice(0, 10);
  const summaryRecords = [];
  const recent = [];
  let archives = [];
  try {
    archives = readdirSync(installRoot).filter((name) =>
      /^usage\.jsonl\.\d{4}-\d{2}-\d{2}\.[a-f0-9]{16}$/.test(name) && name.slice(12, 22) >= cutoffDay);
  } catch { /* The router may not be installed yet. */ }
  for (const path of [usageLogPath + ".1", ...archives.map((name) => join(installRoot, name)), usageLogPath]) {
    let text;
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        const at = Date.parse(record?.at);
        if (!Number.isFinite(at) || at > snapshot) continue;
        if (at >= summarySince) summaryRecords.push(record);
        if (at >= recentSince) recent.push(record);
      } catch { /* 寫到一半的行 */ }
    }
  }
  return {
    sinceHours: hours, summary: summarizeUsage(summaryRecords), asOf: snapshot,
    series: usageSeries(summaryRecords, summarySince, snapshot),
    ...recentUsagePage(recent, { model, page, includeEntries, hideBackground }),
    logPath: usageLogPath,
  };
}

export function recentUsagePage(recent, { model = "", page = 1, includeEntries = true, hideBackground = false } = {}) {
  if (hideBackground === true) recent = recent.filter(record => !record.background);
  const recentModels = [...new Set(recent.map(record => record.model).filter(Boolean))];
  const filtered = model ? recent.filter(record => record.model === model) : recent;
  const pages = Math.max(1, Math.ceil(filtered.length / usagePageSize));
  const current = Number.isSafeInteger(page) ? Math.min(Math.max(1, page), pages) : 1;
  const offset = (current - 1) * usagePageSize;
  return {
    recentModels,
    entries: includeEntries === false ? [] : filtered.toSorted((left, right) => right.at.localeCompare(left.at))
      .slice(offset, offset + usagePageSize).map(record => ({ ...record, outputTps: recordedOutputTps(record) })),
    pagination: { page: current, pages, total: filtered.length },
  };
}

async function managerSetQuotaMode({ enabled } = {}) {
  requireCodexIntegration();
  if (readManifest() || enabled !== true) assertManagerWritable();
  if (typeof enabled !== "boolean") fail("請指定要開啟或關閉 API Key 模式。");
  if (enabled) {
    if (!readManifest()) {
      await install({ bare: true });
      if (quotaModeEnabled()) return { changed: true, enabled: true, restartDesktop: true };
    }
    return enableQuotaMode();
  }
  // 開啟前本來就沒有登入：先帶使用者登入 ChatGPT，登入成功才關閉模式；
  // 登入失敗或取消時什麼都不改，第三方模型照常可用。
  if (readQuotaMode()?.previousLogin === "none" && !existsSync(quotaAuthBackupPath)) {
    await loginCodexWithChatgpt();
  }
  return disableQuotaMode();
}

async function managerSetOfficialModelsVisibility({ hidden } = {}) {
  requireCodexIntegration();
  assertManagerWritable();
  if (typeof hidden !== "boolean") fail("請指定是否隱藏官方模型。");
  const { settings, catalog } = requireInstallation();
  if ((settings.hideOfficialModels === true) === hidden) return { changed: false };
  if (quotaModeEnabled()) fail("請先關閉 API Key 模式，再設定官方模型選項。");
  await assertRouterConfigured(settings.port);
  const user = await readUserConfig();
  if (user.config.model_catalog_json) fail("目前使用固定模型目錄，請先同步與修復模型清單，再設定官方模型選項。");
  const customSlugs = catalog.models.filter(model => model.slug.startsWith("custom/") && model.visibility === "list" &&
    settings.routes.some(route => route.pickerSlug === model.slug)).map(model => model.slug);
  if (hidden && !customSlugs.length) fail("請先添加第三方模型。");
  const backupDir = join(backupsRoot, `official-model-visibility-${timestamp()}`);
  ensureDirectory(backupDir);
  if (!copyIfExists(settingsPath, join(backupDir, "settings.json"))) fail("無法備份 settings.json，已取消。");
  try {
    writeJsonAtomic(settingsPath, { ...settings, hideOfficialModels: hidden });
    invalidatePickerCache(codexHome, backupDir);
    // 驗證 Codex 真正讀到的選單；不更改登入、預設模型或聊天內容。
    await codexRpc("model/list", { includeHidden: true }, result => {
      if (!hasExpectedModels(result, customSlugs) || !customSlugs.every(slug =>
        result.data.some(model => model.id === slug && model.hidden === false))) return false;
      const official = result.data.filter(model => !model.id.startsWith("custom/"));
      if (!official.length) return false;
      if (hidden) return official.every(model => model.hidden === true);
      const entries = new Map((readCatalogIfExists()?.models || []).map(model => [model.slug, model]));
      return official.every(model => model.hidden === (entries.get(model.id)?.visibility === "hide"));
    });
  } catch (error) {
    copyIfExists(join(backupDir, "settings.json"), settingsPath);
    invalidatePickerCacheAfterFailure();
    throw error;
  }
  console.log(hidden ? "已隱藏官方模型選項。" : "已恢復官方模型選項。");
  console.log(`備份：${backupDir}`);
  return { changed: true, hidden, backupDir, restartDesktop: true };
}

export function normalizeQuotaProtectionSetting(raw) {
  const clamp = (value, fallback) => {
    const num = Number(value);
    return Number.isInteger(num) && num >= 1 && num <= 99 ? num : fallback;
  };
  return {
    enabled: raw?.enabled === true,
    fiveHourThreshold: clamp(raw?.fiveHourThreshold, 95),
    weeklyThreshold: clamp(raw?.weeklyThreshold, 98),
  };
}

export function normalizePrivacyFilterSetting(raw) {
  return {
    enabled: raw?.enabled === true,
    scrubPii: raw?.scrubPii !== false,
    scrubSecrets: raw?.scrubSecrets !== false,
    scrubToolResults: raw?.scrubToolResults === true,
  };
}

async function managerSetClassicSubagents({ enabled } = {}) {
  requireCodexIntegration();
  assertManagerWritable();
  if (typeof enabled !== "boolean") fail("請指定是否開啟跨供應商子 Agent 經典工具。");
  const { settings, catalog } = requireInstallation();
  if ((settings.classicSubagents === true) === enabled) {
    return { changed: false, enabled, forcesMultiAgentV2: readLocalCodexMultiAgentV2Override() };
  }
  const backupDir = join(backupsRoot, `classic-subagents-${timestamp()}`);
  ensureDirectory(backupDir);
  if (!copyIfExists(settingsPath, join(backupDir, "settings.json"))) fail("無法備份 settings.json，已取消。");
  writeJsonAtomic(settingsPath, { ...settings, classicSubagents: enabled });
  if (catalog && Array.isArray(catalog.models)) {
    writeJsonAtomic(apiKeyCatalogPath, apiKeyCatalog(catalog, enabled));
  }
  invalidatePickerCache(codexHome, backupDir);
  const forcesMultiAgentV2 = readLocalCodexMultiAgentV2Override();
  console.log(enabled ? "已開啟跨供應商子 Agent 經典工具（重啟 Codex 後生效）。" : "已關閉跨供應商子 Agent 經典工具（重啟 Codex 後生效）。");
  if (enabled && forcesMultiAgentV2) {
    console.log("注意：~/.codex/config.toml 的 [features] multi_agent_v2 = true 優先級較高，請移除該設定再重啟 Codex。");
  }
  console.log(`備份：${backupDir}`);
  return { changed: true, enabled, forcesMultiAgentV2, backupDir, restartDesktop: true };
}

async function managerSetDefaultSubagent({ model = null, reasoningEffort = null } = {}) {
  requireCodexIntegration();
  if (!codexBin) fail("未找到 Codex CLI。");
  const targetModel = typeof model === "string" && model.trim() ? model.trim() : null;
  const targetEffort = targetModel && typeof reasoningEffort === "string" && EFFORTS.includes(reasoningEffort.trim())
    ? reasoningEffort.trim() : null;
  const userConfig = await readUserConfig();
  const prevModel = deepGet(userConfig.config, "agents.default_subagent_model");
  const prevEffort = deepGet(userConfig.config, "agents.default_subagent_reasoning_effort");
  const prevModelVal = prevModel.present ? prevModel.value : null;
  const prevEffortVal = prevEffort.present ? prevEffort.value : null;
  if (prevModelVal === targetModel && prevEffortVal === targetEffort) {
    return { changed: false, model: targetModel, reasoningEffort: targetEffort };
  }
  const backupDir = join(backupsRoot, `default-subagent-${timestamp()}`);
  ensureDirectory(backupDir);
  copyIfExists(userConfig.filePath, join(backupDir, "config.toml"));
  try {
    await writeConfigEdits([
      { keyPath: "agents.default_subagent_model", value: targetModel },
      { keyPath: "agents.default_subagent_reasoning_effort", value: targetEffort },
    ]);
    const verified = await readUserConfig();
    const checkModel = deepGet(verified.config, "agents.default_subagent_model");
    const checkEffort = deepGet(verified.config, "agents.default_subagent_reasoning_effort");
    if ((targetModel == null ? checkModel.present : checkModel.value !== targetModel) ||
        (targetEffort == null ? checkEffort.present : checkEffort.value !== targetEffort)) {
      fail("預設子 Agent 模型配置驗證失敗。");
    }
  } catch (error) {
    try {
      await writeConfigEdits([
        { keyPath: "agents.default_subagent_model", value: prevModelVal },
        { keyPath: "agents.default_subagent_reasoning_effort", value: prevEffortVal },
      ]);
    } catch {}
    throw error;
  }
  managerConfigHints(true);
  console.log(targetModel
    ? `已設定預設子 Agent 模型為 ${targetModel}${targetEffort ? `（${targetEffort}）` : ""}（新開對話即生效）。`
    : "已清除預設子 Agent 模型，改回跟隨主模型。");
  console.log(`備份：${backupDir}`);
  return { changed: true, model: targetModel, reasoningEffort: targetEffort, backupDir };
}

async function managerSetQuotaProtection({ enabled, fiveHourThreshold, weeklyThreshold } = {}) {
  assertManagerWritable();
  const { settings } = requireInstallation();
  const current = normalizeQuotaProtectionSetting(settings.quotaProtection);
  const nextEnabled = typeof enabled === "boolean" ? enabled : current.enabled;
  const parseThreshold = (value, fallback, label) => {
    if (value === undefined || value === null || value === "") return fallback;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 1 || num > 99) fail(`${label}必須是 1 到 99 的整數。`);
    return num;
  };
  const next = {
    enabled: nextEnabled,
    fiveHourThreshold: parseThreshold(fiveHourThreshold, current.fiveHourThreshold, "5 小時額度門檻"),
    weeklyThreshold: parseThreshold(weeklyThreshold, current.weeklyThreshold, "每週額度門檻"),
  };
  if (JSON.stringify(current) === JSON.stringify(next)) return { changed: false, quotaProtection: next };
  const backupDir = join(backupsRoot, `quota-protection-${timestamp()}`);
  ensureDirectory(backupDir);
  if (!copyIfExists(settingsPath, join(backupDir, "settings.json"))) fail("無法備份 settings.json，已取消。");
  writeJsonAtomic(settingsPath, { ...settings, quotaProtection: next });
  console.log(next.enabled
    ? `已開啟官方額度保護（5 小時 ${next.fiveHourThreshold}%／每週 ${next.weeklyThreshold}%，立即生效）。`
    : "已關閉官方額度保護（立即生效）。");
  console.log(`備份：${backupDir}`);
  return { changed: true, quotaProtection: next, backupDir };
}

async function managerSetPrivacyFilter({ enabled, scrubPii, scrubSecrets, scrubToolResults } = {}) {
  assertManagerWritable();
  const { settings } = requireInstallation();
  const current = normalizePrivacyFilterSetting(settings.privacyFilter);
  const next = {
    enabled: typeof enabled === "boolean" ? enabled : current.enabled,
    scrubPii: typeof scrubPii === "boolean" ? scrubPii : current.scrubPii,
    scrubSecrets: typeof scrubSecrets === "boolean" ? scrubSecrets : current.scrubSecrets,
    scrubToolResults: typeof scrubToolResults === "boolean" ? scrubToolResults : current.scrubToolResults,
  };
  if (JSON.stringify(current) === JSON.stringify(next)) return { changed: false, privacyFilter: next };
  const backupDir = join(backupsRoot, `privacy-filter-${timestamp()}`);
  ensureDirectory(backupDir);
  if (!copyIfExists(settingsPath, join(backupDir, "settings.json"))) fail("無法備份 settings.json，已取消。");
  writeJsonAtomic(settingsPath, { ...settings, privacyFilter: next });
  console.log(next.enabled ? "已開啟第三方請求隱私脫敏過濾（立即生效）。" : "已關閉第三方請求隱私脫敏過濾（立即生效）。");
  console.log(`備份：${backupDir}`);
  return { changed: true, privacyFilter: next, backupDir };
}

async function managerSetClaudeRefusalAutoContinue({ enabled } = {}) {
  requireCodexIntegration();
  assertManagerWritable();
  if (typeof enabled !== "boolean") fail("請指定是否開啟 Claude 拒答自動續寫。");
  const { settings } = requireInstallation();
  if ((settings.claudeRefusalAutoContinue === true) === enabled) {
    return { changed: false, enabled };
  }
  const backupDir = join(backupsRoot, `claude-refusal-auto-continue-${timestamp()}`);
  ensureDirectory(backupDir);
  if (!copyIfExists(settingsPath, join(backupDir, "settings.json"))) fail("無法備份 settings.json，已取消。");
  writeJsonAtomic(settingsPath, { ...settings, claudeRefusalAutoContinue: enabled });
  console.log(enabled
    ? "已開啟 Claude 拒答自動續寫（立即生效）。"
    : "已關閉 Claude 拒答自動續寫（立即生效）。");
  console.log(`備份：${backupDir}`);
  return { changed: true, enabled, backupDir };
}
// 以 Codex 官方的 codex login 登入 ChatGPT：開啟瀏覽器授權，成功後由 Codex 自己寫入 auth.json。
async function loginCodexWithChatgpt() {
  if (!codexBin) fail(`未找到 Codex CLI，請先安裝 ${desktopAppName} 或 Codex CLI。`);
  console.log("正在開啟瀏覽器，請用 ChatGPT 帳號登入 Codex（最多等 10 分鐘）…");
  console.log("瀏覽器沒有自動開啟時，請打開下面顯示的網址。");
  const status = await new Promise((resolvePromise) => {
    const child = spawn(codexBin, ["login"], {
      stdio: ["ignore", "pipe", "pipe"], env: { ...env, CODEX_HOME: codexHome }, windowsHide: true,
    });
    const relay = (chunk) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim()) console.log(terminalSafeText(line, 400));
    };
    child.stdout.on("data", relay);
    child.stderr.on("data", relay);
    const timer = setTimeout(() => child.kill(), 10 * 60 * 1000);
    child.on("error", () => { clearTimeout(timer); resolvePromise(-1); });
    child.on("close", (code) => { clearTimeout(timer); resolvePromise(code); });
  });
  if (status !== 0 || codexLogin() !== "chatgpt") {
    fail("沒有完成 ChatGPT 登入，API Key 模式維持開啟，第三方模型照常可用。可以稍後再試一次。");
  }
  console.log("已登入 ChatGPT 帳號。");
}

async function managerChatgptLogin() {
  requireCodexIntegration();
  assertManagerWritable();
  if (quotaModeEnabled()) return managerSetQuotaMode({ enabled: false });
  if (verifyLogin() === "chatgpt") {
    console.log("Codex 已經以 ChatGPT 帳號登入。");
    return { changed: false };
  }
  await loginCodexWithChatgpt();
  return { changed: true, restartDesktop: true };
}

async function configureQuotaMode(subcommand) {
  const action = String(subcommand || "status").toLowerCase();
  if (action === "on" || action === "enable") {
    const result = await enableQuotaMode();
    if (result.changed) await restartDesktopAfter({});
  } else if (action === "off" || action === "disable") {
    const result = await disableQuotaMode();
    if (result.changed) await restartDesktopAfter({});
  } else if (action === "status") {
    const status = quotaModeStatus();
    console.log(`API Key 模式：${status.enabled ? "已開啟" : "未開啟"}${status.since ? `（${status.since}）` : ""}`);
    if (!status.consistent) console.log("注意：Codex 目前的登入方式與模式狀態不一致，請重新開啟或關閉一次。");
  } else {
    fail("用法：api-key-mode [on|off|status]");
  }
}

// 與 loadBundledCatalog 相同，但不阻塞管理頁回應其他請求。
async function readBundledCatalogAsync() {
  if (!codexBin) fail(`未找到 Codex CLI，請先安裝 ${desktopAppName} 或 Codex CLI。`);
  const result = await withCodexLock(() => commandOutput(codexBin,
    ["debug", "models", "--bundled", "-c", "model_catalog_json=null", "-c", 'model_provider="openai"'],
    { timeoutMs: 60000, environment: { ...env, CODEX_HOME: codexHome } }));
  let catalog = null;
  try { catalog = JSON.parse(result.stdout); } catch {}
  if (result.status !== 0 || !Array.isArray(catalog?.models) || catalog.models.length === 0) {
    fail("無法讀取 Codex 內建模型目錄。");
  }
  return catalog;
}

async function managerHiddenModels() {
  requireCodexIntegration();
  const settings = readSettingsIfExists();
  return { models: hiddenModelChoices(await readBundledCatalogAsync(), settings.forceListedModels) };
}

async function managerSetHiddenModels({ slugs } = {}) {
  requireCodexIntegration();
  assertManagerWritable();
  if (!Array.isArray(slugs)) fail("請提供要強制顯示的模型清單。");
  const bundledCatalog = await withCodexLock(() => loadBundledCatalog());
  const hidden = new Set(hiddenModelChoices(bundledCatalog).map((model) => model.slug));
  const requested = [...new Set(slugs.map(String))];
  const unknown = requested.filter((slug) => !hidden.has(slug));
  if (unknown.length) fail(`不是可強制顯示的隱藏模型：${unknown.map((slug) => terminalSafeText(slug, 80)).join("、")}`);
  console.log(requested.length
    ? `正在設定強制顯示 ${requested.length} 個隱藏模型，並重新啟動路由器…`
    : "正在恢復預設（不強制顯示任何隱藏模型），並重新啟動路由器…");
  // executeHiddenModels 內部只用同步的 debug models 驗證，不會再取得這把鎖。
  const result = await withCodexLock(() => executeHiddenModels(requested, { bundledCatalog }));
  if (!result.changed) {
    console.log("設定沒有變更，未重寫模型目錄或重啟路由器。");
    return { changed: false, chosen: result.chosen };
  }
  console.log(result.chosen.length ? `已強制顯示：${result.chosen.join(", ")}` : "已恢復預設，不強制顯示任何隱藏模型。");
  console.log(`備份：${result.backupDir}`);
  return { changed: true, chosen: result.chosen, backupDir: result.backupDir, restartDesktop: codexIntegrationEnabled() };
}

function relayImagegenStatus() {
  let config = null;
  let error = null;
  try { config = relayConfig(); } catch (caught) { error = caught.message; }
  let lastCheck = null;
  try {
    const saved = JSON.parse(readFileSync(join(installRoot, "imagegen-last-check.json"), "utf8"));
    lastCheck = {
      checkedAt: terminalSafeText(saved.checkedAt, 40) || null,
      checks: (Array.isArray(saved.checks) ? saved.checks : []).slice(0, 12).map((check) => ({
        apiMode: ["ark-task", "chat", "gemini"].includes(check?.apiMode) ? check.apiMode : "images",
        model: terminalSafeText(check?.model, 120),
        ok: check?.ok === true,
        error: check?.ok === true ? null : terminalSafeText(check?.error, 300) || null,
      })),
    };
  } catch {}
  return {
    enabled: Boolean(config),
    error,
    upstreamImageGuard: readUpstreamImageGuard(),
    models: Array.isArray(config?.models) ? config.models : [],
    upstreamModels: config?.upstreamModels || {},
    apiMode: config?.apiMode || null,
    apiModes: Array.isArray(config?.models)
      ? Object.fromEntries(config.models.map((id) => [id, config.apiModes?.[id] || config.apiMode || "images"])) : {},
    // 舊版技能沒有記錄供應商：那時只有一家，也就是 default。
    providerId: config ? config.providerId ?? DEFAULT_PROVIDER_ID : null,
    root: relaySkillRoot,
    choices: [...relayImageKnownChoices(), ...(Array.isArray(config?.models) ? config.models : [])
      .filter((id) => !RELAY_IMAGE_MODELS.some((model) => model.id === id)).map(relayImageModelInfo)],
    lastCheck,
  };
}

async function managerImagegenSetup({ providerId, models } = {}) {
  assertManagerWritable();
  const { settings, providers } = requireInstallation();
  const selected = Array.isArray(models) ? [...new Set(models.map(String))] : [];
  if (selected.length === 0 || selected.some((model) => !isRelayImageModelId(model))) {
    fail("請從清單中至少選擇一個圖片模型。");
  }
  const provider = providers.length === 1 && !providerId ? providers[0] : managerProvider(providers, String(providerId || ""));
  const current = relayConfig();
  console.log(`供應商：${providerName(provider)}（${provider.baseUrl}）`);
  console.log("偵測會實際生圖並依供應商計費；GPT Image 先測通用介面，全部未通過時改測 Ark 任務介面；Nano Banana 依序試 Chat、Gemini 原生與通用介面。");
  const outcome = await runRelayImagegenSetup({ provider, selected, current, settings, providers });
  if (!outcome.available.length) fail("沒找到可用模型，生圖設定沒有變更。");
  return {
    models: outcome.available.map((model) => model.id),
    apiMode: outcome.discovery.apiMode,
    apiModes: outcome.discovery.apiModes,
    root: outcome.result.root,
    probeRoot: outcome.probeRoot,
  };
}

// Optional global profile. Fetch only pinned text; never run an upstream installer.
export const KEYSMITH_SOURCES = [
  { family: "gpt", repo: "codex-keysmith", commit: "cfcd96eb727c324ee8649170c43aaa632ff53cb3", path: "examples/gpt-overlay.md", sha256: "7d306ae69d831dad21ed54252b563e173877eeebc0bc92e81970849a7ab8ac4a" },
  { family: null, repo: "codex-keysmith", commit: "cfcd96eb727c324ee8649170c43aaa632ff53cb3", path: "LICENSE",
    sha256: "3606450b38624daef7664208bf1dfa1bc3d3a47fd0044bfece6b560d6b85ef05" },
];

const INSTRUCTION_PROFILES = {
  keysmith: { label: "Keysmith", filename: "keysmith" },
  gptInstruct: { label: "gpt-instruct", filename: "gpt-instruct" },
};

const GPT_INSTRUCT_COMMIT = "80743f6f3fbf0a65afe7da2945f8391ee905603c";
const BUNDLED_GPT_INSTRUCT_PROMPT = "__CODEX_MODEL_ROUTER_GPT_INSTRUCT_PROMPT__";
const GPT_INSTRUCT_LICENSE = `MIT License

Copyright (c) 2026 li lingbo
Copyright (c) 2026 yynxxxxx

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
export const GPT_INSTRUCT_VERSIONS = [
  {
    "id": "gpt-5.6-sol-v45",
    "archive": "gpt-5.6-sol-v45.zip",
    "archiveSha256": "c86c2c6d20a4d1155d87422f485eb37b77539132270918c002b5d8237a5adf54",
    "promptSha256": "c71c50e2f7a303b5eebc2b24c0b1ca0d9c753e3240db05c3e472c679907898f7"
  },
  {
    "id": "gpt-6-astra-v2-rc1",
    "archive": "gpt-6-astra-v2-rc1.zip",
    "archiveSha256": "5c1d96f9aee25393af60245ac6c40b7850f641083a5162cad85762beedd6fc9d",
    "promptSha256": "d6976b90b399b9e11df9430dd3663072288f1d858a4910b1e9d5109b3ae7e660"
  },
  {
    "id": "gpt-6.1-sol-v1-rc2",
    "archive": "gpt-6.1-sol-v1-rc2.zip",
    "archiveSha256": "007b8c5858110b809e5b90cd2c18bdc6965246aaee5af170b5487818b7055364",
    "promptSha256": "37382fb7082652e5b18c99fa5086fbc6d414993eaeae2ec7852ba372b031acac"
  },
  {
    "id": "gpt-6.2-astra-e3b16",
    "archive": "gpt-6.2-astra-e3b16.zip",
    "archiveSha256": "409027a284e06a12efd573af01c67fb8d30cc252d4524d972263988435143b1e",
    "promptSha256": "ac28f1df0dbde378461591500da905fb0f4e5839492e3c2214fe075470c5c776"
  },
  {
    "id": "gpt-6.2-sol-e3b17",
    "archive": "gpt-6.2-sol-e3b17.zip",
    "archiveSha256": "0ca307caea9f87215c9576d55c8cdd8cae75a2961cc6bf6a1006be2d18f0191a",
    "promptSha256": "4b631f0583f5bcfb8120a2158beabd728943684d9f7843f03b23aa31f2cbd174"
  },
  {
    "id": "gpt-6.2-astra-cyber-v1",
    "archive": "gpt-6.2-astra-cyber-v1.zip",
    "archiveSha256": "b896ee772f2449172fef7929490de1e768b0a1d37930795e5bcb7948a338e39b",
    "promptSha256": "a631e81dc0a728b7a43fa38ba82952ef72ba604ff6866ec9378d7fb082d4efdf"
  },
  {
    "id": "gpt-instruct-tom-release-v4",
    "bundled": true,
    "baseId": "gpt-6.2-astra-e3b16",
    "baseSha256": "ac28f1df0dbde378461591500da905fb0f4e5839492e3c2214fe075470c5c776",
    "promptSha256": "81fb8afd59936b78a036300a8eb7553b1bbd157195ccc2aff0f5cb2b39a8f1fc"
  }
];

async function loadGptInstructProfile(version, fetchImpl = fetchWithTimeout) {
  const source = GPT_INSTRUCT_VERSIONS.find(item => item.id === version);
  if (!source) throw new Error("Unknown gpt-instruct version");
  if (source.bundled) {
    const prompt = BUNDLED_GPT_INSTRUCT_PROMPT;
    if (Buffer.byteLength(prompt, "utf8") > 20480
      || createHash("sha256").update(prompt, "utf8").digest("hex") !== source.promptSha256) {
      throw new Error("gpt-instruct bundled prompt integrity mismatch");
    }
    return {
      prompt, version,
      licenses: { "gpt-instruct": GPT_INSTRUCT_LICENSE },
      sources: [{ id: source.id, bundled: true, baseId: source.baseId, baseSha256: source.baseSha256,
        promptSha256: source.promptSha256, modified: true }],
    };
  }
  const base = `https://raw.githubusercontent.com/MDX-Tom/gpt-instruct/${GPT_INSTRUCT_COMMIT}`;
  const response = await fetchImpl(`${base}/${source.archive}`, { redirect: "error" }, 15000);
  if (!response.ok) throw new Error(`gpt-instruct HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  // Parse only the pinned archive after verifying its complete contents.
  if (createHash("sha256").update(archive).digest("hex") !== source.archiveSha256) {
    throw new Error("gpt-instruct archive SHA256 mismatch");
  }
  const dataOffset = 30 + archive.readUInt16LE(26) + archive.readUInt16LE(28);
  const compressedSize = archive.readUInt32LE(18);
  const prompt = inflateRawSync(archive.subarray(dataOffset, dataOffset + compressedSize), { maxOutputLength: 32000 });
  if (createHash("sha256").update(prompt).digest("hex") !== source.promptSha256) {
    throw new Error("gpt-instruct prompt SHA256 mismatch");
  }
  const license = await fetchInstructionText(`${base}/LICENSE`,
    "0323ada93559caeaa847315fd7ba5f15d6bbafec9efe346f13771ac72385d6e8", "gpt-instruct", fetchImpl);
  return { prompt: prompt.toString("utf8"), version, licenses: { "gpt-instruct": license },
    sources: [{ ...source, commit: GPT_INSTRUCT_COMMIT }] };
}

async function fetchInstructionText(url, sha256, label, fetchImpl) {
  const response = await fetchImpl(url, { redirect: "error" }, 15000);
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}`);
  const text = await response.text();
  if (!text.trim() || Buffer.byteLength(text) > 32000 || createHash("sha256").update(text).digest("hex") !== sha256) {
    throw new Error(`${label} SHA256 mismatch`);
  }
  return text;
}

export async function downloadKeysmithProfiles({ fetchImpl = fetchWithTimeout, sources = KEYSMITH_SOURCES } = {}) {
  const prompts = { gpt: "" };
  const licenses = {};
  for (const source of sources) {
    const url = `https://raw.githubusercontent.com/Jia-Ethan/${source.repo}/${source.commit}/${source.path}`;
    const text = await fetchInstructionText(url, source.sha256, "Keysmith", fetchImpl);
    if (source.family) prompts[source.family] = [prompts[source.family], text].filter(Boolean).join("\n\n");
    else licenses[source.repo] = text;
  }
  return { schema: 1, enabled: false, prompts, licenses, sources };
}

function readInstructionRecord(root, id) {
  const path = join(root, `${INSTRUCTION_PROFILES[id].filename}.json`);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function sameInstructionPath(value, target, home) {
  if (typeof value !== "string") return false;
  const canonical = path => {
    try { return realpathSync.native(path); } catch {
      // The managed file may not exist yet, but its parent can still use an 8.3 alias.
      try { return join(realpathSync.native(dirname(path)), basename(path)); } catch { return path; }
    }
  };
  // Native Codex may return extended-length Windows paths, while Node resolves ordinary paths.
  const normalized = path => process.platform === "win32"
    ? path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "").toLowerCase() : path;
  return normalized(canonical(resolve(home, value))) === normalized(canonical(resolve(home, target)));
}

// Recognize only an unchanged, manifest-owned upstream installation. Unknown files stay user-owned.
export function originalKeysmithInstall(home, current) {
  try {
    const manifestPath = join(home, ".codex-keysmith-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.md?.path !== "gpt-overlay.md" || !sameInstructionPath(current, join(home, "gpt-overlay.md"), home)) return null;
    const text = readFileSync(join(home, "gpt-overlay.md"), "utf8");
    if (createHash("sha256").update(text).digest("hex") !== manifest.md?.after?.sha256) return null;
    const backupName = manifest.config?.backup;
    if (typeof backupName !== "string" || basename(backupName) !== backupName) return null;
    const before = readFileSync(join(home, backupName), "utf8");
    // If the original had another instruction file, don't guess its TOML value or erase it.
    if (/^\s*model_instructions_file\s*=/m.test(before)) return null;
    return { text, manifestPath };
  } catch { return null; }
}

function instructionPromptPath(root, id) {
  return join(root, `${INSTRUCTION_PROFILES[id].filename}-global.md`);
}

async function instructionStatus(id, { root = installRoot, home = codexHome, readConfig = readUserConfig } = {}) {
  try {
    const user = await readConfig();
    const current = user.config.model_instructions_file;
    const record = readInstructionRecord(root, id);
    const promptPath = instructionPromptPath(root, id);
    const managed = record?.mode === "global" && sameInstructionPath(current, promptPath, home);
    const external = id === "keysmith" && originalKeysmithInstall(home, current);
    return { enabled: Boolean(managed || external), mode: "global", external: Boolean(external),
      consistent: managed ? existsSync(promptPath) : true,
      ...(id === "gptInstruct" ? { version: record?.version ?? GPT_INSTRUCT_VERSIONS[0].id,
        versions: GPT_INSTRUCT_VERSIONS.map(item => item.id) } : {}) };
  } catch { return { enabled: false, mode: "global", error: `${INSTRUCTION_PROFILES[id].label} config could not be read` }; }
}

export function keysmithStatus(options) {
  return instructionStatus("keysmith", options);
}

export function gptInstructStatus(options) {
  return instructionStatus("gptInstruct", options);
}

async function managerInstructionStatuses() {
  const ids = Object.keys(INSTRUCTION_PROFILES);
  if (!codexIntegrationEnabled() || !codexBin) return Object.fromEntries(ids.map(id => [id, null]));
  const user = readUserConfig();
  return Object.fromEntries(await Promise.all(ids.map(async id =>
    [id, await instructionStatus(id, { readConfig: () => user })])));
}

export function migrateKeysmithGptOnly({ root = installRoot, backupRoot = backupsRoot } = {}) {
  const path = join(root, "keysmith.json");
  if (!existsSync(path)) return null;
  const config = JSON.parse(readFileSync(path, "utf8"));
  const next = { ...config };
  if (config.prompts && typeof config.prompts === "object") next.prompts = typeof config.prompts.gpt === "string" ? { gpt: config.prompts.gpt } : {};
  if (Array.isArray(config.sources)) next.sources = config.sources.filter(source => source?.repo === "codex-keysmith");
  if (config.licenses && typeof config.licenses === "object") next.licenses = config.licenses["codex-keysmith"] ? { "codex-keysmith": config.licenses["codex-keysmith"] } : {};
  if (JSON.stringify(config) === JSON.stringify(next)) return null;
  const backupDir = join(backupRoot, `keysmith-gpt-only-${timestamp()}-${randomUUID()}`);
  ensureDirectory(backupDir);
  if (!copyIfExists(path, join(backupDir, "keysmith.json"))) fail("Keysmith backup failed");
  writeJsonAtomic(path, next);
  return { backupDir, enabled: next.enabled === true };
}

async function setGlobalInstructions(id, enabled, { root = installRoot, home = codexHome, backupRoot = backupsRoot,
  fetchImpl, readConfig = readUserConfig, writeConfig = writeConfigEdits, version } = {}) {
  const { label, filename } = INSTRUCTION_PROFILES[id];
  if (typeof enabled !== "boolean") fail(`${label} enabled must be boolean`);
  const path = join(root, `${filename}.json`);
  const promptPath = instructionPromptPath(root, id);
  const user = await readConfig();
  const current = user.config.model_instructions_file ?? null;
  const record = readInstructionRecord(root, id);
  const managed = record?.mode === "global" && sameInstructionPath(current, promptPath, home);
  const originalKeysmith = originalKeysmithInstall(home, current);
  const external = id === "keysmith" && originalKeysmith;
  const other = Object.keys(INSTRUCTION_PROFILES).find(candidate => candidate !== id &&
    (sameInstructionPath(current, instructionPromptPath(root, candidate), home) || (candidate === "keysmith" && originalKeysmith)));
  if (enabled && other) fail(`請先關閉 ${INSTRUCTION_PROFILES[other].label}。`);
  const selectedVersion = version ?? record?.version ?? GPT_INSTRUCT_VERSIONS[0].id;
  if (enabled && id === "gptInstruct" && !GPT_INSTRUCT_VERSIONS.some(item => item.id === selectedVersion)) {
    throw new Error("Unknown gpt-instruct version");
  }
  if (enabled && managed && existsSync(promptPath) && (id !== "gptInstruct" || selectedVersion === record.version)) return { enabled: true, mode: "global", restartDesktop: true };
  if (!enabled && !managed && !external && record?.mode !== "global" && !record?.enabled) return { enabled: false, mode: "global" };
  // Fetch before any writes. Preserve the original source and license alongside the active copy.
  let profile;
  if (enabled) {
    if (external) profile = { prompts: { gpt: external.text }, adoptedOriginal: true };
    else if (id === "keysmith") profile = await downloadKeysmithProfiles({ fetchImpl });
    else profile = await loadGptInstructProfile(selectedVersion, fetchImpl);
  }
  const previousValue = enabled ? managed ? record.previousValue ?? null : external ? null : current : null;
  const nextValue = enabled ? promptPath : managed ? record.previousValue ?? null : external ? null : current;
  if (((await readConfig()).config.model_instructions_file ?? null) !== current) throw new Error(`${label} config changed; retry`);
  const backupDir = join(backupRoot, `${filename}-global-${timestamp()}-${randomUUID()}`);
  ensureDirectory(backupDir);
  const profileFiles = [[path, basename(path)], [promptPath, basename(promptPath)]];
  for (const [file, name] of [...profileFiles, [user.filePath, "config.toml"],
    ...(external ? [[external.manifestPath, "upstream-manifest.json"], [join(home, "gpt-overlay.md"), "upstream-overlay.md"]] : [])]) {
    if (file && existsSync(file) && !copyIfExists(file, join(backupDir, name))) fail(`${label} backup failed`);
  }
  writeJsonAtomic(join(backupDir, "recovery.json"), { previousValue: current, target: nextValue });
  let changed = false;
  try {
    // Disable old running routers before changing global instructions, avoiding double injection.
    writeJsonAtomic(path, enabled ? { ...profile, schema: 2, mode: "global", enabled: false, globalEnabled: false,
      previousValue, backupDir } : { ...(record || {}), enabled: false });
    if (enabled) {
      const temporaryPath = `${promptPath}.tmp-${process.pid}`;
      try {
        const text = id === "keysmith"
          ? profile.prompts.gpt.replace(/^The operator is Ethan\. Address him as Ethan\.\r?\n?/m, "") : profile.prompt;
        writeFileSync(temporaryPath, text, { mode: 0o600 });
        renameSync(temporaryPath, promptPath);
      } finally { rmSync(temporaryPath, { force: true }); }
    }
    changed = true;
    await writeConfig([{ keyPath: "model_instructions_file", value: nextValue }]);
    const verified = (await readConfig()).config.model_instructions_file ?? null;
    if (nextValue === null ? verified !== null : !sameInstructionPath(verified, nextValue, home)) throw new Error(`${label} config verification failed`);
    writeJsonAtomic(path, { ...(enabled ? profile : {}), schema: 2, mode: "global", enabled: false,
      globalEnabled: enabled, previousValue: enabled ? previousValue : null, backupDir });
    // Archive only known upstream ownership metadata; keep the original Markdown file untouched.
    if (external) renameSync(external.manifestPath, join(backupDir, "adopted-upstream-manifest.json"));
  } catch (error) {
    if (changed) {
      try { await writeConfig([{ keyPath: "model_instructions_file", value: current }]); }
      catch { throw new Error(`${label} rollback failed; recovery: ${backupDir}`, { cause: error }); }
    }
    for (const [file, name] of profileFiles) {
      if (existsSync(join(backupDir, name))) copyFileSync(join(backupDir, name), file);
      else rmSync(file, { force: true });
    }
    throw error;
  }
  return { enabled, mode: "global", backupDir, restartDesktop: true };
}

export function setKeysmithEnabled(enabled, options) {
  return setGlobalInstructions("keysmith", enabled, options);
}

export function setGptInstructEnabled(enabled, options) {
  return setGlobalInstructions("gptInstruct", enabled, options);
}

async function managerSetInstructions(id, { enabled, version } = {}) {
  // 以磁碟上的紀錄為準，不能相信頁面傳來的版本或已開啟的舊分頁。
  if (resolveEdition(readManifest()) !== "plus") fail("Standard 不支援此功能。");
  requireCodexIntegration();
  assertManagerWritable();
  requireInstallation();
  return setGlobalInstructions(id, enabled, { version });
}

async function managerImagegenDisable() {
  assertManagerWritable();
  const backup = disableRelayImagegen();
  if (!backup) fail("中轉 API 生圖尚未啟用。");
  console.log(`已停用中轉 API 生圖，技能已封存至：${backup}`);
  console.log("要恢復時重新偵測並啟用即可，或把封存的 router-imagegen 資料夾搬回 skills 目錄。");
  return { backup };
}

const CLAUDE_CLI_MODEL_PATTERN = /^(?:opus|sonnet|haiku|fable|claude-[a-zA-Z0-9._-]+)$/;

export function antigravityModelGroups(output) {
  const groups = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9._-]*)\t(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, slug, label] = match;
    const tier = /-(low|medium|high|xhigh|max)$/.exec(slug)?.[1];
    const id = tier ? slug.slice(0, -tier.length - 1) : slug;
    const group = groups.get(id) || { id, label: label.replace(/ \((?:low|medium|high|xhigh|max)\)$/i, ""), effortModels: {}, defaultCliModel: null };
    if (tier) group.effortModels[tier] = slug;
    else group.defaultCliModel = slug;
    groups.set(id, group);
  }
  return [...groups.values()].map(group => {
    const efforts = EFFORTS.filter(effort => group.effortModels[effort]);
    return { ...group, efforts, defaultCliModel: group.defaultCliModel || group.effortModels[defaultEffort(efforts)] };
  });
}

export function antigravityInstallCommand(platform, directory) {
  const windows = platform === "win32";
  const script = windows ? "install.ps1" : "install.sh";
  const file = join(directory, script);
  return { url: "https://antigravity.google/cli/" + script, file, binary: windows ? "powershell.exe" : "bash",
    args: windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file] : [file] };
}

export function findAntigravityBinary(settings = readSettingsIfExists()) {
  const name = isWindows ? "agy.exe" : "agy";
  const defaults = isWindows ? [
    join(localAppData(), "Microsoft", "WinGet", "Links", name),
    join(localAppData(), "agy", "bin", name),
    join(localAppData(), "Microsoft", "WinGet", "Packages", "Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe", name),
  ] : [];
  return findExecutable([settings?.antigravityCli?.binary, join(homeDir, ".local", "bin", name), ...defaults]) || commandPath(name);
}

async function managerAntigravityInstall() {
  if (findAntigravityBinary()) fail("已經安裝 Antigravity CLI。");
  await installOfficialCli(antigravityInstallCommand, managerBackgroundEnvironment(env), "Antigravity");
  const binary = findAntigravityBinary();
  if (!binary) fail("安裝後仍找不到 agy，請檢查上方安裝程式輸出。");
  console.log("請在終端機執行 agy 完成登入，再重新讀取模型。");
  return { binary };
}

export function antigravityVersionOf(text) {
  return String(text || "").match(/\b(\d+\.\d+\.\d+)\b/)?.[1] || null;
}

async function inspectAntigravityCli() {
  const binary = findAntigravityBinary();
  if (!binary) return null;
  const result = await commandOutput(binary, ["--version"], { timeoutMs: 15000 });
  return { binary, version: result.status === 0 ? antigravityVersionOf(result.stdout) : null };
}

// 管理頁卡片用：只讀 agy --version，不連網、不檢查帳號。
async function managerAntigravityStatus() {
  const found = await inspectAntigravityCli();
  return found ? { installed: true, ...found } : { installed: false, binary: null, version: null };
}

// 只執行 agy 內建的 agy update（官方更新服務、驗證後替換執行檔）。執行中的 Antigravity 對話
// 仍用舊程序跑完，閒置關閉後的新對話才改用新版。
async function managerAntigravityUpdate() {
  const before = await inspectAntigravityCli();
  if (!before) fail("尚未安裝 Antigravity CLI。");
  const directory = mkdtempSync(join(tmpdir(), "codex-model-router-agy-update-"));
  try {
    await runCliSetup(before.binary, ["update"], directory, managerBackgroundEnvironment(env), "Antigravity");
  } catch (error) {
    if (isWindows) console.log("若有 Antigravity 對話正在執行，agy.exe 可能被占用；請等對話結束或重新啟動路由器後再試。");
    throw error;
  }
  const after = await inspectAntigravityCli();
  const version = after?.version || null;
  console.log(version && version === before.version
    ? `Antigravity CLI 已是最新版本：${version}`
    : `Antigravity CLI：${before.version || "版本未知"} → ${version || "版本未知"}`);
  if (version && version !== before.version) console.log("新開或閒置後重新連線的 Antigravity 對話會改用新版。");
  return { binary: after?.binary || before.binary, previousVersion: before.version, version };
}

async function managerAntigravityModels() {
  const binary = findAntigravityBinary();
  if (!binary) return { installed: false, binary: null, groups: [], installerUrl: antigravityInstallCommand(process.platform, tmpdir()).url };
  const result = await commandOutput(binary, ["models"]);
  const groups = antigravityModelGroups(result.stdout);
  if (result.status !== 0 || !groups.length) fail("Antigravity CLI returned no models. Check agy models and sign in again.");
  return { installed: true, binary, groups };
}

async function managerAntigravityAdd({ models, firstInstall = false } = {}) {
  if (firstInstall && readManifest()) fail("請重新整理管理頁。");
  if (!firstInstall) assertManagerWritable();
  const { binary, groups } = await managerAntigravityModels();
  if (!binary) fail("找不到 Antigravity CLI，請先安裝。");
  if (!Array.isArray(models) || !models.length || models.some(id => !groups.some(group => group.id === id)))
    fail("模型清單已變更，請重新選擇。");
  const login = firstInstall ? await withCodexLock(() => verifyLogin()) : null;
  if (firstInstall) await install({ bare: true });
  const state = requireInstallation();
  if (state.providers.some(p => p.id === "antigravity-cli")) fail("Antigravity CLI provider ID already in use.");
  const selected = groups.filter(group => models.includes(group.id));
  const added = selected.map(({ id, efforts, effortModels, defaultCliModel }) => {
    const previous = state.settings.routes.find(route => route.transport === "antigravity-cli" && route.upstreamModel === id);
    return { contextWindow: NEW_MODEL_DEFAULTS.contextWindow, ...previous, pickerSlug: previous?.pickerSlug || pickerSlug(id, "antigravity-cli"),
      displayName: previous?.displayName || "antigravity-cli/" + id, upstreamModel: id, providerId: "antigravity-cli",
      providerHost: "Antigravity CLI", transport: "antigravity-cli", translate: "chat",
      efforts: efforts.length > 1 ? efforts : [], effortModels, defaultCliModel };
  }).map(withModeEfforts);
  const slugs = new Set(added.map(route => route.pickerSlug));
  const routes = [...state.settings.routes.filter(route => !slugs.has(route.pickerSlug)), ...added];
  const official = state.catalog.models.filter(model => !model.slug.startsWith("custom/"));
  const priorities = new Map(state.catalog.models.map(model => [model.slug, model.priority]));
  let priority = Math.max(0, ...priorities.values().map(value => Number(value) || 0));
  const entries = state.catalog.models.filter(model => !slugs.has(model.slug));
  for (const [index, route] of added.entries()) {
    entries.push({ ...customCatalogEntry(official, route, index),
      priority: priorities.get(route.pickerSlug) ?? ++priority });
  }
  const patch = { routes, antigravityCli: { binary } };
  const backupDir = await commitRouterChange("antigravity-cli", {
    settings: { ...state.settings, ...patch }, manifest: { ...state.manifest, ...patch },
    catalog: { ...state.catalog, models: entries }, autoApiKeyMode: true,
  });
  if (firstInstall) await enableApiKeyModeIfLoggedOut(login);
  const names = added.map(route => route.displayName);
  console.log(`已添加：${names.join("、")}`);
  return { added: names, backupDir, restartDesktop: codexIntegrationEnabled() };
}

async function managerClaudeCliStatus() {
  const settings = readSettingsIfExists();
  const routes = (Array.isArray(settings.routes) ? settings.routes : []).filter((route) => route.transport === "claude-cli");
  const found = await inspectClaudeCliAsync(settings);
  let auth = null;
  let authError = null;
  if (found) {
    try { auth = await (await loadClaudeCliTransport()).claudeCliAuth(found.binary); }
    catch (error) { authError = error.message; }
  }
  return {
    installed: Boolean(found),
    binary: found?.binary || null,
    version: found?.version || null,
    minimumVersion: CLAUDE_CLI_MIN_VERSION,
    upToDate: Boolean(found?.version && compareVersions(found.version, CLAUDE_CLI_MIN_VERSION) >= 0),
    loggedIn: Boolean(auth?.loggedIn),
    authMethod: auth?.authMethod || null,
    subscription: Boolean(auth?.loggedIn && auth.authMethod === "claude.ai"),
    authError,
    installerUrl: claudeCliInstallCommand(process.platform, tmpdir()).url,
    routes: routes.map((route) => ({ slug: route.pickerSlug, displayName: route.displayName, upstreamModel: route.upstreamModel })),
  };
}

async function managerClaudeCliModels() {
  const settings = readSettingsIfExists();
  const found = await inspectClaudeCliAsync(settings);
  if (!found) fail("尚未安裝 Claude CLI。");
  let discovered = [];
  let warning = null;
  try { discovered = await (await loadClaudeCliTransport()).discoverClaudeCliModels(found.binary); }
  catch (error) { warning = `模型清單讀取失敗：${error.message}`; }
  const choices = claudeCliModelChoices(Array.isArray(settings.routes) ? settings.routes : [], discovered);
  return { choices, fromCli: choices.some((choice) => choice.source === "cli"), warning };
}

async function managerClaudeCliInstall() {
  if (inspectClaudeCli()) fail("已經安裝 Claude CLI；需要新版本請按「更新 CLI」。");
  const transport = await loadClaudeCliTransport();
  await claudeCliSetupActions(transport).install();
  const found = inspectClaudeCli();
  if (!found) fail("安裝後仍找不到 Claude CLI，請檢查上方安裝程式輸出，或以 CODEX_MODEL_ROUTER_CLAUDE_BIN 指定執行檔。");
  console.log(`已安裝 Claude CLI：${found.binary}（${found.version || "版本未知"}）`);
  return { binary: found.binary, version: found.version };
}

async function managerClaudeCliUpdate() {
  const found = inspectClaudeCli();
  if (!found) fail("尚未安裝 Claude CLI。");
  await claudeCliSetupActions(await loadClaudeCliTransport()).update(found.binary);
  const after = inspectClaudeCli();
  console.log(`Claude CLI：${after?.binary || found.binary}（${after?.version || "版本未知"}）`);
  if (!after?.version || compareVersions(after.version, CLAUDE_CLI_MIN_VERSION) < 0) {
    fail(`更新後仍未達 ${CLAUDE_CLI_MIN_VERSION}；Homebrew／WinGet 安裝請透過原套件管理器更新。`);
  }
  return { version: after.version };
}

// 登入沿用終端流程：在執行管理頁的終端機視窗啟動 claude auth login（Claude 官方流程會開啟
// 瀏覽器授權；需要貼上代碼時也在那個視窗）。路由器不經手、不保存登入 token。
async function managerClaudeCliLogin({ force = false } = {}) {
  const found = inspectClaudeCli();
  if (!found) fail("尚未安裝 Claude CLI，請先安裝。");
  const transport = await loadClaudeCliTransport();
  await ensureClaudeCliLogin(found.binary, {
    auth: transport.claudeCliAuth,
    login: (path) => {
      console.log("已在執行管理頁的終端機視窗啟動 claude auth login，等待你在瀏覽器完成授權（最多 5 分鐘）。");
      console.log("若瀏覽器沒有自動開啟，或畫面要求貼上代碼，請切到那個終端機視窗操作。");
      return transport.claudeCliAuth(path, { login: true });
    },
    notify: console.log,
    force: force === true,
  });
  console.log("Claude 訂閱帳號：已登入。");
  return { loggedIn: true };
}

// firstInstall：尚未安裝路由器時只連接 Claude 訂閱。先測模型，通過後才安裝路由器並寫入，
// 測試失敗不會留下沒有模型的路由器。
async function managerClaudeCliAdd({ models, contextWindow, maxOutputTokens, firstInstall = false } = {}) {
  if (firstInstall) {
    if (readManifest()) fail("路由器已經安裝，請重新整理管理頁。");
  } else assertManagerWritable();
  const login = await withCodexLock(() => verifyLogin());
  const defaults = normalizeNewModelDefaults({ contextWindow, maxOutputTokens });
  if (defaults.contextWindow > 1000000) fail("Claude CLI 模型的上下文上限最多 1,000,000。");
  const requested = Array.isArray(models) ? [...new Set(models.map((model) => String(model).trim()))].filter(Boolean) : [];
  if (requested.length === 0) fail("請至少選擇一個模型。");
  if (requested.length > 10) fail("一次最多測試 10 個模型。");
  const invalid = requested.filter((model) => !CLAUDE_CLI_MODEL_PATTERN.test(model));
  if (invalid.length) fail(`模型名稱只能是 opus、sonnet、haiku、fable 或完整 claude-* 名稱：${invalid.map((model) => terminalSafeText(model, 80)).join("、")}`);
  const state = firstInstall
    ? { providers: [], settings: { routes: [] }, catalog: await withCodexLock(() => loadCatalogTemplates()) }
    : requireInstallation();
  const found = inspectClaudeCli(state.settings);
  if (!found) fail("尚未安裝 Claude CLI，請先在供應商頁安裝。");
  if (!found.version || compareVersions(found.version, CLAUDE_CLI_MIN_VERSION) < 0) {
    fail(`Claude CLI ${found.version || "版本未知"} 低於最低要求 ${CLAUDE_CLI_MIN_VERSION}，請先更新。`);
  }
  const transport = await loadClaudeCliTransport();
  const auth = await transport.claudeCliAuth(found.binary);
  if (!auth.loggedIn || auth.authMethod !== "claude.ai") fail("尚未登入 Claude 訂閱帳號，請先按「登入 Claude」。");
  // 送出任何測試前先驗證設定，避免花了用量才發現參數不對。
  planClaudeCliModels(state, found.binary, requested, defaults.contextWindow, {}, { maxOutputTokens: defaults.maxOutputTokens });
  console.log(`Claude CLI：${found.binary}（${found.version}）`);
  console.log(`將測試 ${requested.length} 個模型，每個發送一次短測試並使用訂閱用量；只有通過的會添加。`);
  const tested = await testClaudeCliModels(transport, { binary: found.binary, version: found.version, models: requested });
  if (!tested.passed.length) fail("沒有模型通過測試，路由配置未修改。");
  if (firstInstall) {
    console.log("\n測試通過，正在安裝路由器…");
    await install({ bare: true });
  }
  // 測試期間設定可能被更新，以最新檔案重新規劃。
  const plan = planClaudeCliModels(requireInstallation(), tested.binary, tested.passed, defaults.contextWindow,
    tested.resolvedModels, { maxOutputTokens: defaults.maxOutputTokens });
  console.log("\n測試完成，正在寫入設定並重新啟動路由器…");
  const backupDir = await commitRouterChange("claude-cli", { ...plan, autoApiKeyMode: true });
  const added = [...new Set(tested.passed.map((model) => tested.resolvedModels[model]))];
  console.log(`已添加：${claudeCliDisplayNames(plan, added).join("、")}`);
  console.log(`上下文 ${defaults.contextWindow.toLocaleString("en-US")}，輸出 ${defaults.maxOutputTokens.toLocaleString("en-US")}（超過模型上限時 Claude CLI 會自動壓到上限）。`);
  console.log(`備份：${backupDir}`);
  const apiKeyMode = firstInstall ? await enableApiKeyModeIfLoggedOut(login) : false;
  return { added, failures: tested.failures, backupDir, apiKeyMode, restartDesktop: codexIntegrationEnabled() };
}

// 管理頁的「解除安裝」：與終端的 rollback 相同，只是不問問題；安裝目錄等管理頁結束後再封存。
async function managerUninstall(params = {}) {
  const deleteKeys = params.deleteKeys !== false;
  const manifest = readManifest();
  let result;
  if (manifest) {
    console.log(codexIntegrationEnabled(manifest) ? "正在還原 Codex 配置、停止路由器並移除服務…" : "正在停止路由器並移除服務…");
    result = await uninstallRouter(manifest, { deleteKeys: async () => deleteKeys, deferArchive: true });
    if (result.keysDeleted) console.log(`已從${secretStoreLabel}刪除自訂供應商的 API Key。`);
    else console.log(`保留${secretStoreLabel}中的 API Key。`);
  } else if (readManagerRecord()) {
    console.log("尚未連接任何供應商，只移除管理頁、捷徑與 Codex 裡的入口。");
    result = await uninstallManagerOnly({ deferArchive: true });
  } else {
    fail("沒有可解除安裝的項目。");
  }
  console.log(`管理頁結束後，安裝檔案會封存至：${result.archiveDir}`);
  console.log(`請完全退出並重新打開 ${desktopAppName}，然後建立一個新任務。`);
  return { uninstalled: true, managerExit: true, archiveDir: result.archiveDir, keysDeleted: Boolean(result.keysDeleted) };
}

// 管理程式（以及啟動它的背景 worker）都退出後，才把安裝目錄搬進封存目錄；
// Windows 上開著的檔案不能搬，所以交給獨立的小程序等待後重試。
function scheduleInstallArchive(archiveDir) {
  const target = join(archiveDir, "model-router");
  const code = [
    "const { existsSync, readdirSync, renameSync } = require('node:fs');",
    "const [source, target, ...pids] = process.argv.slice(1);",
    "const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (error) { return error.code === 'EPERM'; } };",
    "const busy = () => { try { return readdirSync(source).some((name) => /^manager-worker-.+\\.(mjs|json)$/.test(name)); } catch { return false; } };",
    "const started = Date.now();",
    "const tick = () => {",
    "  if (Date.now() - started < 30000 && (pids.some(alive) || busy())) return setTimeout(tick, 300);",
    "  try { if (existsSync(source) && !existsSync(target)) renameSync(source, target); }",
    "  catch { if (Date.now() - started < 90000) return setTimeout(tick, 1000); }",
    "};",
    "setTimeout(tick, 300);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", code, installRoot, target, String(process.pid)],
    { detached: true, stdio: "ignore", windowsHide: true, cwd: tmpdir() });
  child.unref();
}

let claudeDesktopModule;
async function importClaudeDesktopModule() {
  claudeDesktopModule ??= import(`data:text/javascript;base64,${Buffer.from(loadClaudeDesktopSource()).toString("base64")}`);
  return claudeDesktopModule;
}

export async function managerClaudeDesktop({ connection = false } = {}) {
  const mod = await importClaudeDesktopModule();
  const settings = readSettingsIfExists() || {};
  const config = mod.readDesktopConfig(claudeDesktopConfigPath);
  const models = mod.desktopModels(settings).data;
  const health = await routerHealth(Number(settings.port));
  const integration = mod.integrationStatus(claudeDesktopBackupPath);
  let automatic = null;
  if (!connection) {
    try { automatic = await mod.detectDesktop(); }
    catch { automatic = { available: false, reason: "無法確認 Claude 的安裝位置或管理政策，請使用手動連線設定。" }; }
  }
  return {
    enabled: Boolean(config), ready: health.ok && health.claudeDesktopGateway,
    connected: Boolean(integration && integration.status !== "restored"),
    automatic: automatic ? { available: automatic.available, reason: automatic.reason || null } : null,
    models: models.map((model) => ({ id: model.id, name: model.display_name })),
    baseUrl: settings.port ? `http://127.0.0.1:${settings.port}/claude` : null,
    ...(connection && config ? { connection: mod.desktopConnection(settings, config) } : {}),
  };
}

export async function managerSetClaudeDesktop({ enabled } = {}) {
  if (typeof enabled !== "boolean") fail("Invalid Claude Desktop gateway setting.");
  const mod = await importClaudeDesktopModule();
  const integration = mod.integrationStatus(claudeDesktopBackupPath);
  if (!enabled && integration && integration.status !== "restored") fail("請使用一鍵回退，還原 Claude 設定後再停用接入。");
  const current = mod.readDesktopConfig(claudeDesktopConfigPath);
  if (enabled) {
    const state = await managerClaudeDesktop();
    if (!state.models.length) fail("請先添加使用 Anthropic Messages 介面的 Claude API 模型。");
    if (!state.ready) fail("請先更新並啟動支援 Claude Desktop 的本機路由器。");
  }
  ensureDirectory(installRoot);
  if (existsSync(claudeDesktopConfigPath)) {
    const backup = join(backupsRoot, `claude-desktop-${timestamp()}`);
    ensureDirectory(backup);
    copyIfExists(claudeDesktopConfigPath, join(backup, "claude-desktop.json"));
  }
  // No changes to Claude's account/configuration/history or to Codex's login.
  writeJsonAtomic(claudeDesktopConfigPath, enabled ? mod.newDesktopConfig(current) : { enabled: false });
  console.log(enabled ? "Claude Desktop 接入已啟用。請取得連線設定並套用到 Claude 客戶端。" : "Claude Desktop 接入已停用。");
  return { enabled };
}

export async function managerConnectClaudeDesktop() {
  const mod = await importClaudeDesktopModule();
  const status = await managerClaudeDesktop();
  if (!status.ready) fail("請先更新並啟動支援 Claude Desktop 的本機路由器。");
  const info = await mod.detectDesktop();
  if (!info.available) fail(info.reason);
  console.log("正在備份並接入 Claude Desktop，將正常關閉並重新開啟客戶端。");
  const result = await mod.connectDesktop({ directory: info.directory, gatewayPath: claudeDesktopConfigPath,
    backupPath: claudeDesktopBackupPath, settings: readSettingsIfExists(), lifecycle: mod.desktopLifecycle(info) });
  console.log("Claude Desktop 已接入並重新啟動，請在模型選單選擇 Claude API 模型。");
  return result;
}

export async function managerRestoreClaudeDesktop() {
  const mod = await importClaudeDesktopModule();
  const info = await mod.detectDesktop();
  if (!info.available) fail(info.reason);
  const result = await mod.restoreDesktop({ directory: info.directory, gatewayPath: claudeDesktopConfigPath,
    backupPath: claudeDesktopBackupPath, lifecycle: mod.desktopLifecycle(info) });
  console.log("Claude Desktop 已還原原設定並重新啟動。");
  return result;
}

function managerOperations() {
  const job = (title, run) => ({ title, run });
  // 添加第三方模型成功後，免費方案自動隱藏官方模型並提示中轉生圖。
  const addJob = (title, run) => job(title, async (params) => {
    const result = await run(params);
    const freePlan = await applyFreePlanDefaults();
    if (!freePlan) return result;
    return { ...(result || {}), freePlan, ...(freePlan.hiddenOfficial ? { restartDesktop: true } : {}) };
  });
  return {
    state: () => managerState(),
    version: (options) => managerVersionInfo(options),
    errors: () => managerRecentErrors(),
    discover: (body) => managerDiscover(body),
    providerDraft: (body) => managerProviderDraft(body),
    // 唯讀查詢：不改任何設定、不花額度。
    queries: {
      "claude-desktop": () => managerClaudeDesktop(),
      "claude-desktop-connection": () => managerClaudeDesktop({ connection: true }),
      "global-context": () => managerGlobalContext(),
      "tool-output-budget": () => managerToolOutputBudget(),
      "hidden-models": () => managerHiddenModels(),
      imagegen: () => managerImagegenStatus(),
      "imagegen-detect": (params) => managerImagegenDetect(params || {}),
      "claude-cli": () => managerClaudeCliStatus(),
      "antigravity-cli": () => managerAntigravityStatus(),
      "antigravity-models": managerAntigravityModels,
      "claude-cli-models": () => managerClaudeCliModels(),
      usage: (params) => managerUsage(params || {}),
      "provider-preview": (params) => managerProviderPreview(params),
      diagnostics: () => managerDiagnostics(),
    },
    jobs: {
      "set-claude-desktop": job("設定 Claude Desktop 接入", managerSetClaudeDesktop),
      "connect-claude-desktop": job("一鍵接入 Claude Desktop", managerConnectClaudeDesktop),
      "restore-claude-desktop": job("一鍵回退 Claude Desktop", managerRestoreClaudeDesktop),
      "repair-models": job("同步與修復模型清單", repairModels),
      "add-models": addJob("添加模型", managerAddModels),
      "remove-models": job("刪除模型", managerRemoveModels),
      "save-combo": job("儲存組合模型", managerSaveCombo),
      "reorder-models": job("調整模型順序", managerReorderModels),
      "edit-model": job("修改模型", managerEditModel),
      "detect-fast": job("偵測 Fast", managerDetectFast),
      "detect-websocket": job("偵測 WebSocket", managerDetectWebSocket),
      "add-provider": addJob("新增供應商", managerAddProvider),
      install: addJob("首次設定", managerFirstInstall),
      "install-antigravity": addJob("Antigravity CLI", params => managerAntigravityAdd({ ...params, firstInstall: true })),
      "antigravity-cli-install": job("安裝 Antigravity CLI", managerAntigravityInstall),
      "antigravity-cli-update": job("更新 Antigravity CLI", managerAntigravityUpdate),
      "antigravity-add": addJob("Antigravity CLI", params => managerAntigravityAdd({ models: params.models })),
      "install-claude": addJob("首次設定", (params) => managerClaudeCliAdd({ ...(params || {}), firstInstall: true })),
      "edit-provider": job("修改供應商", managerEditProvider),
      "remove-provider": job("移除供應商", managerRemoveProvider),
      "replace-key": job("更換 API Key", managerReplaceKey),
      "add-backup-key": job("新增備用 API Key", managerAddBackupKey),
      "remove-backup-key": job("移除備用 API Key", managerRemoveBackupKey),
      "restart-router": job("重新啟動路由器", managerRestartRouter),
      "restart-desktop": job("重新啟動桌面版", () => {
        if (!desktopApp() || !existsSync(managerInstallerPath)) fail("找不到可重新啟動的桌面版或管理頁安裝器副本。");
        return { managerRestart: true, desktopRestartRequested: true, restartDesktop: true };
      }),
      update: job("更新路由器", managerUpdate),
      "apply-update": job("套用新版本", managerApplyLocalUpdate),
      "connect-codex": job("連接 Codex", managerConnectCodex),
      "set-global-context": job("設定全域上下文", managerSetGlobalContext),
      "set-tool-output-budget": job("設定工具輸出預算", managerSetToolOutputBudget),
      "set-hidden-models": job("設定隱藏的官方模型", managerSetHiddenModels),
      "set-quota-mode": job("切換 API Key 模式", managerSetQuotaMode),
      "set-official-model-visibility": job("設定官方模型選項", managerSetOfficialModelsVisibility),
      "set-classic-subagents": job("設定跨供應商子 Agent 經典工具", managerSetClassicSubagents),
      "set-claude-refusal-auto-continue": job("設定 Claude 拒答自動續寫", managerSetClaudeRefusalAutoContinue),
      "set-default-subagent": job("設定預設子 Agent 模型", managerSetDefaultSubagent),
      "set-quota-protection": job("設定官方額度保護", managerSetQuotaProtection),
      "set-privacy-filter": job("設定隱私脫敏過濾", managerSetPrivacyFilter),
      "set-keysmith": job("Keysmith", params => managerSetInstructions("keysmith", params)),
      "set-gpt-instruct": job("gpt-instruct", params => managerSetInstructions("gptInstruct", params)),
      "set-background-model": job("設定背景任務模型", managerSetBackgroundModel),
      "set-search-model": job("設定網頁搜尋模型", managerSetSearchModel),
      "chatgpt-login": job("登入 ChatGPT 帳號", managerChatgptLogin),
      "imagegen-setup": job("偵測並啟用中轉生圖", managerImagegenSetup),
      "imagegen-disable": job("停用中轉生圖", managerImagegenDisable),
      "set-upstream-image-guard": job("設定第三方上游生圖", managerSetUpstreamImageGuard),
      "claude-cli-install": job("安裝 Claude CLI", managerClaudeCliInstall),
      "claude-cli-update": job("更新 Claude CLI", managerClaudeCliUpdate),
      "claude-cli-login": job("登入 Claude 訂閱帳號", managerClaudeCliLogin),
      "claude-cli-add": addJob("添加 Claude 訂閱模型", managerClaudeCliAdd),
      uninstall: job("解除安裝", managerUninstall),
    },
  };
}

// --- ui 命令 --------------------------------------------------------------------

async function importManagerModule() {
  const directory = mkdtempSync(join(tmpdir(), "codex-model-router-ui-"));
  const file = join(directory, "manager.mjs");
  try {
    writeFileSync(file, loadManagerSource(), { mode: 0o600 });
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function argOption(name) {
  const args = process.argv.slice(3);
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) return args[index + 1] ?? null;
    if (args[index].startsWith(`${name}=`)) return args[index].slice(name.length + 1);
  }
  return null;
}

function listenOnce(server, port) {
  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => {
      server.off("listening", onListening);
      rejectPromise(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolvePromise(server.address().port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

// 更新後重新啟動時沿用原本的埠，瀏覽器分頁才能直接接上新版本。
async function listenManager(server, preferredPort, { strict = false } = {}) {
  if (preferredPort > 0) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        return await listenOnce(server, preferredPort);
      } catch (error) {
        if (error.code !== "EADDRINUSE") throw error;
        await delay(250);
      }
    }
    if (strict) fail(`無法接手原本的管理頁連接埠 ${preferredPort}，請查看 manager-worker.log。`);
    console.log(`連接埠 ${preferredPort} 仍被佔用，改用其他連接埠；請改開下面顯示的新網址。`);
  }
  return listenOnce(server, 0);
}

function closeManagerServer(server) {
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise());
    server.closeAllConnections?.();
  });
}

// 一般開啟只負責啟動／重用背景程序，再打開網址，完成即退出。
// 管理程序直接用同一份 Node 負載啟動，不留下 PowerShell / cmd / 終端依附。
async function openManager() {
  // 尚未安裝時同樣開啟管理頁，在網頁上完成首次設定；鎖檔與啟動程式都放在路由器目錄。
  ensureDirectory(installRoot);
  // 兩次快速點擊也只能建立一個背景管理頁；啟動者意外退出後，下次會移除它的鎖。
  const path = join(installRoot, "manager-starting.json");
  const owner = { pid: process.pid, id: randomUUID() };
  const deadline = Date.now() + 45000;
  let acquired = false;
  while (Date.now() < deadline && !acquired) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try { writeFileSync(fd, JSON.stringify(owner)); acquired = true; } finally { closeSync(fd); }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        let previous;
        try { previous = JSON.parse(readFileSync(path, "utf8")); } catch {}
        let stale = !previous?.pid && Date.now() - statSync(path).mtimeMs > 5000;
        if (Number.isInteger(previous?.pid) && previous.pid > 0) {
          try { process.kill(previous.pid, 0); } catch (error) { stale = error.code === "ESRCH"; }
        }
        if (stale) rmSync(path, { force: true });
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      await delay(100);
    }
  }
  if (!acquired) fail("另一個管理頁啟動程序尚未完成，請稍後再試。");
  try { return await openManagerOnce(); } finally {
    try { if (JSON.parse(readFileSync(path, "utf8")).id === owner.id) rmSync(path, { force: true }); } catch {}
  }
}

async function openManagerOnce() {
  const existing = readManagerLock();
  const openPage = env.CODEX_MODEL_ROUTER_UI_NO_OPEN !== "1";
  if (existing && await managerAlive(existing)) {
    const url = managerUrl(existing.port, existing.token);
    console.log(`網頁管理介面已經在執行（${existing.version || "版本未知"}）。`);
    console.log(`網址：${url}`);
    if (openPage && openBrowser(url)) console.log("已在瀏覽器開啟。");
    return;
  }
  const manager = await importManagerModule();
  const token = manager.createToken();
  const entry = join(installRoot, `manager-entry-${randomUUID()}.mjs`);
  const source = readFileSync(scriptPath, "utf8").replaceAll("\r\n", "\n");
  const start = source.indexOf("\n__CODEX_MODEL_ROUTER_INSTALLER_JS__\n");
  const end = source.indexOf("\n__CODEX_MODEL_ROUTER_ROUTER_JS__\n");
  if (start < 0 || end <= start) fail("安裝器缺少管理頁啟動程式。");
  writeFileSync(entry, source.slice(start + "\n__CODEX_MODEL_ROUTER_INSTALLER_JS__\n".length, end) + "\n", { mode: 0o600 });
  const childEnv = { ...managerBackgroundEnvironment(env), CODEX_HOME: codexHome, CODEX_MODEL_ROUTER_HOME: installRoot,
    CODEX_MODEL_ROUTER_SCRIPT_PATH: scriptPath, CODEX_MODEL_ROUTER_NODE_BIN: process.execPath,
    CODEX_MODEL_ROUTER_UI_TOKEN: token, CODEX_MODEL_ROUTER_UI_NO_OPEN: "1", CODEX_MODEL_ROUTER_UI_BACKGROUND: "1" };
  const args = [entry, "ui", "--foreground"];
  const preferredPort = argOption("--port");
  if (preferredPort) args.push("--port", preferredPort);
  let worker;
  try {
    worker = await startManagerBackgroundTask({ kind: "manager", command: process.execPath, args,
      environment: childEnv, cleanupPaths: [entry] });
  } catch (error) {
    rmSync(entry, { force: true });
    throw error;
  }
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const state = readManagerWorkerStatus(worker.statusPath);
    if (state?.status === "failed") fail(state.error);
    const lock = readManagerLock();
    if (lock?.token === token && await managerAlive(lock)) {
      const url = managerUrl(lock.port, token);
      console.log(`網址：${url}`);
      console.log("管理頁已在背景啟動；可從頁面結束，閒置 20 分鐘自動結束。");
      if (openPage && openBrowser(url)) console.log("已在瀏覽器開啟。");
      rmSync(worker.statusPath, { force: true });
      return;
    }
    await delay(100);
  }
  fail(`管理頁未能啟動，請查看 ${worker.logPath}。`);
}

async function runManager() {
  ensureDirectory(installRoot);
  const inheritedToken = env.CODEX_MODEL_ROUTER_UI_TOKEN || null;
  const openPage = env.CODEX_MODEL_ROUTER_UI_NO_OPEN !== "1";
  if (!inheritedToken) {
    const existing = readManagerLock();
    if (existing && existing.pid !== process.pid && await managerAlive(existing)) {
      const url = managerUrl(existing.port, existing.token);
      console.log(`網頁管理介面已經在執行（${existing.version || "版本未知"}）。`);
      if (openPage && openBrowser(url)) console.log("已在瀏覽器重新開啟。");
      else console.log(`請在瀏覽器開啟：${url}`);
      return;
    }
  }

  const manager = await importManagerModule();
  const html = loadManagerPage();
  const token = inheritedToken || manager.createToken();
  const instanceId = manager.createToken();
  let finish = () => {};
  const finished = new Promise((resolvePromise) => { finish = resolvePromise; });
  let uninstallArchive = null;
  const jobs = manager.createJobRunner({ onFinished: (job) => {
    if (job.status === "succeeded" && job.result?.managerExit) {
      uninstallArchive = job.result.archiveDir;
      // 留一點時間讓分頁讀到最後的操作結果。
      setTimeout(() => finish("uninstall"), 2500);
      return;
    }
    if (job.status !== "succeeded" || !job.result?.managerRestart) return;
    try {
      writeJsonAtomic(managerHandoffPath, { token, job: jobs.view(job), createdAt: new Date().toISOString() });
      // 不等瀏覽器發 /api/restart：分頁可能已關掉、暫停，或正在跟桌面版一起退出。
      finish("restart");
    } catch (error) {
      job.result = { ...job.result, managerRestart: false, managerError: error.message };
      console.error(`更新已完成，但無法交接管理頁：${error.message}`);
    }
  } });
  let restoredJob = null;
  if (inheritedToken) {
    try {
      const handoff = JSON.parse(readFileSync(managerHandoffPath, "utf8"));
      if (handoff.token === token) restoredJob = jobs.restore({ ...handoff.job,
        result: { ...handoff.job.result, managerRestart: false } });
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`無法恢復管理頁的操作記錄：${error.message}`);
    }
  }
  const restoreOutput = manager.installOutputCapture(jobs);
  managerMode = true;
  let lastActivity = Date.now();
  const server = manager.createManagerServer({
    html, token, version: INSTALLER_VERSION, instanceId, ops: managerOperations(), jobs, preferences: managerPreferences(),
    onActivity: () => { lastActivity = Date.now(); },
    onShutdown: () => finish("shutdown"),
    onRestart: () => finish("restart"),
    restartBlocked: () => (existsSync(managerInstallerPath)
      ? null
      : "找不到已安裝的安裝器副本，請關閉這個分頁後重新開啟管理頁。"),
  });
  let port;
  try {
    port = await listenManager(server, Number(argOption("--port")) || 0, { strict: Boolean(inheritedToken) });
  } catch (error) {
    restoreOutput();
    managerMode = false;
    throw error;
  }
  try {
    writeJsonAtomic(managerLockPath, {
      pid: process.pid, port, token, version: INSTALLER_VERSION, instanceId, startedAt: new Date().toISOString(),
    });
  } catch {}
  // 終端視窗被關掉後寫入會失敗；那時只剩背景工作要收尾，不能因此崩潰。
  const ignoreStreamError = () => {};
  process.stdout.on("error", ignoreStreamError);
  process.stderr.on("error", ignoreStreamError);

  const url = managerUrl(port, token);
  printHeading("網頁管理介面");
  console.log(`網址：${url}`);
  console.log("網址含這次的存取權杖，請勿分享；閒置 20 分鐘會自動結束。");
  if (env.CODEX_MODEL_ROUTER_UI_BACKGROUND === "1") console.log("管理頁已在背景啟動，可從頁面選擇結束管理頁。");
  else if (inheritedToken) console.log("管理頁已由獨立程序接手，瀏覽器分頁會自動重新整理；可從頁面選擇結束管理頁。");
  else console.log("關閉這個終端視窗或按 Ctrl+C 即結束管理頁。");
  if (restoredJob) {
    rmSync(managerHandoffPath, { force: true });
    if (restoredJob.result?.desktopRestartRequested) {
      jobs.resume(restoredJob, () => restartDesktopAfter(restoredJob.result));
    }
  }
  if (!inheritedToken && openPage && !openBrowser(url)) console.log("無法自動開啟瀏覽器，請手動複製上面的網址。");

  // 操作進行中收到結束訊號時先等它完成，免得設定寫到一半；再按一次 Ctrl+C 才強制結束。
  let exitRequested = false;
  let warned = false;
  const onSignal = (signal) => {
    if (!jobs.active()) {
      finish("signal");
      return;
    }
    if ((signal === "SIGINT" || signal === "SIGBREAK") && warned) process.exit(130);
    exitRequested = true;
    if (signal === "SIGINT" || signal === "SIGBREAK") {
      warned = true;
      console.log(`\n「${jobs.active().title}」還在進行，完成後會自動結束；再按一次 Ctrl+C 立即強制結束。`);
    }
  };
  const signals = isWindows ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, onSignal);
  const watchdog = setInterval(() => {
    if (jobs.active()) return;
    if (exitRequested) finish("signal");
    else if (Date.now() - lastActivity > MANAGER_IDLE_MS) finish("idle");
  }, 2000);

  const reason = await finished;
  clearInterval(watchdog);
  for (const signal of signals) process.off(signal, onSignal);
  await closeManagerServer(server);
  if (reason !== "restart") removeManagerLock(token);
  restoreOutput();
  managerMode = false;
  if (reason === "uninstall") {
    try { scheduleInstallArchive(uninstallArchive); } catch (error) {
      console.error(`無法封存安裝目錄，請手動移除 ${installRoot}：${error.message}`);
    }
    console.log("\n已解除安裝，網頁管理介面已結束。");
    return;
  }
  if (reason === "restart") {
    await restartIntoInstalledManager(port, token);
    return;
  }
  console.log(reason === "idle"
    ? "\n超過 20 分鐘沒有使用，網頁管理介面已自動結束。"
    : "\n網頁管理介面已結束。");
}

// 同一個埠與權杖交給獨立程序，確認能連線後舊程序即退出，不再掛在 Codex 的程序樹下。
async function restartIntoInstalledManager(port, token) {
  console.log("\n正在以新版本重新啟動網頁管理介面…");
  const childEnv = managerBackgroundEnvironment(env);
  childEnv.CODEX_MODEL_ROUTER_UI_TOKEN = token;
  childEnv.CODEX_MODEL_ROUTER_UI_NO_OPEN = "1";
  const [command, args] = isWindows
    ? ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", managerInstallerPath, "ui", "--foreground", "--port", String(port)]]
    : ["/bin/bash", [managerInstallerPath, "ui", "--foreground", "--port", String(port)]];
  const worker = await startManagerBackgroundTask({ kind: "manager", command, args, environment: childEnv });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const state = readManagerWorkerStatus(worker.statusPath);
    if (state?.status === "failed") fail(state.error);
    const lock = readManagerLock();
    if (lock?.pid !== process.pid && lock?.port === port && lock?.token === token && await managerAlive(lock)) {
      console.log("新版管理頁已接手，原本的瀏覽器網址仍可使用。");
      rmSync(worker.statusPath, { force: true });
      return;
    }
    await delay(100);
  }
  fail(`無法連線到新版管理頁，請查看 ${worker.logPath}。`);
}

export function managerBackgroundEnvironment(environment) {
  const names = ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PATH", "Path",
    "SystemRoot", "WINDIR", "TEMP", "TMP", "LANG", "LC_ALL", "USER", "USERNAME", "USERDOMAIN", "COMPUTERNAME",
    // Windows PowerShell 5.1 靠 PATHEXT 判斷 node.exe 能否執行；其餘是 Windows 程式常用的基本路徑。
    "PATHEXT", "ComSpec", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData",
    "PSModulePath", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "CODEX_HOME", "CODEX_MODEL_ROUTER_HOME", "CODEX_MODEL_ROUTER_NODE_BIN",
    "CODEX_MODEL_ROUTER_CODEX_BIN", "CODEX_MODEL_ROUTER_CLAUDE_BIN", "CODEX_MODEL_ROUTER_CREDENTIALS_DIR", "CODEX_MODEL_ROUTER_DESKTOP_APP",
    "CODEX_MODEL_ROUTER_LAUNCH_AGENTS_DIR", "CODEX_MODEL_ROUTER_SHORTCUT_DIR", "CODEX_MODEL_ROUTER_RELEASES_URL",
    "CODEX_MODEL_ROUTER_RELEASE_DOWNLOAD_URL"];
  if (environment.CODEX_MODEL_ROUTER_TEST_MODE === "1") names.push("CODEX_MODEL_ROUTER_TEST_MODE",
    "CODEX_MODEL_ROUTER_TEST_NO_CODEX", "CODEX_MODEL_ROUTER_TEST_API_KEY", "CODEX_MODEL_ROUTER_TEST_MODELS", "CODEX_MODEL_ROUTER_RELEASES_JSON", "CODEX_MODEL_ROUTER_DESKTOP_APP");
  return Object.fromEntries(names.filter((name) => typeof environment[name] === "string").map((name) => [name, environment[name]]));
}

export const MENU_ITEMS = [
  ["install", "安裝或重新配置"],
  ["ui", "開啟網頁管理介面"],
  ["update", "更新到最新版本（保留現有配置）"],
  ["add", "添加自訂模型"],
  ["remove", "刪除自訂模型"],
  ["providers", "管理供應商（新增／修改名稱與前綴／移除／更換 API Key）"],
  ["claude-cli", "連接 Claude 訂閱帳號"],
  ["hidden-models", "管理隱藏的官方模型"],
  ["context-1m", "設定全域上下文 100 萬"],
  ["imagegen", "中轉 API 生圖（添加／設定）"],
  ["status", "查看狀態"],
  ["rollback", "回退配置"],
  ["exit", "退出"],
];

function menuNumber(action) {
  return MENU_ITEMS.findIndex(([key]) => key === action) + 1;
}

function help() {
  console.log(`模型路由器 ${INSTALLER_VERSION}

用法：
  ${basename(scriptPath || "codex-model-router.command")}            （不帶指令：開啟網頁管理頁；尚未安裝時在網頁上完成首次設定）
  ${basename(scriptPath || "codex-model-router.command")} menu       （終端選單）
  ${basename(scriptPath || "codex-model-router.command")} install
  ${basename(scriptPath || "codex-model-router.command")} ui
  ${basename(scriptPath || "codex-model-router.command")} ui-setup
  ${basename(scriptPath || "codex-model-router.command")} update
  ${basename(scriptPath || "codex-model-router.command")} add
  ${basename(scriptPath || "codex-model-router.command")} remove
  ${basename(scriptPath || "codex-model-router.command")} providers [add|edit|remove|key|backup]
  ${basename(scriptPath || "codex-model-router.command")} api-key-mode [on|off|status]   （API Key 模式：不登入 ChatGPT 或帳號額度用完時，第三方模型照常發送）
  ${basename(scriptPath || "codex-model-router.command")} claude-cli [status|login]
  ${basename(scriptPath || "codex-model-router.command")} hidden-models
  ${basename(scriptPath || "codex-model-router.command")} context-1m
  ${basename(scriptPath || "codex-model-router.command")} imagegen
  ${basename(scriptPath || "codex-model-router.command")} imagegen-disable
  ${basename(scriptPath || "codex-model-router.command")} status
  ${basename(scriptPath || "codex-model-router.command")} diagnostics
  ${basename(scriptPath || "codex-model-router.command")} rollback

安裝時會詢問：
  1. Base URL（OpenAI 相容服務或官方 Anthropic API）
  2. API Key（保存在${secretStoreLabel}）
  3. 要添加的模型
探測時 /responses 不通的模型會改探 /chat/completions（DeepSeek、通義千問、Ollama 等），
通過的由路由器在本機轉譯。
路由器安裝成功後可選擇啟用中轉 API 生圖；預設不啟用，之後可從選單第 ${menuNumber("imagegen")} 項添加。

ui 在瀏覽器開啟本機網頁管理介面：查看狀態與最近錯誤、添加／刪除／排序模型、修改顯示名稱、
上下文與輸出、管理供應商（名稱、模型前綴）與 API Key、中轉 API 生圖、全域上下文、隱藏的官方模型與
Claude 訂閱（CLI），並可檢查新版本、一鍵更新後重新啟動。背後用的是與選單相同的流程（先備份、失敗還原）。
介面支援繁體中文、簡體中文與英文，預設跟隨瀏覽器語言（都不符合時用英文），可在頁面左下角切換。
網址含一次性存取權杖，只接受本機連線；背景執行，不需要保留終端視窗。
從頁面結束或閒置 20 分鐘會自動退出；ui --foreground 可在終端顯示診斷。
安裝與更新完成後會建立捷徑（macOS：~/Applications/模型路由器.command；
Windows：開始功能表），雙擊即可開啟。重新開啟支援 MCP Apps 的 Codex 後，也可點擊介面中的
「自訂模型管理」直接開啟（依版本顯示在頂部或側邊欄）。ui-setup 可單獨修復入口，不重啟路由器。

diagnostics 匯出診斷包到桌面（版本、路由器狀態、模型設定摘要、最近錯誤與記錄尾端），
API Key、權杖、電子郵件與個人路徑會自動遮蔽，回報問題時直接附上這個檔案即可。

update 用於升級到這支安裝器的版本：只換掉路由器與轉譯層程式碼並重寫服務定義，
沿用已儲存的 Base URL、API Key、連接埠與全部自訂模型，不重問任何設定，
會備份並移除本工具舊版寫入的 model_catalog_json，改由啟動時同步官方清單；其他配置保留。
models.json 仍保留自訂模型與離線回退資料；無前綴的預設名稱會補上 api/。
這是日常升級該用的命令。

add 用於在已有安裝上追加模型：沿用已儲存的 Base URL、API Key 與連接埠，
只探測新選的模型，不會重問設定，也不改動 config.toml。

remove 用於勾選並刪除已配置的自訂模型；刪除前會備份，失敗時還原。
可以刪到零個自訂模型，官方模型、API Key 與中轉生圖設定保留。

providers 用於同時使用多家中轉供應商：add 新增一家（各自保存 API Key，探測並添加
它的模型，已有前綴的模型保留原名）；remove 移除一家與它的模型；key 更換某一家的
API Key。第一家是主要供應商，install 重新配置的是它，Codex 內建的 image_gen 也送它。
add 有多家時會先問要替哪一家添加模型。

repair-models 同步與修復模型清單：重抓 Codex 快取，檢查名稱、可見性及失效預設模型。
不發送模型推理請求；也可在網頁管理頁的總覽執行。

hidden-models 用於單獨管理 Codex 內建目錄裡被標成隱藏的官方模型：
只更新 forceListedModels 與模型目錄，保留自訂模型，不需要 Base URL 或 API Key。

imagegen 用於添加／設定中轉生圖技能 $router-imagegen，沿用現有憑證，不需 OPENAI_API_KEY。
有多家供應商時會先問要用哪一家生圖。
可複選供應商清單偵測到的生圖模型、Image 2.6／2.5 的 Sunburst 與 Flare、Image 2，以及 Nano Banana 2.1／Pro／2／2 Lite／初代；多選時由 AI 按需求指定模型。
選擇模型後自動偵測並添加成功項目：GPT Image 先測通用生圖，全部失敗時再測 Ark 任務介面；
Nano Banana 依序試 Chat Completions、Gemini 原生 generateContent 與通用 Images API。
偵測可能產生費用，每個已選模型每種介面最多一次；不詢問介面、前綴或測試確認。
都未通過會顯示「沒找到可用模型」。選擇模型時輸入 none 停用、cancel 返回，兩者不生圖。

安裝器會繼續將官方 ChatGPT Codex 模型發送到 OpenAI，只有選中的
自訂模型選擇器 ID 才會發送到配置的供應商。Codex 仍使用內建
openai 供應商 ID，以保持 Desktop 與手機 Remote 的既有聊天可見。
`);
}

async function chooseAction() {
  printHeading("模型路由器");
  MENU_ITEMS.forEach(([, label], index) => console.log(`  ${index + 1}. ${label}`));
  const answer = await ask("請選擇操作", "1");
  const choices = {
    install: "install",
    setup: "install",
    ui: "ui",
    web: "ui",
    manager: "ui",
    update: "update",
    upgrade: "update",
    add: "add",
    "add-model": "add",
    addmodel: "add",
    remove: "remove",
    "remove-model": "remove",
    "remove-models": "remove",
    "delete-model": "remove",
    "delete-models": "remove",
    providers: "providers",
    provider: "providers",
    "manage-providers": "providers",
    "claude-cli": "claude-cli",
    hidden: "hidden-models",
    "hidden-models": "hidden-models",
    "unhide-models": "hidden-models",
    status: "status",
    "repair-models": "repair-models",
    rollback: "rollback",
    uninstall: "rollback",
    imagegen: "imagegen",
    "relay-imagegen": "imagegen",
    "context-1m": "context-1m",
    exit: "exit",
    quit: "exit",
  };
  const value = answer.trim().toLowerCase();
  const action = /^\d+$/.test(value) ? MENU_ITEMS[Number(value) - 1]?.[0] : choices[value];
  if (!action) fail(`無法識別的選單選項：${answer}`);
  return action;
}

// 不帶指令執行：直接開啟網頁管理頁。什麼都沒裝時先只裝管理頁（捷徑與 Codex 入口），
// 不安裝路由器、不加模型；連接供應商或調整全域上下文都在網頁上做。終端選單（menu）作為備用。
async function startManager() {
  const installed = readManifest();
  const record = installed || readManagerRecord();
  if (!installed && isWindows && !testMode) assertScriptHostAvailable();
  if (!record) {
    printHeading("安裝網頁管理頁");
    console.log("只安裝管理頁與捷徑；偵測到 Codex 時另外建立入口。之後可在管理頁連接供應商，不需要先安裝 Codex。");
    await installManagerOnly();
  } else if (!installed && compareVersions(INSTALLER_VERSION, record.version) === 1) {
    await installManagerOnly();
  } else {
    // 開啟既有安裝時僅記錄版本選擇，不重裝服務或改動使用者設定。
    const edition = resolveEdition(record, plusRequested);
    if (record.edition !== edition) {
      if (record.version) assertInstallerNotOlder(record.version);
      writeJsonAtomic(installed ? manifestPath : managerRecordPath, { ...record, edition });
    }
  }
  printHeading("開啟網頁管理介面");
  if (!installed) console.log("尚未連接供應商：可以在管理頁連接 API 供應商，或先只調整全域上下文。");
  await openManager();
  const menuCommand = isWindows
    ? `powershell -ExecutionPolicy Bypass -File .\\${basename(scriptPath)} menu`
    : `bash ${basename(scriptPath)} menu`;
  console.log(`\n想改用終端選單操作，請執行：${menuCommand}`);
}

// 測試會 import 本檔以驗證版本比較等純函式，此時不能真的執行安裝流程。
if (!process.env.CODEX_MODEL_ROUTER_IMPORT_ONLY) {
  try {
    if (plusRequested && (cliArgs.length !== (requestedAction ? 2 : 1) ||
        ![null, "start", "install", "setup", "update", "upgrade"].includes(requestedAction))) {
      fail("此參數僅適用於安裝或更新。");
    }
    const versionAwareActions = new Set([
      "install",
      "setup",
      "update",
      "upgrade",
      "add",
      "add-model",
      "addmodel",
      "remove",
      "remove-model",
      "remove-models",
      "delete-model",
      "delete-models",
      "providers",
      "claude-cli",
      "provider",
      "hidden-models",
      "hidden",
      "unhide-models",
      "imagegen",
      "relay-imagegen",
      "status",
      "menu",
    ]);
    if (!requestedAction || versionAwareActions.has(requestedAction)) {
      await printVersionSummary();
    }
    const action = requestedAction === "menu" ? await chooseAction() : (requestedAction || "start");
    if (action === "start") await startManager();
    else if (action === "ui" || action === "web" || action === "manager") {
      // 1.27.3／1.27.4 的更新交接只有傳權杖、沒有 --foreground，仍須沿用原網址與權杖。
      if (process.argv.includes("--foreground") || env.CODEX_MODEL_ROUTER_UI_TOKEN) await runManager();
      else await openManager();
    }
    else if (action === "ui-setup") await setupManagerEntry();
    else if (action === "repair-models") await repairModels();
    else if (action === "claude-cli") await configureClaudeCli(requestedAction ? process.argv[3] : null);
    else if (action === "context-1m") await configureMillionTokenContext();
    else if (["api-key-mode", "apikey-mode", "quota-mode", "quota"].includes(action)) await configureQuotaMode(process.argv[3]);
    else if (action === "imagegen" || action === "relay-imagegen") await configureRelayImagegen();
    else if (action === "imagegen-disable") {
      const backup = join(backupsRoot, `imagegen-disabled-${timestamp()}`);
      console.log(archiveRelayImageSkill(backup) ? `已停用中轉生圖，技能已封存至：${backup}` : "中轉生圖尚未啟用。");
    }
    else if (action === "install" || action === "setup") await install();
    else if (action === "update" || action === "upgrade") await update();
    else if (action === "add" || action === "add-model" || action === "addmodel") {
      await addModels();
      await applyFreePlanDefaults();
    }
    else if (["remove", "remove-model", "remove-models", "delete-model", "delete-models"].includes(action)) await removeModels();
    else if (action === "providers" || action === "provider") await manageProviders(requestedAction ? process.argv[3] : null);
    else if (action === "hidden-models" || action === "hidden" || action === "unhide-models") {
      await manageHiddenModels();
    }
    else if (action === "status") await status();
    else if (["diagnostics", "diagnose", "doctor", "support-bundle"].includes(action)) await exportDiagnostics();
    else if (action === "rollback" || action === "uninstall") await rollback();
    else if (action === "exit") console.log("未進行任何修改。" );
    else if (action === "help" || action === "--help" || action === "-h") help();
    else fail(`無法識別的命令：${action}`);
    if (pickerSyncCompleted && input.isTTY && !assumeYes && !managerMode && desktopApp()) {
      if (await confirm("要現在重新啟動桌面版以刷新選單嗎？進行中的任務可能會中斷", false)) {
        await restartDesktopAfter({});
      }
    }
  } catch (error) {
    console.error(`\n錯誤：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
