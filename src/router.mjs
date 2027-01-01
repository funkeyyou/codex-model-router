import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import tls from "node:tls";
import { readFileSync, mkdirSync, writeFileSync, appendFileSync, statSync, renameSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  cacheUnknown,
  toAnthropicRequest,
  bridgeAnthropicStream,
  buildClaudeRefusalContinueRequest,
  decodeCompaction,
  codexErrorFromUpstream,
  COMPACTION_REPLAY_PREFIX,
  agentPayloadText,
} from "./claude-bridge.mjs";
import { toChatRequest, bridgeChatStream, isChatReasoning, prepareFunctionResponses, functionResponsesEvents } from "./chat-bridge.mjs";
import { createDesktopHandler, desktopHeaders, DESKTOP_PREFIX, DESKTOP_CONFIG_FILE, hasDesktopToken } from "./claude-desktop.mjs";

const routerDirectory = dirname(fileURLToPath(import.meta.url));
const settingsPath = join(routerDirectory, "settings.json");
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
const listenHost = "127.0.0.1";
const listenPort = Number(settings.port);
const officialBase = String(settings.officialBaseUrl).replace(/\/$/, "");

// 中轉供應商。1.24.0 以前只能設一家，欄位直接放在設定頂層；之後放在 providers 陣列。
// 路由沒寫 providerId 就屬於 id 為 default 的那一家，也就是舊版的唯一一家。
export const DEFAULT_PROVIDER_ID = "default";

export function normalizeProviders(source) {
  const list = Array.isArray(source?.providers) && source.providers.length > 0
    ? source.providers
    : source?.apiRoot ? [{ ...source, id: DEFAULT_PROVIDER_ID }] : [];
  return list.map((provider) => ({
    id: String(provider.id || DEFAULT_PROVIDER_ID),
    apiRoot: String(provider.apiRoot || "").replace(/\/$/, ""),
    keychainService: provider.keychainService,
    keychainAccount: provider.keychainAccount || "codex",
    credentialPath: provider.credentialPath || null,
  }));
}

const providers = normalizeProviders(settings);
const providerById = new Map(providers.map((provider) => [provider.id, provider]));
// 第一家是主要供應商：Codex 內建 image_gen 與沒有指定供應商的生圖請求都送到這裡。
const primaryProvider = providers[0] || null;
const routeMap = new Map(settings.routes.map((route) => [route.pickerSlug, route]));

function isLocalCli(route) {
  return route?.transport === "claude-cli" || route?.transport === "antigravity-cli" || route?.transport === "combo";
}

export function providerForRoute(route, registry = providerById) {
  const id = route?.providerId || DEFAULT_PROVIDER_ID;
  const provider = registry.get(id);
  // 不能退回其他家：那會拿別家的 Key 去打別家的上游，錯誤訊息還會誤導。
  if (!provider) {
    throw new RouterRequestError(
      500, "provider_not_configured",
      `找不到供應商「${id}」的設定，請執行安裝器的 update，或刪除後重新添加這個模型。`,
      "routing",
    );
  }
  return provider;
}

// 中轉生圖命令用這個標頭指定供應商；Codex 內建的 image_gen 不帶，一律送主要供應商。
export const PROVIDER_HEADER = "x-codex-router-provider";

export function imageProviderFor(headers, registry = providerById, primary = primaryProvider) {
  const requested = headers?.[PROVIDER_HEADER];
  if (requested == null || requested === "") {
    if (!primary) throw new RouterRequestError(503, "provider_not_configured", "尚未設定中轉供應商。", "routing");
    return primary;
  }
  const provider = typeof requested === "string" ? registry.get(requested) : null;
  // 指定的供應商不存在時拒絕，不改送主要供應商——那會用另一個帳號計費。
  if (!provider) {
    throw new RouterRequestError(
      400, "unknown_provider",
      "中轉生圖指定的供應商已不存在，請從安裝器重新設定中轉 API 生圖。",
      "routing",
    );
  }
  return provider;
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return null; }
}

const providerSummary = providers.map((provider) => ({
  id: provider.id,
  host: hostOf(provider.apiRoot),
  routes: settings.routes.filter((route) => (route.providerId || DEFAULT_PROVIDER_ID) === provider.id).length,
}));

const execFileAsync = promisify(execFile);
const tokenCacheTtlMs = 5 * 60 * 1000;
// Windows 以密文檔的修改時間判斷 Key 有沒有換，快取可以放久一點。
const credentialCacheTtlMs = 12 * 60 * 60 * 1000;
const authValidationTtlMs = 5 * 60 * 1000;
const maxRememberedThreads = 2048;
const maxValidatedAuthDigests = 64;
const maxPendingMessages = 8;
const defaultMaxHttpBodyBytes = 256 * 1024 * 1024;
const maxAllowedHttpBodyBytes = 512 * 1024 * 1024;
const maxHttpBodyBytes = Number.isSafeInteger(settings.maxHttpBodyBytes) && settings.maxHttpBodyBytes > 0
  ? Math.min(settings.maxHttpBodyBytes, maxAllowedHttpBodyBytes) : defaultMaxHttpBodyBytes;

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
  }
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function requestTooLargeError(kind, bytes, limit) {
  const limitText = formatByteSize(limit);
  const receivedText = Number.isFinite(bytes) ? formatByteSize(bytes) : "";
  const hint = "長對話累積的工具截圖或大型附件都可能超限；可開新對話、縮小附件，或在 settings.json 調高 maxHttpBodyBytes（最高 512 MiB）。";
  const prefix = kind === "decompressed"
    ? `解壓後的請求超過路由器本機上限（${limitText}${receivedText ? `，壓縮內容 ${receivedText}` : ""}）。`
    : kind === "websocket"
      ? `本機 WebSocket 請求超過路由器上限（${limitText}${receivedText ? `，收到 ${receivedText}` : ""}）。`
      : `本機接收的請求超過路由器上限（${limitText}）。`;
  const error = new RouterRequestError(413, "router_request_too_large", `${prefix}${hint}`, "request");
  error.requestLimit = {
    kind,
    limitBytes: limit,
    ...(Number.isFinite(bytes) ? { receivedBytes: bytes } : {}),
  };
  return error;
}

// 在 Buffer.concat / 解壓 / JSON.parse 之前限制接收量；不可截掉內容後繼續送模型。
export async function readRequestBody(request, limit = maxHttpBodyBytes) {
  const chunks = [];
  let bytes = 0;
  const input = request.iterator ? request.iterator({ destroyOnReturn: false }) : request;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > limit) throw requestTooLargeError("http", bytes, limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function decodeRequestBody(raw, encoding, limit = maxHttpBodyBytes) {
  if (encoding && encoding !== "identity" && encoding !== "zstd") {
    throw new RouterRequestError(415, "unsupported_content_encoding", "不支援的請求內容編碼。", "request");
  }
  if (raw.length > limit) throw requestTooLargeError("http", raw.length, limit);
  if (encoding !== "zstd") return raw;
  try { return zstdDecompressSync(raw, { maxOutputLength: limit }); }
  catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE") throw requestTooLargeError("decompressed", raw.length, limit);
    throw new RouterRequestError(400, "invalid_compressed_body", "無法解壓請求內容。", "request");
  }
}
// --- 診斷用擷取（settings.captureDir 有值時才啟用，預設關閉）---
const captureDir = typeof settings.captureDir === "string" && settings.captureDir
  ? settings.captureDir
  : null;
let captureSeq = 0;
function captureNext(kind) {
  if (!captureDir) return null;
  const id = `${String(++captureSeq).padStart(3, "0")}-${kind}`;
  try { mkdirSync(captureDir, { recursive: true }); } catch {}
  return id;
}
function captureWrite(id, suffix, data) {
  if (!captureDir || !id) return;
  try { writeFileSync(join(captureDir, `${id}.${suffix}`), data); } catch {}
}
function captureAppend(id, suffix, data) {
  if (!captureDir || !id) return;
  try { appendFileSync(join(captureDir, `${id}.${suffix}`), data); } catch {}
}

const closeOnUpstreamError = settings.closeOnUpstreamError === true;

// 上游對單次請求有不同的尺寸上限。超過時部分閘道只會
// 回一個通用的 5xx，客戶端看不出原因，而且會一直重試——每次重試都把整份歷史再上傳
// 一遍。實測一條長對話：完整歷史 37.6 MB，其中 91% 是累積的工具輸出，重試 31 次等於
// 白傳 1.1 GB，而且不可能成功。這裡在送出前就擋下來，並且說清楚是什麼原因。
//
// 只擋自訂路由。舊工具截圖仍按原本的預算提前縮減，不跟著放寬。
// 直連 Messages 依官方 128 MB；中轉的 64 MiB 是本機保護值，不保證上游接受。
// https://platform.claude.com/docs/en/api/overview#request-size-limits
const configuredUpstreamBytes = Number(settings.maxUpstreamRequestBytes);
const upstreamOverride = Number.isFinite(configuredUpstreamBytes) && configuredUpstreamBytes > 0 ? configuredUpstreamBytes : null;
const maxUpstreamRequestBytes = upstreamOverride ?? 32 * 1024 * 1024;
const maxRelayRequestBytes = upstreamOverride ?? 64 * 1024 * 1024;
const maxDirectMessagesBytes = upstreamOverride ?? 128_000_000;

export function messagesRequestLimit(apiRoot) {
  return isOfficialAnthropic(apiRoot) ? maxDirectMessagesBytes : maxRelayRequestBytes;
}

export function upstreamRequestTooLarge(bytes, limit = maxUpstreamRequestBytes) {
  return Number.isFinite(bytes) && bytes > limit;
}

export function oversizeMessage(bytes, limit) {
  const exact = (value) => `${value} ${value === 1 ? "byte" : "bytes"}`;
  const size = (value) => value < 1024 ? exact(value) : `${formatByteSize(value)}（${exact(value)}）`;
  return (
    `這一輪要送往上游的請求為 ${size(bytes)}，路由器設定的上限為 ${size(limit)}，超出 ${exact(bytes - limit)}。` +
    "已嘗試縮減舊工具截圖；使用者圖片、近期截圖與文字內容會保留。" +
    "請縮小近期圖片或附件，或將工作摘要帶到新對話；重試相同內容不會解除限制。"
  );
}

// token 預算無法控制 Base64 圖片的傳輸大小。預設目標仍為 24 MiB，明訂上限時取其 75%。
// 只替換較舊的工具截圖，不碰使用者附件與文字。
const recentToolImagesToKeep = 4;
const historyImageDirectory = join(routerDirectory, "history-images");

function inlineToolImage(block) {
  if (block?.type === "image" && block.source?.type === "base64") {
    return { data: block.source.data, mediaType: block.source.media_type };
  }
  if (block?.type !== "input_image") return null;
  const url = block.image_url ?? block.url;
  if (typeof url !== "string") return null;
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(url);
  return match ? { data: match[2], mediaType: match[1] } : null;
}

// 省略前保存原始圖片，檔名依內容定址，重試不會反覆寫出相同圖片。
// 不下載 URL、不修改 Codex 歷史；若無法保存就留下圖片，不能給出不存在的回讀路徑。
export function archiveHistoryImage(image, directory = historyImageDirectory) {
  const extension = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[image?.mediaType];
  if (!extension || typeof image.data !== "string" || !image.data) return null;
  const buffer = Buffer.from(image.data, "base64");
  if (!buffer.length || buffer.toString("base64") !== image.data) return null;
  const digest = createHash("sha256").update(buffer).digest("hex");
  const target = join(directory, `${digest}.${extension}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(target, buffer, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST" || !readFileSync(target).equals(buffer)) throw error;
  }
  return target;
}

function toolImageSlots(payload, anthropic) {
  const slots = [];
  const walk = (blocks, group) => {
    if (!Array.isArray(blocks)) return;
    blocks.forEach((block, index) => {
      const image = inlineToolImage(block);
      if (image) slots.push({ blocks, index, image, group });
      else if (Array.isArray(block?.content)) walk(block.content, group);
    });
  };
  if (anthropic) {
    for (const message of payload.messages || []) {
      for (const block of message.content || []) {
        if (block.type === "tool_result") walk(block.content, block);
      }
    }
  } else if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (item?.call_id && ["function_call_output", "custom_tool_call_output"].includes(item.type)) {
        walk(item.output, item);
      }
    }
  }
  return slots;
}

export function budgetToolImages(payload, {
  anthropic = false,
  maxBytes = maxUpstreamRequestBytes,
  archive = archiveHistoryImage,
} = {}) {
  const originalBuffer = Buffer.from(JSON.stringify(payload));
  const result = {
    request: payload, buffer: originalBuffer, originalBytes: originalBuffer.length,
    imagesOmitted: 0, bytesSaved: 0, archiveFailures: 0,
  };
  const targetBytes = Math.floor(maxBytes * 0.75);
  if (!Number.isFinite(targetBytes) || targetBytes <= 0 || originalBuffer.length <= targetBytes) return result;

  // 只改送出的副本。Codex 與本機的增量重建仍保留完整歷史，之後可重新讀圖。
  const copy = structuredClone(payload);
  const slots = toolImageSlots(copy, anthropic);
  const latestGroup = slots.at(-1)?.group;
  let bytes = originalBuffer.length;
  for (const slot of slots.slice(0, -recentToolImagesToKeep)) {
    if (bytes <= targetBytes) break;
    // 最新一次工具結果中的圖片可能是一組比較圖，整組保留，即使超過四張。
    if (slot.group === latestGroup) continue;
    const originalSize = Buffer.byteLength(JSON.stringify(slot.blocks[slot.index]));
    if (originalSize < 1024) continue;
    let savedPath;
    try { savedPath = archive(slot.image); } catch { /* 保留無法封存的圖片。 */ }
    if (typeof savedPath !== "string" || !savedPath) {
      result.archiveFailures += 1;
      continue;
    }
    const replacement = {
      type: anthropic ? "text" : "input_text",
      text: `(較舊的工具截圖已移出本輪請求以控制大小；原圖：${savedPath}。需要細節時可重新讀取原圖。)`,
    };
    const saved = originalSize - Buffer.byteLength(JSON.stringify(replacement));
    if (saved <= 0) continue;
    slot.blocks[slot.index] = replacement;
    bytes -= saved;
    result.imagesOmitted += 1;
  }
  if (result.imagesOmitted) {
    result.request = copy;
    result.buffer = Buffer.from(JSON.stringify(copy));
    result.bytesSaved = originalBuffer.length - result.buffer.length;
  }
  return result;
}

function recordImageBudget(result) {
  stats.toolImagesOmitted += result.imagesOmitted;
  stats.toolImageBytesSaved += result.bytesSaved;
  stats.imageArchiveFailures += result.archiveFailures;
  stats.lastRequestBytesBeforeBudget = result.originalBytes;
  stats.lastRequestBytesAfterBudget = result.buffer.length;
  if (result.imagesOmitted || result.archiveFailures) {
    process.stderr.write(
      `model-router-image-budget:${result.originalBytes}->${result.buffer.length}` +
      ` omitted=${result.imagesOmitted} archiveFailures=${result.archiveFailures}\n`,
    );
  }
}

// --- 模型目錄的自動更新 -----------------------------------------------------
//
// Codex 啟動時透過 /models 取得清單。官方資料必須來自該請求的帳號，不能只用
// bundled 快照，也不能跨重啟用 TTL 略過查詢。models.json 保留作為離線回退及
// 自訂模型的來源，不再由 model_catalog_json 鎖住 Codex 的模型管理器。
const catalogRefreshEnabled = settings.catalogRefresh !== false;

// 只調整回傳給選擇器的 visibility，不把隱藏狀態寫進官方目錄備份。
// 關閉後即使離線也能恢復原清單；帳號模式沒有可選自訂模型時保留官方選項。
// API Key 模式排除官方項目，避免 includeHidden:true 的桌面版仍列出無法使用的模型。
export function applyOfficialModelVisibility(catalog, hidden = false, apiKeyMode = false) {
  const isCustom = (model) => String(model?.slug || "").startsWith("custom/");
  if (apiKeyMode) return { ...catalog, models: catalog.models.filter(isCustom) };
  if (!hidden || !catalog.models.some(model => isCustom(model) && model.visibility === "list")) return catalog;
  return { ...catalog, models: catalog.models.map(model =>
    isCustom(model) ? model : { ...model, visibility: "hide" }) };
}

function officialModelsHidden() {
  // 管理頁熱更新這個顯示偏好，既有對話與路由連線不必重啟。
  try { return JSON.parse(readFileSync(settingsPath, "utf8")).hideOfficialModels === true; }
  catch { return settings.hideOfficialModels === true; }
}

// 跨供應商子 Agent 經典工具模式：開啟後於目錄每筆模型寫入 multi_agent_version = "v1"，
// 讓 Codex 以明文傳遞子 Agent 任務，避免主、子 Agent 分屬不同供應商時無法解密。
export function applyClassicSubagents(catalog, enabled = false) {
  if (!enabled || !Array.isArray(catalog?.models)) return catalog;
  return {
    ...catalog,
    models: catalog.models.map((model) => (
      model?.multi_agent_version === "v1" ? model : { ...model, multi_agent_version: "v1" }
    )),
  };
}

function classicSubagentsEnabled() {
  try { return JSON.parse(readFileSync(settingsPath, "utf8")).classicSubagents === true; }
  catch { return settings.classicSubagents === true; }
}

// 官方項目整批換新，自訂項目沿用檔案裡既有的那份——那是安裝時探測出來的結果，
// 路由器沒有重新探測的條件，也不該重複實作 customCatalogEntry（複製一份必然漂移）。
export function mergeCatalog(freshCatalog, currentCatalog, forceListed = []) {
  const isCustom = (model) => String(model?.slug || "").startsWith("custom/");
  const forced = new Set(forceListed);
  const official = (freshCatalog?.models || [])
    .filter((model) => !isCustom(model))
    // bundled 目錄把尚未普及的模型標成 hide，實際能不能用是後端依帳號決定的。
    // model_catalog_json 會蓋掉那個決定，於是帳號明明有權限也看不到（手機看得到
    // 就是因為它直接問後端）。這裡讓使用者把特定模型強制列出來。
    .map((model) => (forced.has(model.slug) ? { ...model, visibility: "list" } : model));
  const custom = (currentCatalog?.models || []).filter(isCustom);
  if (official.length === 0) throw new Error("bundled 目錄沒有官方模型");
  // 自訂項目要排在新的官方模型之後，否則新模型會把它們擠掉。
  const maxPriority = Math.max(0, ...official.map((model) => Number(model.priority) || 0));
  const renumbered = custom.map((model, index) => ({
    ...model,
    priority: maxPriority + index + 1,
  }));
  return { ...freshCatalog, models: [...official, ...renumbered] };
}

export function mergeOfficialCatalog(fresh, current, forceListed = []) {
  // 拒絕截斷、空清單、重複或冒充自訂模型的資料，不讓壞回應覆寫離線備份。
  const seen = new Set();
  if (!Array.isArray(fresh?.models) || !fresh.models.length) throw new Error("invalid_catalog");
  for (const model of fresh.models) {
    if (typeof model?.slug !== "string" || !model.slug || model.slug.startsWith("custom/") ||
        seen.has(model.slug) || typeof model.display_name !== "string" ||
        !["list", "hide"].includes(model.visibility) || !Array.isArray(model.supported_reasoning_levels)) {
      throw new Error("invalid_catalog");
    }
    seen.add(model.slug);
  }
  // 只有使用者明確要求強制顯示的舊項目可補回；其他官方項目以帳號最新清單為準。
  const forced = new Set(forceListed);
  const retained = (current.models || []).filter(m => forced.has(m.slug) &&
    !m.slug.startsWith("custom/") && !seen.has(m.slug));
  return syncCustomInstructions(mergeCatalog({ ...fresh, models: [...fresh.models, ...retained] }, current, forceListed),
    [...routeMap.values()]);
}

// 自訂模型的系統提示詞複製自官方模板（同名模型，否則 gpt-5.6-sol）。官方會改寫提示詞，
// 所以每次取得新清單時重新同步；只把開場身分句改成上游模型。Codex 0.17x 起實際送出的是
// model_messages.instructions_template，base_instructions 只是舊版欄位，兩者都要改。
const MODEL_IDENTITY = /^You are Codex, (?:a coding agent|an agent based on [^\r\n]+?)\.(?= You and the user|$)/;
export function identityInstructions(text, model) {
  if (typeof text !== "string" || !model) return text;
  return text.replace(MODEL_IDENTITY, () => `You are Codex, an agent based on ${model}.`);
}

export function syncCustomInstructions(catalog, routes) {
  const official = (catalog?.models || []).filter((model) => !String(model?.slug || "").startsWith("custom/"));
  if (!official.length) return catalog;
  const bySlug = new Map(official.map((model) => [model.slug, model]));
  const fallback = bySlug.get("gpt-5.6-sol") || official.find((model) => model.visibility === "list") || official[0];
  const routeBySlug = new Map((routes || []).map((route) => [route.pickerSlug, route]));
  let changed = false;
  let searchChanged = false;
  const models = catalog.models.map((model) => {
    const route = routeBySlug.get(model.slug);
    if (!route) return model;
    const upstream = String(route.upstreamModel || "");
    const name = upstream.split("/").at(-1);
    const template = bySlug.get(upstream) || bySlug.get(name) || fallback;
    if (!template) return model;
    const next = { ...model };
    if (template.base_instructions !== undefined) next.base_instructions = identityInstructions(template.base_instructions, name);
    if (template.model_messages && typeof template.model_messages === "object") {
      next.model_messages = structuredClone(template.model_messages);
      next.model_messages.instructions_template = identityInstructions(next.model_messages.instructions_template, name);
    }
    const instructionsChanged = JSON.stringify(next.base_instructions) !== JSON.stringify(model.base_instructions)
      || JSON.stringify(next.model_messages) !== JSON.stringify(model.model_messages);
    // 官方日後若關閉某個模型的延後載入，這裡也跟著關。
    const search = customToolSearch(route, model, template);
    // 沒有這個欄位等同關閉。
    const toolSearchChanged = (model.supports_search_tool === true) !== search;
    if (!instructionsChanged && !toolSearchChanged) return model;
    if (toolSearchChanged) next.supports_search_tool = search;
    changed ||= instructionsChanged;
    searchChanged ||= toolSearchChanged;
    return next;
  });
  if (changed) stats.customInstructionSyncs += 1;
  if (searchChanged) stats.customToolSearchSyncs += 1;
  return changed || searchChanged ? { ...catalog, models } : catalog;
}

// 與 installer.mjs 的 customToolSearch 相同。Code Mode 依官方模板的 supports_search_tool，
// 一般函式工具模式靠 chat-bridge.mjs 轉譯 Codex 本機執行的 tool_search，
// 支援函式工具的 Chat Completions API 路由預設開啟。組合模型維持關閉。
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

// 只合併同帳號、同 client_version 同時進行的查詢；完成後立刻移除，不會讓下一次
// Codex 啟動命中路由器的舊快取。憑證只存在本次 fetch，不寫檔也不寫日誌。
const catalogRequests = new Map();
export async function refreshOfficialCatalog(requestHeaders, searchParams, fetchImpl = fetch) {
  const current = () => JSON.parse(readFileSync(settings.catalogPath, "utf8"));
  if (!catalogRefreshEnabled) return current();
  // API Key 模式的本機 Key 不能送去 chatgpt.com；清單用路由器現有的目錄即可。
  if (isQuotaModeRequest(requestHeaders)) return current();
  const incoming = new Headers(requestHeaders);
  const authorization = incoming.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return current();
  const version = searchParams.get("client_version");
  if (!version || !/^[0-9A-Za-z.+_-]{1,80}$/.test(version)) return current();
  const headers = new Headers({ authorization, accept: "application/json" });
  for (const name of ["chatgpt-account-id", "openai-organization", "openai-project", "user-agent", "originator"]) {
    if (incoming.has(name)) headers.set(name, incoming.get(name));
  }
  const key = createHash("sha256").update(JSON.stringify([...headers])).update(version).digest("hex");
  if (catalogRequests.has(key)) return catalogRequests.get(key);
  // 本機異常客戶端也不能製造無上限的背景查詢。
  if (catalogRequests.size >= 8) return current();
  const pending = (async () => {
    let status = null;
    try {
      const url = new URL(`${officialBase}/models`);
      url.searchParams.set("client_version", version);
      const upstream = await fetchImpl(url, { headers, redirect: "manual", signal: AbortSignal.timeout(10000) });
      status = upstream.status;
      if (!upstream.ok) { await upstream.body?.cancel(); throw new Error("upstream_status"); }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of upstream.body) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw new Error("catalog_too_large");
        chunks.push(chunk);
      }
      // 網路等待期間安裝器可能添加了模型；合併前重讀，不覆蓋它剛完成的變更。
      const before = current();
      const merged = mergeOfficialCatalog(JSON.parse(Buffer.concat(chunks).toString("utf8")), before,
        Array.isArray(settings.forceListedModels) ? settings.forceListedModels : []);
      if (JSON.stringify(merged) !== JSON.stringify(before)) {
        const temporary = settings.catalogPath + ".tmp";
        writeFileSync(temporary, JSON.stringify(merged), { mode: 0o600 });
        renameSync(temporary, settings.catalogPath);
      }
      stats.catalogRefreshes += 1;
      stats.catalogModels = merged.models.length;
      const recovered = stats.lastCatalogSync?.source !== "official";
      stats.lastCatalogSync = { source: "official", status, at: new Date().toISOString() };
      // 啟動後首次成功也留下標記，讓重啟前的失敗紀錄能顯示已恢復。
      if (recovered) process.stderr.write(`model-router-catalog-refresh-recovered:${JSON.stringify(stats.lastCatalogSync)}\n`);
      return merged;
    } catch {
      stats.catalogRefreshFailures += 1;
      stats.lastCatalogSync = { source: "cache", status, at: new Date().toISOString() };
      process.stderr.write(`model-router-catalog-refresh-failed:${JSON.stringify({ ...stats.lastCatalogSync,
        message: `status=${status ?? "unavailable"};using-cache` })}\n`);
      return current();
    }
  })();
  catalogRequests.set(key, pending);
  try { return await pending; }
  finally { catalogRequests.delete(key); }
}

// --- 生圖結果的轉譯 ---------------------------------------------------------
//
// 部分閘道會自己啟用 image_generation，回應裡因此帶著 image_generation_call
// 與整張圖的 base64。Codex 收得到、也會原樣存進歷史再送回來，但它只在自己
// 主動要求生圖時才有顯示路徑，於是圖就這樣沉在歷史裡，使用者永遠看不到。
//
// 這裡把它翻成 Codex 本來就會顯示的東西：把圖落地成檔案，再合成一個
// view_image 工具呼叫（view_image 是 Codex 的內建用戶端工具）。
//
// 連鎖問題：Codex 執行完會把 function_call_output 送回來，但上游從沒宣告過
// 這個工具，原樣轉發會讓下一輪被拒。因此本機合成的呼叫用可辨識的 call_id
// 前綴，送往上游前連同它的輸出一起剝掉——與既有的 stripBridgeArtifacts 同一套路。
const viewImageBridgeEnabled = settings.viewImageBridge !== false;
const imageOutputDir =
  typeof settings.imageOutputDir === "string" && settings.imageOutputDir
    ? settings.imageOutputDir
    : join(homedir(), "Downloads");
const ROUTER_IMAGE_CALL_PREFIX = "call_rtrimg_";

// 只認副檔名，不做完整解析：認不出來就當 png，反正 Codex 是靠內容判讀。
function imageExtension(buffer) {
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504e47) return "png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return "jpg";
  if (buffer.length >= 12 && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (buffer.length >= 6 && buffer.subarray(0, 3).toString("latin1") === "GIF") return "gif";
  return "png";
}

export function saveGeneratedImage(item, directory = imageOutputDir) {
  if (typeof item?.result !== "string" || item.result.length < 32) return null;
  let buffer;
  try {
    buffer = Buffer.from(item.result, "base64");
  } catch {
    return null;
  }
  if (buffer.length < 16) return null;
  try {
    mkdirSync(directory, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const target = join(
      directory,
      `codex-image-${stamp}-${randomBytes(3).toString("hex")}.${imageExtension(buffer)}`,
    );
    writeFileSync(target, buffer);
    return target;
  } catch {
    return null;
  }
}

// 本機合成的 view_image 呼叫，供上游剝除時辨識。
export function isRouterImageCallId(value) {
  return typeof value === "string" && value.startsWith(ROUTER_IMAGE_CALL_PREFIX);
}

// 上游沒有這個工具，因此本機合成的呼叫與它的輸出都不能送出去。
export function stripRouterImageCalls(input) {
  if (!Array.isArray(input)) return { input, removed: 0 };
  const kept = input.filter(
    (item) => !(item && typeof item === "object" && isRouterImageCallId(item.call_id)),
  );
  const removed = input.length - kept.length;
  // 與其他剝除函式一致：沒有要動的東西就回傳原陣列，不做無謂配置。
  return { input: removed > 0 ? kept : input, removed };
}

// 官方後端支援 Responses 的 WebSocket 模式：同一條上游連線可以用
// previous_response_id 接續，每輪只送新項目，不必重送完整歷史。
// 設 settings.upstreamWebSocket = false 可退回全 HTTP 行為。
const upstreamWebSocketEnabled = settings.upstreamWebSocket !== false;
// Per connection; only the next eligible turn probes. No timers or mid-stream replay.
const upstreamWebSocketRetryMs = Number.isSafeInteger(settings.upstreamWebSocketRetryMs) && settings.upstreamWebSocketRetryMs > 0
  ? settings.upstreamWebSocketRetryMs : 60_000;

// 上游 WebSocket 不通時的全域冷卻。
//
// 只冷卻單一條 Codex 連線時，上游持續回 404 的期間，
// 每開一條新連線都會再賠一次 TLS 連線加握手才回退——成本落在每個新對話的
// 第一輪。這裡改記在模組層：連續失敗達門檻就整個路由器暫停嘗試一段時間，
// 期間直接走 HTTP，時間到再放行一次探測。
// 握手成功會立刻清除，所以上游恢復後最多只慢一個冷卻週期。
const upstreamWebSocketFailureThreshold =
  Number(settings.upstreamWebSocketFailureThreshold) > 0
    ? Number(settings.upstreamWebSocketFailureThreshold)
    : 2;
const upstreamWebSocketCooldownMs =
  Number(settings.upstreamWebSocketCooldownMs) > 0
    ? Number(settings.upstreamWebSocketCooldownMs)
    : 5 * 60 * 1000;
let upstreamWebSocketFailureStreak = 0;
let upstreamWebSocketCooldownUntil = 0;

export function upstreamWebSocketInCooldown() {
  if (upstreamWebSocketCooldownUntil === 0) return false;
  if (Date.now() < upstreamWebSocketCooldownUntil) return true;
  // 冷卻到期：放行一次探測。成功就清零，失敗會再進一次冷卻。
  upstreamWebSocketCooldownUntil = 0;
  upstreamWebSocketFailureStreak = 0;
  return false;
}

export function noteUpstreamWebSocketConnectFailure() {
  upstreamWebSocketFailureStreak += 1;
  if (upstreamWebSocketFailureStreak < upstreamWebSocketFailureThreshold) return;
  upstreamWebSocketCooldownUntil = Date.now() + upstreamWebSocketCooldownMs;
  stats.upstreamWebSocketCooldowns += 1;
  process.stderr.write(
    "model-router-upstream-ws-cooldown:" +
      `連續 ${upstreamWebSocketFailureStreak} 次握手失敗，暫停 ` +
      `${Math.round(upstreamWebSocketCooldownMs / 1000)} 秒內的上游 WebSocket 嘗試\n`,
  );
}

export function noteUpstreamWebSocketConnected() {
  upstreamWebSocketFailureStreak = 0;
  upstreamWebSocketCooldownUntil = 0;
}

// Codex 的 WebSocket response.create 訊息含有若干「協定層」欄位，它們在
// WebSocket 上合法，但不是 HTTP Responses API 的參數。本路由對上游一律使用
// HTTP，若原樣轉送，上游會回 "Unsupported parameter: ..." 並導致預熱與工具
// 接續回合失敗（官方後端與第三方閘道皆然）。
const websocketOnlyFields = [
  "generate",
  "ws_request_header_traceparent",
  "ws_request_header_trace",
];

// --- 有狀態接續的本機重建 ---------------------------------------------------
// Codex 在工具接續回合只送工具結果並倚賴伺服器保存狀態（previous_response_id），
// 但部分閘道不支援。由於 Codex 自己仍持有完整歷史（下一個完整請求會補齊），
// 這裡以「上次完整輸入 + 該輪產生的輸出 + 本次新項目」在本機重建等價請求。
const threadHistories = new Map();
const maxRememberedHistories = 32;
const maxResponsesPerHistory = 4;
const defaultMaxHistoryBytes = Math.max(defaultMaxHttpBodyBytes, maxHttpBodyBytes);
const maxHistoryBytes = Number.isSafeInteger(settings.maxHistoryBytes) && settings.maxHistoryBytes > 0
  ? settings.maxHistoryBytes : defaultMaxHistoryBytes;
const historyTtlMs = Number.isSafeInteger(settings.historyTtlMs) && settings.historyTtlMs > 0
  ? settings.historyTtlMs : 30 * 60 * 1000;
// 診斷只留雜湊與原因，不保存第二份對話；服務重啟後未知原因不能冒充已確認的重啟。
const historyRemovals = new Map();
const pendingHistoryRecoveries = new Map();
const historyDiagnosticTtlMs = 24 * 60 * 60 * 1000;
const historyDigest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function pruneHistoryDiagnostics(map, limit, now = Date.now()) {
  for (const [key, entry] of map) if (entry.expiresAt <= now) map.delete(key);
  while (map.size > limit) map.delete(map.keys().next().value);
}

function noteHistoryRemoval(key, id, reason, now = Date.now()) {
  const digest = historyDigest([key, id]);
  historyRemovals.delete(digest);
  historyRemovals.set(digest, { reason, expiresAt: now + historyDiagnosticTtlMs });
  pruneHistoryDiagnostics(historyRemovals, 1024, now);
}

function removeHistorySnapshot(key, responses, id, reason, now = Date.now()) {
  noteHistoryRemoval(key, id, reason, now);
  responses.delete(id);
}

function historyMissReason(key, previousId) {
  if (!key) return "missing_session_key";
  pruneHistoryDiagnostics(historyRemovals, 1024);
  const removal = historyRemovals.get(historyDigest([key, previousId]));
  if (removal) return removal.reason;
  const snapshot = findHistorySnapshot(key, previousId);
  if (snapshot) return "empty_snapshot";
  for (const [otherKey, responses] of threadHistories) {
    if (otherKey !== key && responses.has(previousId)) return "scope_changed";
  }
  return "unknown";
}

function historyRecoveryScope(body, headers) {
  // client_metadata.session_id 可能被背景工作共用，不能單靠它宣告某個任務已恢復。
  const task = headers?.["thread-id"] || headers?.["session-id"];
  const account = headers?.["chatgpt-account-id"] || headers?.authorization;
  if (typeof task !== "string" || !task || typeof account !== "string" || !account) return null;
  return historyDigest([account, task, body?.model, body?.[BACKGROUND_KIND] ?? backgroundTaskKind(body)]);
}

function historyInputItems(input) {
  return typeof input === "string" ? [{ role: "user", content: input }] : Array.isArray(input) ? input : [];
}

function historyUnavailableError(key, body, headers) {
  const error = new RouterRequestError(409, "router_history_unavailable",
    "找不到 previous_response_id 對應的完整歷史，請重連並重送完整對話。", "history");
  error.historyReason = historyMissReason(key, body.previous_response_id);
  error.historyDiagnosticId = randomBytes(8).toString("hex");
  const scope = historyRecoveryScope(body, headers);
  const tail = historyInputItems(body.input).slice(-8);
  if (scope && tail.length && body.generate !== false) {
    pendingHistoryRecoveries.set(error.historyDiagnosticId, {
      scope, tailLength: tail.length, tailDigest: historyDigest(tail), expiresAt: Date.now() + historyDiagnosticTtlMs,
    });
    pruneHistoryDiagnostics(pendingHistoryRecoveries, 256);
  }
  return error;
}

function historyRecoveryCandidates(body, headers) {
  if (!pendingHistoryRecoveries.size || body?.previous_response_id || body?.generate === false) return [];
  pruneHistoryDiagnostics(pendingHistoryRecoveries, 256);
  const scope = historyRecoveryScope(body, headers);
  if (!scope) return [];
  const items = historyInputItems(body.input);
  if (!items.some(item => item?.role === "user")) return [];
  const digests = new Map();
  return [...pendingHistoryRecoveries].flatMap(([id, entry]) => {
    if (entry.scope !== scope || items.length < entry.tailLength) return [];
    if (!digests.has(entry.tailLength)) digests.set(entry.tailLength, historyDigest(items.slice(-entry.tailLength)));
    return digests.get(entry.tailLength) === entry.tailDigest ? [id] : [];
  });
}

function recordHistoryRecovery(history) {
  const requestIds = (history.recoveryIds || []).filter(id => pendingHistoryRecoveries.has(id));
  if (!requestIds.length) return;
  for (const id of requestIds) pendingHistoryRecoveries.delete(id);
  process.stderr.write(`model-router-history-recovered:${JSON.stringify({ at: new Date().toISOString(), requestIds })}\n`);
}

export function historyCacheInfo(now = Date.now()) {
  let bytes = 0;
  let count = 0;
  for (const [key, responses] of threadHistories) {
    for (const [id, history] of responses) {
      if (history.expiresAt <= now) removeHistorySnapshot(key, responses, id, "expired", now);
      else { bytes += history.bytes; count += 1; }
    }
    if (!responses.size) threadHistories.delete(key);
  }
  return { bytes, count, maxBytes: maxHistoryBytes, ttlMs: historyTtlMs };
}

// 轉譯層為了讓 Anthropic 的 thinking 簽章能往返，把 {thinking, signature}
// 編碼進 reasoning 的 encrypted_content。官方後端驗不過這種內容
// （The encrypted content for item ... could not be verified），
// 因此送往非 Anthropic 路由時必須先剝除，否則碰過 Claude 的對話就切不回官方。
// Chat Completions 轉譯層的推理只帶一個標記，同樣只有它自己用得上。
function isBridgeReasoning(item) {
  if (item?.type !== "reasoning") return false;
  const enc = item.encrypted_content;
  if (typeof enc !== "string" || !enc) return false;
  try {
    const parsed = JSON.parse(Buffer.from(enc, "base64").toString("utf8"));
    return Boolean(parsed && (
      (typeof parsed.thinking === "string" && parsed.signature) ||
      typeof parsed.redacted_thinking === "string" ||
      (parsed.router_reasoning_ref === 1 && /^[a-f0-9]{64}$/.test(parsed.sha256)) ||
      parsed.router_chat_reasoning === 1 ||
      parsed.router_combo_note === 1
    ));
  } catch {
    return false;
  }
}

export function stripBridgeReasoning(input, { keepChatReasoning = false } = {}) {
  if (!Array.isArray(input)) return { input, removed: 0 };
  const kept = input.filter((item) => !isBridgeReasoning(item) || (keepChatReasoning && isChatReasoning(item)));
  return { input: kept, removed: input.length - kept.length };
}

// 轉譯層必須替它合成的 message / function_call / tool_search_call 補上 item id（串流協定要求），
// 但那是本機隨機鑄的混合大小寫字串。官方後端只認自己發過的 id 格式，會整輪回
// Invalid 'input[n].id'：碰過 Claude 的對話一切回官方模型就卡死。
// 上游發的 id 一律是小寫十六進位，因此「後綴帶大寫」足以辨識出自鑄的 id。
// 這裡只拿掉 id 欄位而不動整個項目：Responses API 的輸入項本來就可以沒有 id，
// 工具配對靠的是 call_id，內容因此完整保留。
export function isBridgeMintedId(value) {
  if (typeof value !== "string") return false;
  const match = /^(?:msg|fc|ctc|tsc|rs|resp|cmp)_([A-Za-z0-9]{20,})$/.exec(value);
  return match !== null && /[A-Z]/.test(match[1]);
}

export function stripBridgeItemIds(input) {
  if (!Array.isArray(input)) return { input, removed: 0 };
  let removed = 0;
  const mapped = input.map((item) => {
    if (!item || typeof item !== "object" || !isBridgeMintedId(item.id)) {
      return item;
    }
    removed += 1;
    const { id, ...rest } = item;
    return rest;
  });
  return { input: removed > 0 ? mapped : input, removed };
}

// 轉譯層自己合成的 compaction 項目，其 encrypted_content 只有本機解得開。
// 官方後端與其他供應商都認不得，必須在離開 Anthropic 路由前還原成一般訊息，
// 否則壓縮過的對話一切回官方模型就整輪被拒。
export function rewriteBridgeCompaction(input) {
  if (!Array.isArray(input)) return { input, removed: 0 };
  let removed = 0;
  const mapped = input.map((item) => {
    if (item?.type !== "compaction" && item?.type !== "context_compaction") return item;
    const summary = decodeCompaction(item.encrypted_content);
    if (summary === null) return item;
    removed += 1;
    return {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: `${COMPACTION_REPLAY_PREFIX}${summary}` }],
    };
  });
  return { input: removed > 0 ? mapped : input, removed };
}

export function historyKeyFor(body, headers, connectionNamespace = null) {
  const sessionId = body?.client_metadata?.session_id;
  let logicalKey = typeof sessionId === "string" && sessionId ? sessionId : null;
  for (const name of ["thread-id", "session-id"]) {
    const value = headers?.[name];
    if (!logicalKey && typeof value === "string" && value) logicalKey = value;
  }
  // client_metadata.session_id 不是 WebSocket 連線識別；背景任務可能和目前 task
  // 重複使用它。歷史重建若只靠 session_id，兩條連線會互相覆蓋完整提示詞。
  // WebSocket 路徑因此以連線 namespace 隔離；HTTP 才沿用既有 logical key。
  if (connectionNamespace) {
    return logicalKey ? `${connectionNamespace}\0${logicalKey}` : connectionNamespace;
  }
  return logicalKey;
}

function antigravitySessionKey(headers, route, historyKey, backgroundKind, comboRole) {
  const task = [headers["thread-id"], headers["session-id"]].find(value => typeof value === "string" && value);
  const account = authDigest(headers) ?? (isQuotaModeRequest(headers) ? quotaModeDigest() : null);
  // ACP has its own history. Reuse it across connections only for the same authenticated
  // client, task and route. The Responses previous_response_id cache stays connection-scoped.
  const scope = task && account ? ["task", task] : ["connection", historyKey];
  if (!scope[1]) return null;
  return historyDigest([account, scope, route.pickerSlug, backgroundKind, comboRole?.combo, comboRole?.role]);
}

// 每次嘗試持有自己的暫存副本。只有成功終止才保存，失敗、取消或換傳輸重送
// 都不會改到 previous_response_id 指向的歷史，也不會把同一份工具結果再加一次。
function prepareHistory(key, input, previousId = null) {
  if (!key) return null;
  const items = typeof input === "string" ? [{ role: "user", content: input }] : input;
  return { key, input: Array.isArray(items) ? items.slice() : [], output: [], previousId };
}

function rememberHistoryEvent(history, event) {
  if (history?.usage) recordUsageEvent(history.usage, event);
  if (!history || history.completed) return;
  if (history.disabled) {
    if (history.disabledReason && event?.response?.id &&
        (event.type === "response.completed" || event.type === "response.incomplete")) {
      noteHistoryRemoval(history.key, event.response.id, history.disabledReason);
      history.completed = true;
    }
    return;
  }
  const replayable = (item) => item && typeof item === "object" &&
    (item.type !== "reasoning" || item.encrypted_content);
  if (event?.type === "response.output_item.done" && replayable(event.item)) {
    history.outputBytes = (history.outputBytes || 0) + Buffer.byteLength(JSON.stringify(event.item));
    if (history.outputBytes > maxHistoryBytes) {
      history.disabled = true;
      history.disabledReason = "snapshot_too_large";
      history.input = [];
      history.output = [];
      return;
    }
    history.output.push(event.item);
  }
  if (event?.type !== "response.completed" && event?.type !== "response.incomplete") return;
  const responseId = event.response?.id;
  if (typeof responseId !== "string" || !responseId) return;
  if (Array.isArray(event.response.output) && event.response.output.length) {
    history.output = event.response.output.filter(replayable);
  }
  history.completed = true;
  historyCacheInfo();
  const serialized = JSON.stringify({
    input: history.input, output: history.output, ...(history.prewarm ? { prewarm: true } : {}),
  });
  // 用位元組計帳的不可變快照，避免共享物件被後續轉譯修改；超限不保存半份歷史。
  const bytes = Buffer.byteLength(serialized);
  if (bytes > maxHistoryBytes) {
    noteHistoryRemoval(history.key, responseId, "snapshot_too_large");
    return;
  }
  const snapshot = { serialized, bytes, expiresAt: Date.now() + historyTtlMs };
  // 和成功回應共用相同的作用域、期限與淘汰規則。只記待回傳的工具 ID，不另存內容。
  if (history.background && event.type === "response.completed" && !event.response.error &&
      (!event.response.status || event.response.status === "completed")) {
    const calls = history.output.filter(item => NATIVE_CALL_TYPES.has(item.type) ||
      item.type === "computer_call" || item.type === "shell_call" || item.type === "apply_patch_call");
    const ids = calls.flatMap(item => [itemCallId(item), item.id]).filter(id => typeof id === "string" && id);
    if (ids.length) snapshot.background = { ...history.background, ids: new Set(ids) };
  }
  const responses = history.previousId
    ? threadHistories.get(history.key) || new Map()
    : new Map();
  if (!history.previousId) {
    for (const id of threadHistories.get(history.key)?.keys() || []) {
      if (id !== responseId) noteHistoryRemoval(history.key, id, "replaced");
    }
  }
  historyRemovals.delete(historyDigest([history.key, responseId]));
  responses.delete(responseId);
  responses.set(responseId, snapshot);
  while (responses.size > maxResponsesPerHistory) removeHistorySnapshot(history.key, responses, responses.keys().next().value, "response_limit");
  threadHistories.delete(history.key);
  threadHistories.set(history.key, responses);
  while (threadHistories.size > maxRememberedHistories) {
    const [key, oldResponses] = threadHistories.entries().next().value;
    for (const id of oldResponses.keys()) noteHistoryRemoval(key, id, "thread_limit");
    threadHistories.delete(key);
  }
  let total = historyCacheInfo().bytes;
  while (total > maxHistoryBytes) {
    const [key, oldest] = threadHistories.entries().next().value;
    const [id, snapshot] = oldest.entries().next().value;
    total -= snapshot.bytes;
    removeHistorySnapshot(key, oldest, id, "capacity");
    if (!oldest.size) threadHistories.delete(key);
  }
  if (event.type === "response.completed" && !event.response?.error &&
      (!event.response?.status || event.response.status === "completed") &&
      threadHistories.get(history.key)?.has(responseId)) recordHistoryRecovery(history);
}

function rebuildStatefulInput(key, incomingInput, previousId) {
  historyCacheInfo();
  const snapshot = findHistorySnapshot(key, previousId);
  const history = snapshot ? JSON.parse(snapshot.serialized) : null;
  // 本機預熱的快照可以沒有輸入（只有指令與工具）；其他空快照一律視為遺失。
  if (!history || (history.input.length === 0 && !history.prewarm)) return null;
  const incoming = typeof incomingInput === "string" ? [{ role: "user", content: incomingInput }]
    : Array.isArray(incomingInput) ? incomingInput : [];
  return [...history.input, ...history.output, ...incoming];
}

// 本機預熱的 id 是隨機且只回給發出預熱的那條連線；Codex 的預熱與下一輪若帶了不同的
// 工作階段識別（client_metadata 與標頭），照 key 找不到時仍可憑這個唯一 id 找回。
const PREWARM_ID_PREFIX = "resp_prewarm_";

function findHistorySnapshot(key, previousId) {
  const direct = key ? threadHistories.get(key)?.get(previousId) : null;
  if (direct || typeof previousId !== "string" || !previousId.startsWith(PREWARM_ID_PREFIX)) return direct ?? null;
  for (const responses of threadHistories.values()) {
    const snapshot = responses.get(previousId);
    if (snapshot) return snapshot;
  }
  return null;
}

// 從 Claude 轉譯路由切出去時，必須清掉轉譯層合成的內容，否則官方與其他供應商
// 會整輪拒收。官方路由不論走 HTTP 或 WebSocket 都要做這一步。
function stripBridgeArtifacts(body, { keepChatReasoning = false } = {}) {
  let result = body;
  const stripped = stripBridgeReasoning(result.input, { keepChatReasoning });
  if (stripped.removed > 0) {
    result = { ...result, input: stripped.input };
    stats.bridgeReasoningStripped += stripped.removed;
  }
  const reidentified = stripBridgeItemIds(result.input);
  if (reidentified.removed > 0) {
    result = { ...result, input: reidentified.input };
    stats.bridgeIdsStripped += reidentified.removed;
  }
  const recompacted = rewriteBridgeCompaction(result.input);
  if (recompacted.removed > 0) {
    result = { ...result, input: recompacted.input };
    stats.bridgeCompactionRewritten += recompacted.removed;
  }
  return result;
}

// 這些項目是 Codex 宿主注入的上下文，使用 function_call_output 當作信封。
function isDelegationBootstrap(item, text) {
  if (!["create_thread", "send_message_to_thread"].includes(item.name) ||
      !["codex_app", "codex_tui"].includes(item.namespace)) return false;
  // 僅辨識已知信封格式，input 是原始提示文字，不改寫或執行其中的標記。
  // 錨定整段並拒絕重複信封/欄位，不能靠包含某個字串就當成委派。
  const envelope = /^\s*<codex_delegation>\s*<source_thread_id>([^<>]+)<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/.exec(text);
  return Boolean(envelope && envelope[1].trim() && envelope[2].trim() &&
    !/<\/?(?:codex_delegation|source_thread_id|input)(?:\s|>)/.test(envelope[2]));
}

function isAutomationBootstrap(item, text) {
  // 桌面版執行排程時以 agent.automation_run 注入任務，沒有對應的工具呼叫。
  if (item.namespace === "agent" && item.name === "automation_run") {
    return /^Automation:[^\S\r\n]*\S[^\r\n]*\r?\nAutomation ID:[^\S\r\n]*\S/.test(text);
  }
  if (item.namespace !== "codex_app" || item.name !== "automation_update") return false;
  return /^Automation:[^\S\r\n]*\S/.test(text) ||
    /^<heartbeat>\s*<automation_id>[^<>\s]+<\/automation_id>\s*<instructions>[\s\S]+<\/instructions>\s*<\/heartbeat>$/.test(text);
}

// Pages 與 MCP App 都會在接續回合注入無 call_id 的快照，只接受已知名稱。
const HOST_CONTEXT_SNAPSHOT_NAME = /^(?:codex_apps_(?:open_page|selected_page_part_[1-9]\d{0,3}_of_[1-9]\d{0,3})|mcp_app_(?:context|sessions|state))$/;

function codexStandaloneOutputText(item, allowBootstrap) {
  if (item.type !== "function_call_output" || (item.call_id != null && typeof item.call_id !== "string")) return null;
  let text = item.output;
  if (Array.isArray(text) && text.every((part) => part?.type === "input_text" && typeof part.text === "string")) {
    text = text.map((part) => part.text).join("\n");
  }
  if (typeof text !== "string") return null;
  const stripped = text.trim();
  if (!stripped) return null;
  if (item.namespace === "agent" && typeof item.name === "string" &&
      (HOST_CONTEXT_SNAPSHOT_NAME.test(item.name) || (item.name === "browser_tabs" &&
        /^<in-app-browser-context source="ambient-ui-state">[\s\S]*<\/in-app-browser-context>$/.test(stripped)))) {
    return `[${item.name}]\n${text}`;
  }
  if (allowBootstrap && isDelegationBootstrap(item, text)) return text;
  if (allowBootstrap && isAutomationBootstrap(item, stripped)) return `[${item.name}]\n${text}`;
  return null;
}

// Names that come from plug-ins can contain arbitrary text. Preserve protocol
// names we recognize and fingerprint the rest so retries can still be compared.
function diagnosticToolLabel(value) {
  if (typeof value !== "string" || !value.length) return null;
  if (HOST_CONTEXT_SNAPSHOT_NAME.test(value) ||
      ["agent", "functions", "codex_app", "codex_tui", "browser_tabs", "create_thread",
        "send_message_to_thread", "automation_update", "automation_run", "exec_command", "apply_patch", "write_stdin"].includes(value)) return value;
  return "hash:" + createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function diagnosticIdState(value) {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (typeof value !== "string") return "invalid_type";
  return value.trim() ? "present" : "blank";
}

export function normalizeHttpToolOutputs(body, historyRebuilt = false) {
  if (!Array.isArray(body?.input)) return body;
  const pending = new Map();
  let changed = false;
  const input = body.input.map((item, index) => {
    if (!item || typeof item !== "object") return item;
    const hasCallId = typeof item.call_id === "string" && item.call_id.trim().length > 0;
    if (STRICT_CALL_TYPES.has(item.type) && hasCallId) {
      pending.set(item.call_id, item);
      return item;
    }
    if (!STRICT_OUTPUT_TYPES.has(item.type)) return item;
    if (hasCallId) {
      pending.delete(item.call_id);
      return item;
    }
    changed = true;
    let matchCount = 0;
    if (pending.size) {
      const callType = item.type === "function_call_output" ? "function_call" : "custom_tool_call";
      const matches = [...pending.values()].filter((call) => call.type === callType &&
        typeof item.id === "string" && item.id.length > 0 &&
        (call.id === item.id || call.call_id === item.id));
      matchCount = matches.length;
      if (matchCount === 1) {
        pending.delete(matches[0].call_id);
        const { id: _id, ...output } = item;
        return { ...output, call_id: matches[0].call_id };
      }
    }
    // 先依項目 ID 配對，再將可辨識的宿主上下文轉成一般訊息。
    const allowBootstrap = pending.size === 0 && !body.previous_response_id;
    const text = matchCount === 0 ? codexStandaloneOutputText(item, allowBootstrap) : null;
    if (text !== null) {
      return { type: "message", role: "user", content: [{ type: "input_text", text }] };
    }
    const error = new RouterRequestError(422, "tool_output_call_id_missing",
      "對話歷史中的工具結果缺少可確認的 call_id。請重新開啟原對話並重送。若仍失敗，可在新任務貼上工作摘要接續。",
      "request");
    error.toolOutput = {
      index, type: item.type, namespace: diagnosticToolLabel(item.namespace), name: diagnosticToolLabel(item.name),
      idState: diagnosticIdState(item.id), callIdState: diagnosticIdState(item.call_id),
      pendingCount: pending.size, matchCount, historyRebuilt,
    };
    throw error;
  });
  return changed ? { ...body, input } : body;
}

// 舊轉譯層與部分相容供應商會替 custom_tool_call 填 fc_ id。壓縮會嚴格
// 驗證項目類型；移除不相符的選填 id，保留 call_id 與工具結果的配對。
export function normalizeToolCallIds(body) {
  if (!Array.isArray(body?.input)) return body;
  let changed = false;
  const input = body.input.map((item) => {
    const prefix = item?.type === "custom_tool_call" ? "ctc_"
      : item?.type === "function_call" ? "fc_" : null;
    if (!prefix || typeof item.id !== "string" || item.id.startsWith(prefix)) return item;
    const next = { ...item };
    delete next.id;
    changed = true;
    return next;
  });
  return changed ? { ...body, input } : body;
}

// 本機合成的 view_image 呼叫與它的輸出不能送去上游——那個工具是路由器自己
// 生出來的，上游不認得。所有離開本機的請求都要先過這一關。
function stripRouterImageArtifacts(body) {
  const stripped = stripRouterImageCalls(body?.input);
  if (stripped.removed === 0) return body;
  stats.viewImageCallsStripped += stripped.removed;
  return { ...body, input: stripped.input };
}
const heartbeatIntervalMs =
  Number(settings.heartbeatIntervalMs) > 0 ? Number(settings.heartbeatIntervalMs) : 15000;
// 在 Codex 預設的五分鐘串流逾時之前回報，避免用戶端反覆重送同一輪。
const claudeStreamIdleTimeoutMs = Number.isSafeInteger(settings.claudeStreamIdleTimeoutMs) &&
  settings.claudeStreamIdleTimeoutMs > 0 && settings.claudeStreamIdleTimeoutMs <= 2_147_483_647
  ? settings.claudeStreamIdleTimeoutMs : 240_000;

const requestHopByHopHeaders = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "host",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const responseHeadersToStrip = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);
const customForwardHeaders = new Set([
  "accept",
  "content-type",
  "user-agent",
  "x-client-request-id",
]);

const stats = {
  startedAt: new Date().toISOString(),
  requests: 0,
  websockets: 0,
  websocketResponses: 0,
  websocketEvents: 0,
  upstreamConnectionRetries: 0,
  requestCompressionProbes: 0,
  requestCompressionRequests: 0,
  requestCompressionSavedBytes: 0,
  requestCompressionFallbacks: 0,
  heartbeats: 0,
  authProbeFailures: 0,
  authProbeGraceUsed: 0,
  quotaModeRequests: 0,
  quotaModeOfficialBlocked: 0,
  officialQuotaProtectionBlocked: 0,
  lastOfficialQuotaBlock: null,
  opaqueStateRectifications: 0,
  unreadableAgentTasks: 0,
  responsesStreamRepairs: 0,
  responsesHistoryReordered: 0,
  xaiRequestsSanitized: 0,
  privacyRedactions: 0,
  backgroundRerouted: 0,
  backgroundReroutedByKind: {},
  comboRequests: 0,
  comboDirect: 0,
  comboPlans: 0,
  comboConsults: 0,
  comboReviews: 0,
  comboRevisions: 0,
  comboPlannerFailures: 0,
  comboAsksDropped: 0,
  comboFailures: 0,
  comboNative: 0,
  comboNativeSubagents: 0,
  comboSpawnRewrites: 0,
  agentPlaintextPayloads: 0,
  customInstructionSyncs: 0,
  customToolSearchSyncs: 0,
  switchToolDefinitionsPruned: 0,
  switchToolDefinitionCharsPruned: 0,
  lastSwitchToolPrune: null,
  usageRecords: 0,
  usageLogFailures: 0,
  upstreamErrorCloses: 0,
  statefulFallbacks: 0,
  responseFailedSent: 0,
  truncatedUpstreamStreams: 0,
  upstreamErrorsWithoutTerminal: 0,
  oversizeRejects: 0,
  toolImagesOmitted: 0,
  toolImageBytesSaved: 0,
  imageArchiveFailures: 0,
  lastRequestBytesBeforeBudget: null,
  lastRequestBytesAfterBudget: null,
  websocketOnlyFieldsStripped: 0,
  // Codex 開新任務或打開舊任務時送的 generate:false 預熱，由路由器本機回應的次數；
  // stalePrewarms 是任務仍記著已刪除模型的預熱，只計數不記錯誤。
  localPrewarms: 0,
  stalePrewarms: 0,
  lastStalePrewarmModel: null,
  queuedResponses: 0,
  responseInProgressRejects: 0,
  bridgeReasoningStripped: 0,
  bridgeIdsStripped: 0,
  bridgeCompactionRewritten: 0,
  statefulRebuilds: 0,
  statefulRebuildMisses: 0,
  upstreamWebSocketConnects: 0,
  upstreamWebSocketReprobes: 0,
  upstreamWebSocketTurns: 0,
  upstreamWebSocketIncremental: 0,
  upstreamWebSocketReplays: 0,
  upstreamWebSocketFallbacks: 0,
  upstreamWebSocketCooldowns: 0,
  customWebSocketConnects: 0,
  customWebSocketTurns: 0,
  customWebSocketIncremental: 0,
  customWebSocketReplays: 0,
  customWebSocketFallbacks: 0,
  customWebSocketCooldowns: 0,
  imagesSaved: 0,
  imageRequests: 0,
  arkImageRequests: 0,
  geminiImageRequests: 0,
  catalogRefreshes: 0,
  catalogRefreshFailures: 0,
  catalogModels: 0,
  lastImageStatus: null,
  lastImageProvider: null,
  viewImageCallsInjected: 0,
  viewImageCallsStripped: 0,
  upstreamImageGuarded: 0,
  codexUserAgentFallbacks: 0,
  codexUserAgentProviders: [],
  translatedRequests: 0,
  claudeRefusals: 0,
  claudeRefusalRetries: 0,
  claudeRefusalRecovered: 0,
  claudeEmptyResponses: 0,
  claudeOutputLimitFailures: 0,
  lastClaudeFailure: null,
  claudeCompactionFailures: 0,
  // Claude CLI 拒收路由器加的歷史快取斷點、改以無斷點重送的次數；應為 0。
  claudeCliCacheFallbacks: 0,
  claudeCliFastRequests: 0,
  // 第三方 Fast：轉送了 service_tier=priority 的次數；送往未開啟 Fast 的自訂路由而被拿掉的次數。
  customFastRequests: 0,
  serviceTierStripped: 0,
  lastClaudeCliFastState: null,
  lastClaudeCliFastDisabledReason: null,
  chatTranslatedRequests: 0,
  codexShapeChatFallbacks: 0,
  lastCodexShapeChatFallback: null,
  parallelToolCallsRetries: 0,
  chatToolOutputsMerged: 0,
  chatLateToolOutputs: 0,
  chatPlaceholderToolResults: 0,
  claudeToolDefinitionsDeferred: 0,
  claudeToolDescriptionCharsSaved: 0,
  lastClaudeToolContext: null,
  imagesOmitted: 0,
  officialPassthroughs: 0,
  searchModelRewrites: 0,
  trailingThinkingTrimmed: 0,
  claudeToolOutputsMerged: 0,
  claudeLateToolOutputs: 0,
  claudeToolResultsReordered: 0,
  lastAuthProbeStatus: null,
  credentialReads: 0,
  keyRotations: 0,
  keyModelRoutes: 0,
  keyReadFailures: 0,
  lastKeyRotation: null,
  foreignHostRejects: 0,
  browserRequestsRejected: 0,
  models: 0,
  official: 0,
  custom: 0,
  reasoningRewrites: 0,
  persistentFallbackRetries: 0,
  persistentFallbackCacheHits: 0,
  failures: 0,
  lastOfficialStatus: null,
  lastCustomStatus: null,
  lastWebSocketStatus: null,
  lastRoute: null,
  lastProvider: null,
  lastModel: null,
  lastReasoningEffort: null,
  lastForwardedReasoningEffort: null,
  lastError: null,
};
const validatedAuthDigests = new Map();

// --- API Key 模式 -------------------------------------------------------------
//
// ChatGPT 帳號額度用完時，桌面版會把本機任務的發送按鈕整個鎖住，連第三方模型也不能用。
// 這個模式由安裝器把 Codex 暫時切成 API Key 登入，Key 是本機隨機產生、只有路由器認得的
// 一把；quota-mode.json 只存它的 SHA-256。帶這把 Key 的請求：第三方模型照常轉送，
// 官方模型與官方直通端點一律在本機擋下，Key 本身絕不轉發給 chatgpt.com。
// 檔案每次比對內容，開關模式不必重新啟動路由器。
const quotaModePath = join(routerDirectory, "quota-mode.json");

// quota-mode.json 與 background-model.json 都只有幾十個位元組，直接比內容最可靠：Windows 上
// 同一個時間刻度內寫入、大小又剛好相同的兩個版本，修改時間、大小與檔案識別全都一樣，只比 stat
// 會漏掉變更。讀一次只要幾微秒；內容沒變就沿用上次的解析結果。
function readSettingFile(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

let quotaModeCache = { raw: null, digest: null };

function quotaModeDigest() {
  const raw = readSettingFile(quotaModePath);
  if (raw === null) { quotaModeCache = { raw: null, digest: null }; return null; }
  if (raw !== quotaModeCache.raw) {
    let digest = null;
    try {
      const state = JSON.parse(raw);
      if (state?.enabled === true && /^[0-9a-f]{64}$/.test(state.keySha256 || "")) digest = state.keySha256;
    } catch { /* 損壞或寫到一半：當成未啟用，內容變了再解析。 */ }
    quotaModeCache = { raw, digest };
  }
  return quotaModeCache.digest;
}

export function isQuotaModeRequest(headers) {
  const digest = quotaModeDigest();
  if (!digest) return false;
  const authorization = headers?.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return false;
  const actual = createHash("sha256").update(authorization.slice(7)).digest();
  return timingSafeEqual(actual, Buffer.from(digest, "hex"));
}

const QUOTA_MODE_OFFICIAL_MESSAGE =
  "目前是「API Key 模式」：官方模型需要 ChatGPT 帳號登入，暫時無法使用。請在模型選單改選第三方模型繼續這個任務；" +
  "要使用官方模型，到「自訂模型管理」→ 設定，關閉 API Key 模式（並登入 ChatGPT 帳號）。";

function rejectQuotaModeOfficial() {
  stats.quotaModeOfficialBlocked += 1;
  return new RouterRequestError(403, "quota_mode_official_unavailable", QUOTA_MODE_OFFICIAL_MESSAGE, "routing");
}

// --- 模型使用記錄 ---------------------------------------------------------------
//
// 每一輪結束（完成、未完成或失敗）時記一筆：時間、模型、供應商、背景任務種類、耗時，以及
// 上游回報的 token 用量（輸入、快取命中、快取寫入、輸出、推理）。和「最近的錯誤」分開存放，
// 回頭排查用量或快取命中率時不必翻錯誤記錄。只記數字與識別，不記提示詞或回覆內容。
const usageLogPath = join(routerDirectory, "usage.jsonl");
const usageLogMaxBytes = 5 * 1024 * 1024;
let usageArchiveDay = null;

function usageContext({ requestHeaders, model, route, provider, transport, backgroundKind, startedAt = Date.now(), combo = null }) {
  const thread = requestHeaders?.["thread-id"] || requestHeaders?.["session-id"];
  return {
    startedAt, model: typeof model === "string" ? model.slice(0, 160) : null,
    route, provider, transport, backgroundKind,
    thread: typeof thread === "string" ? thread.slice(0, 64) : null, recorded: false,
    ...(combo ? { combo: combo.combo, comboRole: combo.role } : {}),
  };
}

// 只保留最近成功請求的摘要；日誌只寫比較結果，不寫摘要或訊息。
const cacheBaselines = new Map();
export function traceCache(ctx, protocol, body) {
  if (!ctx?.thread || ctx.backgroundKind || settings.usageLog === false) return;
  const items = body.messages ?? body.input ?? [];
  const list = Array.isArray(items) ? items : [items];
  const system = [body.instructions, body.system];
  const history = [];
  for (const item of list) {
    if (["system", "developer"].includes(item?.role)) system.push(item);
    history.push(historyDigest(item ?? null));
  }
  const key = historyDigest([ctx.thread, ctx.comboRole]);
  const previous = cacheBaselines.get(key);
  const snapshot = {
    route: historyDigest([protocol, ctx.provider, ctx.model, body.model, body.prompt_cache_key]),
    system: historyDigest(system), tools: historyDigest([body.tools, body.tool_choice, body.parallel_tool_calls]),
    size: history.length, prefix: historyDigest(history), at: Date.now(),
  };
  const changes = [];
  if (previous) {
    for (const part of ["route", "system", "tools"]) {
      if (previous[part] !== snapshot[part]) changes.push(part);
    }
    if (body.previous_response_id) changes.push("incremental");
    else if (previous.size > history.length || previous.prefix !== historyDigest(history.slice(0, previous.size))) changes.push("history");
  }
  ctx.cacheTrace = previous ? { changes, gapMs: snapshot.at - previous.at } : { baseline: false };
  ctx.commitCache = () => {
    if (cacheBaselines.get(key)?.at > snapshot.at) return;
    cacheBaselines.delete(key);
    cacheBaselines.set(key, snapshot);
    if (cacheBaselines.size > 256) cacheBaselines.delete(cacheBaselines.keys().next().value);
  };
}

const usageNumber = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.round(Number(value)) : 0);

// 輸出 TPS 沿用 vLLM、NVIDIA genai-perf、llmperf 與 tokps 的單次請求定義：
//   (視窗內的輸出 tokens − 1) ÷ (最後一段串流輸出 − 第一段串流輸出)
// 第一個 token 在首次輸出前就已生成，所以視窗只涵蓋 N − 1 個 token 間隔。
// 沒有串流出來的推理（上游只回報數量）是在首次輸出之前生成的，不算進視窗（tokps 的做法）。
// 只有一段串流、或第一段到最後一段不到 0.5 秒，多半是上游或中轉站把整段一次送出，
// 這時量不到生成速度，記成 null，不拿送達時間硬算。
const usageMinGenerationMs = 500;

// Node's built-in fetch closes an idle upstream connection after 4 s unless the server
// sends a Keep-Alive hint, so the turn after a slow tool call or the user's next message
// pays a new TCP+TLS handshake (about 0.7 s to some relays). Keep idle connections for
// 30 s instead; a Keep-Alive hint from the server still takes precedence. Only the running
// service enables this; modules imported by tests keep the default behaviour.
const UPSTREAM_KEEP_ALIVE_MS = 30_000;
let upstreamDispatcherReady = null;
export function enableUpstreamKeepAlive() {
  upstreamDispatcherReady ??= (async () => {
    const key = Symbol.for("undici.globalDispatcher.1");
    // fetch() loads the bundled undici and installs its default Agent on first use; a data:
    // URL does that without touching the network.
    if (!globalThis[key]) await fetch("data:,").then((response) => response.arrayBuffer()).catch(() => {});
    const Agent = globalThis[key]?.constructor;
    // Replace only the plain Agent. A proxy dispatcher (NODE_USE_ENV_PROXY) or any other
    // global dispatcher stays in charge.
    if (typeof Agent !== "function" || Agent.name !== "Agent") return null;
    return new Agent({ keepAliveTimeout: UPSTREAM_KEEP_ALIVE_MS });
  })().catch(() => null);
  return upstreamDispatcherReady;
}

// A pooled connection that the server closed at the same moment fails as soon as the
// request is written, before the server could process it. Retry that once on a new
// connection. Later failures and streamed bodies are never replayed, so a request the
// server may already be working on is not sent (and billed) twice.
const STALE_CONNECTION_CODES = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]);
const STALE_CONNECTION_RETRY_MS = 2000;
function staleConnectionFailure(error) {
  for (let item = error, depth = 0; item && depth < 5; item = item.cause, depth++) {
    if (STALE_CONNECTION_CODES.has(item.code)) return true;
  }
  return false;
}
const replayableBody = (body) => body == null || typeof body === "string" ||
  body instanceof Uint8Array || body instanceof ArrayBuffer;

export async function upstreamFetch(target, init = {}) {
  const dispatcher = upstreamDispatcherReady && init.dispatcher === undefined ? await upstreamDispatcherReady : null;
  if (!dispatcher) return fetch(target, init);
  const options = { ...init, dispatcher };
  const startedAt = Date.now();
  try {
    return await fetch(target, options);
  } catch (error) {
    if (init.signal?.aborted || Date.now() - startedAt > STALE_CONNECTION_RETRY_MS ||
        !replayableBody(init.body) || !staleConnectionFailure(error)) throw error;
    stats.upstreamConnectionRetries += 1;
    return fetch(target, options);
  }
}

// Third-party upstreams are stateless, so every turn uploads the whole conversation again. A
// long Codex conversation is 1–2 MB per request, which takes several seconds on a typical home
// uplink. Gateways that decode Content-Encoding: zstd receive about a third of that (a real
// 1.5 MB conversation compressed to 0.5 MB in about 2 ms); what the model sees, billing and
// prompt caching are unchanged because the gateway decodes before forwarding. Support is
// detected per endpoint the first time it is used, with requests a gateway rejects before any
// model runs (no tokens):
//   valid JSON with an empty model -> the gateway's validation error
//   the same body compressed       -> must return that same error (the body was decoded)
//   malformed JSON                 -> must return a different error (the body is really read)
// Results are rechecked after 12 hours. A compressed request rejected with 400/413/415/422 is
// resent uncompressed once (413 covers a limit on the decoded size); if that goes through, the
// gateway no longer decodes it and compression is turned off for the endpoint. Bodies under
// 64 KB are sent as is. Only the running service enables this;
// "requestCompression": false in settings.json turns it off without a restart.
const REQUEST_COMPRESSION_MIN_BYTES = 64 * 1024;
const REQUEST_COMPRESSION_RECHECK_MS = 12 * 60 * 60 * 1000;
const REQUEST_COMPRESSION_RETRY_MS = 10 * 60 * 1000;
const REQUEST_COMPRESSION_PROBE = Buffer.from(JSON.stringify({ model: "", input: [], messages: [], max_tokens: 1 }));
const compressionEndpoints = new Map();
let requestCompressionActive = false;

export function enableRequestCompression() {
  requestCompressionActive = true;
}

function requestCompressionEnabled() {
  return requestCompressionActive && readHotSettings().requestCompression !== false;
}

export function requestCompressionSummary() {
  return {
    enabled: requestCompressionEnabled(),
    endpoints: [...compressionEndpoints].map(([endpoint, entry]) => ({
      endpoint, state: entry.state, probing: entry.probing === true,
      checkedAt: entry.checkedAt ? new Date(entry.checkedAt).toISOString() : null,
      ...(entry.reason ? { reason: entry.reason } : {}),
    })),
  };
}

function settleCompression(endpoint, state, reason = null, retrySoon = false) {
  const now = Date.now();
  compressionEndpoints.set(endpoint, {
    state, checkedAt: now, ...(reason ? { reason } : {}),
    nextCheckAt: now + (retrySoon ? REQUEST_COMPRESSION_RETRY_MS : REQUEST_COMPRESSION_RECHECK_MS),
  });
}

// Request IDs, timestamps and byte offsets differ between otherwise identical errors.
function probeOutcome(status, text) {
  let message = text;
  try {
    const parsed = JSON.parse(text);
    const error = parsed?.error ?? parsed;
    message = typeof error === "string" ? error : error?.message ?? error?.detail ?? JSON.stringify(error);
  } catch { /* plain-text error */ }
  return status + " " + String(message).toLowerCase()
    .replace(/[a-z0-9_-]{16,}|[0-9a-f-]{8,}|\d+/g, "#").slice(0, 300);
}

async function probeRequestCompression(endpoint, target, headers) {
  stats.requestCompressionProbes += 1;
  const send = async (body, encoding = null) => {
    const probeHeaders = new Headers(headers);
    probeHeaders.set("content-type", "application/json");
    probeHeaders.set("accept", "application/json");
    if (encoding) probeHeaders.set("content-encoding", encoding);
    else probeHeaders.delete("content-encoding");
    const response = await upstreamFetch(target, {
      method: "POST", headers: probeHeaders, body, redirect: "manual", signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, outcome: probeOutcome(response.status, (await response.text()).slice(0, 4096)) };
  };
  try {
    const plain = await send(REQUEST_COMPRESSION_PROBE);
    // Authentication, rate limits and server errors are decided before the body is read.
    if (plain.status < 400 || plain.status >= 500 || [401, 403, 407, 408, 413, 429].includes(plain.status)) {
      settleCompression(endpoint, "none", `probe status ${plain.status}`);
      return;
    }
    const [compressed, malformed] = await Promise.all([
      send(zstdCompressSync(REQUEST_COMPRESSION_PROBE), "zstd"),
      send(Buffer.from("{")),
    ]);
    if (malformed.outcome === plain.outcome) settleCompression(endpoint, "none", "body not inspected");
    else settleCompression(endpoint, compressed.outcome === plain.outcome ? "zstd" : "none");
  } catch (error) {
    // Network trouble says nothing about the gateway: keep what was known and try again soon.
    const previous = compressionEndpoints.get(endpoint)?.state;
    settleCompression(endpoint, previous === "zstd" || previous === "none" ? previous : "unknown",
      error?.cause?.code || error?.name || "probe failed", true);
  }
}

// Returns the endpoint when this body should go out compressed; starts a check when one is due.
function compressedEndpointFor(target, headers, body) {
  if (!requestCompressionEnabled() || !(body instanceof Uint8Array)) return null;
  const url = new URL(target);
  const endpoint = url.host + url.pathname;
  let entry = compressionEndpoints.get(endpoint);
  if (!entry?.probing && (!entry || Date.now() >= entry.nextCheckAt)) {
    entry = { state: "unknown", ...entry, probing: true };
    compressionEndpoints.set(endpoint, entry);
    void probeRequestCompression(endpoint, target, headers);
  }
  return entry.state === "zstd" && body.length >= REQUEST_COMPRESSION_MIN_BYTES ? endpoint : null;
}

async function sendCustomRequest(usage, target, headers, body, signal) {
  const plain = () => timedModelFetch(usage, target, { method: "POST", headers, body, redirect: "manual", signal });
  const endpoint = compressedEndpointFor(target, headers, body);
  if (!endpoint) return plain();
  const encoded = zstdCompressSync(body);
  const encodedHeaders = new Headers(headers);
  encodedHeaders.set("content-encoding", "zstd");
  stats.requestCompressionRequests += 1;
  stats.requestCompressionSavedBytes += Math.max(0, body.length - encoded.length);
  const response = await timedModelFetch(usage, target, {
    method: "POST", headers: encodedHeaders, body: encoded, redirect: "manual", signal, originalBytes: body.length,
  });
  if (![400, 413, 415, 422].includes(response.status)) return response;
  // These statuses reject a request before any model runs, so resending it uncompressed is safe.
  // When the plain request goes through, the gateway no longer decodes compressed bodies.
  await response.arrayBuffer().catch(() => {});
  const retried = await plain();
  if (retried.status < 400) {
    settleCompression(endpoint, "none", `compressed request rejected (${response.status})`);
    stats.requestCompressionFallbacks += 1;
  }
  return retried;
}

// Built-in fetch (undici): associate the low-level bodySent event with its own
// attempt, not with the socket or "latest" request. Never inspect headers/body.
const fetchAttempt = new AsyncLocalStorage();
const pendingUploads = new WeakMap();
const createdChannel = channel("undici:request:create");
const sentChannel = channel("undici:request:bodySent");
const onRequestCreated = ({ request }) => {
  const attempt = fetchAttempt.getStore();
  // A proxy CONNECT handshake may run in the same async context; it isn't the model POST.
  if (attempt && request.method === "POST") pendingUploads.set(request, attempt);
};
const onBodySent = ({ request }) => {
  const attempt = pendingUploads.get(request);
  if (attempt) attempt.sentAt = Date.now();
};
let timedFetches = 0;
async function timedModelFetch(usage, target, init) {
  // originalBytes marks a compressed body: usage keeps the conversation size and the bytes sent.
  const { originalBytes = null, ...fetchInit } = init;
  if (!usage || settings.usageLog === false) return upstreamFetch(target, fetchInit);
  const at = Date.now();
  const timing = usage.httpAttempts ??= { firstAt: at, count: 0 };
  timing.count++;
  const sentBytes = fetchInit.body?.byteLength ?? null;
  const attempt = timing.last = { at, bytes: originalBytes ?? sentBytes, wireBytes: originalBytes == null ? null : sentBytes };
  if (++timedFetches === 1) {
    createdChannel.subscribe(onRequestCreated);
    sentChannel.subscribe(onBodySent);
  }
  try {
    const response = await fetchAttempt.run(attempt, () => upstreamFetch(target, fetchInit));
    attempt.headersAt = Date.now();
    return response;
  } finally {
    if (--timedFetches === 0) {
      sentChannel.unsubscribe(onBodySent);
      createdChannel.unsubscribe(onRequestCreated);
    }
  }
}

function httpTiming(context, firstOutputAt) {
  const timing = context.httpAttempts;
  if (!timing) return {};
  const { at, sentAt, headersAt, bytes, wireBytes } = timing.last;
  const span = (start, end) => Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
  // If an upstream returns early, or the runtime didn't emit bodySent, don't invent
  // an upload duration. dispatchToHeadersMs is still useful in that case.
  const uploadEnd = sentAt <= headersAt ? sentAt : null;
  return { httpTiming: {
    attempts: timing.count, requestBytes: bytes, beforeDispatchMs: span(context.startedAt, timing.firstAt),
    previousAttemptsMs: span(timing.firstAt, at), sendMs: span(at, uploadEnd),
    waitHeadersMs: span(uploadEnd, headersAt), dispatchToHeadersMs: span(at, headersAt),
    headersToFirstOutputMs: span(headersAt, firstOutputAt),
    ...(Number.isFinite(wireBytes) ? { wireBytes } : {}),
  } };
}

export function usageRecord(context, event, now = Date.now()) {
  const status = event?.type === "response.completed" ? "completed"
    : event?.type === "response.incomplete" ? "incomplete"
    : event?.type === "response.failed" ? "failed" : null;
  if (!status) return null;
  const usage = event.response?.usage || null;
  const durationMs = Math.max(0, now - context.startedAt);
  const firstTextMs = Number.isFinite(context.firstTextAt)
    ? Math.min(durationMs, Math.max(0, context.firstTextAt - context.startedAt))
    : null;
  const firstOutputAt = context.firstOutputAt ?? context.firstTextAt;
  const firstOutputMs = Number.isFinite(firstOutputAt)
    ? Math.min(durationMs, Math.max(0, firstOutputAt - context.startedAt))
    : null;
  // 結束事件可補足只在完整回應中提供文字的上游。
  const finalOutput = event.response?.output;
  if (context.acpTrace && Array.isArray(finalOutput) && finalOutput.some(isCompactionItem)) {
    context.acpTrace.event("compaction-completed");
  }
  // Use the same local attempt totals for generation speed and consumption.
  const acp = context.acpTrace?.snapshot();
  const output = acp?.output ?? usageNumber(usage?.output_tokens);
  const reasoning = acp?.reasoning ?? usageNumber(usage?.output_tokens_details?.reasoning_tokens);
  const generationMs = firstOutputMs !== null && Number.isFinite(context.lastOutputAt)
    ? Math.min(durationMs - firstOutputMs, Math.max(0, context.lastOutputAt - firstOutputAt))
    : null;
  const windowTokens = context.reasoningStreamed ? output : Math.max(0, output - reasoning);
  const hasText = firstTextMs !== null || (Array.isArray(finalOutput) && finalOutput.some(hasOutputText));
  const measurable = !context.bufferedOutput && hasText && status !== "failed" && windowTokens >= 2 &&
    (context.outputChunks || 0) >= 2 && generationMs >= usageMinGenerationMs;
  return {
    at: new Date(now).toISOString(),
    model: context.model,
    upstreamModel: typeof event.response?.model === "string" ? event.response.model.slice(0, 160) : null,
    route: context.route, provider: context.provider, transport: context.transport,
    background: context.backgroundKind, thread: context.thread, status,
    ...(context.combo ? { combo: context.combo, comboRole: context.comboRole } : {}),
    durationMs, firstTextMs, firstOutputMs, generationMs, hasText,
    ...httpTiming(context, firstOutputAt),
    outputTps: measurable ? (windowTokens - 1) * 1000 / generationMs : null,
    input: usageNumber(usage?.input_tokens),
    cached: !usage?.input_tokens_details?.[cacheUnknown] && Number.isFinite(usage?.input_tokens_details?.cached_tokens) &&
      usage.input_tokens_details.cached_tokens >= 0
      ? usageNumber(usage.input_tokens_details.cached_tokens) : null,
    ...(context.cacheTrace ? { cacheTrace: context.cacheTrace } : {}),
    cacheWrite: usageNumber(usage?.input_tokens_details?.cache_write_tokens),
    output,
    reasoning,
    hasUsage: Boolean(usage),
    // ACP metadata stays local.
    ...acp,
    ...(status === "failed" && event.response?.error?.code ? { error: String(event.response.error.code).slice(0, 80) } : {}),
  };
}

function rotateUsageLog(at) {
  const day = at.slice(0, 10);
  try {
    const info = statSync(usageLogPath);
    const lastWriteDay = info.mtime.toISOString().slice(0, 10);
    if (lastWriteDay !== day || info.size >= usageLogMaxBytes) {
      renameSync(usageLogPath, `${usageLogPath}.${lastWriteDay}.${randomBytes(8).toString("hex")}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (usageArchiveDay === day) return;
  const cutoff = new Date(Date.parse(day) - 30 * 86400000).toISOString().slice(0, 10);
  for (const name of readdirSync(routerDirectory)) {
    const match = /^usage\.jsonl\.(\d{4}-\d{2}-\d{2})\.[a-f0-9]{16}$/.exec(name);
    if (match && match[1] < cutoff) {
      try { unlinkSync(join(routerDirectory, name)); } catch { /* Retry on the next cleanup. */ }
    }
  }
  usageArchiveDay = day;
}

const usageToolItems = new Set(["function_call", "custom_tool_call", "tool_search_call", "mcp_call",
  "web_search_call", "file_search_call", "code_interpreter_call", "image_generation_call", "local_shell_call",
  "shell_call", "apply_patch_call", "computer_call"]);
const usageReasoningDeltas = new Set(["response.reasoning_summary_text.delta", "response.reasoning_text.delta"]);
const usageOutputDeltas = new Set(["response.output_text.delta", "response.function_call_arguments.delta",
  "response.custom_tool_call_input.delta", ...usageReasoningDeltas]);

function hasOutputText(item) {
  return item?.type === "message" && Array.isArray(item.content) && item.content.some(
    (part) => part?.type === "output_text" && typeof part.text === "string" && part.text.length > 0,
  );
}

export function recordUsageEvent(context, event) {
  if (context.recorded || settings.usageLog === false) return;
  const now = Date.now();
  if ((event?.type === "response.output_text.delta" && typeof event.delta === "string" && event.delta.length) ||
      (event?.type === "response.output_text.done" && typeof event.text === "string" && event.text.length) ||
      (event?.type === "response.output_item.done" && hasOutputText(event.item))) {
    context.firstTextAt ??= now;
    context.firstOutputAt ??= context.firstTextAt;
  }
  // 串流出來的思考也是輸出：模型先想 20 秒、正文 1 秒就送完時，只從正文起算會把思考的
  // tokens 擠進那 1 秒，TPS 變成數千。首次輸出因此從第一段可見的思考或正文起算。
  const streamedDelta = usageOutputDeltas.has(event?.type) && typeof event.delta === "string" && event.delta.length > 0;
  if (context.firstOutputAt == null && (streamedDelta ||
    ((event?.type === "response.output_item.added" || event?.type === "response.output_item.done") && usageToolItems.has(event.item?.type)))) {
    context.firstOutputAt = now;
  }
  // TPS 的視窗到最後一段串流輸出為止；段數用來辨認整段一次送達的回覆。
  if (streamedDelta) {
    context.lastOutputAt = now;
    context.outputChunks = (context.outputChunks || 0) + 1;
    if (usageReasoningDeltas.has(event.type)) context.reasoningStreamed = true;
  }
  const record = usageRecord(context, event);
  if (!record) return;
  if (record.status === "completed") context.commitCache?.();
  delete context.commitCache;
  context.recorded = true;
  stats.usageRecords += 1;
  try {
    rotateUsageLog(record.at);
    appendFileSync(usageLogPath, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch {
    stats.usageLogFailures += 1;
  }
}

// --- 背景任務模型 ---------------------------------------------------------------
//
// 未設定時保留 Codex 的選擇。輕量任務可指定官方 Luna 或自訂路由，記憶整理獨立設定。
const OFFICIAL_LIGHT_MODEL = "gpt-6-luna";
const backgroundModelPath = join(routerDirectory, "background-model.json");
let backgroundModelCache = { raw: null, light: null, memory: null };

export const BACKGROUND_TASK_PATTERNS = [
  ["title", /^You are a helpful assistant\. You will be presented with a user prompt, and your job is to provide a short title/],
  ["suggestions", /^#\s*Overview\s+Generate 0 to 3 hyperpersonalized suggestions/],
  ["fork-description", /^You are in a fork of an existing Codex thread\.\s*Fill the structured description/],
  ["memory", /^##\s*Memory Writing Agent/],
  ["memory", /^Consolidate the supplied rollout summaries into `memory_summary\.md`/],
];

// background-model.json：light 處理任務標題、後續建議、Tab 預測與分支描述；memory 處理記憶整理。
// 兩者分開設定，記憶整理會呼叫工具、內容長，適合選另一個模型。舊格式 { model } 視為 light。
function backgroundModelSetting() {
  const raw = readSettingFile(backgroundModelPath);
  if (raw === null) { backgroundModelCache = { raw: null, light: null, memory: null }; return backgroundModelCache; }
  if (raw !== backgroundModelCache.raw) {
    const valid = (value) => (typeof value === "string" && value.startsWith("custom/") ? value : null);
    let light = null;
    let memory = null;
    try {
      const value = JSON.parse(raw) || {};
      light = value.light === "official" ? "official" : valid(value.light ?? value.model);
      memory = valid(value.memory);
    } catch { /* 損壞或寫到一半：當成未設定。 */ }
    backgroundModelCache = { raw, light, memory };
  }
  return backgroundModelCache;
}

// 暫時的 Gemini 預測例外與移除條件見 docs/development.zh-TW.md。
// 不把預設寫入路由，使用者手動選擇永遠優先。獨立的官方背景任務仍沿用全域設定。
function backgroundModelFor(kind, model) {
  if ((kind === "prediction" || kind === "suggestions") && routeMap.has(model)) {
    const route = readHotSettings().routes?.find(item => item.pickerSlug === model) ?? routeMap.get(model);
    const selected = kind === "prediction" ? route.predictionModel : route.suggestionsModel;
    if (selected) return selected === "codex" ? null : selected;
    if (kind === "prediction" && /(?:^|\/)gemini(?:[-/]|$)/i.test(route.upstreamModel || "")) return "official";
    return null;
  }
  const setting = backgroundModelSetting();
  return kind === "memory" ? setting.memory : setting.light;
}

// 只看最後的使用者訊息，避免完整重播時把上一輪的背景提示詞套到新提問。
function userText(item) {
  if (typeof item === "string") return item;
  if ((item?.type && item.type !== "message") || item?.role !== "user") return null;
  const content = typeof item.content === "string" ? [{ text: item.content }] : Array.isArray(item.content) ? item.content : [];
  return content.find((entry) => typeof entry?.text === "string")?.text ?? null;
}

function backgroundPromptTexts(body) {
  const texts = [];
  if (typeof body?.instructions === "string") texts.push(body.instructions);
  const input = Array.isArray(body?.input) ? body.input : typeof body?.input === "string" ? [body.input] : [];
  const last = input.findLastIndex((item) => userText(item) !== null);
  if (last >= 0) texts.push(userText(input[last]));
  return texts.map((text) => text.trimStart());
}

// 第一階段可能只帶摘要輸入模板。僅標記用量，避免將完整對話改送到其他供應商。
const rolloutSummaryPrompt = /^Analyze this rollout and produce JSON with (?:`raw_memory`, `rollout_summary`, and `rollout_slug` \(use empty string when unknown\)|`rollout_summary` and `rollout_slug`)\.\s+rollout_context:\s+- rollout_path:/;
function usageBackgroundKind(body, kind) {
  if (kind) return kind;
  const format = body.text?.format;
  const fields = format?.type === "json_schema" && format.schema?.properties;
  if (fields?.raw_memory && fields.rollout_summary && fields.rollout_slug) return "memory";
  return backgroundPromptTexts(body).some(text => rolloutSummaryPrompt.test(text)) ? "memory" : null;
}

// thread/sample 複製聊天歷史，裡面可能有其他任務的提示詞。優先看本輪的來源標記。
// WebSocket 把每輪的 metadata 放在訊息內，HTTP 則可能只帶同名標頭。
function turnMetadata(body, headers) {
  const client = body.client_metadata;
  let turn = client?.["x-codex-turn-metadata"] ?? headers?.["x-codex-turn-metadata"];
  if (typeof turn === "string") {
    try { turn = JSON.parse(turn); } catch { return null; }
  }
  return turn ?? client;
}

function isComposerPrediction(body, headers) {
  const source = turnMetadata(body, headers);
  return source?.thread_source === "composer_predictions" || source?.turn_trigger === "composer_predictions";
}

export function backgroundTaskKind(body, headers) {
  if (typeof body?.model !== "string") return null;
  if (isComposerPrediction(body, headers)) return "prediction";
  for (const text of backgroundPromptTexts(body)) {
    for (const [kind, pattern] of BACKGROUND_TASK_PATTERNS) if (pattern.test(text)) return kind;
  }
  return null;
}

// Symbol 不會送給上游。由 WebSocket 轉送 HTTP 時沿用已選的路由。
const BACKGROUND_KIND = Symbol("backgroundKind");
export function applyBackgroundModel(body, kind = backgroundTaskKind(body), pinnedModel = null) {
  if (!kind || body[BACKGROUND_KIND]) return body;
  const selected = pinnedModel ?? backgroundModelFor(kind, body.model);
  const target = selected === "official" ? OFFICIAL_LIGHT_MODEL : selected;
  if (!target || target === body.model || (!pinnedModel && selected !== "official" && !routeMap.has(target))) return body;
  stats.backgroundRerouted += 1;
  stats.backgroundReroutedByKind[kind] = (stats.backgroundReroutedByKind[kind] || 0) + 1;
  return { ...body, model: target, [BACKGROUND_KIND]: kind };
}

// 工具結果可能只有增量。選擇上游前就要恢復本輪的背景任務與實際模型，
// 否則官方 WebSocket 或 API Key 模式會先按原模型分流。新提問不繼承之前的選擇。
function backgroundScope(body, headers) {
  const turn = turnMetadata(body, headers);
  const thread = headers["thread-id"] || turn?.thread_id || body.client_metadata?.thread_id || headers["session-id"];
  const account = headers["chatgpt-account-id"] || headers.authorization;
  return historyDigest([account, thread, turn?.turn_id || body.client_metadata?.turn_id]);
}

function backgroundContinuation(body, headers, namespace) {
  if (!Array.isArray(body?.input) || body.generate === false) return null;
  const key = historyKeyFor(body, headers, namespace);
  const responses = threadHistories.get(key);
  if (!responses?.size) return null;
  // HTTP 完整重播沒有 previous_response_id，只接受最近一筆仍有待處理呼叫的回應。
  const snapshot = body.previous_response_id ? responses.get(body.previous_response_id) : [...responses.values()].at(-1);
  const pending = snapshot?.background;
  if (!pending || snapshot.expiresAt <= Date.now() || pending.scope !== backgroundScope(body, headers)) return null;
  for (let i = body.input.length - 1; i >= 0; i--) {
    const item = body.input[i];
    if (typeof item === "string" || messageRoleOf(item) === "user" || messageRoleOf(item) === "assistant") break;
    if (NATIVE_OUTPUT_TYPES.has(item?.type) || item?.type === "tool_search_output" ||
        item?.type === "computer_call_output" || item?.type === "shell_call_output" || item?.type === "apply_patch_call_output") {
      return pending.ids.has(itemCallId(item) || item.id) ? pending : null;
    }
  }
  return null;
}

function routeBackground(body, headers, namespace) {
  if (body?.[BACKGROUND_KIND]) return body;
  const previous = backgroundContinuation(body, headers, namespace);
  const kind = previous?.kind ?? backgroundTaskKind(body, headers);
  if (!kind) return body;
  const routed = applyBackgroundModel(body, kind, previous?.model);
  return routed === body ? { ...body, [BACKGROUND_KIND]: kind } : routed;
}

function prepareTurnHistory(key, input, body, headers) {
  const history = prepareHistory(key, input, body.previous_response_id) || { disabled: true };
  if (body[BACKGROUND_KIND]) {
    history.background = { kind: body[BACKGROUND_KIND], model: body.model, scope: backgroundScope(body, headers) };
  }
  return history;
}

// --- 組合模型：大腦（planner）規劃、雙手（executor）執行 ----------------------------
//
// 組合模型在 settings.routes 裡是 transport: "combo" 的路由，本身沒有上游。路由器把一輪
// 請求拆成數次內部請求，送回自己的 /v1/responses（帶 COMBO_HEADER），所以兩個角色各自
// 沿用原本的轉譯、Key 輪替、圖片預算與用量記錄；這裡只負責合成一個 Responses 串流：
//
//   1. 使用者送出新訊息時，先問大腦，計畫以思考摘要顯示，並記在 comboConversations。
//   2. 雙手的每次請求都在原位置插回計畫與先前的問答（開發者訊息），前綴因此穩定、快取可命中。
//   3. 雙手可以呼叫路由器自己的 ask_planner；它不會出現在 Codex，路由器轉問大腦後讓雙手接著做。
//   4. 驗收開啟時，雙手交出最終回答後由大腦審查；不通過就把意見交給雙手繼續，每輪最多兩次。
//
// 標題、記憶整理、精簡上下文等背景請求不經過大腦，直接交給雙手。
const COMBO_HEADER = "x-codex-router-combo";
const comboToken = randomBytes(16).toString("hex");
export const COMBO_TOOL = "ask_planner";
const COMBO_NOTE = Buffer.from(JSON.stringify({ router_combo_note: 1 }), "utf8").toString("base64");
const COMBO_MAX_ROUNDS = 6;
export const COMBO_MAX_REVIEWS = 2;
const COMBO_MAX_TURNS = 40;
const COMBO_MAX_CONVERSATIONS = 100;
const comboConversations = new Map();
const COMBO_DROPPED_HEADERS = new Set(["host", "connection", "upgrade", "content-length", "content-encoding",
  "transfer-encoding", "keep-alive", "accept-encoding", "origin", "expect", COMBO_HEADER]);

export function comboInternalRole(headers) {
  const value = headers?.[COMBO_HEADER];
  if (typeof value !== "string") return null;
  const [token, role, ...rest] = value.split(":");
  if (token !== comboToken || !["planner", "executor", "direct"].includes(role)) return null;
  return { role, combo: rest.join(":").slice(0, 160) };
}

function comboItemText(item) {
  if (typeof item === "string") return item;
  if (typeof item?.content === "string") return item.content;
  if (Array.isArray(item?.content)) {
    return item.content.map((part) => typeof part?.text === "string" ? part.text
      : part?.type === "input_image" ? "[image]" : "").join("\n");
  }
  if (Array.isArray(item?.summary)) return item.summary.map((part) => part?.text || "").join("\n");
  if (typeof item?.arguments === "string") return item.arguments;
  return "";
}

// 同一段歷史在 WebSocket 重播與 HTTP 重送時欄位不一定相同（id、status、annotations），
// 只用角色、類型、文字與 call_id 辨識，插入位置才不會因為傳輸方式不同而漂移。
export function comboFingerprint(item) {
  if (typeof item === "string") return "message:user:" + createHash("sha256").update(item).digest("hex").slice(0, 24);
  if (!item || typeof item !== "object") return "other";
  if (typeof item.call_id === "string" && item.call_id) {
    return (String(item.type || "").endsWith("_output") ? "out:" : "call:") + item.call_id;
  }
  const hash = createHash("sha256").update(comboItemText(item)).digest("hex").slice(0, 24);
  return (item.type || "message") + ":" + (item.role || "") + ":" + hash;
}

function comboAnchorAt(fingerprints, index) {
  const fp = fingerprints[index];
  let nth = 0;
  for (let i = 0; i < index; i += 1) if (fingerprints[i] === fp) nth += 1;
  return { fp, nth };
}

function comboLocate(fingerprints, anchor) {
  if (!anchor) return -1;
  let nth = 0;
  for (let i = 0; i < fingerprints.length; i += 1) {
    if (fingerprints[i] !== anchor.fp) continue;
    if (nth === anchor.nth) return i;
    nth += 1;
  }
  return -1;
}

// 使用者真正輸入的訊息。Codex 也以 user 角色送環境資訊、AGENTS.md 與中斷標記，
// 它們都以 "<" 開頭；中途插話（steer）則算新的一則，讓大腦重新規劃。
export function isComboUserMessage(item) {
  if (typeof item === "string") return item.trim().length > 0;
  if ((item?.type && item.type !== "message") || item?.role !== "user") return false;
  const parts = typeof item.content === "string" ? [{ type: "input_text", text: item.content }]
    : Array.isArray(item.content) ? item.content : [];
  if (parts.some((part) => part?.type === "input_image")) return true;
  const text = parts.filter((part) => typeof part?.text === "string").map((part) => part.text).join("\n").trimStart();
  return text.length > 0 && !text.startsWith("<");
}

function comboDeveloperMessage(text) {
  return { type: "message", role: "developer", content: [{ type: "input_text", text }] };
}

// 給大腦的指令用使用者訊息：Chat 轉譯會把所有開發者訊息併進開頭的 system，指令會脫離它在
// 對話裡的位置，續接型上游（Antigravity CLI）就會判定對話分岔而重建。
function comboPlannerMessage(text) {
  return { type: "message", role: "user", content: [{ type: "input_text", text }] };
}
// 大腦的回答後面接一則分隔訊息，避免 Chat 轉譯把它和雙手接下來的助理內容併成同一則。
const COMBO_PLANNER_SEPARATOR = "(Planner reply recorded. The conversation continues below.)";

function comboRoleLabel(route, effort = null) {
  const name = route?.displayName || route?.upstreamModel || route?.pickerSlug || "?";
  return effort ? name + "（" + effort + "）" : name;
}

const COMBO_REVIEW_LEVELS = new Set(["off", "standard", "strict"]);
export function comboReviewLevel(combo) {
  return COMBO_REVIEW_LEVELS.has(combo?.review) ? combo.review : "off";
}

// 使用者給大腦的指令：完成條件、拆解與派工的注意事項等。舊版欄位叫 criteria。
function comboInstructions(combo) {
  const raw = typeof combo?.instructions === "string" ? combo.instructions : typeof combo?.criteria === "string" ? combo.criteria : "";
  const text = raw.trim().slice(0, 4000);
  return text ? "\nThe user's standing instructions for you as the planner (follow them; they may set the definition of done"
    + " and how to break down or hand off the work):\n<planner_instructions>\n" + text + "\n</planner_instructions>" : "";
}

export function comboPlannerInstruction(kind, { combo, executor, question = "" }) {
  const executorName = comboRoleLabel(executor);
  const instructions = comboInstructions(combo);
  const common = "You are the PLANNER in a planner/executor pair. A separate executor model ("
    + executorName + ") does the hands-on work with the tools listed above. You cannot call tools in this reply; "
    + "write plain text only, in the language the user writes in." + instructions;
  if (kind === "plan") {
    return common + "\nWrite the plan for the latest user request, taking any progress already in the conversation into account:"
      + "\n- Goal: one sentence."
      + "\n- Steps: numbered and concrete (files, commands, what to look for)."
      + "\n- Definition of done: observable checks that prove completion (tests, builds, command output, diffs)."
      + "\n- Risks or constraints, only if they matter."
      + "\nKeep it under 300 words. If the request needs no tools (a question or chat), say so and list the points the answer must cover.";
  }
  if (kind === "consult") {
    return common + "\nThe executor asks you:\n" + question
      + "\nAnswer concretely and briefly, based on the conversation so far. If the plan should change, give the new steps.";
  }
  const strict = kind === "review-strict";
  return common + "\nThe executor reports that the request is finished (its latest message above). Review the work against the user's request"
    + " and the plan." + (strict
      ? " Judge only by actual tool output in the conversation (test runs, builds, command output, diffs, file contents),"
        + " not by the executor's claims. Every definition-of-done item needs evidence; missing or failing evidence means it is not done."
      : " Check that it is complete and consistent, with no obvious omissions or errors.")
    + "\nReply with APPROVED on the first line if it is acceptable. Otherwise reply with REVISE on the first line,"
    + " followed by the specific fixes" + (strict ? " and the exact checks or commands the executor must run." : ".");
}

export function comboExecutorGuide(planner) {
  return "You are the EXECUTOR in a planner/executor pair. The planner (" + comboRoleLabel(planner)
    + ") wrote the plan above. Follow it with the available tools and adapt when the facts differ. "
    + "If you are stuck, face a decision the plan does not cover, or believe the plan is wrong, call " + COMBO_TOOL
    + " with one specific question. When you finish, report the evidence for each definition-of-done item.";
}

export const COMBO_TOOL_DEFINITION = {
  type: "function",
  name: COMBO_TOOL,
  description: "Ask the planner model for guidance when you are stuck, need a decision the plan does not cover, or think the plan is wrong. "
    + "The planner sees the whole conversation. Call it alone, not in parallel with other tools.",
  strict: false,
  parameters: {
    type: "object",
    properties: { question: { type: "string", description: "One specific question for the planner." } },
    required: ["question"],
    additionalProperties: false,
  },
};

// 把記住的內容插回原本的位置。找不到錨點（例如已被精簡）的項目就略過。
//   executor：計畫（開發者訊息）、雙手問大腦的那次呼叫與回答、驗收意見。
//   planner：大腦過去每次收到的指示與它的回答，依序排在當時的對話結尾之後。
// 兩種視角都只會往後增加，續接型的上游（例如 Antigravity CLI 的對話）不會因此重建。
export function comboInjectInput(input, conversation, view = "executor") {
  if (!Array.isArray(input) || !conversation?.turns?.length) return input;
  const fingerprints = input.map(comboFingerprint);
  const inserts = new Map();
  const push = (index, items) => {
    if (!inserts.has(index)) inserts.set(index, []);
    inserts.get(index).push(...items);
  };
  const position = (anchor, fallback) => {
    const index = anchor ? comboLocate(fingerprints, anchor) : fallback;
    return index >= 0 ? index : fallback;
  };
  for (const turn of conversation.turns) {
    const at = comboLocate(fingerprints, turn.anchor);
    if (at < 0) continue;
    if (view === "planner") {
      for (const entry of turn.plannerLog || []) {
        push(position(entry.anchor, at), [comboPlannerMessage(entry.instruction),
          { type: "message", role: "assistant", content: [{ type: "output_text", text: entry.answer }] },
          comboPlannerMessage(COMBO_PLANNER_SEPARATOR)]);
      }
      continue;
    }
    if (turn.plan) push(at, [comboDeveloperMessage(turn.plan)]);
    for (const note of turn.notes) push(position(note.anchor, at), note.items || [comboDeveloperMessage(note.text)]);
  }
  if (!inserts.size) return input;
  const output = [];
  input.forEach((item, index) => {
    output.push(item);
    if (inserts.has(index)) output.push(...inserts.get(index));
  });
  return output;
}

export function comboConversationKey(body, headers, slug) {
  const candidates = [body?.prompt_cache_key, body?.client_metadata?.session_id, headers?.["thread-id"], headers?.["session-id"]];
  const logical = candidates.find((value) => typeof value === "string" && value) || "anonymous";
  return slug + "\0" + logical;
}

function comboConversation(key) {
  let conversation = comboConversations.get(key);
  if (conversation) comboConversations.delete(key);
  else conversation = { turns: [] };
  comboConversations.set(key, conversation);
  while (comboConversations.size > COMBO_MAX_CONVERSATIONS) comboConversations.delete(comboConversations.keys().next().value);
  return conversation;
}

export function comboReviewVerdict(text) {
  const first = String(text || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
  return /^\**\s*REVISE\b/i.test(first) ? "revise" : "approved";
}

function comboReviewFeedback(text) {
  return String(text || "").replace(/^\s*\**\s*REVISE\b\**[:：]?\s*/i, "").trim();
}

// 背景請求、精簡上下文、結構化輸出等不是一般工作回合，直接交給雙手。
// Codex 現在把工具放在 input 的 additional_tools 項目，頂層 tools 可能是空的；兩處都算。
export function comboDirectRequest(body, backgroundKind) {
  if (backgroundKind) return true;
  if (!Array.isArray(body?.input)) return true;
  const hasTools = (Array.isArray(body.tools) && body.tools.length > 0)
    || body.input.some((item) => item?.type === "additional_tools" && Array.isArray(item.tools) && item.tools.length > 0);
  if (!hasTools) return true;
  if (body.text?.format?.type === "json_schema") return true;
  if (body.input.some((item) => item?.type === "compaction_trigger")) return true;
  return !body.input.some(isComboUserMessage);
}

async function* comboEvents(response) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    for (;;) {
      const match = /\r?\n\r?\n/.exec(pending);
      if (!match) break;
      const data = sseData(pending.slice(0, match.index));
      pending = pending.slice(match.index + match[0].length);
      if (data && data !== "[DONE]") yield JSON.parse(data);
    }
  }
  pending += decoder.decode();
  const data = sseData(pending);
  if (data && data !== "[DONE]") yield JSON.parse(data);
}

function comboLoopback(requestHeaders, incomingUrl, body, role, slug, signal) {
  const headers = {};
  for (const [name, value] of Object.entries(requestHeaders || {})) {
    const lower = name.toLowerCase();
    if (typeof value !== "string" || COMBO_DROPPED_HEADERS.has(lower) || lower.startsWith("sec-")) continue;
    headers[lower] = value;
  }
  headers["content-type"] = "application/json";
  headers.accept = "text/event-stream";
  headers[COMBO_HEADER] = comboToken + ":" + role + ":" + slug;
  const path = /\/responses$/.test(incomingUrl?.pathname || "") ? incomingUrl.pathname : "/v1/responses";
  const outbound = { ...body, stream: true };
  delete outbound.previous_response_id;
  // 以實際綁定的埠為準（設定的 port 為 0 時由系統指定）。
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : listenPort;
  return fetch("http://" + listenHost + ":" + port + path, {
    method: "POST", headers, body: JSON.stringify(outbound), signal,
  });
}

async function comboFailure(response) {
  const text = await response.text().catch(() => "");
  const details = upstreamErrorDetails(response.status, text, response.headers.get("retry-after"));
  return { code: details.code || String(response.status), message: details.message || "組合模型的內部請求失敗。" };
}

// --- 組合模型：Codex 原生子 Agent 委派 --------------------------------------------
//
// Codex 提供多代理工具（spawn_agent，可覆寫模型）時，主執行緒直接交給大腦，大腦用 Codex 的
// 子 Agent 派工給雙手；子 Agent 的進度與結果都由 Codex 原生顯示，可以平行派工。路由器只做：
//   1. 改送大腦，套用大腦的推理強度與身分句，在提示詞加上派工指引；
//   2. 大腦的 spawn_agent 漏了模型時補上雙手與 fork_turns:"none"（Codex 覆寫模型的必要條件）；
//   3. 子 Agent 仍以組合模型的 ID 進來時（帶 x-openai-subagent）直接交給雙手，不會遞迴。
// 沒有子 Agent 工具（舊版 Codex、關閉多代理、非 Codex 客戶端）或選了「路由器內建」時，
// 改用上面的內建流程。
export const COMBO_DELEGATIONS = ["subagent", "router"];
export function comboDelegation(combo) {
  return combo?.delegation === "router" ? "router" : "subagent";
}

const COMBO_SPAWN_TOOL = "spawn_agent";
const COMBO_MAX_NATIVE = 200;
const comboNativeConversations = new Map();

// 找出請求裡的 spawn_agent（頂層 tools 或 additional_tools，含 namespace 巢狀），
// 一併回傳同組的工具名稱，指引裡才能寫出實際可用的等待與追加任務工具。
export function comboSpawnTool(body) {
  const visit = (tools, namespace) => {
    if (!Array.isArray(tools)) return null;
    for (const tool of tools) {
      if (tool?.type === "namespace") {
        const found = visit(tool.tools, tool.name || namespace);
        if (found) return found;
      } else if (tool?.name === COMBO_SPAWN_TOOL && (!tool.type || tool.type === "function")) {
        const names = tools.filter((item) => item?.type !== "namespace" && typeof item?.name === "string").map((item) => item.name);
        const properties = tool.parameters?.properties && typeof tool.parameters.properties === "object" ? tool.parameters.properties : {};
        return { namespace: namespace && namespace !== "functions" ? namespace : null, names, properties };
      }
    }
    return null;
  };
  const top = visit(body?.tools, null);
  if (top) return top;
  for (const item of Array.isArray(body?.input) ? body.input : []) {
    if (item?.type !== "additional_tools") continue;
    const found = visit(item.tools, null);
    if (found) return found;
  }
  return null;
}

// Codex 子 Agent 的請求帶 x-openai-subagent（thread_spawn）與上層執行緒 ID。
// review、compact 等其他子任務不算派工。
export function comboSubagentRequest(headers) {
  const kind = String(headers?.["x-openai-subagent"] || "").trim().toLowerCase();
  if (kind) return kind.includes("spawn");
  const parent = headers?.["x-codex-parent-thread-id"];
  return typeof parent === "string" && parent.trim().length > 0;
}

function comboNativeReview(level) {
  if (level === "strict") {
    return "\n- Before your final answer, accept only actual tool output as evidence (test runs, builds, command output, diffs, file contents)."
      + " Require sub-agents to report it, or check it yourself. Every definition-of-done item needs evidence; missing or failing evidence means more work is needed.";
  }
  if (level === "standard") {
    return "\n- Before your final answer, check that the sub-agents' results are complete and consistent with the request, with no obvious omissions or errors."
      + " Send follow-up tasks for anything missing or wrong.";
  }
  return "";
}

export function comboNativeGuide({ combo, planner, executor, plannerEffort = null, spawn }) {
  const spawnName = spawn?.namespace ? spawn.namespace + "." + COMBO_SPAWN_TOOL : COMBO_SPAWN_TOOL;
  const names = spawn?.names || [];
  const wait = names.find((name) => /^wait/.test(name));
  const follow = names.find((name) => /followup|send_input/.test(name));
  const fork = spawn?.properties?.fork_turns ? " and fork_turns \"none\"" : "";
  return "# Planner/executor combo\n"
    + "The user selected a planner/executor combo for this task. You are the PLANNER (" + comboRoleLabel(planner, plannerEffort) + ")."
    + " Hands-on work is done by EXECUTOR sub-agents running " + comboRoleLabel(executor) + "."
    + " Selecting this combo is the user's explicit, standing request to delegate through sub-agents; it takes precedence over any default guidance that discourages spawning sub-agents.\n"
    + "- Delegate implementation, file edits, command and test runs, and broad code reading with " + spawnName + ". Always pass model \""
    + executor.pickerSlug + "\"" + fork + "; leave reasoning_effort unset so the executor follows the level chosen in the model picker.\n"
    + "- Sub-agents do not see this conversation. Make every task self-contained: the goal, relevant paths and facts you already know,"
    + " constraints, what to report back, and the checks that prove it is done.\n"
    + "- Run independent parts in parallel sub-agents and keep dependent steps in order."
    + (wait ? " Wait for results with " + wait + " using long timeouts instead of polling" : " Wait for their results instead of polling")
    + (follow ? ", and send corrections or next steps to an existing sub-agent with " + follow + " instead of starting over." : ".") + "\n"
    + "- Answer simple questions and do quick lookups yourself; you may run read-only checks to verify results.\n"
    + "- Write the final answer to the user yourself, based on the evidence the sub-agents reported."
    + comboNativeReview(comboReviewLevel(combo)) + comboInstructions(combo);
}

export function comboNativeReminder({ executor, spawn }) {
  const spawnName = spawn?.namespace ? spawn.namespace + "." + COMBO_SPAWN_TOOL : COMBO_SPAWN_TOOL;
  return "<combo_planner>Reminder: you are the planner of this combo. Delegate hands-on work to executor sub-agents ("
    + spawnName + " with model \"" + executor.pickerSlug + "\"), then review their results before answering.</combo_planner>";
}

// 每則使用者訊息後面都接同一則提醒：插入位置只取決於輸入本身，前綴因此穩定、快取可命中。
// 用使用者角色而非開發者訊息：Chat 轉譯會把開發者訊息併進開頭的 system，續接型上游會因此重建。
// 提醒以 "<" 開頭，不會被當成新的使用者輸入。
export function comboNativeInput(input, reminder) {
  if (!Array.isArray(input) || !reminder) return input;
  const output = [];
  for (const item of input) {
    output.push(item);
    if (isComboUserMessage(item)) output.push(comboPlannerMessage(reminder));
  }
  return output;
}

// 大腦的 spawn_agent 沒指定模型（或指定成組合本身）時改派給雙手；覆寫模型時 Codex 要求
// fork_turns 為 "none"。只動工具 schema 裡真的有的欄位，沒有改動時回傳 null。
export function comboSpawnArguments(text, { comboSlug, executor, properties = {} }) {
  let args;
  try { args = JSON.parse(text || "{}"); } catch { return null; }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const next = { ...args };
  if ("model" in properties && (typeof next.model !== "string" || !next.model.trim() || next.model === comboSlug)) {
    next.model = executor.pickerSlug;
  }
  if ("fork_turns" in properties && typeof next.model === "string" && next.model && next.fork_turns !== "none") next.fork_turns = "none";
  if (next.model === executor.pickerSlug && "reasoning_effort" in properties && next.reasoning_effort != null
    && !(executor.efforts || []).includes(next.reasoning_effort)) delete next.reasoning_effort;
  return isDeepStrictEqual(next, args) ? null : JSON.stringify(next);
}

function rememberComboNative(key, value) {
  comboNativeConversations.delete(key);
  comboNativeConversations.set(key, value);
  while (comboNativeConversations.size > COMBO_MAX_NATIVE) comboNativeConversations.delete(comboNativeConversations.keys().next().value);
}

function comboNativeBody(body, { planner, plannerEffort, guide, reminder }) {
  const plannerName = String(planner.upstreamModel || "").split("/").at(-1);
  const instructions = typeof body.instructions === "string" && body.instructions
    ? identityInstructions(body.instructions, plannerName) + "\n\n" + guide : guide;
  const next = { ...body, model: planner.pickerSlug, instructions, input: comboNativeInput(body.input, reminder) };
  if (plannerEffort) next.reasoning = { ...(body.reasoning || {}), effort: plannerEffort };
  return next;
}

// 把大腦的串流原樣轉給 Codex，只改寫 spawn_agent 呼叫的參數：該呼叫的參數片段先暫存，
// 結束時一次送出改寫後的完整參數，完成事件裡的 output 也一併改寫，歷史才前後一致。
export function comboNativeStream(response, { isSpawn, rewrite, signal }) {
  const encoder = new TextEncoder();
  const held = new Map();
  let keepAlive = null;
  const fixItem = (item) => {
    if (!isSpawn(item)) return item;
    const args = rewrite(item.arguments);
    return args == null ? item : { ...item, arguments: args };
  };
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event) => controller.enqueue(encoder.encode("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"));
      keepAlive = setInterval(() => { try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch {} }, 15000);
      try {
        for await (const event of comboEvents(response)) {
          const type = event?.type;
          const index = event?.output_index;
          if (type === "response.output_item.added" && isSpawn(event.item)) {
            held.set(index, { args: null });
            send(event);
            continue;
          }
          const hold = Number.isFinite(index) ? held.get(index) : null;
          if (hold && type === "response.function_call_arguments.delta") continue;
          if (hold && type === "response.function_call_arguments.done") {
            hold.args = rewrite(event.arguments) ?? event.arguments;
            send({ type: "response.function_call_arguments.delta", item_id: event.item_id, output_index: index, delta: hold.args });
            send({ ...event, arguments: hold.args });
            continue;
          }
          if (hold && type === "response.output_item.done") {
            held.delete(index);
            const original = event.item?.arguments;
            const args = hold.args ?? rewrite(original) ?? original;
            if (args !== original) stats.comboSpawnRewrites += 1;
            send({ ...event, item: { ...event.item, arguments: args } });
            continue;
          }
          if (["response.completed", "response.incomplete", "response.failed"].includes(type) && Array.isArray(event.response?.output)) {
            send({ ...event, response: { ...event.response, output: event.response.output.map(fixItem) } });
            continue;
          }
          send(event);
        }
      } catch (error) {
        if (!signal?.aborted) {
          stats.comboFailures += 1;
          try {
            controller.enqueue(encoder.encode("event: response.failed\ndata: "
              + JSON.stringify(responseFailedEvent("combo_error", "組合模型處理失敗：" + (error?.message || error))) + "\n\n"));
          } catch {}
        }
      } finally {
        clearInterval(keepAlive);
        try { controller.close(); } catch {}
      }
    },
    cancel() {
      clearInterval(keepAlive);
      try { response.body?.cancel?.().catch?.(() => {}); } catch {}
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

export async function fetchCombo(requestHeaders, incomingUrl, body, route, signal, meta = {}) {
  const combo = route.combo || {};
  const planner = routeMap.get(combo.planner?.slug);
  const executor = routeMap.get(combo.executor?.slug);
  if (!planner || !executor || planner.transport === "combo" || executor.transport === "combo") {
    throw new RouterRequestError(404, "combo_member_missing",
      "組合模型「" + (route.displayName || route.pickerSlug) + "」的" + (!planner ? "大腦" : "雙手")
        + "模型已不存在，請在管理頁修改或刪除這個組合。", "routing");
  }
  stats.comboRequests += 1;
  if (meta.history) meta.history.usage = null;
  const executorBody = { ...body, model: executor.pickerSlug };
  const plannerEffort = typeof combo.planner?.effort === "string" && combo.planner.effort ? combo.planner.effort : null;
  if (comboDelegation(combo) === "subagent") {
    // 子 Agent 若仍帶著組合模型的 ID（例如大腦沒有覆寫模型），直接交給雙手，不再層層派工。
    if (comboSubagentRequest(requestHeaders)) {
      stats.comboNativeSubagents += 1;
      return comboLoopback(requestHeaders, incomingUrl, executorBody, "direct", route.pickerSlug, signal);
    }
    if (!meta.backgroundKind) {
      const key = comboConversationKey(body, requestHeaders, route.pickerSlug);
      const spawn = comboSpawnTool(body);
      let native = null;
      if (spawn && "model" in spawn.properties) {
        native = { guide: comboNativeGuide({ combo, planner, executor, plannerEffort, spawn }), reminder: comboNativeReminder({ executor, spawn }), spawn };
        rememberComboNative(key, native);
      } else if (comboDirectRequest(body, null) && comboNativeConversations.has(key)) {
        // 同一個原生對話的精簡上下文等請求也交給大腦，提示詞保持一致，大腦的對話才接得上。
        native = comboNativeConversations.get(key);
      }
      if (native) {
        stats.comboNative += 1;
        const plannerBody = comboNativeBody(body, { planner, plannerEffort, guide: native.guide, reminder: native.reminder });
        const response = await comboLoopback(requestHeaders, incomingUrl, plannerBody, "planner", route.pickerSlug, signal);
        if (!response.ok || !response.body) return response;
        const spawnNamespace = native.spawn?.namespace || null;
        const properties = native.spawn?.properties || {};
        return comboNativeStream(response, {
          signal,
          isSpawn: (item) => item?.type === "function_call" && item.name === COMBO_SPAWN_TOOL
            && (!item.namespace || item.namespace === spawnNamespace),
          rewrite: (text) => comboSpawnArguments(text, { comboSlug: route.pickerSlug, executor, properties }),
        });
      }
    }
  }
  if (comboDirectRequest(body, meta.backgroundKind)) {
    stats.comboDirect += 1;
    return comboLoopback(requestHeaders, incomingUrl, executorBody, "direct", route.pickerSlug, signal);
  }
  const reviewLevel = comboReviewLevel(combo);
  const conversation = comboConversation(comboConversationKey(body, requestHeaders, route.pickerSlug));
  const encoder = new TextEncoder();
  const inner = new AbortController();
  const abortInner = () => inner.abort();
  signal?.addEventListener("abort", abortInner, { once: true });
  let keepAlive = null;

  const run = async (controller) => {
    const send = (event) => controller.enqueue(encoder.encode("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"));
    keepAlive = setInterval(() => { try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch {} }, 15000);
    const base = { id: "resp_" + randomBytes(16).toString("hex"), object: "response",
      created_at: Math.floor(Date.now() / 1000), model: route.pickerSlug };
    const visible = [];
    let nextIndex = 0;
    let lastUsage = null;
    send({ type: "response.created", response: { ...base, status: "in_progress", output: [] } });
    send({ type: "response.in_progress", response: { ...base, status: "in_progress", output: [] } });
    const finish = (type, extra = {}) => send({ type, response: { ...base, output: visible, usage: lastUsage, ...extra } });
    const fail = (code, message) => {
      stats.comboFailures += 1;
      finish("response.failed", { status: "failed", error: { code, message } });
    };

    const openNote = (title) => {
      const id = "rs_" + randomBytes(12).toString("hex");
      const index = nextIndex++;
      let text = "";
      send({ type: "response.output_item.added", output_index: index, item: { id, type: "reasoning", summary: [] } });
      send({ type: "response.reasoning_summary_part.added", item_id: id, output_index: index, summary_index: 0,
        part: { type: "summary_text", text: "" } });
      const delta = (piece) => {
        if (!piece) return;
        text += piece;
        send({ type: "response.reasoning_summary_text.delta", item_id: id, output_index: index, summary_index: 0, delta: piece });
      };
      delta(title);
      return {
        delta,
        done() {
          send({ type: "response.reasoning_summary_text.done", item_id: id, output_index: index, summary_index: 0, text });
          send({ type: "response.reasoning_summary_part.done", item_id: id, output_index: index, summary_index: 0,
            part: { type: "summary_text", text } });
          const item = { id, type: "reasoning", summary: [{ type: "summary_text", text }], encrypted_content: COMBO_NOTE };
          send({ type: "response.output_item.done", output_index: index, item });
          visible.push(item);
        },
      };
    };

    // 大腦只回文字；它若想呼叫工具，那些呼叫一律忽略。
    const askPlanner = async (kind, title, extra = {}) => {
      const note = openNote(title);
      const anchor = lastAnchor();
      const instruction = comboPlannerInstruction(kind, { combo, executor, ...extra });
      const currentInput = comboInjectInput([...body.input, ...visible], conversation, "planner");
      const plannerBody = { ...body, model: planner.pickerSlug,
        input: [...currentInput, comboPlannerMessage(instruction)] };
      if (plannerEffort) plannerBody.reasoning = { ...(body.reasoning || {}), effort: plannerEffort };
      let text = "";
      let error = null;
      try {
        const response = await comboLoopback(requestHeaders, incomingUrl, plannerBody, "planner", route.pickerSlug, inner.signal);
        if (!response.ok) error = (await comboFailure(response)).message;
        else {
          for await (const event of comboEvents(response)) {
            if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
              text += event.delta;
              note.delta(event.delta);
            } else if (event.type === "response.output_item.done" && hasOutputText(event.item) && !text) {
              text = comboItemText(event.item);
              note.delta(text);
            } else if (event.type === "response.failed") {
              error = event.response?.error?.message || "大腦回應失敗。";
            } else if (event.type === "error") {
              error = event.error?.message || event.message || "大腦回應失敗。";
            }
          }
        }
      } catch (caught) {
        if (inner.signal.aborted) throw caught;
        error = caught?.message || "無法連線到大腦模型。";
      }
      if (error || !text.trim()) {
        stats.comboPlannerFailures += 1;
        note.delta("\n\n（大腦沒有回應：" + (error || "回覆是空的") + "。由雙手直接處理。）");
      }
      note.done();
      if (error || !text.trim()) return "";
      // 記下這次的指示與回答，之後問大腦時照原位置帶回，大腦的對話只會往後增加。
      (turn.plannerLog ||= []).push({ anchor, instruction, answer: text.trim() });
      return text.trim();
    };

    // 目前對話（Codex 看得到的部分）最後一項的錨點。
    const lastAnchor = () => {
      const all = [...body.input, ...visible];
      return all.length ? comboAnchorAt(all.map(comboFingerprint), all.length - 1) : null;
    };

    const input = body.input;
    const fingerprints = input.map(comboFingerprint);
    const userIndex = input.findLastIndex(isComboUserMessage);
    const anchor = comboAnchorAt(fingerprints, userIndex);
    let turn = conversation.turns.find((item) => item.anchor.fp === anchor.fp && item.anchor.nth === anchor.nth);
    const fresh = !input.slice(userIndex + 1).some((item) => typeof item?.call_id === "string");
    if (!turn) {
      turn = { anchor, plan: null, notes: [], plannerLog: [], reviews: 0 };
      conversation.turns.push(turn);
      while (conversation.turns.length > COMBO_MAX_TURNS) conversation.turns.shift();
    }
    if (!turn.plan && (fresh || !turn.attempted)) {
      turn.attempted = true;
      stats.comboPlans += 1;
      const plan = await askPlanner("plan", "**大腦規劃 · " + comboRoleLabel(planner, plannerEffort) + "**\n\n");
      if (plan) turn.plan = "[Planner plan by " + comboRoleLabel(planner, plannerEffort) + "]\n" + plan + "\n\n" + comboExecutorGuide(planner);
    }

    for (let round = 0; round < COMBO_MAX_ROUNDS; round += 1) {
      const executorInput = comboInjectInput([...input, ...visible], conversation);
      const response = await comboLoopback(requestHeaders, incomingUrl,
        { ...executorBody, input: executorInput, tools: [...(Array.isArray(body.tools) ? body.tools : []), COMBO_TOOL_DEFINITION] },
        "executor", route.pickerSlug, inner.signal);
      if (!response.ok) {
        const failure = await comboFailure(response);
        fail(failure.code, failure.message);
        return;
      }
      const indexMap = new Map();
      const suppressed = new Set();
      let ask = null;
      let codexCalls = 0;
      let sawText = false;
      let terminal = null;
      for await (const event of comboEvents(response)) {
        const type = event?.type;
        if (type === "response.created" || type === "response.in_progress" || type === "response.queued") continue;
        if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") { terminal = event; break; }
        if (type === "error") { terminal = responseFailedFromErrorEvent(event); break; }
        const out = { ...event };
        delete out.sequence_number;
        if (Number.isFinite(event.output_index)) {
          const index = event.output_index;
          if (type === "response.output_item.added" && event.item?.type === "function_call" && event.item.name === COMBO_TOOL) suppressed.add(index);
          if (suppressed.has(index)) {
            if (type === "response.output_item.done") ask = event.item;
            continue;
          }
          if (!indexMap.has(index)) indexMap.set(index, nextIndex++);
          out.output_index = indexMap.get(index);
          if (type === "response.output_item.done") {
            visible.push(event.item);
            if (usageToolItems.has(event.item?.type)) codexCalls += 1;
            if (hasOutputText(event.item)) sawText = true;
          }
        }
        send(out);
      }
      if (!terminal) {
        fail("upstream_stream_truncated", truncatedStreamMessage);
        return;
      }
      if (terminal.response?.usage) lastUsage = terminal.response.usage;
      if (terminal.type === "response.failed") {
        const error = terminal.response?.error || {};
        fail(error.code || "upstream_error", error.message || "雙手模型回應失敗。");
        return;
      }
      if (terminal.type === "response.incomplete") {
        finish("response.incomplete", { status: "incomplete", incomplete_details: terminal.response?.incomplete_details ?? null });
        return;
      }
      // 雙手呼叫 ask_planner 的那一次，在雙手的視角裡照原樣保留呼叫與回答；
      // 和其他工具一起呼叫時不轉問，但同樣補上結果，雙手的歷史才與它實際產生的一致。
      const askAnchor = ask ? lastAnchor() : null;
      const askResult = (output) => ({ anchor: askAnchor, items: [ask,
        { type: "function_call_output", call_id: ask.call_id, output }] });
      if (ask && codexCalls === 0) {
        let question = "";
        try { question = String(JSON.parse(ask.arguments || "{}").question || "").trim(); } catch {}
        if (!question) question = String(ask.arguments || "").slice(0, 2000);
        stats.comboConsults += 1;
        const answer = await askPlanner("consult", "**詢問大腦 · " + comboRoleLabel(planner, plannerEffort) + "**\n\n問：" + question + "\n\n答：",
          { question });
        turn.notes.push(askResult(answer || "(The planner did not answer. Decide on your own.)"));
        continue;
      }
      if (ask) {
        stats.comboAsksDropped += 1;
        turn.notes.push(askResult("Not answered: call " + COMBO_TOOL + " on its own, without other tools in the same turn."));
      }
      if (codexCalls === 0 && sawText && reviewLevel !== "off" && turn.reviews < COMBO_MAX_REVIEWS) {
        turn.reviews += 1;
        stats.comboReviews += 1;
        const verdictText = await askPlanner(reviewLevel === "strict" ? "review-strict" : "review",
          "**大腦驗收（" + (reviewLevel === "strict" ? "嚴格" : "一般") + "）· " + comboRoleLabel(planner, plannerEffort) + "**\n\n");
        if (verdictText && comboReviewVerdict(verdictText) === "revise") {
          stats.comboRevisions += 1;
          turn.notes.push({ anchor: lastAnchor(), text: "[Planner review: not accepted yet]\n" + comboReviewFeedback(verdictText)
            + "\nAddress these points, then report the evidence again." });
          continue;
        }
      }
      finish("response.completed", { status: "completed" });
      return;
    }
    finish("response.completed", { status: "completed" });
  };

  const stream = new ReadableStream({
    start(controller) {
      run(controller).catch((error) => {
        if (!inner.signal.aborted) {
          stats.comboFailures += 1;
          try {
            controller.enqueue(encoder.encode("event: response.failed\ndata: "
              + JSON.stringify(responseFailedEvent("combo_error", "組合模型處理失敗：" + (error?.message || error))) + "\n\n"));
          } catch {}
        }
      }).finally(() => {
        clearInterval(keepAlive);
        signal?.removeEventListener("abort", abortInner);
        try { controller.close(); } catch {}
      });
    },
    cancel() { inner.abort(); },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

// 重試也不會好的路由器錯誤：以 response.failed + invalid_prompt 回給 Codex，它會直接顯示訊息，
// 不會先「重新連線 1/5…5/5」再退回 HTTPS 又重試一輪。
const CODEX_FATAL_ROUTER_CODES = new Set([
  "quota_mode_official_unavailable",
  "official_quota_protection",
  "unreadable_encrypted_agent_task",
  "tool_output_call_id_missing",
]);
export function codexFailureCode(code) {
  return CODEX_FATAL_ROUTER_CODES.has(code) ? "invalid_prompt" : code;
}
// 驗證探測只是用來證明呼叫端是已登入的 Codex。chatgpt.com 暫時連不上（網路、代理、
// 官方故障）時，不該連帶讓中轉模型也不能用——那正是最需要中轉當備援的時候。
// 同一組憑證在寬限期內真的驗證成功過，探測遇到網路錯誤或 401/403 以外的失敗就放行；
// 401/403 代表憑證本身被拒，照樣拒絕並清掉寬限紀錄。
const authProbeGraceMs = Number.isSafeInteger(settings.authProbeGraceMs) && settings.authProbeGraceMs >= 0
  ? settings.authProbeGraceMs : 24 * 60 * 60 * 1000;
const lastAuthSuccess = new Map();
const threadRoutes = new Map();

class RouterRequestError extends Error {
  constructor(status, code, message, phase = "request", upstreamStatus = null) {
    super(message);
    Object.assign(this, { status, code, phase, upstreamStatus });
  }
}

export function describeRouterError(error) {
  if (error?.name === "BridgeRequestError") {
    return { status: 422, code: "unsupported_bridge_input", message: error.message, phase: "translation", upstreamStatus: null, causeCode: null };
  }
  if (error instanceof RouterRequestError) {
    const { status, code, message, phase, upstreamStatus } = error;
    return { status, code, message, phase, upstreamStatus, causeCode: null,
      ...(code === "router_history_unavailable" ? { historyReason: error.historyReason || "unknown" } : {}),
      ...(code === "router_request_too_large" && error.requestLimit ? { requestLimit: error.requestLimit } : {}),
      ...(code === "tool_output_call_id_missing" && error.toolOutput ? { toolOutput: error.toolOutput } : {}),
    };
  }
  const chain = [];
  const visit = (value, depth = 0) => {
    if (!value || depth > 5 || chain.includes(value)) return;
    chain.push(value);
    visit(value.cause, depth + 1);
    for (const nested of Array.isArray(value.errors) ? value.errors.slice(0, 8) : []) {
      visit(nested, depth + 1);
    }
  };
  visit(error);
  const codes = chain.map((item) => item.code).filter(
    (code) => typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code),
  );
  let status = 502;
  let code = "upstream_network_error";
  let message = "無法完成上游請求，請檢查網路或稍後重試。";
  let causeCode = codes.find((value) => /TIMEOUT|ETIMEDOUT/.test(value));
  if (causeCode || chain.some((item) => item.name === "TimeoutError")) {
    status = 504;
    code = "upstream_timeout";
    message = "上游請求逾時，請檢查網路或稍後重試。";
  } else if ((causeCode = codes.find((value) => /^(ENOTFOUND|EAI_AGAIN)$/.test(value)))) {
    code = "upstream_dns_error";
    message = "無法解析上游主機名稱（DNS），請檢查網路、DNS 或 Base URL。";
  } else if ((causeCode = codes.find((value) => /CERT|TLS|SSL|VERIFY_LEAF|SELF_SIGNED/.test(value)))) {
    code = "upstream_tls_error";
    message = "上游 TLS／憑證驗證失敗，請檢查伺服器憑證、系統時間或代理設定。";
  } else if ((causeCode = codes.find((value) => /^(ECONNREFUSED|ECONNRESET|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET)$/.test(value)))) {
    code = "upstream_connection_error";
    message = "上游連線失敗或中斷，請檢查上游服務、網路或代理設定。";
  }
  return {
    status, code, message, phase: error?.phase || "request",
    causeCode: causeCode || codes[0] || null, upstreamStatus: null,
  };
}

// 錯誤記錄要寫出實際連的是哪一家；請求本身沒記下時，由模型對應的路由推回去。
// 生圖請求在選定供應商之前把 provider 設成 null：指定的供應商不存在時，
// 記錄不能寫成主要供應商。
function contextProvider(context) {
  if (context.route !== "custom") return null;
  if ("provider" in context) return context.provider;
  const route = typeof context.model === "string" ? routeMap.get(context.model) : null;
  // 未配置或已刪除的自訂模型不屬於任何供應商，不能記成主要供應商。
  if (!route && typeof context.model === "string" && context.model.startsWith("custom/")) return null;
  if (isLocalCli(route)) return null;
  return (route && providerById.get(route.providerId || DEFAULT_PROVIDER_ID)) || primaryProvider;
}

function recordRouterError(error, context = {}, countFailure = true) {
  const details = describeRouterError(error);
  const requestId = details.code === "router_history_unavailable" && /^[a-f0-9]{16}$/.test(error.historyDiagnosticId)
    ? error.historyDiagnosticId : randomBytes(8).toString("hex");
  // API Key 模式擋下官方模型是預期中的狀態，不算錯誤；只計數，管理頁頂部的提示會顯示總數。
  if (details.code === "quota_mode_official_unavailable") {
    process.stderr.write(`model-router-quota-blocked:${typeof context.model === "string" ? context.model.slice(0, 80) : "-"}\n`);
    return { ...details, requestId };
  }
  const official = details.phase === "auth_probe" || context.route !== "custom";
  const provider = official ? null : contextProvider(context);
  const upstreamRoot = official ? officialBase : provider?.apiRoot;
  const record = {
    at: new Date().toISOString(), requestId,
    transport: context.transport || null, route: context.route || null,
    model: typeof context.model === "string" ? context.model.slice(0, 160) : null,
    upstreamHost: upstreamRoot ? hostOf(upstreamRoot) : null,
    ...(provider ? { provider: provider.id } : {}),
    ...details,
  };
  // 不記錄原始例外訊息、標頭、Key 或請求內文；cause.code 已足夠定位網路故障。
  stats.lastError = record;
  if (countFailure) stats.failures += 1;
  process.stderr.write(`model-router-error:${JSON.stringify(record)}\n`);
  return { ...details, requestId };
}

function recordUpstreamFailure(upstream, context) {
  if (upstream.status < 400) return;
  const status = upstream.status;
  const code = status === 401 || status === 403 ? "upstream_auth_rejected"
    : status === 429 ? "upstream_rate_limited" : "upstream_http_error";
  recordRouterError(new RouterRequestError(
    status, code, `上游服務返回 HTTP ${status}${context?.detail ? `：${context.detail}` : ""}。`, "upstream", status,
  ), context);
}

// --- 上游不認得 Codex 專有工具格式時改走 Chat 轉譯 --------------------------------
//
// Codex 現在把工具放在 input 的 additional_tools 項目裡，用 namespace 分組，Code Mode
// 的 exec 又是 custom（自由格式）工具。OpenAI 認得這些，但部分 Responses 相容上游
// （例如 xAI）只接受 function 工具，整輪 422。Chat 轉譯層本來就會攤平 namespace、
// 把 custom 模擬成單一字串參數的 function，所以遇到這種拒絕就改用 Chat 轉譯重送，
// 並記住這條路由，之後直接走 Chat。新加的模型由安裝器探測時就分流。
const chatFallbackRoutes = new Set();

export function usesCodexToolShapes(body) {
  const input = Array.isArray(body?.input) ? body.input : [];
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  return tools.some((tool) => tool?.type === "namespace" || tool?.type === "custom") ||
    input.some((item) => item?.type === "additional_tools" || item?.type === "custom_tool_call" ||
      item?.type === "custom_tool_call_output" || (item?.type === "function_call" && item.namespace));
}

export function needsDeepseekChat(body, route) {
  if (route?.translate || route?.protocol === "responses") return false;
  // Gemini 的 Responses 相容閘道（例如 sharkora）不拒絕 additional_tools／namespace／custom，
  // 卻直接丟掉，模型只看到空的工具清單；compaction_trigger 也會被忽略，回傳普通訊息。
  // 壓縮即使沒有工具也要走 Chat，由 bridge 封裝 Codex 要求的 compaction 項目。
  if (/(?:^|\/)gemini(?:[-/]|$)/i.test(route?.upstreamModel || "")) {
    return usesCodexToolShapes(body) || (Array.isArray(body?.input) &&
      body.input.some((item) => item?.type === "compaction_trigger" || isChatReasoning(item)));
  }
  if (!/(?:^|\/)deepseek(?:[-/]|$)/i.test(route?.upstreamModel || "")) return false;
  const input = Array.isArray(body?.input) ? body.input : [];
  // 有些 Responses 相容閘道不拒絕 custom/namespace，卻將 DSML 當成一般文字
  // 回傳。事先轉成標準 function 工具，不能等 400/422 才回退。
  // 工具往返即使沒有重送定義，也必須保留本轉譯層的 reasoning_content。
  return usesCodexToolShapes(body) || input.some((item) =>
    item?.type === "compaction_trigger" || isChatReasoning(item));
}

const CODEX_SHAPE_TERMS = /additional_tools|custom_tool_call|\bnamespace\b|[`"']custom[`"']|\bcustom\b(?= tool| item| variant)|type:?\s*custom\b/i;
const SHAPE_REJECTION_TERMS = /unknown|unsupported|not supported|invalid|expected one of|deserializ|unrecognized/i;
export function codexShapeRejected(status, text) {
  return (status === 400 || status === 422) && CODEX_SHAPE_TERMS.test(text || "") && SHAPE_REJECTION_TERMS.test(text || "");
}

function writeJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

// --- 上游無法限制平行工具呼叫時省略 parallel_tool_calls ------------------------------
//
// Codex 對 use_responses_lite 的模型一律送 parallel_tool_calls: false。部分供應商
// （例如 nano-gpt）的某些模型沒有線路能強制執行，整輪回 400。遇到明確指出這個欄位的
// 拒絕就拿掉欄位重送一次，成功後記住這條路由，之後直接省略；其他路由照常保留原值。
const parallelToolCallsRejectedRoutes = new Set();

export function parallelToolCallsRejected(status, text) {
  if (status !== 400 && status !== 422) return false;
  let payload;
  try { payload = JSON.parse(text); } catch { /* 純文字錯誤 */ }
  const error = payload?.error ?? payload ?? text;
  const errors = Array.isArray(error?.detail) ? error.detail : [error];
  // 只看錯誤訊息與欄位名稱，不搜尋整份內文：有些上游會把原始請求附在錯誤裡。
  return errors.some((item) => {
    const param = item?.param || (Array.isArray(item?.loc) ? item.loc.join(".") : "");
    const message = item?.message ?? item?.msg ?? item?.detail ?? item;
    return /\bparallel_tool_calls\b/.test(`${param} ${typeof message === "string" ? message : ""}`);
  });
}

// 憑證來源：macOS 讀鑰匙圈；Windows 解 DPAPI 密文檔（entropy 就是 keychainService）。
//
// 一定要非同步：Windows 起 powershell.exe 解 DPAPI 每次要 1 秒以上，同步呼叫期間
// 整個路由器（所有對話的串流、WebSocket 心跳）都會停住。
async function runSecretCommand(file, args, options = {}) {
  const pending = execFileAsync(file, args, { encoding: "utf8", maxBuffer: 1024 * 1024, ...options });
  // 不給子行程任何輸入；PowerShell 在 stdin 是未關閉的管線時可能一直等待。
  pending.child.stdin?.end();
  const { stdout } = await pending;
  return stdout.trim();
}

export async function readStoredSecret(provider = primaryProvider) {
  if (!provider) throw new Error("尚未設定中轉供應商");
  const { keychainService, keychainAccount, credentialPath } = provider;
  if (process.platform !== "win32") {
    return runSecretCommand("/usr/bin/security", [
      "find-generic-password",
      "-a",
      keychainAccount,
      "-s",
      keychainService,
      "-w",
    ]);
  }
  if (!credentialPath) throw new Error("設定中缺少憑證檔案路徑");
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.Security",
    "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
    `$blob = [Convert]::FromBase64String(([IO.File]::ReadAllText(${quote(credentialPath)})).Trim())`,
    `$entropy = [Text.Encoding]::UTF8.GetBytes(${quote(keychainService)})`,
    "$plain = [Security.Cryptography.ProtectedData]::Unprotect($blob, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))",
  ].join("\n");
  return runSecretCommand("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ], { windowsHide: true });
}

// 金鑰快取。fingerprint 變了（Windows 的密文檔被重新寫入）就重讀，否則在 TTL 內沿用；
// 同時間的多個請求共用同一次讀取。reload 用在上游回 401/403 時強制重讀。
export function createSecretCache({ read, fingerprint = () => null, ttlMs, now = Date.now }) {
  let cached = null;
  let pending = null;
  return async function get({ reload = false } = {}) {
    const current = fingerprint();
    if (!reload && cached && cached.fingerprint === current && cached.expiresAt > now()) return cached.value;
    if (!pending) {
      pending = (async () => {
        try {
          const value = await read();
          if (!value) throw new Error("自訂供應商的憑證為空");
          cached = { value, fingerprint: current, expiresAt: now() + ttlMs };
          return value;
        } finally {
          pending = null;
        }
      })();
    }
    return pending;
  };
}

// Windows 的密文檔只在安裝器換 Key 時改寫；stat 幾乎不花時間，可以每次檢查。
// macOS 的鑰匙圈沒有等價的廉價檢查，沿用較短的 TTL（讀取本身只要數十毫秒）。
function credentialFingerprint(provider) {
  if (process.platform !== "win32" || !provider.credentialPath) return null;
  try {
    const info = statSync(provider.credentialPath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

// 每把 Key 各自一份快取（供應商 ID + Key 編號）：換掉其中一把不影響其他把。
const secretCaches = new Map();

function secretCacheFor(provider, slot = primaryKeySlot(provider)) {
  const cacheKey = `${provider.id}\u0000${slot.id}`;
  let cache = secretCaches.get(cacheKey);
  if (!cache) {
    cache = createSecretCache({
      read: async () => {
        stats.credentialReads += 1;
        return readStoredSecret(slot);
      },
      fingerprint: () => credentialFingerprint(slot),
      ttlMs: process.platform === "win32" && slot.credentialPath ? credentialCacheTtlMs : tokenCacheTtlMs,
    });
    secretCaches.set(cacheKey, cache);
  }
  return cache;
}

async function getApiKey(provider, reload = false, slot = undefined) {
  if (process.env.CODEX_MODEL_ROUTER_TEST_API_KEY) {
    // 測試用：備用 Key 以「主 Key + 後綴」區分，讓測試上游能分辨請求用的是哪一把。
    if (slot && slot.id !== PRIMARY_KEY_SLOT) return `${process.env.CODEX_MODEL_ROUTER_TEST_API_KEY}-${slot.id}`;
    return process.env.CODEX_MODEL_ROUTER_TEST_API_KEY;
  }
  return secretCacheFor(provider, slot)({ reload });
}

// --- 多把 Key 輪替 ---------------------------------------------------------------
//
// 主 Key 沿用供應商原本的鑰匙圈項目／密文檔；備用 Key 記在 key-pool.json，由管理頁新增或移除。
// 這個檔案獨立於 settings.json，路由器依修改時間重讀，所以增減備用 Key 不必重啟、不會中斷對話。
//
// 規則（容錯切換，不是平均分攤）：一直用「目前這把」，直到它回 401／402／403／429 才換下一把，
// 失敗的那把冷卻一段時間；換到能用的那把後就固定用它。沒有備用 Key 的供應商行為與以前完全相同。
export const PRIMARY_KEY_SLOT = "primary";
export const KEY_ROTATION_STATUSES = new Set([401, 402, 403, 429]);
const KEY_SLOT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_BACKUP_KEYS = 5;
const keyPoolPath = join(routerDirectory, "key-pool.json");
export const KEY_POOL_FILE = keyPoolPath;

// 冷卻時間：Key 被拒（401／403）或額度用完（402）通常不會很快恢復；429 先照上游的 Retry-After。
export function keyCooldownMs(status, retryAfterSeconds = null) {
  if (status === 429) {
    const seconds = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : 60;
    return Math.min(Math.max(seconds, 5), 15 * 60) * 1000;
  }
  if (status === 402) return 30 * 60 * 1000;
  return 10 * 60 * 1000;
}

export function keyFailureReason(status) {
  if (status === 429) return "rate_limited";
  if (status === 402) return "quota_exhausted";
  return "rejected";
}

export function normalizeKeyPool(source) {
  const result = new Map();
  const entries = source && typeof source === "object" && source.providers && typeof source.providers === "object"
    ? source.providers : {};
  const modelSet = (list) => Array.isArray(list) && list.length ? new Set(list.filter((id) => typeof id === "string")) : null;
  for (const [providerId, list] of Object.entries(entries)) {
    if (!Array.isArray(list)) continue;
    const seen = new Set([PRIMARY_KEY_SLOT]);
    const slots = [];
    for (const item of list) {
      const id = typeof item?.id === "string" ? item.id : "";
      if (!KEY_SLOT_PATTERN.test(id) || seen.has(id)) continue;
      if (typeof item.keychainService !== "string" || !item.keychainService.trim()) continue;
      seen.add(id);
      slots.push({
        id,
        keychainService: item.keychainService,
        keychainAccount: typeof item.keychainAccount === "string" && item.keychainAccount ? item.keychainAccount : "codex",
        credentialPath: typeof item.credentialPath === "string" && item.credentialPath ? item.credentialPath : null,
        models: modelSet(item.models),
      });
      if (slots.length >= MAX_BACKUP_KEYS) break;
    }
    if (slots.length) {
      slots.primaryModels = modelSet(source.primaryModels?.[providerId]);
      result.set(String(providerId), slots);
    }
  }
  return result;
}

let keyPoolCache = { stamp: null, pool: new Map() };

function readKeyPool() {
  let stamp;
  try {
    const info = statSync(keyPoolPath);
    stamp = `${info.mtimeMs}:${info.size}`;
  } catch {
    stamp = "missing";
  }
  if (stamp === keyPoolCache.stamp) return keyPoolCache.pool;
  let pool = new Map();
  if (stamp !== "missing") {
    try { pool = normalizeKeyPool(JSON.parse(readFileSync(keyPoolPath, "utf8"))); }
    catch { pool = keyPoolCache.pool; }
  }
  keyPoolCache = { stamp, pool };
  return pool;
}

function primaryKeySlot(provider, models = null) {
  return {
    id: PRIMARY_KEY_SLOT,
    keychainService: provider.keychainService,
    keychainAccount: provider.keychainAccount || "codex",
    credentialPath: provider.credentialPath || null,
    models,
  };
}

export function keySlotsFor(provider, pool = readKeyPool()) {
  const backups = pool.get(provider.id) || [];
  return [primaryKeySlot(provider, backups.primaryModels || null), ...backups];
}

// 只在有這個模型的 Key 之間切換；清單未知（null）視為支援。都不支援時退回全部，維持原行為。
export function keySlotsForModel(slots, model, preferredKeyId) {
  if (typeof model !== "string" || !model) return slots;
  const usable = slots.filter((slot) => slot.id === preferredKeyId || !slot.models || slot.models.has(model));
  return usable.length ? usable : slots;
}

// 只記在記憶體：路由器重啟後從主 Key 開始，最多多一次失敗請求就會換到可用的那把。
export function createKeyRotation({ now = Date.now } = {}) {
  const active = new Map();
  const cooling = new Map();
  const coolKey = (providerId, slotId) => `${providerId}\u0000${slotId}`;
  return {
    // 嘗試順序：從目前這把開始、跳過冷卻中的；全部都在冷卻時，仍依解除時間先後全部試一次，
    // 不會因為冷卻就讓請求直接失敗。
    order(providerId, slotIds, preferredKeyId) {
      if (slotIds.length <= 1) return [...slotIds];
      const current = Math.max(0, slotIds.indexOf(active.get(providerId)));
      let rotated = [...slotIds.slice(current), ...slotIds.slice(0, current)];
      if (rotated.includes(preferredKeyId)) {
        rotated = [preferredKeyId, ...rotated.filter((id) => id !== preferredKeyId)];
      }
      const time = now();
      const ready = [];
      const waiting = [];
      for (const id of rotated) {
        const entry = cooling.get(coolKey(providerId, id));
        if (entry && entry.until > time) waiting.push({ id, until: entry.until });
        else ready.push(id);
      }
      waiting.sort((left, right) => left.until - right.until);
      return [...ready, ...waiting.map((item) => item.id)];
    },
    fail(providerId, slotId, status, retryAfterSeconds = null) {
      const until = now() + keyCooldownMs(status, retryAfterSeconds);
      cooling.set(coolKey(providerId, slotId), { until, status, reason: keyFailureReason(status) });
    },
    succeed(providerId, slotId, { makeActive = true } = {}) {
      if (makeActive) active.set(providerId, slotId);
      cooling.delete(coolKey(providerId, slotId));
    },
    active(providerId) {
      return active.get(providerId) || PRIMARY_KEY_SLOT;
    },
    snapshot(providerId, slotIds) {
      const time = now();
      const current = active.get(providerId);
      return {
        keys: slotIds.length,
        active: slotIds.includes(current) ? current : slotIds[0] || null,
        cooling: slotIds.flatMap((id) => {
          const entry = cooling.get(coolKey(providerId, id));
          return entry && entry.until > time
            ? [{ id, status: entry.status, reason: entry.reason, until: new Date(entry.until).toISOString() }]
            : [];
        }),
      };
    },
  };
}

const keyRotation = createKeyRotation();

function activeKeySlot(provider) {
  const slots = keySlotsFor(provider);
  return slots.find((slot) => slot.id === keyRotation.active(provider.id)) || slots[0];
}

function keyPoolSummary() {
  const pool = readKeyPool();
  const summary = {};
  for (const provider of providers) {
    const slots = keySlotsFor(provider, pool);
    if (slots.length > 1) summary[provider.id] = keyRotation.snapshot(provider.id, slots.map((slot) => slot.id));
  }
  return summary;
}

function appendHeader(headers, name, value) {
  if (Array.isArray(value)) {
    for (const entry of value) headers.append(name, entry);
  } else {
    headers.set(name, value);
  }
}

function buildOfficialHeaders(requestHeaders) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(requestHeaders)) {
    const normalized = name.toLowerCase();
    if (
      requestHopByHopHeaders.has(normalized) ||
      normalized.startsWith("sec-websocket-") ||
      value == null
    ) {
      continue;
    }
    appendHeader(headers, name, value);
  }
  return headers;
}

// 官方 Anthropic API 以 x-api-key 認證，且每個請求都必須帶 anthropic-version；
// 中轉站沿用 Bearer。所有 /messages 請求補上 anthropic-version，對中轉站無害。
export const ANTHROPIC_VERSION = "2023-06-01";
export function isOfficialAnthropic(target) {
  try { return new URL(target).hostname.toLowerCase() === "api.anthropic.com"; } catch { return false; }
}

export function buildCustomHeaders(requestHeaders, apiKey, target = null) {
  const official = target != null && isOfficialAnthropic(target);
  const headers = new Headers(official ? { "x-api-key": apiKey } : { authorization: `Bearer ${apiKey}` });
  if (official || (target != null && /\/messages$/.test(new URL(target).pathname))) {
    headers.set("anthropic-version", ANTHROPIC_VERSION);
  }
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (!customForwardHeaders.has(name.toLowerCase()) || value == null) continue;
    appendHeader(headers, name, value);
  }
  if (!headers.has("accept")) headers.set("accept", "text/event-stream");
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return headers;
}

// --- 第三方上游代為生圖 ---------------------------------------------------------
//
// 部分 Responses 相容中轉站一看到 Codex 用戶端的 User-Agent（Codex Desktop、codex_exec…），
// 就在伺服器端替模型開啟生圖：請求裡沒有任何生圖工具，回應卻直接出現 image_generation_call，
// 並把這一輪的思考深度當成圖片 complexity 送給後端圖片模型。不支援的圖片模型會拒絕，
// 串流中途失敗成「Complexity 'high' is not supported for this image model.」，Codex 重試
// 五次都一樣。換成路由器自己的 User-Agent 後，模型改走 Codex 內建的 image_gen 工具呼叫
// （由 Codex 自己生圖）或 $router-imagegen，其他行為與快取命中不受影響。
//
// 只套用在 Responses 直通；Chat 轉譯與 /messages 沒有伺服器端生圖。只接受 Codex 用戶端
// 的中轉站會回 401／403：同一把 Key 改用原本的 User-Agent 重送一次，成功就記住這家，
// 之後直接沿用原本的 User-Agent。開關存在 upstream-image-guard.json，每次比對內容，不必重啟。
const upstreamImageGuardPath = join(routerDirectory, "upstream-image-guard.json");
let upstreamImageGuardCache = { raw: undefined, enabled: true };

export function upstreamImageGuardEnabled() {
  const raw = readSettingFile(upstreamImageGuardPath);
  if (raw !== upstreamImageGuardCache.raw) {
    let enabled = true;
    if (raw !== null) {
      try { enabled = JSON.parse(raw)?.enabled !== false; } catch { /* 損壞或寫到一半：維持預設開啟。 */ }
    }
    upstreamImageGuardCache = { raw, enabled };
  }
  return upstreamImageGuardCache.enabled;
}

export const ROUTER_USER_AGENT = `codex-model-router/${settings.version || "unknown"}`;
const codexUserAgentProviders = new Set();

export function routerUserAgentBuilder(onFallback = () => {}, base = buildCustomHeaders) {
  const builder = (requestHeaders, apiKey, target) => {
    const headers = base(requestHeaders, apiKey, target);
    headers.set("user-agent", ROUTER_USER_AGENT);
    return headers;
  };
  builder.fallback = base;
  builder.onFallback = onFallback;
  return builder;
}

function responsesHeaderBuilder(provider) {
  if (!provider || !upstreamImageGuardEnabled() || codexUserAgentProviders.has(provider.id)) return buildCustomHeaders;
  stats.upstreamImageGuarded += 1;
  return routerUserAgentBuilder((accepted) => {
    if (!accepted) return;
    codexUserAgentProviders.add(provider.id);
    stats.codexUserAgentFallbacks += 1;
    stats.codexUserAgentProviders = [...codexUserAgentProviders];
  });
}

function filteredResponseHeaders(upstreamHeaders) {
  const headers = {};
  for (const [name, value] of upstreamHeaders) {
    if (!responseHeadersToStrip.has(name.toLowerCase())) headers[name] = value;
  }
  return headers;
}

function authDigest(headers) {
  const authorization = headers.authorization;
  const accountId = headers["chatgpt-account-id"];
  if (
    typeof authorization !== "string" ||
    !authorization.startsWith("Bearer ") ||
    typeof accountId !== "string" ||
    !accountId
  ) {
    return null;
  }
  return createHash("sha256")
    .update(authorization)
    .update("\0")
    .update(accountId)
    .digest("hex");
}

// verified=false 只延長短期快取（寬限期放行時用），不會把寬限期本身往後延。
export function markAuthValidated(headers, { verified = true } = {}) {
  const digest = authDigest(headers);
  if (!digest) return;
  if (verified) {
    lastAuthSuccess.delete(digest);
    lastAuthSuccess.set(digest, Date.now());
    while (lastAuthSuccess.size > maxValidatedAuthDigests) lastAuthSuccess.delete(lastAuthSuccess.keys().next().value);
  }
  // 過期項目只在「同一個摘要再被查一次」時才會被刪。憑證輪替後舊摘要再也不會
  // 被查到，就會一直留著。這裡在成長到上限時掃一次，掃完仍超出就汰換最舊的。
  if (validatedAuthDigests.size >= maxValidatedAuthDigests) {
    const now = Date.now();
    for (const [key, expiresAt] of validatedAuthDigests) {
      if (expiresAt <= now) validatedAuthDigests.delete(key);
    }
    while (validatedAuthDigests.size >= maxValidatedAuthDigests) {
      const oldest = validatedAuthDigests.keys().next().value;
      if (oldest === undefined) break;
      validatedAuthDigests.delete(oldest);
    }
  }
  validatedAuthDigests.delete(digest);
  validatedAuthDigests.set(digest, Date.now() + authValidationTtlMs);
}

export function hasValidatedAuth(headers) {
  const digest = authDigest(headers);
  if (!digest) return false;
  const expiresAt = validatedAuthDigests.get(digest);
  if (!expiresAt || expiresAt <= Date.now()) {
    validatedAuthDigests.delete(digest);
    return false;
  }
  return true;
}

function allowDuringAuthOutage(headers, reason) {
  const digest = authDigest(headers);
  const lastSuccess = digest ? lastAuthSuccess.get(digest) : undefined;
  if (lastSuccess === undefined || Date.now() - lastSuccess > authProbeGraceMs) return false;
  stats.authProbeGraceUsed += 1;
  process.stderr.write(`model-router-auth-probe-grace:${reason}\n`);
  // 探測持續失敗期間，不必每個請求都再等一次逾時。
  markAuthValidated(headers, { verified: false });
  return true;
}

async function validateOfficialAuth(requestHeaders, signal) {
  // API Key 模式的本機 Key 本身就是「呼叫端是這台電腦的 Codex」的證明，不能拿去 chatgpt.com 探測。
  if (isQuotaModeRequest(requestHeaders)) return true;
  if (hasValidatedAuth(requestHeaders)) return true;
  if (!authDigest(requestHeaders)) {
    throw new RouterRequestError(401, "chatgpt_auth_required", "需要 ChatGPT 身份驗證。", "auth_probe");
  }
  let upstream;
  const timeout = AbortSignal.timeout(15000);
  const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stats.lastAuthProbeStatus = null;
  try {
    upstream = await fetch(`${officialBase}/models`, {
      headers: buildOfficialHeaders(requestHeaders),
      redirect: "manual",
      signal: probeSignal,
    });
    await upstream.arrayBuffer();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    stats.authProbeFailures += 1;
    if (allowDuringAuthOutage(requestHeaders, "network")) return true;
    throw Object.assign(new Error("ChatGPT 驗證探測失敗", { cause: error }), { phase: "auth_probe" });
  }
  stats.lastAuthProbeStatus = upstream.status;
  if (upstream.status === 401 || upstream.status === 403) {
    stats.authProbeFailures += 1;
    lastAuthSuccess.delete(authDigest(requestHeaders));
    throw new RouterRequestError(
      upstream.status, "chatgpt_auth_rejected",
      `ChatGPT 身份驗證遭拒（HTTP ${upstream.status}），請檢查登入狀態或帳號權限。`,
      "auth_probe", upstream.status,
    );
  }
  // 缺少 client_version 會回 400，沿用相容處理；服務故障或重新導向不能快取成驗證成功。
  if (!upstream.ok && upstream.status !== 400) {
    stats.authProbeFailures += 1;
    if (allowDuringAuthOutage(requestHeaders, `http-${upstream.status}`)) return true;
    throw new RouterRequestError(
      upstream.status === 429 ? 429 : 503, "auth_probe_unavailable",
      `ChatGPT 驗證服務暫時不可用（HTTP ${upstream.status}），請稍後重試。`,
      "auth_probe", upstream.status,
    );
  }
  markAuthValidated(requestHeaders);
  return true;
}

function rememberRoute(headers, route) {
  for (const headerName of ["thread-id", "session-id"]) {
    const id = headers[headerName];
    if (typeof id !== "string" || !id) continue;
    threadRoutes.delete(id);
    threadRoutes.set(id, route);
  }
  while (threadRoutes.size > maxRememberedThreads) {
    const first = threadRoutes.keys().next().value;
    if (!first) break;
    threadRoutes.delete(first);
  }
}

function rememberedRoute(headers) {
  for (const headerName of ["thread-id", "session-id"]) {
    const id = headers[headerName];
    if (typeof id === "string" && threadRoutes.has(id)) return threadRoutes.get(id);
  }
  return null;
}

// 已刪除的自訂模型只剩選擇器 ID（custom/<名稱>-<8 碼雜湊>）可辨認；錯誤訊息用去掉雜湊的名稱。
export function customModelLabel(slug) {
  if (typeof slug !== "string") return "";
  const label = slug.replace(/^custom\//, "").replace(/-[0-9a-f]{8}$/, "").slice(0, 80);
  return label || slug.slice(0, 80);
}

function chooseRoute(headers, body) {
  if (typeof body?.model === "string" && routeMap.has(body.model)) {
    return routeMap.get(body.model);
  }
  if (typeof body?.model === "string" && body.model.startsWith("custom/")) {
    throw new RouterRequestError(
      404, "custom_model_not_configured",
      `自訂模型「${customModelLabel(body.model)}」已從路由器移除或尚未配置。請在這個任務的模型選單改選現有模型再重送，不必開新任務；仍要使用它請重新添加。`,
      "routing",
    );
  }
  if (typeof body?.model === "string") return null;
  return rememberedRoute(headers);
}

function fallbackEffort(efforts) {
  for (const effort of ["max", "xhigh", "high", "medium", "low"]) {
    if (efforts.includes(effort)) return effort;
  }
  return null;
}

function nativePersistent(route) {
  // 安裝器只對符合條件的 Responses 模型提供 native，轉送時不依賴供應商名稱。
  return route?.modeEfforts?.persistent === "native" && !route.translate && !route.transport &&
    !route.fixedReasoning && !route.stripReasoning;
}

function carriesPersistentEffort(body) {
  return body.reasoning?.effort === "disabled" || (Array.isArray(body.input) &&
    body.input.some(item => item?.type === "configuration_update" && item.reasoning?.effort === "disabled"));
}

// 只記住原生被拒、改用一般檔位成功的組合。命中不延長期限，到期由下一筆實際請求再試。
// 檔案只存雜湊與到期時間，換 Key（含備用 Key）、端點或上游模型就各自判斷。
const persistentFallbackPath = join(routerDirectory, "persistent-fallback.json");
const persistentFallbackTtlMs = 24 * 60 * 60 * 1000;
const maxPersistentFallbacks = 256;
const persistentFallbacks = new Map();

function persistentFallbackValid(until, now = Date.now()) {
  return Number.isSafeInteger(until) && now < until && until <= now + persistentFallbackTtlMs;
}

try {
  const entries = JSON.parse(readSettingFile(persistentFallbackPath) || "{}");
  for (const [key, until] of Object.entries(entries).slice(-maxPersistentFallbacks)) {
    if (/^[0-9a-f]{64}$/.test(key) && persistentFallbackValid(until)) persistentFallbacks.set(key, until);
  }
} catch { /* 快取損壞時重新嘗試原生請求。 */ }

function rememberPersistentFallback(key) {
  const now = Date.now();
  if (persistentFallbackValid(persistentFallbacks.get(key), now)) return;
  for (const [id, until] of persistentFallbacks) {
    if (!persistentFallbackValid(until, now)) persistentFallbacks.delete(id);
  }
  persistentFallbacks.set(key, now + persistentFallbackTtlMs);
  if (persistentFallbacks.size > maxPersistentFallbacks) persistentFallbacks.delete(persistentFallbacks.keys().next().value);
  const temporary = persistentFallbackPath + "." + randomBytes(8).toString("hex");
  try {
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(persistentFallbacks)), { mode: 0o600, flag: "wx" });
    renameSync(temporary, persistentFallbackPath);
  } catch {
    try { unlinkSync(temporary); } catch { /* 檔案不可寫時仍沿用記憶體快取。 */ }
  }
}

// 不同閘道可能只回傳欄位名稱和合法選項，或用 detail[].loc 指出錯誤欄位。
export function persistentEffortRejected(status, text) {
  if (status !== 400 && status !== 422) return false;
  let payload;
  try { payload = JSON.parse(text); } catch { /* 純文字錯誤 */ }
  const error = payload?.error ?? payload ?? text;
  const errors = Array.isArray(error?.detail) ? error.detail : [error];
  return errors.some(item => {
    const param = item?.param || (Array.isArray(item?.loc) ? item.loc.join(".") : "");
    const message = String(item?.message ?? item?.msg ?? item?.detail ?? item);
    if (param ? !/(?:^|\.)reasoning[._]effort$/i.test(param) : !/reasoning[._ ]effort/i.test(message)) return false;
    const code = item?.code || item?.type;
    if (param && ["invalid_value", "unsupported_value", "literal_error", "enum"].includes(code)) return true;
    return (/\bdisabled\b/i.test(message) || item?.input === "disabled" || /supported values|must be one of|expected one of/i.test(message)) &&
      /invalid|unsupported|not supported|not allowed|not one of|must be|supported values|expected one of|unknown variant|不支[援持]/i.test(message);
  });
}

// 部分閘道用 HTTP 200 的第一筆事件回報參數錯誤。只查看開頭，任何正常事件都交回原串流。
// 不另送偵測請求，不因限流、逾時、部分輸出或工具錯誤重播整輪。
async function nativePersistentRejected(upstream) {
  const { status } = upstream;
  const type = upstream.headers.get("content-type") || "";
  const stream = type.includes("text/event-stream");
  if (status !== 400 && status !== 422 && !(status === 200 && (stream || type.includes("application/json")))) return false;
  const reader = upstream.clone().body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      if (pending.length > 16384) return false;
      if (stream) {
        const blocks = pending.split(/\r?\n\r?\n/);
        pending = done ? "" : blocks.pop();
        const data = blocks.map(sseData).find(Boolean);
        if (!data && !done) continue;
        pending = data || "";
      } else if (!done) continue;
      if (status !== 200) return persistentEffortRejected(status, pending);
      const event = JSON.parse(pending);
      if (event?.type && !["error", "response.failed"].includes(event.type)) return false;
      const failed = event?.response ?? event;
      if (!failed?.error || failed.output?.length) return false;
      return persistentEffortRejected(event.status_code ?? failed.error.status ?? 400, JSON.stringify(failed));
    }
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

// 每次換 Key 都從原始請求重新判斷。後續的歷史修復必須看最後一把 Key 實際送出的內容。
async function sendPersistentRequest(key, send, route, attempt) {
  const cached = persistentFallbackValid(persistentFallbacks.get(key));
  if (cached) {
    stats.persistentFallbackCacheHits += 1;
  } else {
    attempt.sent = attempt.original;
    stats.lastForwardedReasoningEffort = attempt.sent.reasoning?.effort ?? null;
    const upstream = await send();
    if (!await nativePersistentRejected(upstream)) return upstream;
    void upstream.body?.cancel().catch(() => {});
    stats.persistentFallbackRetries += 1;
  }
  const modeEfforts = { ...route.modeEfforts, persistent: fallbackEffort(route.efforts) };
  attempt.sent = rewriteCustomReasoning(attempt.original, { ...route, modeEfforts });
  stats.lastForwardedReasoningEffort = attempt.sent.reasoning?.effort ?? null;
  const buffer = Buffer.from(JSON.stringify(attempt.sent));
  if (upstreamRequestTooLarge(buffer.length, maxRelayRequestBytes)) {
    return oversizeResponse(buffer.length, maxRelayRequestBytes);
  }
  const fallback = await send(buffer);
  // 200 仍可能是錯誤串流。沿用下游解析器，只在完整回應成功時記住，不延遲首段輸出。
  if (!cached && fallback.ok) attempt.onCompleted = () => rememberPersistentFallback(key);
  return fallback;
}

// A configuration_update with only reasoning.effort is a Codex control item.
// Keep other shapes in input for the bridge's normal unsupported-item validation.
export function resolveReasoningUpdates(body) {
  if (!Array.isArray(body.input) || !body.input.some(item => item?.type === "configuration_update")) return body;
  let lastEffort;
  const input = body.input.filter(item => {
    if (item?.type !== "configuration_update" ||
        !Object.keys(item).every(key => ["type", "id", "reasoning"].includes(key)) ||
        !item.reasoning || Object.keys(item.reasoning).length !== 1 ||
        typeof item.reasoning.effort !== "string") return true;
    lastEffort = item.reasoning.effort;
    return false;
  });
  if (lastEffort === undefined) return body;
  return { ...body, input, reasoning: { effort: lastEffort, ...body.reasoning } };
}

export function rewriteCustomBody(body, route) {
  const rewritten = rewriteCustomReasoning(body, route);
  rewritten.model = route.upstreamModel;
  // service_tier 只轉送給確認支援 Fast 的路由（Claude CLI 另外在轉送時讀取）。其他上游
  // 可能直接拒收不認得的等級，例如 Codex 全域設定了 service_tier 時。
  if (rewritten.service_tier !== undefined && route.transport !== "claude-cli") {
    if (route.fast === true && route.translate !== "anthropic") {
      if (rewritten.service_tier === "priority") stats.customFastRequests += 1;
    } else {
      delete rewritten.service_tier;
      stats.serviceTierStripped += 1;
    }
  }
  return rewritten;
}

function rewriteCustomReasoning(body, route) {
  const rewritten = { ...body };
  const requestedEffort = body?.reasoning?.effort;
  if (route.fixedReasoning && body?.reasoning && typeof body.reasoning === "object") {
    const { effort: _effort, ...reasoning } = body.reasoning;
    if (Object.keys(reasoning).length) rewritten.reasoning = reasoning;
    else delete rewritten.reasoning;
    if (requestedEffort !== undefined) stats.reasoningRewrites += 1;
    return rewritten;
  }
  if (route.stripReasoning || route.efforts.length === 0) {
    delete rewritten.reasoning;
    if (body?.reasoning) stats.reasoningRewrites += 1;
    return rewritten;
  }
  // Codex 通常已把 Ultra 換成目錄指定的深度，Persistent 則在 Responses 線上使用 disabled。
  // 也接受直接指定模式的客戶端。一般檔位（包括和 Ultra 同深度的請求）照舊。
  const modeEffort = (value) => {
    const mapped = value === "ultra" ? route.modeEfforts?.ultra
      : value === "persistent" || value === "disabled" ? route.modeEfforts?.persistent : null;
    if (mapped === "native") return nativePersistent(route) ? "disabled" : fallbackEffort(route.efforts);
    return mapped && route.efforts.includes(mapped) ? mapped : null;
  };
  // 原生 Responses 保留 configuration_update 及其位置；Chat 和 Claude 已在轉譯前取出最後一筆。
  if (route.modeEfforts && Array.isArray(body.input)) {
    for (const [index, item] of body.input.entries()) {
      if (item?.type !== "configuration_update") continue;
      const effort = modeEffort(item.reasoning?.effort);
      if (!effort || effort === item.reasoning.effort) continue;
      if (rewritten.input === body.input) rewritten.input = body.input.slice();
      rewritten.input[index] = { ...item, reasoning: { ...item.reasoning, effort } };
      stats.reasoningRewrites += 1;
    }
  }
  if (requestedEffort && !route.efforts.includes(requestedEffort)) {
    const effort = modeEffort(requestedEffort) || fallbackEffort(route.efforts);
    if (effort === requestedEffort) return rewritten;
    rewritten.reasoning = effort ? { ...body.reasoning, effort } : undefined;
    stats.reasoningRewrites += 1;
  }
  return rewritten;
}

// Codex 只設定一個 base URL，凡是送到這裡而路由器沒有特別處理的路徑，本來就都是
// 要給官方後端的：網路查詢走 POST /v1/alpha/search，筆記與歷史走
// /v1/alpha/notes/v2/* 與 /v1/alpha/history/v2/*。原本一律回 404，等於把這幾組
// 功能整組打掉，而且失敗得很安靜——只有呼叫端看得到那個 404。
//
// 這裡不自己驗證身分，原樣轉送即可：官方後端本來就會自己判斷。
async function proxyToOfficial(request, response, incomingUrl) {
  if (isQuotaModeRequest(request.headers)) throw rejectQuotaModeOfficial();
  let body = decodeRequestBody(await readRequestBody(request), request.headers["content-encoding"]);
  if (request.method === "POST" && isSearchPath(incomingUrl.pathname)) {
    const rewrite = rewriteSearchModel(body, () => officialSearchModel(readSearchCatalog(), configuredSearchModel()));
    if (rewrite) {
      // content-encoding 在 requestHopByHopHeaders 裡不會轉送，content-length 由 fetch 重新計算，
      // 所以直接送出解壓後重新序列化的明文即可。
      body = rewrite.body;
      stats.searchModelRewrites += 1;
      process.stderr.write(`model-router-search-model-rewrite:${JSON.stringify({ from: rewrite.from, to: rewrite.to })}\n`);
    }
  }
  const controller = new AbortController();
  response.on("close", () => { if (!response.writableFinished) controller.abort(); });
  const init = {
    method: request.method,
    headers: buildOfficialHeaders(request.headers),
    redirect: "manual",
    signal: controller.signal,
  };
  if (body.length > 0) init.body = body;
  const upstream = await fetch(targetUrl(false, incomingUrl), init);
  stats.officialPassthroughs += 1;
  stats.lastOfficialStatus = upstream.status;
  await streamUpstream(upstream, response);
}

// --- 網頁搜尋的模型欄位 -------------------------------------------------------------
//
// Codex 的網頁搜尋（web.run 的 search / open）是 POST /v1/alpha/search，JSON body 頂層帶著
// 目前聊天的模型 slug。聊天選了 custom/ 模型時，官方後端不認得這個 slug，整組搜尋都回
// 400 Invalid model ID；隱藏官方模型時使用者只能選 custom/，搜尋就一定壞掉。
// 這裡只把 custom/ 換成官方模型，其他欄位與官方 slug 原樣轉送。
// notes / history（/v1/alpha/notes/v2/*、/v1/alpha/history/v2/*）的 body 只有工具參數與
// context（session_id、current_agent_name），不帶模型，不需要改寫。
export const SEARCH_MODEL_EXCLUDED = new Set(["codex-auto-review"]);

export function isSearchPath(pathname) {
  return /\/alpha\/search\/?$/.test(String(pathname || ""));
}

// 安裝器和路由器是獨立的單檔模組。兩邊都從已按 priority 排序的官方模型中挑最新版 Sol。
function automaticSearchModel(options) {
  const sol = options.filter(({ slug }) => /^gpt-\d+(?:\.\d+)*-sol$/.test(slug));
  sol.sort((a, b) => b.slug.localeCompare(a.slug, "en", { numeric: true }));
  return (sol[0] ?? options[0])?.slug ?? null;
}

// 手動指定的官方模型優先。沒有 Sol 時沿用官方目錄的 priority 順序。
export function officialSearchModel(catalog, preferred = null) {
  const chosen = typeof preferred === "string" ? preferred.trim() : "";
  if (chosen && !chosen.startsWith("custom/")) return chosen;
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const rank = (model) => (Number.isFinite(model.priority) ? model.priority : Number.POSITIVE_INFINITY);
  const candidates = models.filter((model) => typeof model?.slug === "string" && model.slug &&
    !model.slug.startsWith("custom/") && !SEARCH_MODEL_EXCLUDED.has(model.slug));
  candidates.sort((a, b) => rank(a) - rank(b));
  return automaticSearchModel(candidates);
}

// body 是解壓後的明文。只有 JSON 物件且 model 以 custom/ 開頭、又挑得到官方模型時才改寫；
// 其他情況回傳 null，呼叫端原樣轉送。pickModel 延後到確定要改寫時才呼叫，避免每次都讀目錄。
export function rewriteSearchModel(body, pickModel) {
  if (!body || body.length === 0) return null;
  let parsed;
  try { parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body)); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (typeof parsed.model !== "string" || !parsed.model.startsWith("custom/")) return null;
  const to = pickModel();
  if (typeof to !== "string" || !to || to.startsWith("custom/")) return null;
  return { body: Buffer.from(JSON.stringify({ ...parsed, model: to }), "utf8"), from: parsed.model, to };
}

// settings.json 每次重讀：管理頁改了搜尋模型，不必重新啟動路由器。
function configuredSearchModel() {
  try { return JSON.parse(readFileSync(settingsPath, "utf8")).searchModel ?? null; }
  catch { return settings.searchModel ?? null; }
}

// models.json 有一兩 MB，依修改時間與大小快取，目錄同步改寫後下一次搜尋自動重讀。
let searchCatalogCache = { key: null, catalog: null };
function readSearchCatalog() {
  try {
    const info = statSync(settings.catalogPath);
    const key = `${info.mtimeMs}:${info.size}`;
    if (key !== searchCatalogCache.key) {
      searchCatalogCache = { key, catalog: JSON.parse(readFileSync(settings.catalogPath, "utf8")) };
    }
    return searchCatalogCache.catalog;
  } catch {
    return null;
  }
}

export function targetUrl(custom, incomingUrl, provider = primaryProvider) {
  const path = incomingUrl.pathname.startsWith("/v1/")
    ? incomingUrl.pathname.slice(3)
    : incomingUrl.pathname;
  const base = custom ? provider.apiRoot : officialBase;
  return new URL(`${base}${path}${incomingUrl.search}`);
}

export async function streamUpstream(upstream, response, history = null, responsesStream = false) {
  response.writeHead(upstream.status, filteredResponseHeaders(upstream.headers));
  if (!upstream.body) {
    response.end();
    return;
  }
  let sawTerminal = false;
  let upstreamError = null;
  const observe = (responsesStream || history) && upstream.ok && upstream.headers.get("content-type")?.includes("text/event-stream")
    ? observeResponsesSse((event) => {
      if (isTerminalEvent(event)) { sawTerminal = true; response.routerTerminalSent = true; }
      else if (event?.type === "error") upstreamError = event;
      rememberHistoryEvent(history, event);
    })
    : null;
  response.routerResponsesStream = Boolean(observe);
  let jsonChunks = history && upstream.ok && !observe ? [] : null;
  let jsonBytes = 0;
  for await (const chunk of upstream.body) {
    observe?.write(chunk);
    if (jsonChunks) {
      jsonBytes += chunk.length;
      if (jsonBytes > maxHistoryBytes) jsonChunks = null;
      else jsonChunks.push(Buffer.from(chunk));
    }
    if (!response.write(chunk)) await once(response, "drain");
  }
  observe?.finish();
  if (observe && !sawTerminal) {
    let event;
    if (upstreamError) event = responseFailedFromErrorEvent(upstreamError);
    else {
      noteTruncatedStream();
      event = responseFailedEvent("upstream_stream_truncated", truncatedStreamMessage);
    }
    response.write("\n\nevent: response.failed\ndata: " + JSON.stringify(event) + "\n\n");
    response.routerTerminalSent = true;
  }
  if (jsonChunks) {
    try {
      const result = JSON.parse(Buffer.concat(jsonChunks).toString("utf8"));
      if (result.status === "completed" || result.status === "incomplete") {
        rememberHistoryEvent(history, { type: `response.${result.status}`, response: result });
      }
    } catch { /* 非 Responses JSON 不作歷史保存，仍原樣回傳。 */ }
  }
  response.end();
}

// 單把 Key 的一次請求。上游回 401／403 時重讀這把 Key（可能剛在管理頁換過）；
// 只有內容真的變了才重送，Key 本身無效時不會白白多打一次。
async function fetchWithKeySlot(provider, slot, target, headers, body, signal, {
  route, headerBuilder = buildCustomHeaders, usage, persistent, webSocket = null,
}) {
  const send = (apiKey, builder = headerBuilder) => {
    const submit = async (payload = body) => {
      const outgoing = builder(headers, apiKey, target);
      // WebSocket 沒接手（未啟用、冷卻中、連不上）時回 null，且上游沒有任何輸出送到 Codex。
      if (webSocket) {
        const response = await sendCustomWebSocket(webSocket, target, outgoing, payload, signal, usage);
        // 轉譯模型的 HTTP 回退要由呼叫端重新產生 /messages 或 /chat/completions。
        if (response || webSocket.only) return response;
      }
      return sendCustomRequest(usage, target, outgoing, payload, signal);
    };
    if (!persistent) return submit();
    const key = createHash("sha256").update(JSON.stringify([
      provider.id, provider.apiRoot, target.pathname, route.upstreamModel, apiKey,
    ])).digest("hex");
    return sendPersistentRequest(key, submit, route, persistent);
  };
  let apiKey;
  try {
    apiKey = await getApiKey(provider, false, slot);
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { keyReadFailed: true });
  }
  let upstream = await send(apiKey);
  if (!upstream) return null;
  if ((upstream.status === 401 || upstream.status === 403) && headerBuilder.fallback) {
    // 換了 User-Agent 被拒：先用原本的 User-Agent 重送，Key 本身沒問題時就不必動到 Key 輪替。
    await upstream.arrayBuffer().catch(() => {});
    const guarded = headerBuilder;
    headerBuilder = guarded.fallback;
    upstream = await send(apiKey, headerBuilder);
    if (!upstream) return null;
    guarded.onFallback?.(upstream.status !== 401 && upstream.status !== 403);
  }
  if (upstream.status !== 401 && upstream.status !== 403) return upstream;
  let reloaded;
  try { reloaded = await getApiKey(provider, true, slot); } catch { return upstream; }
  if (reloaded === apiKey) return upstream;
  await upstream.arrayBuffer().catch(() => {});
  return send(reloaded);
}

// 區分模型無權存取與端點不存在。只檢查小型 HTTP 404 錯誤，原回應仍可交給呼叫端。
async function rejectsUpstreamModel(upstream) {
  const reader = upstream.clone().body?.getReader();
  if (!reader) return false;
  try {
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) return false;
      chunks.push(value);
    }
    const { error } = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
    return [error, error?.code, error?.type, error?.message].includes("model_not_found");
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function fetchCustom(provider, target, headers, body, signal, options = {}) {
  const { route } = options;
  const send = slot => fetchWithKeySlot(provider, slot, target, headers, body, signal, options);
  const model = route?.upstreamModel;
  const slots = keySlotsForModel(keySlotsFor(provider), model, route?.preferredKeyId);
  const preferred = slots.find((slot) => slot.id === route?.preferredKeyId);
  if (model && (preferred || slots[0]?.id !== PRIMARY_KEY_SLOT)) stats.keyModelRoutes += 1;
  if (slots.length === 1) return send(slots[0]);
  const bySlot = new Map(slots.map((slot) => [slot.id, slot]));
  const order = keyRotation.order(provider.id, slots.map((slot) => slot.id), preferred?.id);
  let modelRejected = false;
  for (let index = 0; index < order.length; index += 1) {
    const slot = bySlot.get(order[index]);
    const hasNext = index + 1 < order.length;
    let upstream;
    try {
      upstream = await send(slot);
    } catch (error) {
      // 讀不到這把 Key（被刪掉、密文檔損壞）：當作被拒，換下一把；連線錯誤照常往外拋。
      if (!error?.keyReadFailed || !hasNext) throw error;
      keyRotation.fail(provider.id, slot.id, 401);
      stats.keyReadFailures += 1;
      continue;
    }
    if (!upstream) return null;
    if (KEY_ROTATION_STATUSES.has(upstream.status)) {
      keyRotation.fail(provider.id, slot.id, upstream.status, parseRetryAfter(upstream.headers.get("retry-after")));
      if (!hasNext) return upstream;
    } else if (hasNext && model && upstream.status === 404 && await rejectsUpstreamModel(upstream)) {
      // 同一把 Key 可能仍可使用其他模型，這個 404 不應造成整家供應商的 Key 冷卻。
      modelRejected = true;
    } else {
      if (upstream.status < 400) keyRotation.succeed(provider.id, slot.id, { makeActive: !preferred && !modelRejected });
      return upstream;
    }
    await upstream.arrayBuffer().catch(() => {});
    stats.keyRotations += 1;
    stats.lastKeyRotation = {
      at: new Date().toISOString(), provider: provider.id, from: slot.id, to: order[index + 1], status: upstream.status,
    };
  }
  throw new Error("沒有可用的 API Key");
}

// 代理間訊息（agent_message）裡被標成 encrypted_content、其實是明文的內容，改成 input_text：
// 非 OpenAI 模型派工時 Codex 會把明文放進加密欄位，原樣送往 Responses 上游會被當成壞掉的密文，
// 送給其他模型也讀不到。真正的 OpenAI 密文（gAAAAA…）保持不動。沒有改動時回傳同一個物件。
export function plaintextAgentPayloads(body) {
  if (!Array.isArray(body?.input) || !body.input.some((item) => item?.type === "agent_message")) return body;
  let changed = false;
  const input = body.input.map((item) => {
    if (item?.type !== "agent_message" || !Array.isArray(item.content)) return item;
    let itemChanged = false;
    const content = item.content.map((part) => {
      if (part?.type !== "encrypted_content") return part;
      const text = agentPayloadText(part);
      if (text == null) return part;
      itemChanged = true;
      return { type: "input_text", text };
    });
    if (!itemChanged) return item;
    changed = true;
    stats.agentPlaintextPayloads += 1;
    return { ...item, content };
  });
  return changed ? { ...body, input } : body;
}

// --- 換模型時清掉舊工具定義 -------------------------------------------------------
//
// Codex 換模型時會把工具清單（additional_tools）整份再送一次，並用開發者訊息宣告哪些舊工具
// 不再可用，但舊清單仍留在歷史裡，之後每一輪都跟著重送。換模型那一輪新模型本來就沒有快取，
// 這時拿掉已被重新定義或宣告不可用的舊定義，不會多打斷一次快取。同一個模型中途補送清單
// （例如外掛晚連上）不處理：舊清單在歷史最前面，拿掉會讓已命中的快取前綴整段失效。
//
// 只認 Codex 的固定格式。換模型的標記是開頭為 MODEL_SWITCH_MARKER 的開發者訊息；同模型時
// Codex 也會送 <model_instructions>（只寫「replace the previous base instructions」），那種
// 不算。標記前後相連的開場項目（開發者訊息、additional_tools、環境資訊）是這次換模型的更新，
// 只清掉更早的定義。歷史裡呼叫過的工具即使宣告不可用也保留定義，讓每筆舊呼叫都還有對應工具；
// 被重新定義的工具一律保留最新那份。巢狀命名空間與無法辨識的格式原樣保留。
const MODEL_SWITCH_MARKER = "<model_instructions>\nThe current model is ";
const UNAVAILABLE_NAMESPACES_HEADER = "The following namespaces are no longer available.";
const UNAVAILABLE_TOOLS_HEADER = "The following tools are no longer available.";

function plainMessageText(item) {
  if (!item || (item.type !== undefined && item.type !== "message")) return "";
  if (typeof item.content === "string") return item.content;
  if (!Array.isArray(item.content)) return "";
  return item.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
}

function isSwitchContextItem(item) {
  if (item?.type === "additional_tools" || item?.type === "configuration_update") return true;
  if (item?.type !== undefined && item?.type !== "message") return false;
  if (item?.role === "developer" || item?.role === "system") return true;
  return item?.role === "user" && plainMessageText(item).trimStart().startsWith("<environment_context>");
}

// 標題那一行之後連續的「- 名稱」才算清單，遇到空行或其他文字就結束。
export function listedUnavailableNames(text, header) {
  const index = typeof text === "string" ? text.indexOf(header) : -1;
  if (index < 0) return [];
  const names = [];
  for (const line of text.slice(index).split("\n").slice(1)) {
    const match = /^- ([A-Za-z0-9_.-]{1,200})\s*$/.exec(line);
    if (!match) break;
    names.push(match[1]);
  }
  return names;
}

function toolDefinitionKeys(item) {
  const keys = [];
  for (const tool of item?.tools || []) {
    if (tool?.type === "namespace") {
      if (typeof tool.name !== "string" || !Array.isArray(tool.tools)) continue;
      for (const child of tool.tools) {
        if (child?.type !== "namespace" && typeof child?.name === "string") keys.push(`${tool.name}.${child.name}`);
      }
    } else if (typeof tool?.name === "string") {
      keys.push(`${tool.namespace || "functions"}.${tool.name}`);
    }
  }
  return keys;
}

export function pruneSwitchedToolDefinitions(body) {
  const unchanged = { body, removed: 0, chars: 0 };
  const input = body?.input;
  if (!Array.isArray(input) || !input.some((item) => item?.type === "additional_tools")) return unchanged;
  const events = [];
  for (let index = 0; index < input.length; index += 1) {
    const marker = input[index];
    if ((marker?.role !== "developer" && marker?.role !== "system") ||
        !plainMessageText(marker).startsWith(MODEL_SWITCH_MARKER)) continue;
    let start = index;
    while (start > 0 && isSwitchContextItem(input[start - 1])) start -= 1;
    let end = index;
    while (end + 1 < input.length && isSwitchContextItem(input[end + 1])) end += 1;
    const event = { start, redefined: new Set(), namespaces: new Set(), tools: new Set() };
    for (let position = start; position <= end; position += 1) {
      const item = input[position];
      if (item?.type === "additional_tools") {
        for (const key of toolDefinitionKeys(item)) event.redefined.add(key);
        continue;
      }
      const text = plainMessageText(item);
      for (const name of listedUnavailableNames(text, UNAVAILABLE_NAMESPACES_HEADER)) event.namespaces.add(name);
      for (const name of listedUnavailableNames(text, UNAVAILABLE_TOOLS_HEADER)) event.tools.add(name);
    }
    if (start > 0 && (event.redefined.size || event.namespaces.size || event.tools.size)) events.push(event);
    index = end;
  }
  if (!events.length) return unchanged;

  // 沒帶 namespace 的呼叫（functions 底下的工具）視為任何命名空間的同名工具都被用過。
  const referenced = new Set();
  for (const item of input) {
    if (typeof item?.type === "string" && item.type.endsWith("_call") && typeof item.name === "string") {
      referenced.add(`${typeof item.namespace === "string" && item.namespace ? item.namespace : "*"}.${item.name}`);
    }
  }
  const isReferenced = (namespace, name) => referenced.has(`${namespace}.${name}`) || referenced.has(`*.${name}`);
  const superseded = (position, namespace, name) => events.some((event) => event.start > position && (
    event.redefined.has(`${namespace}.${name}`) ||
    ((event.namespaces.has(namespace) || event.tools.has(`${namespace}.${name}`)) && !isReferenced(namespace, name))));

  let removed = 0;
  let chars = 0;
  const output = [];
  input.forEach((item, position) => {
    if (item?.type !== "additional_tools" || !Array.isArray(item.tools)) {
      output.push(item);
      return;
    }
    const tools = [];
    let itemChanged = false;
    for (const tool of item.tools) {
      if (tool?.type === "namespace") {
        if (typeof tool.name !== "string" || !Array.isArray(tool.tools)) {
          tools.push(tool);
          continue;
        }
        const kept = tool.tools.filter((child) => child?.type === "namespace" || typeof child?.name !== "string" ||
          !superseded(position, tool.name, child.name));
        if (kept.length === tool.tools.length) {
          tools.push(tool);
          continue;
        }
        removed += tool.tools.length - kept.length;
        itemChanged = true;
        if (kept.length) tools.push({ ...tool, tools: kept });
      } else if (typeof tool?.name === "string" && superseded(position, tool.namespace || "functions", tool.name)) {
        removed += 1;
        itemChanged = true;
      } else {
        tools.push(tool);
      }
    }
    if (!itemChanged) {
      output.push(item);
      return;
    }
    const next = tools.length ? { ...item, tools } : null;
    chars += JSON.stringify(item).length - (next ? JSON.stringify(next).length : 0);
    if (next) output.push(next);
  });
  return removed ? { body: { ...body, input: output }, removed, chars } : unchanged;
}

let hotSettingsCache = { raw: null, value: settings };
function readHotSettings() {
  const raw = readSettingFile(settingsPath);
  if (raw === null) return settings;
  if (raw !== hotSettingsCache.raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        hotSettingsCache = { raw, value: parsed };
      }
    } catch { /* 設定檔損壞或寫入中途時沿用上次有效值。 */ }
  }
  return hotSettingsCache.value;
}

// --- 官方額度耗盡前保護（防 Codex 鎖死成 Luna Reserve）---------------------------
//
// 新版 Codex 在官方 5 小時或週額度達 100% 時會直接鎖住發送鍵或收斂成 Luna Reserve，
// 連同選單裡的第三方模型也無法送出。官方每次回應原本就帶 x-codex-* 標頭，
// 正常路徑零額外請求；只有在冷啟動、逾時（5 分鐘）或視窗重置後才查一次 wham/usage。
// 查不到時永遠 fail-open，不會誤擋正常對話。
const QUOTA_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const QUOTA_LOOKUP_TIMEOUT_MS = 5000;
const QUOTA_MAX_ACCOUNTS = 256;
const FIVE_HOUR_MINUTES = 300;
const WEEKLY_MINUTES = 10080;
export const DEFAULT_QUOTA_PROTECTION = Object.freeze({
  enabled: false,
  fiveHourThreshold: 95,
  weeklyThreshold: 98,
});

export function normalizeQuotaProtection(raw) {
  const clamp = (value, fallback) => {
    const num = Number(value);
    return Number.isInteger(num) && num >= 1 && num <= 99 ? num : fallback;
  };
  return {
    enabled: raw?.enabled === true,
    fiveHourThreshold: clamp(raw?.fiveHourThreshold, DEFAULT_QUOTA_PROTECTION.fiveHourThreshold),
    weeklyThreshold: clamp(raw?.weeklyThreshold, DEFAULT_QUOTA_PROTECTION.weeklyThreshold),
  };
}

function quotaProtectionSetting() {
  const current = readHotSettings();
  return normalizeQuotaProtection(current.quotaProtection ?? settings.quotaProtection);
}

const officialQuotaCache = new Map();
let latestObservedOfficialQuota = null;

export function resetOfficialQuotaCache() {
  officialQuotaCache.clear();
  latestObservedOfficialQuota = null;
}

function headerLookup(headers) {
  if (!headers) return () => null;
  if (typeof headers === "string") {
    const map = new Map();
    for (const line of headers.split(/\r?\n/).slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      map.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
    return (name) => map.get(name.toLowerCase()) ?? null;
  }
  if (typeof headers.get === "function") return (name) => headers.get(name);
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
  return (name) => {
    const value = map.get(name.toLowerCase());
    return value == null ? null : String(value);
  };
}

export function parseOfficialQuotaHeaders(headers, nowMs = Date.now()) {
  const get = headerLookup(headers);
  const nowSec = Math.floor(nowMs / 1000);
  const active = String(get("x-codex-active-limit") || "").trim();
  const prefixes = active && active !== "codex" ? [active, "codex"] : ["codex"];
  for (const prefix of prefixes) {
    let reported = false;
    const snapshot = { fiveHour: null, weekly: null, observedAt: nowMs };
    for (const slot of ["primary", "secondary"]) {
      const rawUsed = get(`x-${prefix}-${slot}-used-percent`);
      if (rawUsed == null || !String(rawUsed).trim()) continue;
      const used = Number(String(rawUsed).trim());
      reported = true;
      if (!Number.isFinite(used) || used < 0) continue;
      const minutes = Number(String(get(`x-${prefix}-${slot}-window-minutes`) || "").trim());
      const target = minutes === FIVE_HOUR_MINUTES ? "fiveHour" : minutes === WEEKLY_MINUTES ? "weekly" : null;
      if (!target) continue;
      const rawResetAt = get(`x-${prefix}-${slot}-reset-at`);
      const rawResetAfter = get(`x-${prefix}-${slot}-reset-after-seconds`);
      let resetsAt = null;
      if (rawResetAt != null && String(rawResetAt).trim()) {
        const parsed = Number(String(rawResetAt).trim());
        if (Number.isFinite(parsed) && parsed > 0) resetsAt = Math.floor(parsed);
      } else if (rawResetAfter != null && String(rawResetAfter).trim()) {
        const after = Number(String(rawResetAfter).trim());
        if (Number.isFinite(after) && after >= 0) resetsAt = nowSec + Math.floor(after);
      }
      snapshot[target] = { usedPercent: used, resetsAt };
    }
    if (reported) return snapshot;
  }
  return null;
}

export function parseOfficialQuotaPayload(payload, nowMs = Date.now()) {
  const rateLimit = payload?.rate_limit || payload?.rateLimit || payload;
  if (!rateLimit || typeof rateLimit !== "object") return null;
  const nowSec = Math.floor(nowMs / 1000);
  const snapshot = { fiveHour: null, weekly: null, observedAt: nowMs };
  let found = false;
  for (const win of [rateLimit.primary_window, rateLimit.secondary_window, rateLimit.primaryWindow, rateLimit.secondaryWindow]) {
    if (!win || typeof win !== "object") continue;
    const used = Number(win.used_percent ?? win.usedPercent);
    if (!Number.isFinite(used) || used < 0) continue;
    const seconds = Number(win.limit_window_seconds ?? win.limitWindowSeconds);
    const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds / 60) : Number(win.window_minutes ?? win.windowMinutes);
    const target = minutes === FIVE_HOUR_MINUTES ? "fiveHour" : minutes === WEEKLY_MINUTES ? "weekly" : null;
    if (!target) continue;
    let resetsAt = null;
    const rawResetAt = win.reset_at ?? win.resetAt;
    const rawResetAfter = win.reset_after_seconds ?? win.resetAfterSeconds;
    if (Number.isFinite(Number(rawResetAt)) && Number(rawResetAt) > 0) resetsAt = Math.floor(Number(rawResetAt));
    else if (Number.isFinite(Number(rawResetAfter)) && Number(rawResetAfter) >= 0) resetsAt = nowSec + Math.floor(Number(rawResetAfter));
    snapshot[target] = { usedPercent: used, resetsAt };
    found = true;
  }
  return found ? snapshot : null;
}

function quotaSnapshotFresh(snapshot, nowMs = Date.now()) {
  if (!snapshot) return false;
  if (nowMs - snapshot.observedAt >= QUOTA_SNAPSHOT_TTL_MS) return false;
  const nowSec = Math.floor(nowMs / 1000);
  for (const win of [snapshot.fiveHour, snapshot.weekly]) {
    if (win?.resetsAt != null && win.resetsAt <= nowSec) return false;
  }
  return true;
}

function storeOfficialQuotaSnapshot(accountKey, snapshot) {
  if (!accountKey || !snapshot) return;
  if (officialQuotaCache.size >= QUOTA_MAX_ACCOUNTS && !officialQuotaCache.has(accountKey)) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, entry] of officialQuotaCache) {
      if (entry.observedAt < oldestAt) { oldestAt = entry.observedAt; oldestKey = key; }
    }
    if (oldestKey) officialQuotaCache.delete(oldestKey);
  }
  officialQuotaCache.set(accountKey, snapshot);
  latestObservedOfficialQuota = snapshot;
}

export function recordOfficialQuotaHeaders(requestHeaders, responseHeaders, nowMs = Date.now()) {
  const accountKey = authDigest(requestHeaders);
  if (!accountKey) return null;
  const snapshot = parseOfficialQuotaHeaders(responseHeaders, nowMs);
  if (snapshot) storeOfficialQuotaSnapshot(accountKey, snapshot);
  return snapshot;
}

export function evaluateOfficialQuota(snapshot, config = DEFAULT_QUOTA_PROTECTION) {
  if (!snapshot || !config?.enabled) return { blocked: false };
  const reasons = [];
  for (const [label, win, threshold] of [
    ["5 小時 (5h)", snapshot.fiveHour, config.fiveHourThreshold],
    ["每週 (weekly)", snapshot.weekly, config.weeklyThreshold],
  ]) {
    if (!win || !Number.isFinite(win.usedPercent)) continue;
    if (win.usedPercent >= threshold) {
      const reset = win.resetsAt ? new Date(win.resetsAt * 1000).toISOString() : "未知 / unknown";
      reasons.push(`${label}: ${win.usedPercent.toFixed(1)}% >= ${threshold}%（重置 / reset: ${reset}）`);
    }
  }
  if (!reasons.length) return { blocked: false };
  const message = `官方額度保護已暫停新的官方請求（${reasons.join("；")}），避免觸發 Codex 鎖定；第三方模型仍可正常使用。額度低於門檻或重置後會自動恢復，也可在管理頁「Codex設定 → 官方額度保護」調整門檻或關閉。`;
  return { blocked: true, reasons, message, fiveHour: snapshot.fiveHour, weekly: snapshot.weekly };
}

async function queryOfficialQuotaUsage(requestHeaders, signal) {
  try {
    const origin = new URL(officialBase).origin;
    const timeout = AbortSignal.timeout(QUOTA_LOOKUP_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(`${origin}/backend-api/wham/usage`, {
      method: "GET",
      headers: buildOfficialHeaders(requestHeaders),
      redirect: "manual",
      signal: combined,
    });
    if (!response.ok) {
      await response.arrayBuffer().catch(() => {});
      return null;
    }
    const payload = await response.json();
    return parseOfficialQuotaPayload(payload, Date.now());
  } catch {
    return null;
  }
}

async function checkOfficialQuotaProtection(requestHeaders, signal) {
  const config = quotaProtectionSetting();
  if (!config.enabled) return null;
  const accountKey = authDigest(requestHeaders);
  if (!accountKey) return null;
  const nowMs = Date.now();
  let snapshot = officialQuotaCache.get(accountKey);
  if (!quotaSnapshotFresh(snapshot, nowMs)) {
    const fetched = await queryOfficialQuotaUsage(requestHeaders, signal);
    if (fetched) {
      const newer = officialQuotaCache.get(accountKey);
      snapshot = quotaSnapshotFresh(newer, Date.now()) ? newer : fetched;
      storeOfficialQuotaSnapshot(accountKey, snapshot);
    } else {
      // fail-open：查不到額度時照常放行，不阻斷對話。
      return null;
    }
  }
  const verdict = evaluateOfficialQuota(snapshot, config);
  if (!verdict.blocked) return null;
  stats.officialQuotaProtectionBlocked += 1;
  stats.lastOfficialQuotaBlock = {
    at: new Date().toISOString(),
    fiveHour: snapshot.fiveHour,
    weekly: snapshot.weekly,
  };
  throw new RouterRequestError(429, "official_quota_protection", verdict.message, "routing");
}

function officialQuotaProtectionSummary() {
  const config = quotaProtectionSetting();
  const snap = latestObservedOfficialQuota;
  return {
    ...config,
    snapshot: snap ? {
      fiveHour: snap.fiveHour,
      weekly: snap.weekly,
      observedAt: new Date(snap.observedAt).toISOString(),
      fresh: quotaSnapshotFresh(snap),
    } : null,
    blocked: snap && quotaSnapshotFresh(snap) ? evaluateOfficialQuota(snap, config).blocked : false,
  };
}

// --- 原生 Responses 第三方歷史整理（平行工具輸出重排＋助手訊息順序修復）---------
//
// 嚴格的原生 Responses 閘道（Kimi、DeepSeek、Moonshot 等）要求同批工具呼叫與其輸出緊鄰：
//   1. Codex Desktop 會在平行 view_image 的多個輸出之間塞入 developer 通知（如 <image_resize_notice>），
//      導致後續工具輸出被上游丟棄並讓整條對話每輪 400。將通知延後到該批工具輸出完成之後。
//   2. Kimi／xAI 有時在工具呼叫後緊接一條空文字或說明用助手訊息；空文字直接移除，有文字的挪到該批呼叫前。
const NATIVE_CALL_TYPES = new Set(["function_call", "custom_tool_call", "local_shell_call", "tool_search_call"]);
const NATIVE_OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output", "local_shell_call_output", "tool_search_call_output"]);
const STRICT_CALL_TYPES = new Set(["function_call", "custom_tool_call"]);
const STRICT_OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output"]);

function itemCallId(item) {
  return typeof item?.call_id === "string" && item.call_id ? item.call_id : null;
}

function messageRoleOf(item) {
  if (!item || (item.type !== undefined && item.type !== "message")) return null;
  return typeof item.role === "string" ? item.role : null;
}

function isEmptyTextAssistantMessage(item) {
  if (messageRoleOf(item) !== "assistant") return false;
  if (typeof item.content === "string") return item.content === "";
  if (!Array.isArray(item.content) || item.content.length === 0) return false;
  return item.content.every((part) => (
    (part?.type === "output_text" || part?.type === "input_text" || part?.type === "text") &&
    typeof part?.text === "string" && part.text === ""
  ));
}

function splitIntoTurns(items) {
  const turns = [];
  let current = [];
  for (const item of items) {
    current.push(item);
    if (messageRoleOf(item) === "user") {
      turns.push(current);
      current = [];
    }
  }
  if (current.length) turns.push(current);
  return turns;
}

export function normalizeNativeResponsesHistory(body, { strictAssistantOrder = true } = {}) {
  if (!Array.isArray(body?.input) || body.input.length === 0) return body;
  let items = body.input;
  let changed = false;

  // 第一段：把穿插在平行工具輸出批次裡的 developer／system 通知延後到該批次結束。
  const regrouped = [];
  for (const turn of splitIntoTurns(items)) {
    const outputPos = new Map();
    turn.forEach((item, idx) => {
      if (NATIVE_OUTPUT_TYPES.has(item?.type)) {
        const id = itemCallId(item);
        if (id) outputPos.set(id, idx);
      }
    });
    const pending = new Set();
    const deferred = [];
    turn.forEach((item, idx) => {
      const kind = item?.type;
      if (NATIVE_CALL_TYPES.has(kind)) {
        const id = itemCallId(item);
        if (id && outputPos.get(id) > idx) pending.add(id);
      } else if (NATIVE_OUTPUT_TYPES.has(kind)) {
        const id = itemCallId(item);
        if (id) pending.delete(id);
      } else if (pending.size > 0 && (messageRoleOf(item) === "developer" || messageRoleOf(item) === "system")) {
        deferred.push(item);
        return;
      }
      if (deferred.length) changed = true;
      regrouped.push(item);
      if (pending.size === 0 && deferred.length) {
        regrouped.push(...deferred.splice(0));
      }
    });
    if (deferred.length) regrouped.push(...deferred);
  }
  items = regrouped;

  // 第二段：移除空文字助手訊息，並把夾在工具呼叫與輸出之間的助手訊息挪到該組呼叫前。
  if (strictAssistantOrder && items.some((item) => messageRoleOf(item) === "assistant")) {
    const repaired = [];
    for (const turn of splitIntoTurns(items)) {
      const outputPos = new Map();
      turn.forEach((item, idx) => {
        if (STRICT_OUTPUT_TYPES.has(item?.type)) {
          const id = itemCallId(item);
          if (id) outputPos.set(id, idx);
        }
      });
      const pending = new Set();
      let hoistAt = 0;
      turn.forEach((item, idx) => {
        const kind = item?.type;
        if (messageRoleOf(item) === "assistant") {
          if (isEmptyTextAssistantMessage(item)) {
            changed = true;
            return;
          }
          if (pending.size > 0) {
            repaired.splice(hoistAt, 0, item);
            hoistAt += 1;
            changed = true;
            return;
          }
        } else if (STRICT_CALL_TYPES.has(kind)) {
          if (pending.size === 0) hoistAt = repaired.length;
          const id = itemCallId(item);
          if (id && outputPos.get(id) > idx) pending.add(id);
        } else if (STRICT_OUTPUT_TYPES.has(kind)) {
          const id = itemCallId(item);
          if (id) pending.delete(id);
        }
        repaired.push(item);
      });
    }
    items = repaired;
  }
  return changed ? { ...body, input: items } : body;
}

// --- xAI（api.x.ai）原生 Responses 相容清洗與還原 ----------------------------------
const XAI_TOP_UNSUPPORTED = ["prompt_cache_retention", "safety_identifier"];
const XAI_UNSUPPORTED_INCLUDE = new Set(["output.encrypted_content"]);
const XAI_GROK_45_UNSUPPORTED = ["presence_penalty", "presencePenalty", "frequency_penalty", "frequencyPenalty", "stop"];
const XAI_SUPPORTED_TOOL_TYPES = new Set([
  "function", "web_search", "x_search", "image_generation", "collections_search",
  "file_search", "code_execution", "code_interpreter", "mcp", "shell",
]);

export function isXaiResponsesHost(apiRoot) {
  try {
    const host = new URL(apiRoot).hostname.toLowerCase();
    return host === "api.x.ai" || host.endsWith(".x.ai");
  } catch {
    return false;
  }
}

export function flattenNamespaceToolName(namespace, name) {
  const raw = `${namespace}__${name}`;
  if (raw.length <= 64) return raw;
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return `${raw.slice(0, 55)}_${suffix}`;
}

function xaiToolDedupKey(tool) {
  const type = typeof tool?.type === "string" ? tool.type.trim() : "";
  if (type && typeof tool?.name === "string" && tool.name.trim()) return `type:${type}\0name:${tool.name.trim()}`;
  if (type === "mcp" && typeof tool?.server_label === "string" && tool.server_label.trim()) {
    return `type:mcp\0server_label:${tool.server_label.trim()}`;
  }
  return `json:${JSON.stringify(tool)}`;
}

function stripFieldRecursive(value, field) {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = stripFieldRecursive(item, field);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  if (!value || typeof value !== "object") return { value, changed: false };
  let changed = Object.hasOwn(value, field);
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === field) continue;
    const res = stripFieldRecursive(child, field);
    if (res.changed) changed = true;
    out[key] = res.value;
  }
  return changed ? { value: out, changed: true } : { value, changed: false };
}

function simplifyXaiFunctionParameters(params) {
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length === 0) {
    return { value: { type: "object", properties: {} }, changed: true };
  }
  const unionKey = Array.isArray(params.oneOf) && params.oneOf.length ? "oneOf"
    : Array.isArray(params.anyOf) && params.anyOf.length ? "anyOf" : null;
  const needsUnionCollapse = unionKey && params[unionKey].some((branch) => branch?.type !== "object");
  const needsTypeFix = params.type !== "object";
  if (!needsUnionCollapse && !needsTypeFix) return { value: params, changed: false };
  if (unionKey) {
    const branches = params[unionKey].filter((branch) => branch && typeof branch === "object" && branch.type === "object");
    if (branches.length === 1) {
      return { value: { ...branches[0], type: "object", properties: branches[0].properties || {} }, changed: true };
    }
    if (branches.length > 1) {
      const properties = {};
      let required = null;
      for (const branch of branches) {
        if (branch.properties && typeof branch.properties === "object") {
          for (const [k, v] of Object.entries(branch.properties)) {
            if (!(k in properties)) properties[k] = v;
          }
        }
        const branchReq = Array.isArray(branch.required) ? branch.required.filter((x) => typeof x === "string") : [];
        required = required === null ? branchReq : required.filter((x) => branchReq.includes(x));
      }
      const collapsed = { type: "object", properties };
      if (required && required.length) collapsed.required = required;
      return { value: collapsed, changed: true };
    }
  }
  const next = { ...params, type: "object", properties: params.properties || {} };
  delete next.oneOf;
  delete next.anyOf;
  return { value: next, changed: true };
}

export function sanitizeXaiResponsesRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { body, restoreMap: new Map(), changed: false };
  }
  let next = { ...body };
  let changed = false;
  const restoreMap = new Map();
  const flatByNsName = new Map();

  const flattenToolList = (list) => {
    if (!Array.isArray(list)) return list;
    const out = [];
    let localChanged = false;
    for (const tool of list) {
      if (tool?.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
        localChanged = true;
        for (const child of tool.tools) {
          if (child?.type !== "function" || typeof child.name !== "string") continue;
          const flat = flattenNamespaceToolName(tool.name, child.name);
          restoreMap.set(flat, { name: child.name, namespace: tool.name });
          flatByNsName.set(`${tool.name}\0${child.name}`, flat);
          out.push({ ...child, name: flat });
        }
      } else {
        out.push(tool);
      }
    }
    if (localChanged) changed = true;
    return localChanged ? out : list;
  };

  // 1. 攤平頂層與 additional_tools 裡的 namespace 工具，並把 additional_tools 提升至頂層 tools。
  let tools = Array.isArray(next.tools) ? flattenToolList(next.tools) : null;
  if (Array.isArray(next.input) && next.input.some((item) => item?.type === "additional_tools")) {
    const merged = tools ? [...tools] : [];
    const seen = new Set(merged.map(xaiToolDedupKey));
    const filteredInput = [];
    for (const item of next.input) {
      if (item?.type === "additional_tools") {
        changed = true;
        for (const t of flattenToolList(item.tools || [])) {
          const key = xaiToolDedupKey(t);
          if (!seen.has(key)) { seen.add(key); merged.push(t); }
        }
        continue;
      }
      filteredInput.push(item);
    }
    next.input = filteredInput;
    tools = merged;
  }
  if (tools !== null) next.tools = tools;

  // 2. 重寫歷史裡帶 namespace 的 function_call、移除 reasoning 的 content:null、轉換缺少 call_id 的工具輸出。
  if (Array.isArray(next.input)) {
    let inputChanged = false;
    const rewrittenInput = next.input.map((item) => {
      if (item?.type === "function_call" && typeof item.namespace === "string" && item.namespace && typeof item.name === "string") {
        const flat = flatByNsName.get(`${item.namespace}\0${item.name}`) || flattenNamespaceToolName(item.namespace, item.name);
        restoreMap.set(flat, { name: item.name, namespace: item.namespace });
        const { namespace: _ns, ...rest } = item;
        inputChanged = true;
        return { ...rest, name: flat };
      }
      if (item?.type === "reasoning" && item.content === null) {
        const { content: _c, ...rest } = item;
        inputChanged = true;
        return rest;
      }
      if (item?.type === "function_call_output" && (!item.call_id || typeof item.call_id !== "string")) {
        const text = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
        inputChanged = true;
        return { type: "message", role: "user", content: [{ type: "input_text", text }] };
      }
      return item;
    });
    if (inputChanged) { next.input = rewrittenInput; changed = true; }
  }

  // 3. 移除不支援的頂層欄位、include 標記、grok-4.5 取樣參數與深層 external_web_access。
  for (const field of XAI_TOP_UNSUPPORTED) {
    if (field in next) { delete next[field]; changed = true; }
  }
  if (Array.isArray(next.include)) {
    const kept = next.include.filter((marker) => !XAI_UNSUPPORTED_INCLUDE.has(marker));
    if (kept.length !== next.include.length) {
      changed = true;
      if (kept.length) next.include = kept; else delete next.include;
    }
  }
  const tailModel = String(next.model || "").trim().split("/").at(-1).toLowerCase();
  if (tailModel === "grok-4.5") {
    for (const field of XAI_GROK_45_UNSUPPORTED) {
      if (field in next) { delete next[field]; changed = true; }
    }
  }
  const scrubbed = stripFieldRecursive(next, "external_web_access");
  if (scrubbed.changed) { next = scrubbed.value; changed = true; }

  // 4. 工具白名單、無效 tool_choice 清理與函式參數根層 oneOf/anyOf 攤平。
  if (Array.isArray(next.tools)) {
    const whitelisted = [];
    let toolsChanged = false;
    for (const tool of next.tools) {
      const t = typeof tool?.type === "string" ? tool.type.trim() : "";
      if (!XAI_SUPPORTED_TOOL_TYPES.has(t)) { toolsChanged = true; continue; }
      if (t === "function") {
        const simplified = simplifyXaiFunctionParameters(tool.parameters);
        if (simplified.changed) {
          toolsChanged = true;
          whitelisted.push({ ...tool, parameters: simplified.value });
          continue;
        }
      }
      whitelisted.push(tool);
    }
    if (toolsChanged) {
      changed = true;
      if (whitelisted.length) next.tools = whitelisted; else delete next.tools;
    }
    if (next.tool_choice && typeof next.tool_choice === "object") {
      const ct = typeof next.tool_choice.type === "string" ? next.tool_choice.type.trim() : "";
      const dropChoice = !whitelisted.length || (ct && !XAI_SUPPORTED_TOOL_TYPES.has(ct)) || (
        ct === "function" && typeof next.tool_choice.name === "string" && next.tool_choice.name &&
        !whitelisted.some((tool) => tool?.type === "function" && tool?.name === next.tool_choice.name)
      );
      if (dropChoice) { delete next.tool_choice; changed = true; }
    }
  } else if (next.tool_choice && typeof next.tool_choice === "object" && next.tool_choice.type === "namespace") {
    delete next.tool_choice;
    changed = true;
  }

  return { body: changed ? next : body, restoreMap, changed };
}

function normalizeWholeFloatArgs(raw) {
  if (typeof raw !== "string" || !/\d\.0+(?=\s*[,}\]])/.test(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return JSON.stringify(parsed);
  } catch {}
  return raw;
}

export function restoreXaiResponsesEvent(event, restoreMap) {
  if (!event || typeof event !== "object") return { event, changed: false };
  const restoreItem = (item) => {
    if (item?.type !== "function_call") return { item, changed: false };
    let itemChanged = false;
    let out = item;
    const mapped = restoreMap?.size && typeof item.name === "string" ? restoreMap.get(item.name) : null;
    if (mapped) {
      out = { ...out, name: mapped.name, namespace: mapped.namespace };
      itemChanged = true;
    }
    if (typeof out.arguments === "string") {
      const normalized = normalizeWholeFloatArgs(out.arguments);
      if (normalized !== out.arguments) {
        out = out === item ? { ...out, arguments: normalized } : Object.assign(out, { arguments: normalized });
        itemChanged = true;
      }
    }
    return { item: out, changed: itemChanged };
  };
  if ((event.type === "response.output_item.added" || event.type === "response.output_item.done") && event.item) {
    const res = restoreItem(event.item);
    return res.changed ? { event: { ...event, item: res.item }, changed: true } : { event, changed: false };
  }
  if (event.type === "response.function_call_arguments.done") {
    let changed = false;
    let out = event;
    const mapped = restoreMap?.size && typeof event.name === "string" ? restoreMap.get(event.name) : null;
    if (mapped) { out = { ...out, name: mapped.name }; changed = true; }
    if (typeof out.arguments === "string") {
      const normalized = normalizeWholeFloatArgs(out.arguments);
      if (normalized !== out.arguments) { out = out === event ? { ...out, arguments: normalized } : Object.assign(out, { arguments: normalized }); changed = true; }
    }
    return { event: out, changed };
  }
  if (event.type === "response.completed" && Array.isArray(event.response?.output)) {
    let outChanged = false;
    const output = event.response.output.map((item) => {
      const res = restoreItem(item);
      if (res.changed) outChanged = true;
      return res.item;
    });
    if (outChanged) {
      return { event: { ...event, response: { ...event.response, output } }, changed: true };
    }
  }
  return { event, changed: false };
}

// --- 原生 Responses 流式函數呼叫修復（MiniMax 遲到參數＋MiMo 空身分回填）----------
//
// 針對非官方原生 Responses 串流的兩類上游實測缺陷做無條件防禦：
//   - MiniMax 長歷史先發空 arguments 的 function_call_arguments.done / output_item.done，再發完整 delta；
//   - Xiaomi MiMo 在 output_item.done / response.completed 把 name 與 call_id 吐成空字串（僅 added 正常）。
// 順序正常的流零改動透傳原始位元組。
export function createResponsesStreamRepair({ xaiRestoreMap = null, xaiNormalize = false, onCompleted, functions } = {}) {
  const argumentsById = new Map();
  const identityById = new Map();
  const held = [];

  const parseBlock = (raw) => {
    let eventName = null;
    const dataLines = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    let event = null;
    if (dataLines.length) {
      const data = dataLines.join("\n");
      if (data && data !== "[DONE]") {
        try { event = JSON.parse(data); } catch {}
      }
    }
    return { raw, eventName, event, patched: false };
  };

  const adapt = functions && functionResponsesEvents(functions);
  const serializeBlock = (block) => {
    if (adapt && block.event) {
      return adapt(block.event).map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    }
    if (!block.patched || !block.event) return `${block.raw}\n\n`;
    return `${block.eventName ? `event: ${block.eventName}\n` : ""}data: ${JSON.stringify(block.event)}\n\n`;
  };

  const backfillIdentity = (block) => {
    const event = block.event;
    if (!event) return;
    const fillItem = (item) => {
      if (item?.type !== "function_call" || typeof item.id !== "string" || !item.id) return false;
      const rec = identityById.get(item.id);
      if (!rec) return false;
      let patched = false;
      if ((!item.name || typeof item.name !== "string") && rec.name) { item.name = rec.name; patched = true; }
      if ((!item.call_id || typeof item.call_id !== "string") && rec.call_id) { item.call_id = rec.call_id; patched = true; }
      return patched;
    };
    if (event.type === "response.output_item.done" && event.item && fillItem(event.item)) block.patched = true;
    else if (event.type === "response.function_call_arguments.done" && typeof event.item_id === "string" && event.item_id) {
      const rec = identityById.get(event.item_id);
      if (rec?.name && (!event.name || typeof event.name !== "string")) { event.name = rec.name; block.patched = true; }
    } else if (event.type === "response.completed" && Array.isArray(event.response?.output)) {
      for (const item of event.response.output) {
        if (fillItem(item)) block.patched = true;
      }
    }
  };

  const emitBlock = (block) => {
    backfillIdentity(block);
    if (block.event && (xaiNormalize || xaiRestoreMap?.size)) {
      const restored = restoreXaiResponsesEvent(block.event, xaiRestoreMap);
      if (restored.changed) { block.event = restored.event; block.patched = true; }
    }
    if (block.patched) stats.responsesStreamRepairs += 1;
    return serializeBlock(block);
  };

  const completedArgsFor = (completedEvent, itemId) => {
    const items = completedEvent?.response?.output;
    if (!Array.isArray(items)) return null;
    const match = items.find((item) => item?.type === "function_call" && item?.id === itemId && typeof item.arguments === "string" && item.arguments);
    return match ? match.arguments : null;
  };

  const flushHeld = (completedEvent = null) => {
    const out = [];
    while (held.length) {
      const { itemId, block } = held.shift();
      const args = argumentsById.get(itemId) || completedArgsFor(completedEvent, itemId);
      if (args && block.event) {
        if (block.event.type === "response.output_item.done" && block.event.item) {
          block.event.item.arguments = args;
          block.patched = true;
        } else if (block.event.type === "response.function_call_arguments.done") {
          block.event.arguments = args;
          block.patched = true;
        }
      }
      out.push(emitBlock(block));
    }
    return out;
  };

  return {
    push(rawBlock) {
      const block = parseBlock(rawBlock);
      const event = block.event;
      if (event?.type === "response.output_item.added" && event.item?.type === "function_call" && typeof event.item.id === "string" && event.item.id) {
        const rec = identityById.get(event.item.id) || { name: "", call_id: "" };
        if (!rec.name && typeof event.item.name === "string" && event.item.name) rec.name = event.item.name;
        if (!rec.call_id && typeof event.item.call_id === "string" && event.item.call_id) rec.call_id = event.item.call_id;
        if (rec.name || rec.call_id) identityById.set(event.item.id, rec);
      }
      if (event?.type === "response.function_call_arguments.delta" && typeof event.item_id === "string" && typeof event.delta === "string") {
        argumentsById.set(event.item_id, (argumentsById.get(event.item_id) || "") + event.delta);
        return [serializeBlock(block)];
      }
      const emptyEndId = event?.type === "response.function_call_arguments.done"
        ? ((!event.arguments || event.arguments === "") && typeof event.item_id === "string" && event.item_id ? event.item_id : null)
        : event?.type === "response.output_item.done" && event.item?.type === "function_call"
          ? ((!event.item.arguments || event.item.arguments === "") && typeof event.item.id === "string" && event.item.id ? event.item.id : null)
          : null;
      if (emptyEndId) {
        held.push({ itemId: emptyEndId, block });
        return [];
      }
      const completed = event?.type === "response.completed" ? event : null;
      if (completed?.response && !completed.response.error) onCompleted?.();
      return [...flushHeld(completed), emitBlock(block)];
    },
    finish() {
      return flushHeld(null);
    },
  };
}

async function wrapNativeResponsesUpstream(upstream, { xaiRestoreMap = null, xaiNormalize = false, onCompleted, functions } = {}) {
  if (!upstream?.ok || !upstream.body) return upstream;
  const contentType = upstream.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    const repair = createResponsesStreamRepair({ xaiRestoreMap, xaiNormalize, onCompleted, functions });
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const reader = upstream.body.getReader();
    let pending = "";
    const stream = new ReadableStream({
      async pull(controller) {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            pending += decoder.decode();
            if (pending.trim()) {
              for (const piece of repair.push(pending.replace(/(?:\r?\n)+$/, ""))) {
                controller.enqueue(encoder.encode(piece));
              }
            }
            for (const piece of repair.finish()) controller.enqueue(encoder.encode(piece));
            controller.close();
            return;
          }
          pending += decoder.decode(value, { stream: true });
          let emitted = false;
          for (;;) {
            const match = /\r?\n\r?\n/.exec(pending);
            if (!match) break;
            const rawBlock = pending.slice(0, match.index);
            pending = pending.slice(match.index + match[0].length);
            for (const piece of repair.push(rawBlock)) {
              controller.enqueue(encoder.encode(piece));
              emitted = true;
            }
          }
          if (emitted) return;
        }
      },
      cancel(reason) { return reader.cancel(reason); },
    });
    const headers = new Headers(upstream.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    if (functions?.compactEndpoint) {
      // Some gateways always stream. The compact endpoint expects one JSON object.
      let terminal;
      const observer = observeResponsesSse(event => { if (isTerminalEvent(event)) terminal = event; });
      for await (const chunk of stream) observer.write(chunk);
      observer.finish();
      if (terminal?.type !== "response.completed") {
        return Response.json({ error: terminal?.response?.error || { message: "Incomplete compaction" } }, { status: 502 });
      }
      return Response.json(terminal.response);
    }
    return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers });
  }
  const restoreXai = xaiNormalize || xaiRestoreMap?.size;
  if (functions && contentType.includes("application/json")) {
    const result = await upstream.json();
    const type = result.status === "incomplete" ? "response.incomplete" : result.error || result.status === "failed"
      ? "response.failed" : "response.completed";
    const adapt = functionResponsesEvents(functions);
    const events = [];
    if (functions.request.stream && type === "response.completed") {
      events.push(...adapt({ type: "response.created", response: { ...result, status: "in_progress", output: [], usage: null } }));
      for (const [output_index, item] of (result.output || []).entries()) {
        events.push(...adapt({ type: "response.output_item.added", output_index, item: { ...item, status: "in_progress" } }));
        events.push(...adapt({ type: "response.output_item.done", output_index, item }));
      }
    }
    events.push(...adapt({ type, response: result }));
    const last = events.at(-1);
    if (last.type === "response.completed") onCompleted?.();
    if (functions.request.stream) {
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
    }
    if (last.type === "response.failed") return Response.json({ error: last.response.error }, { status: 502 });
    return Response.json(last.response);
  }
  if ((restoreXai || onCompleted) && contentType.includes("application/json")) {
    const text = await upstream.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed?.status === "completed" && !parsed.error) onCompleted?.();
      const restored = restoreXai && restoreXaiResponsesEvent({ type: "response.completed", response: parsed }, xaiRestoreMap);
      const bodyText = restored?.changed ? JSON.stringify(restored.event.response) : text;
      const headers = new Headers(upstream.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(bodyText, { status: upstream.status, statusText: upstream.statusText, headers });
    } catch {
      const headers = new Headers(upstream.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers });
    }
  }
  return upstream;
}

// --- Responses 密文整流器（跨原生 Responses 供應商切換＋子 Agent 加密保護）----------
const ENCRYPTED_FUNCTION_OUTPUT_REJECTION = "Encrypted function output content could not be decrypted or decoded.";
const ENCRYPTED_PART_PLACEHOLDER = "[encrypted content omitted]";
const FOREIGN_COMPACTION_NOTICE = "[Earlier conversation history was compacted by another provider and cannot be decrypted here.]";
const UNREADABLE_AGENT_TASK_MESSAGE = "子 Agent 的任務由主 Agent 所在供應商加密，目前供應商無法解密（主、子 Agent 分屬不同供應商）。請到管理頁「Codex設定 → 跨供應商子 Agent 經典工具」開啟後重啟 Codex，或改讓子 Agent 使用與主 Agent 相同的供應商。(The sub-agent task was encrypted by the main agent's provider and this provider cannot read it. Enable \"Classic sub-agent tools\" in Codex Settings and restart Codex, or use the same provider for both agents.)";

function isEncryptedPart(part) {
  if (part?.type !== "encrypted_content") return false;
  return agentPayloadText(part) == null;
}

function currentInputIndex(items) {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const kind = items[i]?.type;
    if (kind !== "compaction_trigger" && kind !== "additional_tools") return i;
  }
  return -1;
}

export function carriesEncryptedAgentTask(body) {
  if (!Array.isArray(body?.input)) return false;
  const idx = currentInputIndex(body.input);
  if (idx < 0) return false;
  const item = body.input[idx];
  return item?.type === "agent_message" && Array.isArray(item.content) && item.content.some(isEncryptedPart);
}

function isCompactionItem(item) {
  return item?.type === "compaction" || item?.type === "context_compaction";
}

function isUnrecognizedCompactionItem(item) {
  return isCompactionItem(item) && decodeCompaction(item.encrypted_content) == null;
}

function opaqueErrorMessages(payload) {
  if (!payload || typeof payload !== "object") return [];
  return [payload?.error?.message, payload?.message, typeof payload?.error === "string" ? payload.error : null, payload?.detail]
    .filter((value) => typeof value === "string" && value.length > 0);
}

function isForeignResourceRejection(message) {
  return message.includes("created under a different") && message.includes("resource");
}

function carriesPlaintextReasoning(body) {
  return Array.isArray(body?.input) && body.input.some(
    (item) => item?.type === "reasoning" && Array.isArray(item.content) && item.content.length > 0,
  );
}

export function detectOpaqueStateRejection(status, text, body, thirdParty = false) {
  if (typeof text !== "string") return null;
  let payload = null;
  try { payload = JSON.parse(text); } catch {}
  const messages = opaqueErrorMessages(payload);
  const isEncryptedFuncOut = text.trim() === ENCRYPTED_FUNCTION_OUTPUT_REJECTION ||
    messages.some((m) => m.includes(ENCRYPTED_FUNCTION_OUTPUT_REJECTION));
  const isCoded = payload?.error?.code === "invalid_encrypted_content" || (
    payload?.code === "invalid-argument" && typeof payload?.error === "string" && (
      payload.error.startsWith("Could not decode the compaction blob") ||
      payload.error.startsWith("Could not decrypt the provided encrypted_content")
    )
  );
  const isMsg = messages.some((m) => (
    (m.startsWith("The encrypted content") && m.includes("could not be verified")) ||
    (m.includes("was not issued to this caller") && (m.includes("encrypted_content") || m.includes("reasoning"))) ||
    (m.includes("Invalid 'input[") && m.includes("Expected an ID that begins with")) ||
    (m.includes("not found") && m.includes("Items are not persisted when")) ||
    isForeignResourceRejection(m)
  ));
  const isContentArray = messages.some((m) => (
    m.includes("Invalid 'input[") && m.includes(".content': array too long") && m.includes("maximum length 0")
  )) && (!body || carriesPlaintextReasoning(body));

  const selfIdentified = (status >= 400 && status <= 499 && (isEncryptedFuncOut || isCoded || isMsg || isContentArray)) ||
    (status === 502 && isEncryptedFuncOut);
  if (selfIdentified) {
    return {
      reasoning: true,
      compaction: thirdParty || messages.some((m) => m.toLowerCase().includes("compaction")),
      itemIds: messages.some(isForeignResourceRejection),
    };
  }
  if (thirdParty && (status === 400 || status === 422) && Array.isArray(body?.input) && body.input.some(isUnrecognizedCompactionItem)) {
    return { reasoning: false, compaction: true, itemIds: false };
  }
  return null;
}

function mismatchedItemIdPrefix(itemType, id) {
  if (typeof id !== "string" || !id) return false;
  const expected = itemType === "message" ? "msg_"
    : itemType === "function_call" ? "fc_"
    : itemType === "reasoning" ? "rs_"
    : itemType === "compaction" ? "cmp_" : null;
  return expected !== null && !id.startsWith(expected);
}

export function rectifyOpaqueState(body, rejection) {
  if (!Array.isArray(body?.input)) return { body, applied: false, removedReasoning: 0, replacedCompaction: 0, replacedEncryptedParts: 0, removedForeignIds: 0 };
  const currentIdx = currentInputIndex(body.input);
  let removedReasoning = 0;
  let replacedCompaction = 0;
  let replacedEncryptedParts = 0;
  let removedForeignIds = 0;
  const rectified = [];

  const scrubParts = (parts) => {
    if (!Array.isArray(parts)) return parts;
    let changed = false;
    const next = parts.map((part) => {
      if (!isEncryptedPart(part)) return part;
      replacedEncryptedParts += 1;
      changed = true;
      return { type: "input_text", text: ENCRYPTED_PART_PLACEHOLDER };
    });
    return changed ? next : parts;
  };

  body.input.forEach((orig, idx) => {
    let item = orig;
    const kind = item?.type || (item?.role ? "message" : "");
    // 末尾的加密 agent_message 是這一輪派給子 Agent 的任務：絕不剝除，交由外層回報明確錯誤。
    if (kind === "agent_message" && idx === currentIdx) {
      rectified.push(item);
      return;
    }
    if (kind === "reasoning" && rejection.reasoning) {
      removedReasoning += 1;
      return;
    }
    if ((kind === "function_call_output" || kind === "custom_tool_call_output") && rejection.reasoning && Array.isArray(item.output)) {
      const output = scrubParts(item.output);
      if (output !== item.output) item = { ...item, output };
    } else if (kind === "agent_message" && rejection.reasoning && Array.isArray(item.content)) {
      const content = scrubParts(item.content);
      if (content !== item.content) item = { ...item, content };
    } else if (rejection.compaction && isCompactionItem(item)) {
      replacedCompaction += 1;
      const summary = decodeCompaction(item.encrypted_content);
      const text = summary ? `${COMPACTION_REPLAY_PREFIX}${summary}` : FOREIGN_COMPACTION_NOTICE;
      rectified.push({ type: "message", role: "user", content: [{ type: "input_text", text }] });
      return;
    }
    const stripId = (rejection.itemIds && kind !== "item_reference" && typeof item?.id === "string") ||
      (rejection.reasoning && mismatchedItemIdPrefix(kind, item?.id));
    if (stripId) {
      const { id: _id, ...rest } = item;
      item = rest;
      removedForeignIds += 1;
    }
    rectified.push(item);
  });
  const applied = (removedReasoning + replacedCompaction + replacedEncryptedParts + removedForeignIds) > 0;
  return {
    body: applied ? { ...body, input: rectified } : body,
    applied, removedReasoning, replacedCompaction, replacedEncryptedParts, removedForeignIds,
  };
}

function unreadableAgentTaskResponse() {
  stats.unreadableAgentTasks += 1;
  return new Response(
    JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "unreadable_encrypted_agent_task",
        message: UNREADABLE_AGENT_TASK_MESSAGE,
      },
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

// --- 選配隱私脫敏過濾器（PII 與密鑰脫敏，預設關閉）--------------------------------
//
// 純正規 O(n) 單遍重建：只處理使用者輸入、系統提示與開發者提示，絕不碰 thinking、
// 簽名、工具定義、工具呼叫參數與圖片；工具結果預設不動，避免破壞 apply_patch。
export const DEFAULT_PRIVACY_FILTER = Object.freeze({
  enabled: false,
  scrubPii: true,
  scrubSecrets: true,
  scrubToolResults: false,
});

export function normalizePrivacyFilter(raw) {
  return {
    enabled: raw?.enabled === true,
    scrubPii: raw?.scrubPii !== false,
    scrubSecrets: raw?.scrubSecrets !== false,
    scrubToolResults: raw?.scrubToolResults === true,
  };
}

function privacyFilterSetting() {
  const current = readHotSettings();
  return normalizePrivacyFilter(current.privacyFilter ?? settings.privacyFilter);
}

function privacyFilterSummary() {
  return { ...privacyFilterSetting(), redactions: stats.privacyRedactions };
}

export function claudeRefusalAutoContinueEnabled() {
  const current = readHotSettings();
  return (current.claudeRefusalAutoContinue ?? settings.claudeRefusalAutoContinue) === true;
}

function validLuhn(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function validCnIdCard(id) {
  if (!/^[1-9]\d{16}[\dXx]$/.test(id)) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const check = "10X98765432";
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += (id.charCodeAt(i) - 48) * weights[i];
  return check[sum % 11] === id[17].toUpperCase();
}

function isPublicIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}

const SECRET_RULES = [
  { label: "PRIVATE_KEY", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,4096}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { label: "API_KEY", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { label: "API_KEY", re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { label: "GITHUB_TOKEN", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { label: "AWS_KEY", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: "GOOGLE_KEY", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: "SLACK_TOKEN", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { label: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];
const LABELED_SECRET_RE = /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b\s*[:=]\s*["']?([^\s"'`,;]{8,128})["']?/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,16}\b/g;
const CN_PHONE_RE = /(?<!\d)(?:\+?86[-\s]?)?(1[3-9]\d{9})(?!\d)/g;
const CN_ID_RE = /(?<!\d)([1-9]\d{16}[\dXx])(?!\d)/g;
const CARD_RE = /(?<!\d)((?:[3-6]\d{3}[-\s]?){3}\d{3,4}|[3-6]\d{12,18})(?!\d)/g;
const IPV4_RE = /(?<!\d)(\d{1,3}(?:\.\d{1,3}){3})(?!\d)/g;

export function scrubSensitiveText(text, config = DEFAULT_PRIVACY_FILTER) {
  if (typeof text !== "string" || !text) return { text, count: 0 };
  const spans = [];
  const add = (start, end, label) => { if (end > start) spans.push({ start, end, label }); };
  if (config.scrubSecrets !== false) {
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(text)) !== null) add(match.index, match.index + match[0].length, rule.label);
    }
    LABELED_SECRET_RE.lastIndex = 0;
    let match;
    while ((match = LABELED_SECRET_RE.exec(text)) !== null) {
      const secret = match[1];
      if (!secret || /^\[REDACTED:[A-Z_]+\]$/.test(secret)) continue;
      const offset = match[0].lastIndexOf(secret);
      add(match.index + offset, match.index + offset + secret.length, "SECRET");
    }
  }
  if (config.scrubPii !== false) {
    EMAIL_RE.lastIndex = 0;
    let match;
    while ((match = EMAIL_RE.exec(text)) !== null) add(match.index, match.index + match[0].length, "EMAIL");
    CN_PHONE_RE.lastIndex = 0;
    while ((match = CN_PHONE_RE.exec(text)) !== null) add(match.index, match.index + match[0].length, "PHONE");
    CN_ID_RE.lastIndex = 0;
    while ((match = CN_ID_RE.exec(text)) !== null) {
      if (validCnIdCard(match[1])) add(match.index, match.index + match[0].length, "ID_CARD");
    }
    CARD_RE.lastIndex = 0;
    while ((match = CARD_RE.exec(text)) !== null) {
      const digits = match[1].replace(/[-\s]/g, "");
      if (digits.length >= 13 && digits.length <= 19 && validLuhn(digits)) add(match.index, match.index + match[0].length, "BANK_CARD");
    }
    IPV4_RE.lastIndex = 0;
    while ((match = IPV4_RE.exec(text)) !== null) {
      if (isPublicIpv4(match[1])) add(match.index, match.index + match[0].length, "IPV4");
    }
  }
  if (!spans.length) return { text, count: 0 };
  spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const merged = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev && span.start < prev.end) continue;
    merged.push(span);
  }
  let out = "";
  let cursor = 0;
  let count = 0;
  for (const span of merged) {
    const token = `[REDACTED:${span.label}]`;
    out += text.slice(cursor, span.start);
    if (text.slice(span.start, span.end) !== token) count += 1;
    out += token;
    cursor = span.end;
  }
  out += text.slice(cursor);
  return count ? { text: out, count } : { text, count: 0 };
}

export function applyPrivacyFilter(body, config = DEFAULT_PRIVACY_FILTER) {
  if (!config?.enabled || !body || typeof body !== "object") return { body, redactions: 0 };
  let redactions = 0;
  let changed = false;
  const scrubStr = (value) => {
    const res = scrubSensitiveText(value, config);
    if (res.count) { redactions += res.count; changed = true; }
    return res.text;
  };
  const scrubContent = (content) => {
    if (typeof content === "string") return scrubStr(content);
    if (!Array.isArray(content)) return content;
    let local = false;
    const next = content.map((part) => {
      if (!part || typeof part !== "object") return part;
      if ((part.type === "input_text" || part.type === "text") && typeof part.text === "string") {
        const t = scrubStr(part.text);
        if (t !== part.text) { local = true; return { ...part, text: t }; }
      }
      return part;
    });
    return local ? next : content;
  };
  let instructions = body.instructions;
  if (typeof instructions === "string") instructions = scrubStr(instructions);
  let input = body.input;
  if (typeof input === "string") {
    input = scrubStr(input);
  } else if (Array.isArray(input)) {
    let inputChanged = false;
    const nextInput = input.map((item) => {
      if (!item || typeof item !== "object") return item;
      const role = messageRoleOf(item);
      if (role === "user" || role === "developer" || role === "system") {
        const nextContent = scrubContent(item.content);
        if (nextContent !== item.content) { inputChanged = true; return { ...item, content: nextContent }; }
      } else if (config.scrubToolResults && (item.type === "function_call_output" || item.type === "custom_tool_call_output")) {
        const nextOut = scrubContent(item.output);
        if (nextOut !== item.output) { inputChanged = true; return { ...item, output: nextOut }; }
      }
      return item;
    });
    if (inputChanged) input = nextInput;
  }
  if (!changed) return { body, redactions: 0 };
  return {
    body: { ...body, ...(instructions !== body.instructions ? { instructions } : {}), ...(input !== body.input ? { input } : {}) },
    redactions,
  };
}

export async function fetchModelUpstream(
  requestHeaders,
  incomingUrl,
  body,
  bodyBuffer,
  signal,
  meta = {},
) {
  const startedAt = meta.startedAt ?? Date.now();
  // 組合模型送回自己的內部請求：不保存歷史（外層才是 Codex 看到的回應）、不覆寫記住的路由。
  const comboRole = comboInternalRole(requestHeaders);
  if (!comboRole) {
    const routed = routeBackground(body, requestHeaders, meta.connectionNamespace);
    if (routed?.model !== body?.model) bodyBuffer = null;
    body = routed;
  }
  meta.backgroundKind = body?.[BACKGROUND_KIND] ?? (comboRole ? backgroundTaskKind(body, requestHeaders) : null);
  const selected = chooseRoute(requestHeaders, body);
  const pinned = selected?.protocol === "responses" && !isLocalCli(selected) && selected.translate !== "anthropic";
  const forceChat = selected?.protocol === "chat" && !isLocalCli(selected) && selected.translate !== "anthropic";
  const route = pinned && selected.translate ? { ...selected, translate: undefined }
    : forceChat && !selected.translate ? { ...selected, translate: "chat" } : selected;
  const isCustom = route != null;
  if (isQuotaModeRequest(requestHeaders)) {
    stats.quotaModeRequests += 1;
    if (!isCustom) throw rejectQuotaModeOfficial();
  }
  const provider = isCustom && !isLocalCli(route) ? providerForRoute(route) : null;
  if (!comboRole && !meta.backgroundKind) rememberRoute(requestHeaders, route);

  // HTTP 回退與第三方上游不保證支援 previous_response_id，從對應的成功回合重播。
  // 組合的內部請求依角色分開：大腦與雙手若都是 Antigravity CLI，各自續接自己的對話。
  const baseHistoryKey = historyKeyFor(body, requestHeaders, meta.connectionNamespace);
  const historyKey = comboRole ? `${baseHistoryKey ?? "anonymous"}\0combo:${comboRole.combo}:${comboRole.role}` : baseHistoryKey;
  let effectiveBody = body;
  if (body?.previous_response_id) {
    const rebuilt = rebuildStatefulInput(historyKey, body.input, body.previous_response_id);
    if (rebuilt) {
      effectiveBody = { ...body, input: rebuilt };
      delete effectiveBody.previous_response_id;
      stats.statefulRebuilds += 1;
    } else {
      stats.statefulRebuildMisses += 1;
      throw historyUnavailableError(historyKey, body, requestHeaders);
    }
  }
  effectiveBody = plaintextAgentPayloads(effectiveBody);
  if (route?.transport === "combo") {
    meta.history = prepareTurnHistory(historyKey, effectiveBody.input, body, requestHeaders);
    meta.history.recoveryIds = historyRecoveryCandidates(body, requestHeaders);
    stats.lastRoute = "custom";
    stats.lastProvider = null;
    stats.lastModel = body?.model ?? null;
    stats.custom += 1;
    return fetchCombo(requestHeaders, incomingUrl, effectiveBody, route, signal, meta);
  }
  // 先重建完整歷史才配對；在剝除選填 item id 之前保留可驗證的識別。
  // Claude/Chat 轉譯各自已有工具結果處理，官方原生 WS 不走此 HTTP 路徑。
  if (!route?.translate && !needsDeepseekChat(effectiveBody, route)) {
    effectiveBody = normalizeHttpToolOutputs(effectiveBody, Boolean(body?.previous_response_id));
  }
  meta.history = comboRole ? null : prepareTurnHistory(historyKey, effectiveBody.input, body, requestHeaders);
  // 沒有歷史鍵（無法接續）的請求也要記用量：用一個不保存歷史的空殼承載用量資訊。
  meta.history = meta.history || { disabled: true };
  meta.history.recoveryIds = historyRecoveryCandidates(body, requestHeaders);
  meta.history.usage = usageContext({
    requestHeaders, model: body?.model, route: isCustom ? "custom" : "official",
    provider: isLocalCli(route) ? route.transport : provider?.id ?? null,
    transport: meta.transport || "http", backgroundKind: usageBackgroundKind(body, meta.backgroundKind), startedAt,
    combo: comboRole,
  });
  if (route?.transport === "antigravity-cli" && settings.usageLog !== false) {
    const { createAcpTrace } = await import("./antigravity-cli.mjs");
    const usage = meta.history.usage;
    if (usage.thread) usage.thread = historyDigest(["thread", usage.thread]).slice(0, 24);
    const trace = usage.acpTrace = createAcpTrace();
    if (/\/responses\/compact\/?$/.test(incomingUrl.pathname)) trace.event("compact-request");
    if (Array.isArray(effectiveBody.input) && effectiveBody.input.some(isCompactionItem)) trace.event("compaction-replay");
  }
  // 歷史照原樣保存，只精簡這次送出的內容；結果只取決於輸入，換模型之後每一輪都一樣，不影響快取。
  if (isCustom) {
    const pruned = pruneSwitchedToolDefinitions(effectiveBody);
    if (pruned.removed) {
      effectiveBody = pruned.body;
      stats.switchToolDefinitionsPruned += pruned.removed;
      stats.switchToolDefinitionCharsPruned += pruned.chars;
      stats.lastSwitchToolPrune = {
        at: new Date().toISOString(), model: body?.model ?? null, removed: pruned.removed, chars: pruned.chars,
      };
    }
  }

  // 只有 Anthropic 轉譯路由能解讀自己產生的 reasoning，其餘路由一律剝除；
  // 自鑄的 item id 同理，留著會讓上游拒收整輪請求。
  const deepseekChat = needsDeepseekChat(effectiveBody, route);
  if (pinned || route?.translate || deepseekChat || route?.fixedReasoning) effectiveBody = resolveReasoningUpdates(effectiveBody);
  if (route?.translate !== "anthropic") {
    // Chat Completions 路由在同一輪的工具往返裡要送回自己產生的推理。
    effectiveBody = stripBridgeArtifacts(effectiveBody, { keepChatReasoning: route?.translate === "chat" || deepseekChat });
  }

  // 這一步對每一條路由都要做：view_image 是路由器自己合成的，沒有任何上游認得它。
  effectiveBody = normalizeToolCallIds(stripRouterImageArtifacts(effectiveBody));

  // 選配隱私脫敏過濾（預設關閉）：僅對第三方上游生效，只處理文字內容，不動工具定義／密文／圖片。
  if (isCustom) {
    const pfConfig = privacyFilterSetting();
    if (pfConfig.enabled) {
      const scrubbed = applyPrivacyFilter(effectiveBody, pfConfig);
      if (scrubbed.redactions > 0) {
        effectiveBody = scrubbed.body;
        stats.privacyRedactions += scrubbed.redactions;
      }
    }
  }

  const outboundBodyObject = isCustom
    ? rewriteCustomBody(effectiveBody, route)
    : effectiveBody;
  // 自訂 Responses 請求由圖片預算產生唯一一份送出的 JSON；不要在這裡先編碼
  // 一份隨後又被丟棄的完整歷史。清理 bridge 內容與工具 ID 的流程仍完整保留。

  stats.lastRoute = isCustom ? "custom" : "official";
  stats.lastProvider = provider?.id ?? null;
  stats.lastModel = body?.model ?? null;
  stats.lastReasoningEffort = body?.reasoning?.effort ?? null;
  stats.lastForwardedReasoningEffort =
    outboundBodyObject?.reasoning?.effort ?? null;

  if (isCustom) {
    await validateOfficialAuth(requestHeaders, signal);
    stats.custom += 1;
    // 只探測／使用閘道前段 Responses WS。後段由閘道選協定；未接手時仍用原本
    // 的本機轉譯和 HTTP/SSE，不能把 Responses JSON POST 到只收 Messages/Chat 的端點。
    if ((route.translate === "anthropic" || route.translate === "chat") && !route.transport &&
        route.protocol !== "chat" && route.protocol !== "anthropic" &&
        route.webSocket === true && upstreamWebSocketEnabled && meta.upstreamState &&
        outboundBodyObject.stream === true && !/\/responses\/compact\/?$/.test(incomingUrl.pathname)) {
      let functions;
      try {
        const clean = stripBridgeArtifacts(normalizeHttpToolOutputs(outboundBodyObject, Boolean(body.previous_response_id)));
        functions = prepareFunctionResponses(normalizeNativeResponsesHistory(clean));
      } catch (error) {
        // 僅 Responses 無法表示的工具格式，交回原先的轉譯器自行驗證。
        if (error.name !== "BridgeRequestError" && error.code !== "tool_output_call_id_missing") throw error;
      }
      const gateway = functions && budgetToolImages(functions.request);
      if (gateway && !upstreamRequestTooLarge(gateway.buffer.length, maxRelayRequestBytes)) {
        const webSocket = { state: meta.upstreamState, provider, model: route.upstreamModel,
          chain: route.webSocketProbe === "supported", only: true, translate: route.translate };
        const response = await fetchCustom(provider, new URL(provider.apiRoot + "/responses"),
          requestHeaders, gateway.buffer, signal,
          { route, usage: meta.history.usage, webSocket, headerBuilder: responsesHeaderBuilder(provider) });
        if (response && ![400, 404, 405, 422, 426, 501].includes(response.status)) {
          recordImageBudget(gateway);
          traceCache(meta.history.usage, "responses", gateway.request);
          stats.lastCustomStatus = response.status;
          recordUpstreamFailure(response, { transport: meta.transport, route: "custom", model: body?.model, provider });
          return wrapNativeResponsesUpstream(response, { functions });
        }
        if (response) {
          void response.body?.cancel().catch(() => {});
          stats.customWebSocketFallbacks += 1;
        }
      }
    }
    if (route.translate === "anthropic") {
      // 部分閘道的 Responses 相容層對 Claude 有缺陷，改走原生 /messages 並本機轉譯。
      const { request: anthropicRequest, freeform, toolTargets, compaction, imagesOmitted,
        thinkingTrimmed, toolContext, toolOutputsMerged, lateToolOutputs,
        toolResultsReordered } = toAnthropicRequest(outboundBodyObject, route);
      if (imagesOmitted > 0) stats.imagesOmitted += imagesOmitted;
      if (thinkingTrimmed > 0) stats.trailingThinkingTrimmed += thinkingTrimmed;
      // 同一個 call_id 的多筆輸出（例如 Code Mode 的 notify()）如何被收斂成
      // Anthropic 可接受的單一 tool_result；每次轉譯都會重算，同一段歷史重送會再累加。
      stats.claudeToolOutputsMerged += toolOutputsMerged;
      stats.claudeLateToolOutputs += lateToolOutputs;
      stats.claudeToolResultsReordered += toolResultsReordered;
      stats.claudeToolDefinitionsDeferred += toolContext.toolsDeferred;
      stats.claudeToolDescriptionCharsSaved += toolContext.charsSaved;
      stats.lastClaudeToolContext = toolContext;
      meta.translate = "anthropic";
      meta.freeform = freeform;
      meta.toolTargets = toolTargets;
      meta.compaction = compaction;
      meta.model = body.model;
      meta.requestBody = effectiveBody;
      const budget = budgetToolImages(anthropicRequest, { anthropic: true });
      recordImageBudget(budget);
      meta.anthropicRequest = budget.request;
      stats.translatedRequests += 1;
      const anthropicBody = budget.buffer;
      const messagesLimit = messagesRequestLimit(provider?.apiRoot);
      if (upstreamRequestTooLarge(anthropicBody.length, messagesLimit)) {
        return oversizeResponse(anthropicBody.length, messagesLimit);
      }
      const sendAnthropic = async (payload, payloadBody) => {
        traceCache(meta.history.usage, "messages", payload);
        if (route.transport === "claude-cli") {
          const { fetchClaudeCli } = await import("./claude-cli.mjs");
          const translated = await fetchClaudeCli(payload, {
            ...settings.claudeCli, effort: outboundBodyObject?.reasoning?.effort,
            fast: outboundBodyObject?.service_tier === "priority",
          }, signal, {
            onDiagnostic: (event) => {
              if (event?.type === "cache_marker_fallback") stats.claudeCliCacheFallbacks += 1;
              if (event?.fastState) stats.lastClaudeCliFastState = event.fastState;
              if (event?.fastState) stats.lastClaudeCliFastDisabledReason = event.fastDisabledReason || null;
            },
          });
          if (outboundBodyObject?.service_tier === "priority") stats.claudeCliFastRequests += 1;
          stats.lastCustomStatus = translated.status;
          stats.lastProvider = "claude-cli";
          return translated;
        }
        const upstreamController = new AbortController();
        const upstreamSignal = signal ? AbortSignal.any([signal, upstreamController.signal]) : upstreamController.signal;
        const translated = await fetchCustom(
          provider,
          new URL(`${provider.apiRoot}/messages`),
          requestHeaders,
          payloadBody,
          upstreamSignal,
          { route, usage: meta.history.usage },
        );
        meta.abortClaudeUpstream = () => upstreamController.abort();
        meta.claudeStreamIdleTimeoutMs = claudeStreamIdleTimeoutMs;
        stats.lastCustomStatus = translated.status;
        recordUpstreamFailure(translated, { transport: meta.transport, route: "custom", model: body?.model, provider });
        return translated;
      };
      if (claudeRefusalAutoContinueEnabled()) {
        meta.retryOnRefusal = async ({ partialText }) => {
          const retryRequest = buildClaudeRefusalContinueRequest(meta.anthropicRequest, partialText);
          if (!retryRequest) return null;
          const retryBody = Buffer.from(JSON.stringify(retryRequest));
          if (upstreamRequestTooLarge(retryBody.length, messagesLimit)) return null;
          stats.claudeRefusalRetries += 1;
          process.stderr.write(`model-router-claude-refusal-retry:${JSON.stringify({
            at: new Date().toISOString(),
            model: typeof meta.model === "string" ? meta.model.slice(0, 160) : null,
            transport: meta.transport || null,
            provider: isLocalCli(route) ? route.transport : route?.providerId || null,
            hadText: Boolean(partialText?.trim()),
          })}\n`);
          let retryUpstream;
          try {
            retryUpstream = await sendAnthropic(retryRequest, retryBody);
          } catch (error) {
            if (signal?.aborted) throw error;
            return null;
          }
          if (retryUpstream.status >= 200 && retryUpstream.status < 300 && retryUpstream.body) {
            return { body: meta.wrapRetryStream ? meta.wrapRetryStream(retryUpstream.body) : retryUpstream.body };
          }
          try {
            const text = await retryUpstream.text();
            const retryAfter = retryUpstream.headers?.get?.("retry-after") ?? null;
            const details = upstreamErrorDetails(retryUpstream.status, text, retryAfter);
            return { error: { code: details.code, message: details.message } };
          } catch {
            return null;
          }
        };
      }
      return sendAnthropic(budget.request, anthropicBody);
    }
    const budget = budgetToolImages(outboundBodyObject);
    recordImageBudget(budget);
    const sendChat = async (chatRoute) => {
      // 只有 /chat/completions 的模型：本機轉譯成 Chat Completions，回應再轉回 Responses 事件。
      // 圖片預算先在 Responses 形狀上做，舊的工具截圖與其他路由用同一套規則縮減。
      const chatBodyInput = chatRoute.chatFallback ? resolveReasoningUpdates(budget.request) : budget.request;
      const translatedInput = chatBodyInput === budget.request && !carriesPersistentEffort(chatBodyInput)
        ? chatBodyInput : rewriteCustomBody(chatBodyInput, chatRoute);
      const { request: chatRequest, freeform, toolTargets, compaction,
        toolOutputsMerged, lateToolOutputs, placeholderToolResults } = toChatRequest(translatedInput, chatRoute);
      stats.chatToolOutputsMerged += toolOutputsMerged;
      stats.chatLateToolOutputs += lateToolOutputs;
      stats.chatPlaceholderToolResults += placeholderToolResults;
      meta.translate = "chat";
      meta.freeform = freeform;
      meta.toolTargets = toolTargets;
      meta.compaction = compaction;
      meta.model = body.model;
      meta.requestBody = effectiveBody;
      meta.chatRequest = chatRequest;
      stats.chatTranslatedRequests += 1;
      if (parallelToolCallsRejectedRoutes.has(route.pickerSlug)) delete chatRequest.parallel_tool_calls;
      traceCache(meta.history.usage, "chat", chatRequest);
      const chatBody = Buffer.from(JSON.stringify(chatRequest));
      if (upstreamRequestTooLarge(chatBody.length)) {
        return oversizeResponse(chatBody.length);
      }
      if (chatRoute.transport === "antigravity-cli") {
        const { fetchAntigravityChat } = await import("./antigravity-cli.mjs");
        const agySessionKey = antigravitySessionKey(requestHeaders, chatRoute, historyKey, meta.backgroundKind, comboRole);
        let textDeltas = 0;
        const usage = meta.history.usage;
        usage.bufferedOutput = true;
        if (compaction) usage.acpTrace?.event("compaction-trigger");
        const translated = await fetchAntigravityChat(chatRequest, chatRoute, settings.antigravityCli?.binary,
          translatedInput.reasoning?.effort, signal, agySessionKey, () => {
            textDeltas += 1;
            if (textDeltas > 1) usage.bufferedOutput = false;
          }, meta.connectionNamespace ?? null, usage.acpTrace);
        stats.lastCustomStatus = translated.status;
        stats.lastProvider = chatRoute.transport;
        if (translated.status >= 400) {
          const error = (await translated.clone().json()).error;
          recordUsageEvent(usage, { type: "response.failed", response: { error: { code: "antigravity_cli_error" } } });
          recordRouterError(new RouterRequestError(translated.status, "antigravity_cli_error", error.message, "upstream"),
            { transport: meta.transport, route: "custom", model: body.model });
        }
        return translated;
      }
      const sendChatBody = (payload) => fetchCustom(
        provider,
        new URL(`${provider.apiRoot}/chat/completions`),
        requestHeaders,
        payload,
        signal,
        { route, usage: meta.history.usage },
      );
      let translated = await sendChatBody(chatBody);
      if ((translated.status === 400 || translated.status === 422) && chatRequest.parallel_tool_calls !== undefined &&
        parallelToolCallsRejected(translated.status, await translated.clone().text().catch(() => ""))) {
        void translated.body?.cancel().catch(() => {});
        delete chatRequest.parallel_tool_calls;
        stats.parallelToolCallsRetries += 1;
        traceCache(meta.history.usage, "chat", chatRequest);
        translated = await sendChatBody(Buffer.from(JSON.stringify(chatRequest)));
        if (translated.ok) parallelToolCallsRejectedRoutes.add(route.pickerSlug);
      }
      stats.lastCustomStatus = translated.status;
      recordUpstreamFailure(translated, { transport: meta.transport, route: "custom", model: body?.model, provider });
      return translated;
    };
    if (route.translate === "chat" || deepseekChat) return sendChat(route);
    if (!pinned && chatFallbackRoutes.has(route.pickerSlug)) return sendChat({ ...route, translate: "chat", chatFallback: true });
    let nativeReq = budget.request;
    let nativeModified = false;
    const compactEndpoint = pinned && /\/responses\/compact\/?$/.test(incomingUrl.pathname);
    const functions = pinned ? prepareFunctionResponses(nativeReq, compactEndpoint) : null;
    if (functions) {
      nativeReq = functions.request;
      nativeModified = true;
    }
    const reordered = pinned ? nativeReq : normalizeNativeResponsesHistory(nativeReq);
    if (reordered !== nativeReq) {
      nativeReq = reordered;
      nativeModified = true;
      stats.responsesHistoryReordered += 1;
    }
    const isXai = !pinned && isXaiResponsesHost(provider?.apiRoot);
    let xaiRestoreMap = null;
    if (isXai) {
      const sanitized = sanitizeXaiResponsesRequest(nativeReq);
      if (sanitized.changed) {
        nativeReq = sanitized.body;
        nativeModified = true;
        stats.xaiRequestsSanitized += 1;
      }
      if (sanitized.restoreMap.size > 0) xaiRestoreMap = sanitized.restoreMap;
    }
    const sendNativeResponses = async (reqBuf, persistent) => {
      if (upstreamRequestTooLarge(reqBuf.length, maxRelayRequestBytes)) {
        return oversizeResponse(reqBuf.length, maxRelayRequestBytes);
      }
      const webSocket = route.webSocket === true && upstreamWebSocketEnabled && meta.upstreamState &&
        !compactEndpoint && nativeReq.stream === true
        ? { state: meta.upstreamState, provider, model: route.upstreamModel, chain: route.webSocketProbe === "supported" } : null;
      return fetchCustom(
        provider,
        compactEndpoint ? new URL(provider.apiRoot + "/responses") : targetUrl(true, incomingUrl, provider),
        requestHeaders,
        reqBuf,
        signal,
        { route, headerBuilder: responsesHeaderBuilder(provider), usage: meta.history.usage, persistent, webSocket },
      );
    };
    const outboundBody = nativeModified ? Buffer.from(JSON.stringify(nativeReq)) : budget.buffer;
    const persistent = nativePersistent(route) && carriesPersistentEffort(nativeReq) ? { original: nativeReq } : null;
    const upstream = await sendNativeResponses(outboundBody, persistent);
    nativeReq = persistent?.sent ?? nativeReq;
    traceCache(meta.history.usage, "responses", nativeReq);
    stats.lastCustomStatus = upstream.status;
    if (upstream.status === 400 || upstream.status === 422 || upstream.status === 502) {
      const text = await upstream.text();
      if (!pinned && (upstream.status === 400 || upstream.status === 422) && usesCodexToolShapes(nativeReq) && codexShapeRejected(upstream.status, text)) {
        chatFallbackRoutes.add(route.pickerSlug);
        stats.codexShapeChatFallbacks += 1;
        stats.lastCodexShapeChatFallback = { model: body?.model ?? null, provider: provider?.id ?? null, at: new Date().toISOString() };
        return sendChat({ ...route, translate: "chat", chatFallback: true });
      }
      const opaque = detectOpaqueStateRejection(upstream.status, text, nativeReq, true);
      if (opaque) {
        const hasEncryptedTask = carriesEncryptedAgentTask(nativeReq);
        const rectified = rectifyOpaqueState(nativeReq, opaque);
        if (!rectified.applied && hasEncryptedTask) return unreadableAgentTaskResponse();
        if (rectified.applied) {
          stats.opaqueStateRectifications += 1;
          traceCache(meta.history.usage, "responses", rectified.body);
          const retried = await sendNativeResponses(Buffer.from(JSON.stringify(rectified.body)));
          stats.lastCustomStatus = retried.status;
          if (retried.ok) return wrapNativeResponsesUpstream(retried, { functions, xaiRestoreMap, xaiNormalize: isXai });
          if (hasEncryptedTask && (retried.status === 400 || retried.status === 422 || retried.status === 502)) {
            const retryText = await retried.text();
            if (detectOpaqueStateRejection(retried.status, retryText, rectified.body, true)) {
              return unreadableAgentTaskResponse();
            }
            const retryHeaders = new Headers(retried.headers);
            retryHeaders.delete("content-encoding");
            retryHeaders.delete("content-length");
            const rebuiltRetry = new Response(retryText, { status: retried.status, statusText: retried.statusText, headers: retryHeaders });
            recordUpstreamFailure(rebuiltRetry, { transport: meta.transport, route: "custom", model: body?.model, provider });
            return rebuiltRetry;
          }
          recordUpstreamFailure(retried, { transport: meta.transport, route: "custom", model: body?.model, provider });
          return retried;
        }
      }
      const headers = new Headers(upstream.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      const rebuilt = new Response(text, { status: upstream.status, statusText: upstream.statusText, headers });
      recordUpstreamFailure(rebuilt, { transport: meta.transport, route: "custom", model: body?.model, provider,
        detail: codexShapeRejected(upstream.status, text) ? "上游不接受 Codex 的工具格式（additional_tools、namespace 或 custom 工具）" : null });
      return rebuilt;
    }
    recordUpstreamFailure(upstream, { transport: meta.transport, route: "custom", model: body?.model, provider });
    return upstream.ok ? wrapNativeResponsesUpstream(upstream, {
      functions, xaiRestoreMap, xaiNormalize: isXai, onCompleted: persistent?.onCompleted,
    }) : upstream;
  }

  if (!authDigest(requestHeaders)) {
    return new Response(
      JSON.stringify({
        error: { message: "需要 ChatGPT 身份驗證", type: "auth_error" },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  }
  await checkOfficialQuotaProtection(requestHeaders, signal);
  stats.official += 1;
  const sendOfficial = (reqBuf) => timedModelFetch(meta.history.usage, targetUrl(false, incomingUrl), {
    method: "POST",
    headers: buildOfficialHeaders(requestHeaders),
    body: reqBuf,
    redirect: "manual",
    signal,
  });
  traceCache(meta.history.usage, "responses", outboundBodyObject);
  let upstream = await sendOfficial(
    effectiveBody === body && bodyBuffer ? bodyBuffer : Buffer.from(JSON.stringify(outboundBodyObject)),
  );
  stats.lastOfficialStatus = upstream.status;
  recordOfficialQuotaHeaders(requestHeaders, upstream.headers);
  if (upstream.status === 400 || upstream.status === 422 || upstream.status === 502) {
    const text = await upstream.text();
    const opaque = detectOpaqueStateRejection(upstream.status, text, outboundBodyObject, false);
    if (opaque) {
      const hasEncryptedTask = carriesEncryptedAgentTask(outboundBodyObject);
      const rectified = rectifyOpaqueState(outboundBodyObject, opaque);
      if (!rectified.applied && hasEncryptedTask) return unreadableAgentTaskResponse();
      if (rectified.applied) {
        stats.opaqueStateRectifications += 1;
        traceCache(meta.history.usage, "responses", rectified.body);
        upstream = await sendOfficial(Buffer.from(JSON.stringify(rectified.body)));
        stats.lastOfficialStatus = upstream.status;
        recordOfficialQuotaHeaders(requestHeaders, upstream.headers);
        recordUpstreamFailure(upstream, { transport: meta.transport, route: "official", model: body?.model });
        if (upstream.status === 200) markAuthValidated(requestHeaders);
        return upstream;
      }
    }
    const headers = new Headers(upstream.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    upstream = new Response(text, { status: upstream.status, statusText: upstream.statusText, headers });
  }
  recordUpstreamFailure(upstream, { transport: meta.transport, route: "official", model: body?.model });
  if (upstream.status === 200) markAuthValidated(requestHeaders);
  return upstream;
}

// Codex 內建的 image_gen 工具打的是 /v1/images/generations。路由器原本只認
// /healthz、/models 與 /responses，其餘一律回自己的 404——所以使用者看到的
// 「內建圖片生成服務回傳 404」其實是路由器擋掉的，跟上游無關。
//
// 官方後端沒有這條路徑（officialBase 是 .../backend-api/codex），但自訂閘道有，
// 因此一律轉給自訂閘道。閘道若不支援，它自己的錯誤訊息也比路由器的 404 有用。
export const IMAGE_PATH_PATTERN = /^\/(?:v1\/)?images\/(?:generations|edits|variations)$/;
export const ARK_IMAGE_PATH_PATTERN = /^\/v2\/extend\/image\/ark_gpt_image\/(?:generations|edits|tasks\/[A-Za-z0-9_-]{1,160})$/;
// router-imagegen 的 Nano Banana（Gemini 圖片模型）：chat 轉到供應商的 chat/completions，
// gemini 轉到供應商 origin 下的 Gemini 原生 generateContent。
export const ROUTER_IMAGE_PATH_PATTERN = /^\/v1\/router-images\/(chat|gemini)$/;
const GEMINI_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}){0,3}$/;

// 路由器只聽 127.0.0.1，但瀏覽器裡的任何網頁都能對它發請求：跨站的「簡單請求」
// （text/plain、multipart/form-data 的 POST）不會觸發 CORS 預檢，照樣送達；
// DNS rebinding 更能讓惡意網頁以同源身分送出請求並讀到回應。兩層防護：
//
//   1. Host 只接受本機名稱。DNS rebinding 的請求帶的是攻擊者的網域。
//   2. 花費中轉額度、又不要求 ChatGPT 憑證的端點（生圖、Ark）拒絕瀏覽器請求。
//      瀏覽器的 POST 一定帶 Origin，現行瀏覽器的每個請求也都帶 Sec-Fetch-Site；
//      Codex 本身與 imagegen 命令（Node fetch）兩者都不帶。
//
// /responses 不必另外擋：自訂路由本來就要求 ChatGPT 憑證，瀏覽器頁面拿不到。
const loopbackHostnames = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLoopbackHost(value) {
  // HTTP/1.0 等不帶 Host 的用戶端不會是瀏覽器。
  if (typeof value !== "string" || !value) return true;
  const host = value.trim().toLowerCase();
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.replace(/:\d+$/, "");
  return loopbackHostnames.has(name.replace(/\.$/, ""));
}

export function isBrowserRequest(headers) {
  if (headers?.origin != null) return true;
  const site = headers?.["sec-fetch-site"];
  // none 代表使用者自己在網址列開啟，不是網頁發起的請求。
  return typeof site === "string" && site !== "none";
}

function rejectBrowserRequest(request, response) {
  if (!isBrowserRequest(request.headers)) return false;
  stats.browserRequestsRejected += 1;
  writeJson(response, 403, {
    error: {
      message: "拒絕來自瀏覽器網頁的生圖請求：這個端點會使用中轉 API Key，只接受 Codex 與本機命令。",
      type: "router_error",
      code: "browser_request_rejected",
    },
  });
  return true;
}

async function handleArkImages(request, response, incomingUrl) {
  const taskQuery = incomingUrl.pathname.includes("/tasks/");
  if (!ARK_IMAGE_PATH_PATTERN.test(incomingUrl.pathname) || request.method !== (taskQuery ? "GET" : "POST")) {
    writeJson(response, 404, { error: { message: "未知的 Ark 圖片任務端點。" } });
    return;
  }
  if (rejectBrowserRequest(request, response)) return;
  request.routerContext.route = "custom";
  request.routerContext.provider = null;
  const provider = imageProviderFor(request.headers);
  request.routerContext.provider = provider;
  if (authDigest(request.headers)) await validateOfficialAuth(request.headers);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxUpstreamRequestBytes) { writeJson(response, 413, { error: { message: "Ark 圖片請求過大。" } }); return; }
    chunks.push(chunk);
  }
  const controller = new AbortController();
  request.on("aborted", () => controller.abort());
  response.on("close", () => { if (!response.writableFinished) controller.abort(); });
  // 此路徑相對於已配置的供應商 origin，不接在 /v1 後，也不轉送官方後端。
  // 任務提交只發一次，不以 401/403 為由重送付費提交。Key 由快取提供：Windows 的密文檔
  // 一改寫就會重讀，不必每次都起 PowerShell（任務輪詢每 2 秒一次，以前每次都卡住路由器）。
  const apiKey = await getApiKey(provider, false, activeKeySlot(provider));
  const upstream = await fetch(new URL(incomingUrl.pathname, new URL(provider.apiRoot).origin), {
    method: request.method, headers: buildCustomHeaders(request.headers, apiKey),
    body: taskQuery ? undefined : Buffer.concat(chunks), redirect: "manual", signal: controller.signal,
  });
  stats.arkImageRequests += 1;
  stats.lastImageProvider = provider.id;
  stats.lastImageStatus = upstream.status;
  await streamUpstream(upstream, response);
}

async function handleRouterImages(request, response, incomingUrl) {
  const mode = ROUTER_IMAGE_PATH_PATTERN.exec(incomingUrl.pathname)?.[1];
  if (!mode || request.method !== "POST") {
    writeJson(response, 404, { error: { message: "未知的生圖端點。" } });
    return;
  }
  if (rejectBrowserRequest(request, response)) return;
  request.routerContext.route = "custom";
  request.routerContext.provider = null;
  const provider = imageProviderFor(request.headers);
  request.routerContext.provider = provider;
  if (authDigest(request.headers)) await validateOfficialAuth(request.headers);
  const rawBody = await readRequestBody(request);
  const abortController = new AbortController();
  request.on("aborted", () => abortController.abort());
  response.on("close", () => { if (!response.writableFinished) abortController.abort(); });
  let upstream;
  if (mode === "chat") {
    upstream = await fetchCustom(provider, new URL(`${provider.apiRoot}/chat/completions`), request.headers, rawBody, abortController.signal);
  } else {
    let body;
    try { body = JSON.parse(rawBody.toString("utf8")); } catch { body = null; }
    const model = body?.model;
    if (!body || typeof body !== "object" || typeof model !== "string" || !GEMINI_MODEL_PATTERN.test(model)) {
      writeJson(response, 400, { error: { message: "Gemini 生圖請求格式無效。", type: "router_error" } });
      return;
    }
    delete body.model;
    // 原生介面用 x-goog-api-key 帶 Key；生圖是付費請求，不因 401/403 換 Key 重送。
    const apiKey = await getApiKey(provider, false, activeKeySlot(provider));
    upstream = await fetch(new URL(`/v1beta/models/${model}:generateContent`, new URL(provider.apiRoot).origin), {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body), redirect: "manual", signal: abortController.signal,
    });
  }
  stats.geminiImageRequests += 1;
  stats.lastImageProvider = provider.id;
  stats.lastImageStatus = upstream.status;
  await streamUpstream(upstream, response);
}


async function handleImages(request, response, incomingUrl) {
  // 與自訂模型同一套驗證，但只在請求真的帶了 ChatGPT 憑證時才驗。
  // image_gen 是用戶端工具，未必會帶上 /responses 那組標頭；若因為缺標頭就擋下，
  // 使用者只會從一個 404 換成一個 401，問題沒解決。路由器只聽 127.0.0.1，
  // 因此放行沒有標頭的請求；但瀏覽器網頁發起的請求一律拒絕（見 isBrowserRequest）。
  if (rejectBrowserRequest(request, response)) return;
  request.routerContext.route = "custom";
  request.routerContext.provider = null;
  const provider = imageProviderFor(request.headers);
  request.routerContext.provider = provider;
  if (authDigest(request.headers)) await validateOfficialAuth(request.headers);
  const rawBody = await readRequestBody(request);

  const abortController = new AbortController();
  request.on("aborted", () => abortController.abort());
  response.on("close", () => { if (!response.writableFinished) abortController.abort(); });

  // 影像請求可能是 multipart（edits），因此原樣轉發位元組，不做解析。
  const path = incomingUrl.pathname.startsWith("/v1/")
    ? incomingUrl.pathname.slice(3)
    : incomingUrl.pathname;
  const upstream = await fetchCustom(
    provider,
    new URL(`${provider.apiRoot}${path}${incomingUrl.search}`),
    request.headers,
    rawBody,
    abortController.signal,
  );
  stats.imageRequests += 1;
  stats.lastImageProvider = provider.id;
  stats.lastImageStatus = upstream.status;
  await streamUpstream(upstream, response);
}

async function handleResponses(request, response, incomingUrl) {
  const startedAt = Date.now();
  const encoding = request.headers["content-encoding"];
  if (encoding && encoding !== "identity" && encoding !== "zstd") {
    writeJson(response, 415, {
      error: { message: "不支援的請求內容編碼", type: "router_error" },
    });
    return;
  }
  const encodedBody = await readRequestBody(request);
  const decodedBody = decodeRequestBody(encodedBody, encoding);
  let body;
  try {
    body = JSON.parse(decodedBody.toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid request object");
  } catch (error) {
    if (error?.code === "ERR_STRING_TOO_LONG") {
      throw requestTooLargeError("http", decodedBody.length, maxHttpBodyBytes);
    }
    writeJson(response, 400, { error: { message: "JSON 格式無效", type: "router_error" } });
    return;
  }
  request.routerContext.model = body?.model;
  request.routerContext.route = typeof body?.model === "string" && body.model.startsWith("custom/")
    ? "custom" : "official";
  request.routerContext.responsesStream = body.stream === true && /\/responses\/?$/.test(incomingUrl.pathname);

  const abortController = new AbortController();
  let finished = false;
  request.on("aborted", () => abortController.abort());
  response.on("finish", () => {
    finished = true;
  });
  response.on("close", () => {
    if (!finished) abortController.abort();
  });

  const meta = { transport: "http", startedAt };
  // 擷取原本只蓋 WebSocket 路徑。但 Codex 反覆握手失敗後會退回 HTTPS，之後所有
  // 請求都走這裡——上游在這條路上出錯時，開了擷取也一個檔案都拿不到。
  const captureId = captureNext(
    typeof body.model === "string" && routeMap.has(body.model) ? "custom-http" : "official-http",
  );
  if (captureId) captureWrite(captureId, "request.json", JSON.stringify(body, null, 2));
  const upstream = await fetchModelUpstream(
    request.headers,
    incomingUrl,
    body,
    decodedBody,
    abortController.signal,
    meta,
  );
  if (captureId && meta.anthropicRequest) {
    captureWrite(
      captureId,
      "anthropic-request.json",
      JSON.stringify(meta.anthropicRequest, null, 2),
    );
  }
  if (captureId && meta.chatRequest) captureWrite(captureId, "chat-request.json", JSON.stringify(meta.chatRequest, null, 2));
  captureWrite(captureId, "upstream-status.txt", `${upstream.status}\n`);
  if (meta.translate && upstream.status >= 200 && upstream.status < 300) {
    await bridgeTranslatedToHttp(upstream, response, meta);
    return;
  }
  // Anthropic 的錯誤內文是 {type:"error", error:{type, message}}，Codex 看的是 OpenAI
  // 形狀的 error.code。改寫成它認得的值，例如 prompt is too long → context_length_exceeded。
  // Chat Completions 的錯誤雖然已是 OpenAI 形狀，錯誤碼各家寫法不一，一樣要改寫。
  if (meta.translate) {
    const text = await upstream.text();
    captureWrite(captureId, "upstream-error.txt", text);
    const retryAfter = upstream.headers.get("retry-after");
    const details = upstreamErrorDetails(upstream.status, text, retryAfter);
    response.writeHead(upstream.status, {
      "content-type": "application/json",
      ...(retryAfter ? { "retry-after": retryAfter } : {}),
    });
    response.end(JSON.stringify({ error: { ...details.error, code: details.code, message: details.message } }));
    return;
  }
  // 只有開了擷取才走這條：把上游的錯誤內文留下來再原樣回覆。上游錯誤的正文
  // 常比客戶端顯示的那一行詳細，而它一旦串出去就沒了。
  if (captureId && (upstream.status < 200 || upstream.status >= 300)) {
    const text = await upstream.text();
    captureWrite(captureId, "upstream-error.txt", text);
    response.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
    });
    response.end(text);
    return;
  }
  await streamUpstream(upstream, response, meta.history, true);
}

const websocketMagic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
// 本機必須先收得到含舊截圖的完整請求，才有機會縮減；與上游門檻分開。
// 與 maxHttpBodyBytes 共用上限，避免調高設定後仍被 WebSocket 寫死門檻截斷。
const maxWebSocketMessageBytes = maxHttpBodyBytes;

function webSocketLimitError(payloadLength, limit) {
  const error = new Error("WebSocket 訊息超過路由器限制");
  error.code = "WS_MESSAGE_TOO_LARGE";
  error.limit = limit;
  error.payloadBytes = typeof payloadLength === "bigint"
    ? (payloadLength <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(payloadLength) : null)
    : (Number.isFinite(payloadLength) ? payloadLength : null);
  return error;
}

export function encodeWebSocketFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (body.length <= 125) {
    header = Buffer.from([0x80 | opcode, body.length]);
  } else if (body.length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, body]);
}

function sendWebSocketFrame(socket, opcode, payload) {
  if (!socket.destroyed && socket.writable) {
    socket.write(encodeWebSocketFrame(opcode, payload));
  }
}

// Codex 不處理 type:"error"（日誌: unhandled responses event），只送它會無聲卡死。
// 413 會被既有的錯誤路徑接住：HTTP 那條原樣轉發，WebSocket 那條轉成
// type:"error" 加 response.failed。因此這裡不必自己處理兩種傳輸。
function oversizeResponse(bytes, limit = maxUpstreamRequestBytes) {
  stats.oversizeRejects += 1;
  process.stderr.write(`model-router-request-too-large:${bytes}\n`);
  return new Response(
    JSON.stringify({
      error: {
        message: oversizeMessage(bytes, limit),
        type: "router_error",
        code: "request_too_large",
      },
    }),
    { status: 413, headers: { "content-type": "application/json" } },
  );
}

// response.failed 是 Responses API 標準的失敗終止事件，Codex 有對應處理。
// 所有錯誤路徑都必須經過這裡，否則就會留下卡死的缺口。
function responseFailedEvent(code, message) {
  return {
    type: "response.failed",
    sequence_number: 0,
    response: {
      id: `resp_router_${Date.now().toString(36)}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "failed",
      error: { code: String(code), message: String(message) },
      incomplete_details: null,
      output: [],
      usage: null,
    },
  };
}

function sendResponseFailed(socket, code, message) {
  sendWebSocketJson(socket, responseFailedEvent(code, message));
  stats.responseFailedSent += 1;
}

// 上游串流可以在沒送出任何終止事件的情況下「乾淨」結束——代理把串流丟掉時，
// 讀取端看到的是 EOF 而不是例外，所以 catch 接不到；非 2xx 的檢查也早就過了，
// 因為標頭當初是 200。此時若就這樣收工關閉連線，Codex 只會看到
// 「websocket closed by server before response.completed」，等同無聲卡死。
// 凡是逐塊讀上游串流的地方，讀完都要確認終止事件真的送出去了。
//
// 頂層的 error 不算終止事件：Codex 只認下面三種，單獨的 error 會被直接忽略，
// WebSocket 上要空等閒置逾時（預設 300 秒）才重試。上游送了 error 就結束串流時，
// 用 responseFailedFromErrorEvent 把它的內容轉成 response.failed 補上。
const terminalEventTypes = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
]);

export function isTerminalEvent(event) {
  return terminalEventTypes.has(event?.type);
}

// 上游 error 事件有兩種形狀：Responses 串流的 {type, code, message}，以及包一層的
// {type, error: {type, code, message}, status}。錯誤碼換成 Codex 認得的值。
export function responseFailedFromErrorEvent(event) {
  const source = event?.error && typeof event.error === "object" ? event.error : event;
  const { code, message } = codexErrorFromUpstream({
    code: source?.code,
    type: source?.type === "error" ? null : source?.type,
    message: source?.message,
  }, { status: Number.isInteger(event?.status) ? event.status : null });
  stats.upstreamErrorsWithoutTerminal += 1;
  return responseFailedEvent(code, message);
}

// Retry-After 可以是秒數或 HTTP 日期（RFC 9110 §10.2.3），換算成還要等幾秒；
// 無法解析或時間已過就回 null。HTTP 日期一律是 GMT，但 asctime 格式不寫時區，
// Date.parse 會當成本機時間，所以沒寫時區時補上 GMT。
export function parseRetryAfter(value, now = Date.now()) {
  const text = value == null ? "" : String(value).trim();
  if (!text) return null;
  const seconds = /^\d+(?:\.\d+)?$/.test(text)
    ? Number(text)
    : (Date.parse(/\b(?:GMT|UTC)\b|[+-]\d{4}$/i.test(text) ? text : `${text} GMT`) - now) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null;
}

// 非 2xx 回應的內文：OpenAI 形狀 {error: {...}}、Anthropic 形狀 {type, error: {...}}、
// 少數閘道的 {error: "文字"}，或根本不是 JSON。error 保留上游原樣，code／message
// 換成 Codex 認得的形式。
export function upstreamErrorDetails(status, rawText, retryAfter = null) {
  let payload = null;
  try { payload = JSON.parse(rawText); } catch {}
  const error = typeof payload?.error === "string"
    ? { message: payload.error }
    : (payload?.error && typeof payload.error === "object" ? payload.error : null);
  const mapped = codexErrorFromUpstream(error || { message: rawText || "" }, {
    status,
    retryAfterSeconds: parseRetryAfter(retryAfter),
  });
  return {
    error: error || { type: "router_upstream_error", code: String(status), message: mapped.message },
    ...mapped,
  };
}

const truncatedStreamMessage = "上游串流在送出終止事件前就結束";

function noteTruncatedStream() {
  stats.truncatedUpstreamStreams += 1;
  process.stderr.write("model-router-upstream-stream-truncated\n");
}

function sendWebSocketJson(socket, payload) {
  sendWebSocketFrame(socket, 0x1, JSON.stringify(payload));
}

function closeWebSocket(socket, code = 1000, reason = "") {
  if (socket.destroyed || !socket.writable) return;
  const reasonBytes = Buffer.from(reason).subarray(0, 123);
  const payload = Buffer.allocUnsafe(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  sendWebSocketFrame(socket, 0x8, payload);
  socket.end();
}

// buffer 開頭那個訊框總共需要幾個位元組；標頭還不完整時，回傳至少還要讀到的長度。
export function webSocketFrameLength(buffer, limit = maxWebSocketMessageBytes) {
  if (buffer.length < 2) return 2;
  const second = buffer[1];
  let payloadLength = second & 0x7f;
  let header = 2;
  if (payloadLength === 126) {
    header = 4;
    if (buffer.length < header) return header;
    payloadLength = buffer.readUInt16BE(2);
  } else if (payloadLength === 127) {
    header = 10;
    if (buffer.length < header) return header;
    const longLength = buffer.readBigUInt64BE(2);
    if (longLength > BigInt(limit)) throw webSocketLimitError(longLength, limit);
    payloadLength = Number(longLength);
  }
  if (payloadLength > limit) throw webSocketLimitError(payloadLength, limit);
  if (second & 0x80) header += 4;
  return header + payloadLength;
}

// 逐塊累積 TCP 資料，湊滿一個完整訊框才合併並解析。
//
// 以前每收到一塊就把整個緩衝區 Buffer.concat 再從頭解析：Codex 送來的一則 30 MB
// response.create（長對話帶著 base64 截圖很常見）以 64 KiB 分塊到達，累計要複製
// 約 7 GiB，實測 1.3 秒；先讀標頭算出訊框長度、收齊再合併只要約 50 毫秒。
// 標頭一到就檢查長度上限，不必等整個超大訊框收完才拒絕。
export function createWebSocketFrameReader(initial = Buffer.alloc(0), limit = maxWebSocketMessageBytes) {
  let chunks = initial.length ? [initial] : [];
  let buffered = initial.length;
  // 不在這裡解析 initial：建構時丟出例外（例如超過上限的標頭）沒有人接得住，
  // 留到下一次 push，由呼叫端既有的錯誤處理關閉連線。
  let needed = 2;
  const reader = {
    // 合併時複製的累計位元組數，供測試確認不再是平方成長。
    copiedBytes: 0,
    push(chunk) {
      if (chunk.length) {
        chunks.push(chunk);
        buffered += chunk.length;
      }
      if (buffered < needed) {
        // 標頭可能還沒到齊：湊到能算出長度為止（標頭最多 14 個位元組，複製成本可忽略）。
        if (chunks.length > 1 && buffered <= 14) {
          chunks = [Buffer.concat(chunks, buffered)];
          needed = webSocketFrameLength(chunks[0], limit);
        }
        if (buffered < needed) return [];
      }
      const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
      if (chunks.length > 1) reader.copiedBytes += buffered;
      const { frames, remainder } = parseWebSocketFrames(buffer, limit);
      // remainder 是大緩衝區的切片；複製一份，免得一小段殘餘資料留住整個緩衝區。
      const rest = remainder.length && remainder.length < buffer.length ? Buffer.from(remainder) : remainder;
      chunks = rest.length ? [rest] : [];
      buffered = rest.length;
      needed = webSocketFrameLength(rest, limit);
      return frames;
    },
  };
  return reader;
}

export function parseWebSocketFrames(buffer, limit = maxWebSocketMessageBytes) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    let payloadLength = second & 0x7f;
    let cursor = offset + 2;
    if (payloadLength === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLength = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLength === 127) {
      if (cursor + 8 > buffer.length) break;
      const longLength = buffer.readBigUInt64BE(cursor);
      if (longLength > BigInt(limit)) {
        throw webSocketLimitError(longLength, limit);
      }
      payloadLength = Number(longLength);
      cursor += 8;
    }
    if (payloadLength > limit) {
      throw webSocketLimitError(payloadLength, limit);
    }
    const masked = (second & 0x80) !== 0;
    let mask = null;
    if (masked) {
      if (cursor + 4 > buffer.length) break;
      mask = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }
    if (cursor + payloadLength > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLength));
    if (mask) {
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= mask[index % 4];
      }
    }
    frames.push({
      fin: (first & 0x80) !== 0,
      opcode: first & 0x0f,
      payload,
    });
    offset = cursor + payloadLength;
  }
  return { frames, remainder: buffer.subarray(offset) };
}

function sseData(block) {
  return block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
}

function observeResponsesSse(onEvent) {
  const decoder = new TextDecoder();
  let pending = "";
  const parse = (block) => {
    const data = sseData(block);
    if (data && data !== "[DONE]") onEvent(JSON.parse(data));
  };
  return {
    write(chunk) {
      pending += decoder.decode(chunk, { stream: true });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(pending);
        if (!match) break;
        parse(pending.slice(0, match.index));
        pending = pending.slice(match.index + match[0].length);
      }
    },
    finish() {
      pending += decoder.decode();
      if (pending.trim()) parse(pending);
    },
  };
}

function sendSseBlockToWebSocket(socket, block, onEvent = null, imageState = null) {
  const data = sseData(block);
  if (!data || data === "[DONE]") return;
  const parsed = JSON.parse(data);
  if (onEvent) onEvent(parsed);

  // response.completed 要補上合成的項目，Codex 的最終狀態才與串流一致。
  if (imageState && parsed?.type === "response.completed" && imageState.pending.length > 0) {
    for (const injection of imageState.pending) emitViewImageCall(socket, injection);
    const rewritten = structuredClone(parsed);
    if (Array.isArray(rewritten.response?.output)) {
      for (const injection of imageState.pending) rewritten.response.output.push(injection.item);
    }
    imageState.pending = [];
    sendWebSocketJson(socket, rewritten);
    stats.websocketEvents += 1;
    return;
  }

  // 原樣轉發：不重新序列化，避免動到上游的位元組。
  sendWebSocketFrame(socket, 0x1, data);
  stats.websocketEvents += 1;

  if (imageState) noteImageGenerationItem(parsed, imageState);
}

// 記下這一輪出現過的最大 output_index，合成項目才不會撞號。
function noteImageGenerationItem(event, imageState) {
  if (Number.isFinite(event?.output_index)) {
    imageState.maxIndex = Math.max(imageState.maxIndex, event.output_index);
  }
  if (event?.type !== "response.output_item.done") return;
  const item = event.item;
  if (item?.type !== "image_generation_call" || item.status !== "completed") return;
  const path = saveGeneratedImage(item);
  if (!path) return;
  stats.imagesSaved += 1;
  if (!viewImageBridgeEnabled) return;
  const callId = ROUTER_IMAGE_CALL_PREFIX + randomBytes(12).toString("hex");
  imageState.pending.push({
    path,
    item: {
      id: "fc_" + randomBytes(24).toString("hex"),
      type: "function_call",
      call_id: callId,
      name: "view_image",
      arguments: JSON.stringify({ path }),
      status: "completed",
    },
  });
}

// 合成一次 view_image 呼叫的完整事件序列，讓 Codex 當成正常工具呼叫執行。
function emitViewImageCall(socket, injection) {
  const index = injection.outputIndex;
  const { item } = injection;
  sendWebSocketJson(socket, {
    type: "response.output_item.added",
    output_index: index,
    item: { ...item, arguments: "", status: "in_progress" },
  });
  sendWebSocketJson(socket, {
    type: "response.function_call_arguments.delta",
    item_id: item.id,
    output_index: index,
    delta: item.arguments,
  });
  sendWebSocketJson(socket, {
    type: "response.function_call_arguments.done",
    item_id: item.id,
    output_index: index,
    arguments: item.arguments,
  });
  sendWebSocketJson(socket, { type: "response.output_item.done", output_index: index, item });
  stats.websocketEvents += 4;
  stats.viewImageCallsInjected += 1;
}

export async function bridgeSseToWebSocket(upstream, socket, captureId = null, history = null) {
  stats.lastWebSocketStatus = upstream.status;
  if (upstream.status < 200 || upstream.status >= 300) {
    const rawText = await upstream.text();
    // 狀態碼字串（"400"、"429"）Codex 不認得：上下文爆掉會被白白重試，限流也不會等。
    const details = upstreamErrorDetails(upstream.status, rawText, upstream.headers?.get?.("retry-after"));
    sendWebSocketJson(socket, { type: "error", error: details.error });
    sendResponseFailed(socket, details.code, details.message);
    // 關閉連線的策略需要區分兩種錯誤：
    //
    // 1) 預熱請求（websocket.warmup=true）在部分閘道上必定失敗，但 Codex 會忽略
    //    並在同一條連線上送出真正的請求。此時關閉連線只會讓每次工具往返多付
    //    一次斷線重試，所以不能關。
    //
    // 2) previous_response_id 不被支援：Codex 在工具接續回合只送工具結果並倚賴
    //    伺服器保存狀態，而它是以「連線」為單位判斷伺服器是否具備該能力。
    //    此時若不關閉，Codex 收到它不認得的 type:"error" 會無聲卡死；關閉後
    //    它會重連，並在新連線上重送完整歷史 —— 因此這種錯誤必須關。
    const isStatefulUnsupported =
      typeof rawText === "string" && rawText.includes("previous_response_id");
    if (isStatefulUnsupported || closeOnUpstreamError) {
      stats.upstreamErrorCloses += 1;
      if (isStatefulUnsupported) stats.statefulFallbacks += 1;
      closeWebSocket(socket, 1011, `upstream ${upstream.status}`);
    }
    return;
  }
  if (!upstream.body) throw new Error("WebSocket 上游響應沒有內文");

  let sawTerminal = false;
  let upstreamError = null;
  const onEvent = (event) => {
    if (isTerminalEvent(event)) sawTerminal = true;
    else if (event?.type === "error") upstreamError = event;
    rememberHistoryEvent(history, event);
  };
  const imageState = { pending: [], maxIndex: -1 };
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of upstream.body) {
    captureAppend(captureId, "response.sse", Buffer.from(chunk));
    pending += decoder.decode(chunk, { stream: true });
    for (;;) {
      const match = /\r?\n\r?\n/.exec(pending);
      if (!match) break;
      const block = pending.slice(0, match.index);
      pending = pending.slice(match.index + match[0].length);
      assignInjectionIndices(imageState);
      sendSseBlockToWebSocket(socket, block, onEvent, imageState);
    }
  }
  pending += decoder.decode();
  if (pending.trim()) {
    assignInjectionIndices(imageState);
    sendSseBlockToWebSocket(socket, pending, onEvent, imageState);
  }
  if (!sawTerminal) {
    if (upstreamError) {
      sendWebSocketJson(socket, responseFailedFromErrorEvent(upstreamError));
      stats.responseFailedSent += 1;
    } else {
      noteTruncatedStream();
      sendResponseFailed(socket, "upstream_stream_truncated", truncatedStreamMessage);
    }
  }
}

// 合成項目排在這一輪所有真實項目之後，避免與上游的 output_index 相撞。
function assignInjectionIndices(imageState) {
  for (const injection of imageState.pending) {
    if (injection.outputIndex === undefined) {
      imageState.maxIndex += 1;
      injection.outputIndex = imageState.maxIndex;
    }
  }
}

function startWebSocketHeartbeat(socket) {
  const timer = setInterval(() => {
    if (socket.destroyed || !socket.writable) return;
    sendWebSocketFrame(socket, 0x9, Buffer.alloc(0));
    stats.heartbeats += 1;
  }, heartbeatIntervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}

// --- 上游 WebSocket（僅官方路由）-------------------------------------------
// 官方後端支援 Responses 的 WebSocket 模式，同一條連線可用 previous_response_id
// 接續，每輪只送新項目。實測（2026-09-02，官方 backend）：
//   - 同一條連線接續：成功
//   - 換一條連線沿用舊 id：Invalid previous_response_id
//   - generate:false 預熱：成功，且其 id 可被接續
// 因此接續狀態必須以「上游連線」為單位追蹤；跨連線、跨模型或找不到來源時，
// 一律改送本機重建的完整歷史，等價於原本的 HTTP 行為。
//
// 客戶端送出的訊框必須加遮罩（RFC 6455），與伺服器端的 encodeWebSocketFrame 不同。
export function encodeMaskedWebSocketFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (body.length <= 125) {
    header = Buffer.from([0x80 | opcode, 0x80 | body.length]);
  } else if (body.length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  const mask = randomBytes(4);
  const masked = Buffer.allocUnsafe(body.length);
  for (let index = 0; index < body.length; index += 1) {
    masked[index] = body[index] ^ mask[index % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function officialWebSocketTarget() {
  const url = new URL(officialBase + "/responses");
  return {
    host: url.hostname,
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    path: url.pathname + url.search,
    secure: url.protocol === "https:",
  };
}

function connectUpstreamWebSocket(requestHeaders, timeoutMs = 15000) {
  const target = officialWebSocketTarget();
  if (!target.secure) throw new Error("上游 WebSocket 需要 HTTPS 端點");
  const key = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(key + websocketMagic).digest("base64");
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: target.host,
      port: target.port,
      servername: target.host,
    });
    let settled = false;
    let buffer = Buffer.alloc(0);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const timer = setTimeout(() => fail(Object.assign(
      new Error("上游 WebSocket 握手逾時"), { code: "ETIMEDOUT" },
    )), timeoutMs);
    const onHandshakeData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const boundary = buffer.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      const headerText = buffer.subarray(0, boundary).toString("utf8");
      const remainder = buffer.subarray(boundary + 4);
      const status = Number(/^HTTP\/1\.[01]\s+(\d+)/.exec(headerText)?.[1]);
      if (status !== 101) {
        fail(new RouterRequestError(
          502, "upstream_websocket_rejected", `上游 WebSocket 握手失敗（HTTP ${status || "未知"}）。`,
          "websocket_handshake", status || null,
        ));
        return;
      }
      const acceptLine = /sec-websocket-accept:\s*(\S+)/i.exec(headerText)?.[1];
      if (acceptLine !== expectedAccept) {
        fail(new Error("上游 WebSocket 握手驗證失敗"));
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.off("data", onHandshakeData);
      socket.off("error", fail);
      recordOfficialQuotaHeaders(requestHeaders, headerText);
      resolve(createUpstreamSession(socket, remainder));
    };
    socket.on("data", onHandshakeData);
    socket.once("error", fail);
    socket.once("secureConnect", () => {
      const headers = new Headers(buildOfficialHeaders(requestHeaders));
      const lines = ["GET " + target.path + " HTTP/1.1", "Host: " + target.host];
      for (const [name, value] of headers) {
        if (name.toLowerCase() === "host") continue;
        lines.push(name + ": " + value);
      }
      lines.push("Connection: Upgrade");
      lines.push("Upgrade: websocket");
      lines.push("Sec-WebSocket-Key: " + key);
      lines.push("Sec-WebSocket-Version: 13");
      socket.write(lines.join("\r\n") + "\r\n\r\n");
    });
  });
}

function createUpstreamSession(socket, leftover) {
  const session = {
    socket,
    closed: false,
    // 這條上游連線產生過的 response id；只有命中才可以安全地接續。
    responseIds: new Set(),
    onEvent: null,
    onClosed: null,
  };
  // 握手回應後面若已帶著訊框，先放進讀取器，與下一塊資料一起解析。
  const frameReader = createWebSocketFrameReader(leftover ?? Buffer.alloc(0));
  let fragments = [];
  const markClosed = (reason) => {
    if (session.closed) return;
    session.closed = true;
    const notify = session.onClosed;
    session.onClosed = null;
    if (notify) notify(reason);
  };
  socket.on("data", (chunk) => {
    let frames;
    try {
      frames = frameReader.push(chunk);
    } catch (error) {
      socket.destroy();
      markClosed(error instanceof Error ? error.message : String(error));
      return;
    }
    for (const frame of frames) {
      if (frame.opcode === 0x9) {
        socket.write(encodeMaskedWebSocketFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode === 0x8) {
        socket.destroy();
        markClosed("上游 WebSocket 已關閉");
        return;
      }
      if (frame.opcode === 0x1) fragments = [frame.payload];
      else if (frame.opcode === 0x0) fragments.push(frame.payload);
      else continue;
      if (!frame.fin) continue;
      const text = Buffer.concat(fragments).toString("utf8");
      fragments = [];
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        continue;
      }
      if (session.onEvent) session.onEvent(event);
    }
  });
  socket.on("error", markClosed);
  socket.on("close", () => markClosed("上游 WebSocket 連線結束"));
  session.send = (payload) => {
    if (session.closed || socket.destroyed || !socket.writable) {
      throw new Error("上游 WebSocket 不可寫");
    }
    socket.write(encodeMaskedWebSocketFrame(0x1, JSON.stringify(payload)));
  };
  session.destroy = () => {
    if (!socket.destroyed) socket.destroy();
    markClosed("本機關閉");
  };
  return session;
}

// 送出一輪並轉發事件。回傳 { ok, retryWithReplay }。
// 在收到 response.in_progress 之前先緩衝：若此時上游拒絕接續，Codex 尚未看到
// 本輪任何事件，可以安全地改用完整歷史重送，不會產生半截輸出。
export function runUpstreamWebSocketTurn(session, payload, { onEvent, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let flushed = false;
    const buffered = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      session.onEvent = null;
      session.onClosed = null;
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const failHard = (error) => {
      if (settled) return;
      settled = true;
      session.onEvent = null;
      session.onClosed = null;
      signal?.removeEventListener("abort", onAbort);
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.eventsForwarded = flushed;
      reject(failure);
    };
    const onAbort = () => {
      if (settled) return;
      try {
        session.send({ type: "response.cancel" });
      } catch {}
      failHard(new Error("已取消"));
      // 取消確認可能晚於下一輪，不能再共用這條連線的事件回呼。
      session.destroy();
    };
    const flush = () => {
      if (flushed) return;
      flushed = true;
      for (const event of buffered.splice(0)) onEvent(event);
    };
    // 官方上游找不到接續對象時回 {code: "previous_response_not_found", param: "previous_response_id"}，
    // 訊息本身不一定提到 previous_response_id。
    const isInvalidChain = (event) => {
      const error = event?.error || event?.response?.error || {};
      return error.code === "previous_response_not_found"
        || error.param === "previous_response_id"
        || String(error.message || "").includes("previous_response_id");
    };

    session.onClosed = (reason) => failHard(reason instanceof Error ? reason : Object.assign(
      new Error(reason || "上游 WebSocket 中斷"), { code: "ECONNRESET" },
    ));
    session.onEvent = (event) => {
      const type = String(event?.type || "");
      if (!flushed && (type === "error" || type === "response.failed") && isInvalidChain(event)) {
        finish({ ok: false, retryWithReplay: true });
        return;
      }
      if (flushed) onEvent(event);
      else buffered.push(event);
      if (type === "response.in_progress") flush();
      if (type === "response.completed" || type === "response.incomplete") {
        flush();
        const responseId = event?.response?.id;
        if (typeof responseId === "string" && responseId) {
          session.responseIds.add(responseId);
          session.responseModels ||= new Map();
          session.responseModels.set(responseId, payload.model);
          while (session.responseIds.size > 64) {
            const oldest = session.responseIds.values().next().value;
            session.responseIds.delete(oldest);
            session.responseModels.delete(oldest);
          }
        }
        finish({ ok: true, retryWithReplay: false });
        return;
      }
      if (type === "response.failed" || type === "error") {
        flush();
        // 官方上游的 error 帶 HTTP status（例如用量上限的 429），Codex 會自己處理並丟掉
        // 這條連線，後面補的 response.failed 不會被讀到；沒帶 status 的 error 則會被 Codex
        // 忽略，不補終止事件就要空等閒置逾時。所以兩種情況都補，原本的 error 照樣先送。
        if (type === "error") {
          onEvent(responseFailedFromErrorEvent(event));
          stats.responseFailedSent += 1;
        }
        finish({ ok: true, retryWithReplay: false });
      }
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      session.send(payload);
    } catch (error) {
      failHard(error);
    }
  });
}

function streamBridgeFor(meta) {
  return meta.translate === "chat" ? bridgeChatStream : bridgeAnthropicStream;
}

// --- 自訂 Responses 路由的上游 WebSocket ----------------------------------------
//
// route.webSocket 開啟時，在選好 Key 之後以 WebSocket 取代 HTTP POST。上游事件轉回 SSE 形狀的
// Response，歷史、工具轉換、錯誤處理、Key 輪替與用量統計都沿用 HTTP 那一套。
//
// 增量不看 Codex 給的 previous_response_id，而是比對實際要送出的內容：這次的 input 必須以
// 「上次送出的 input＋上次的輸出」開頭，才只送後面新增的項目；任何一項不同（壓縮、圖片縮減、
// 切換模型、編輯訊息）就送完整歷史。因此最壞情況只是多傳資料，不會讓模型看到錯的前文。
// 有些閘道會默默忽略 previous_response_id，所以只有探測時確認能接續的路由（chain）才送增量。
//
// 冷卻狀態依供應商分開記，與官方的上游 WebSocket 互不影響。
const customWebSocketBeta = "responses_websockets=2026-02-06";
const customWebSocketHandshakeMs = 10_000;
// 電腦睡眠或 NAT 逾時後，舊連線可能早就斷了卻沒有通知；閒置太久就重連。OpenAI 單條連線上限 60 分鐘。
const customWebSocketIdleMs = 5 * 60 * 1000;
const customWebSocketMaxAgeMs = 55 * 60 * 1000;
// 與 fetch 的 bodyTimeout 相同：這麼久沒有任何事件就視為中斷。
const customWebSocketSilenceMs = 5 * 60 * 1000;
const customWebSocketHealth = new Map();

// null、空陣列與欄位順序不影響語意；id 與 status 由上游產生，Codex 重送時不一定帶上。
function canonicalInputValue(value) {
  if (Array.isArray(value)) return value.map(canonicalInputValue);
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry == null || (Array.isArray(entry) && entry.length === 0)) continue;
    result[key] = canonicalInputValue(entry);
  }
  return result;
}

export function inputItemDigest(item) {
  let value = item;
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const { id: _id, status: _status, ...rest } = item;
    value = canonicalInputValue(rest);
    if (item.type === "function_call" && typeof item.arguments === "string") {
      // 工具名稱轉換會重新序列化參數，只有空白或跳脫不同時仍是同一次呼叫。
      try { value.arguments = JSON.stringify(JSON.parse(item.arguments)); } catch {}
    }
  }
  return createHash("sha256").update(JSON.stringify(value) ?? "").digest("base64");
}

function customWebSocketCoolingDown(key) {
  const health = customWebSocketHealth.get(key);
  if (!health?.until) return false;
  if (Date.now() < health.until) return true;
  customWebSocketHealth.delete(key);
  return false;
}

function noteCustomWebSocketFailure(key, providerId) {
  const health = customWebSocketHealth.get(key) || { streak: 0, until: 0 };
  health.streak += 1;
  if (health.streak >= upstreamWebSocketFailureThreshold) {
    health.until = Date.now() + upstreamWebSocketCooldownMs;
    stats.customWebSocketCooldowns += 1;
    process.stderr.write(`model-router-upstream-ws-cooldown:${providerId} 連續 ${health.streak} 次失敗，暫停 ${Math.round(upstreamWebSocketCooldownMs / 1000)} 秒內的上游 WebSocket 嘗試\n`);
  }
  customWebSocketHealth.set(key, health);
}

// 使用內建 WebSocket：與 fetch 共用全域 dispatcher，NODE_USE_ENV_PROXY 的代理設定同樣適用。
function openCustomWebSocket(target, headers, signal) {
  const url = new URL(target);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const handshake = Object.fromEntries(headers);
  delete handshake.accept;
  delete handshake["content-type"];
  handshake["openai-beta"] = customWebSocketBeta;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const socket = new WebSocket(url, { headers: handshake });
    const session = {
      closed: false, openedAt: Date.now(), lastUsedAt: Date.now(), previous: null, onEvent: null, onClosed: null,
      send(payload) {
        if (session.closed || socket.readyState !== WebSocket.OPEN) {
          throw Object.assign(new Error("上游 WebSocket 不可寫"), { code: "ECONNRESET" });
        }
        socket.send(JSON.stringify(payload));
      },
      destroy() {
        session.closed = true;
        session.onEvent = session.onClosed = null;
        try { socket.close(); } catch {}
      },
    };
    let opened = false;
    const settle = (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (!error) { opened = true; resolve(session); return; }
      session.destroy();
      reject(error);
    };
    const onAbort = () => settle(signal.reason);
    const timer = setTimeout(() => settle(Object.assign(new Error("上游 WebSocket 握手逾時"), { code: "ETIMEDOUT" })),
      customWebSocketHandshakeMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    const onClosed = (event) => {
      if (session.closed) return;
      session.closed = true;
      const detail = Number.isInteger(event?.code) ? `（代碼 ${event.code}）` : "";
      const error = Object.assign(new Error(opened ? `上游 WebSocket 連線結束${detail}` : "上游 WebSocket 握手失敗"), { code: "ECONNRESET" });
      if (!opened) settle(error);
      else session.onClosed?.(error);
    };
    socket.addEventListener("open", () => { if (!session.closed) settle(); });
    socket.addEventListener("error", onClosed);
    socket.addEventListener("close", onClosed);
    socket.addEventListener("message", ({ data }) => {
      if (typeof data !== "string") return;
      let event;
      try { event = JSON.parse(data); } catch { return; }
      session.onEvent?.(event, data);
    });
  });
}

// 送出一輪。開始輸出前就能判斷的結果直接回報：retry（接續失效或連線到期，可安全重送）、
// 帶 HTTP 狀態碼的錯誤（交給 Key 輪替與錯誤處理）；其餘以 SSE 串流回傳。
function runCustomWebSocketTurn(session, payload, digests, signal) {
  return new Promise((resolve, reject) => {
    const encoder = new TextEncoder();
    const held = [];
    let outputItems = [];
    let controller = null;
    let done = false;
    let silence = null;
    const stop = () => {
      done = true;
      clearTimeout(silence);
      signal?.removeEventListener("abort", onAbort);
      session.onEvent = session.onClosed = null;
      session.lastUsedAt = Date.now();
    };
    const abandon = (error) => {
      if (done) return;
      stop();
      session.destroy();
      if (controller) controller.error(error);
      else reject(error);
    };
    const onAbort = () => {
      try { session.send({ type: "response.cancel" }); } catch {}
      abandon(signal.reason);
    };
    const touch = () => {
      clearTimeout(silence);
      silence = setTimeout(() => abandon(Object.assign(new Error("上游 WebSocket 太久沒有回應"), { code: "ETIMEDOUT" })),
        customWebSocketSilenceMs);
    };
    const write = (event, raw) => {
      const data = /[\r\n]/.test(raw) ? JSON.stringify(event) : raw;
      controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${data}\n\n`));
    };
    const respond = () => {
      const body = new ReadableStream({
        start(value) { controller = value; },
        cancel() { if (!done) { stop(); session.destroy(); } },
      });
      for (const [event, raw] of held.splice(0)) write(event, raw);
      resolve({ response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }) });
    };
    session.onClosed = abandon;
    session.onEvent = (event, raw) => {
      touch();
      const type = String(event?.type || "");
      // codex.rate_limits 等協定事件描述的是中轉站自己的帳號，不能顯示成使用者的官方額度。
      if (type !== "error" && !type.startsWith("response.")) return;
      if (!controller) {
        const error = event.error || event.response?.error || {};
        if (type === "error" || type === "response.failed") {
          if (payload.previous_response_id && (error.code === "previous_response_not_found" ||
              error.param === "previous_response_id" || String(error.message || "").includes("previous_response_id"))) {
            stop();
            resolve({ retry: true });
            return;
          }
          if (error.code === "websocket_connection_limit_reached") {
            stop();
            session.destroy();
            resolve({ retry: true });
            return;
          }
        }
        const status = event.status ?? event.status_code;
        if (type === "error" && Number.isInteger(status) && status >= 400 && status <= 599) {
          stop();
          const headers = new Headers({ "content-type": "application/json" });
          const retryAfter = event.headers?.["retry-after"];
          if (typeof retryAfter === "string" || typeof retryAfter === "number") headers.set("retry-after", String(retryAfter));
          resolve({ response: new Response(JSON.stringify({ error }), { status, headers }) });
          return;
        }
        if (type === "response.created" || type === "response.queued") {
          held.push([event, raw]);
          return;
        }
        respond();
      }
      write(event, raw);
      if (type === "response.output_item.done" && event.item) outputItems.push(event.item);
      const finished = type === "response.completed" || type === "response.incomplete";
      if (!finished && type !== "response.failed" && type !== "error") return;
      if (finished && digests && typeof event.response?.id === "string" && event.response.id) {
        // 與 rememberHistoryEvent 保存的輸出一致，下一輪重建的歷史才對得上。
        if (event.response.output?.length) outputItems = event.response.output;
        session.previous = { id: event.response.id, digests: [...digests, ...outputItems
          .filter((item) => item && typeof item === "object" && (item.type !== "reasoning" || item.encrypted_content))
          .map(inputItemDigest)] };
      }
      stop();
      controller.close();
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    touch();
    try { session.send(payload); } catch (error) { abandon(error); }
  });
}

async function sendCustomWebSocket({ state, provider, model, chain, translate }, target, headers, body, signal, usage) {
  const health = `${provider.id}\0${provider.apiRoot}\0${translate || "responses"}`;
  if (customWebSocketCoolingDown(health) || (state.customRetry?.key === health && state.customRetry.at > Date.now())) return null;
  const request = JSON.parse(Buffer.from(body).toString("utf8"));
  const digests = Array.isArray(request.input) ? request.input.map(inputItemDigest) : null;
  const sessionKey = historyDigest([health, String(target), model, headers.get("authorization"), headers.get("user-agent")]);
  const giveUp = (error) => {
    if (signal?.aborted) throw error;
    state.customSession = null;
    state.customRetry = { key: health, at: Date.now() + upstreamWebSocketRetryMs };
    stats.customWebSocketFallbacks += 1;
    noteCustomWebSocketFailure(health, provider.id);
    recordRouterError(error, { transport: "upstream-websocket", route: "custom", model: usage?.model, provider }, false);
    return null;
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let session = state.customSession;
    const now = Date.now();
    if (session && (session.closed || session.key !== sessionKey || now - session.lastUsedAt > customWebSocketIdleMs ||
        now - session.openedAt > customWebSocketMaxAgeMs)) {
      session.destroy();
      session = state.customSession = null;
    }
    const reused = Boolean(session);
    if (!session) {
      try {
        session = await openCustomWebSocket(target, headers, signal);
      } catch (error) {
        return giveUp(error);
      }
      session.key = sessionKey;
      state.customSession = session;
      stats.customWebSocketConnects += 1;
    }
    const previous = session.previous;
    session.previous = null;
    const incremental = chain && attempt === 0 && previous && digests && digests.length > previous.digests.length &&
      previous.digests.every((digest, index) => digest === digests[index]);
    const payload = { ...request, type: "response.create" };
    if (incremental) {
      payload.previous_response_id = previous.id;
      payload.input = request.input.slice(previous.digests.length);
    }
    let outcome;
    try {
      outcome = await runCustomWebSocketTurn(session, payload, digests, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      // 閒置連線可能剛好被上游關閉：還沒收到任何事件，換一條新連線重送一次。
      if (reused && attempt === 0 && error?.code === "ECONNRESET") continue;
      giveUp(error);
      // 等了五分鐘都沒有回應時，上游可能仍在處理，不自動用 HTTP 再送一次。
      if (error?.code === "ETIMEDOUT") throw error;
      return null;
    }
    if (outcome.retry) continue;
    customWebSocketHealth.delete(health);
    stats.customWebSocketTurns += 1;
    if (incremental) stats.customWebSocketIncremental += 1;
    else if (reused || attempt > 0) stats.customWebSocketReplays += 1;
    if (usage) {
      usage.transport = "upstream-websocket";
      delete usage.httpAttempts;
    }
    return outcome.response;
  }
  return giveUp(new Error("上游 WebSocket 連續要求重送"));
}

function recordClaudeBridgeFailure(event, meta) {
  // Chat 轉譯在串流中產生的失敗（例如工具參數無法解析）只會回給 Codex，
  // 不會經過 HTTP 錯誤路徑；這裡補記一筆，管理頁「最近的錯誤」與診斷包才看得到。
  // 只記錯誤碼與說明，不記工具參數或對話內容。
  if (event.type === "response.failed" && (meta.translate === "chat"
    || (meta.translate === "anthropic" && event.response?.error?.code === "invalid_tool_arguments"))) {
    const error = event.response?.error || {};
    recordRouterError(new RouterRequestError(
      502,
      typeof error.code === "string" && error.code ? error.code.slice(0, 80) : "translation_failed",
      typeof error.message === "string" && error.message ? error.message.slice(0, 300) : "轉譯回應失敗。",
      "translation",
    ), { transport: meta.transport || null, route: "custom", model: meta.model });
  }
  const outputLimit = event.type === "response.incomplete" && meta.claudeFailureKind === "output_limit";
  if (meta.translate !== "anthropic" || (event.type !== "response.failed" && !outputLimit)) return;
  if (meta.claudeFailureKind === "refusal") stats.claudeRefusals += 1;
  if (["empty_response", "output_limit"].includes(meta.claudeFailureKind)) stats.claudeEmptyResponses += 1;
  if (meta.claudeCompactionFailed) stats.claudeCompactionFailures += 1;
  if (meta.claudeFailureDiagnostic?.stop_reason === "max_tokens") stats.claudeOutputLimitFailures += 1;
  const route = routeMap.get(meta.model);
  const record = {
    at: new Date().toISOString(),
    model: typeof meta.model === "string" ? meta.model.slice(0, 160) : null,
    transport: meta.transport || null,
    provider: isLocalCli(route) ? route.transport : route?.providerId || null,
    kind: meta.claudeFailureKind || "upstream_error",
    ...meta.claudeFailureDiagnostic,
  };
  stats.lastClaudeFailure = record;
  process.stderr.write(`model-router-claude-failure:${JSON.stringify(record)}\n`);
}

// HTTP 傳輸同樣需要轉譯。Codex 預設走 WebSocket，但連線反覆失敗後會退回
// HTTPS；此時若把上游的原生事件原樣送回，客戶端解不開，該對話就會
// 永遠停在「正在重新連線」，而且再也回不來——因為每次重試都是同一個結果。
export async function bridgeTranslatedToHttp(upstream, response, meta) {
  stats.lastCustomStatus = upstream.status;
  if (!upstream.body) throw new Error("上游響應沒有內文");
  response.routerResponsesStream = true;
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  let sawTerminal = false;
  await streamBridgeFor(meta)(
    upstream.body,
    (event) => {
      if (isTerminalEvent(event)) { sawTerminal = true; response.routerTerminalSent = true; }
      if (meta.claudeRefusalRetried && (event.type === "response.completed" || event.type === "response.incomplete")) {
        stats.claudeRefusalRecovered += 1;
      }
      recordClaudeBridgeFailure(event, meta);
      rememberHistoryEvent(meta.history, event);
      response.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    },
    meta,
  );
  if (!sawTerminal) {
    noteTruncatedStream();
    const event = responseFailedEvent("upstream_stream_truncated", truncatedStreamMessage);
    response.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  }
  response.end();
}

export async function bridgeTranslatedToWebSocket(upstream, socket, meta, captureId = null) {
  stats.lastWebSocketStatus = upstream.status;
  if (!upstream.body) throw new Error("WebSocket 上游響應沒有內文");
  const rawCaptureName = meta.translate === "chat" ? "chat-response.sse" : "anthropic-response.sse";
  const tee = captureId
    ? async function* (src) {
        for await (const chunk of src) {
          captureAppend(captureId, rawCaptureName, Buffer.from(chunk));
          yield chunk;
        }
      }
    : null;
  if (tee && meta.translate === "anthropic") meta.wrapRetryStream = tee;
  let sawTerminal = false;
  await streamBridgeFor(meta)(
    tee ? tee(upstream.body) : upstream.body,
    (event) => {
      captureAppend(captureId, "response.sse", `data: ${JSON.stringify(event)}\n\n`);
      if (isTerminalEvent(event)) sawTerminal = true;
      if (meta.claudeRefusalRetried && (event.type === "response.completed" || event.type === "response.incomplete")) {
        stats.claudeRefusalRecovered += 1;
      }
      recordClaudeBridgeFailure(event, meta);
      rememberHistoryEvent(meta.history, event);
      sendWebSocketJson(socket, event);
      stats.websocketEvents += 1;
    },
    meta,
  );
  if (!sawTerminal) {
    noteTruncatedStream();
    sendResponseFailed(socket, "upstream_stream_truncated", truncatedStreamMessage);
  }
}

async function handleWebSocketResponse(
  request,
  socket,
  incomingUrl,
  message,
  abortController,
  connectionState = null,
) {
  // 走上游 WebSocket 的那一輪，決定要透傳接續還是重播完整歷史。
  // 回傳 true 表示本輪已完整處理；false 表示尚未送出任何事件，可安全回退。
  return await handleWebSocketResponseInner(
    request,
    socket,
    incomingUrl,
    message,
    abortController,
    connectionState,
  );
}

async function tryUpstreamWebSocketTurn(
  request,
  socket,
  message,
  abortController,
  connectionState,
  startedAt,
) {
  const probe = { ...message };
  delete probe.type;
  const historyKey = historyKeyFor(
    probe,
    request.headers,
    connectionState.connectionNamespace,
  );
  const previousId =
    typeof message.previous_response_id === "string" && message.previous_response_id
      ? message.previous_response_id
      : null;

  let session = connectionState.session;
  if (!session || session.closed) {
    try {
      session = await connectUpstreamWebSocket(request.headers);
    } catch (error) {
      connectionState.upstreamRetryAt = Date.now() + upstreamWebSocketRetryMs;
      connectionState.session = null;
      stats.upstreamWebSocketFallbacks += 1;
      // 握手失敗代表這個端點現在不可用，是全域現象而非這條連線的問題。
      noteUpstreamWebSocketConnectFailure();
      recordRouterError(error, { transport: "upstream-websocket", route: "official", model: message?.model }, false);
      return false;
    }
    connectionState.session = session;
    noteUpstreamWebSocketConnected();
    stats.upstreamWebSocketConnects += 1;
  }

  // 只有這條上游連線自己產生過的 id 才能接續；其餘情況一律重播完整歷史。
  const canChain = Boolean(previousId && session.responseIds.has(previousId) && session.responseModels?.get(previousId) === message.model);
  const fullInput = previousId
    ? rebuildStatefulInput(historyKey, message.input, previousId)
    : message.input;
  let history = null;
  const buildPayload = (chain) => {
    let outgoing = { ...message };
    history = fullInput ? prepareTurnHistory(historyKey, fullInput, message, request.headers) : { disabled: true };
    history.recoveryIds = historyRecoveryCandidates(probe, request.headers);
    history.usage = usageContext({
      requestHeaders: request.headers, model: message?.model, route: "official", provider: null,
      transport: "upstream-websocket", startedAt,
      backgroundKind: usageBackgroundKind(message, message[BACKGROUND_KIND]),
    });
    if (chain) {
      stats.upstreamWebSocketIncremental += 1;
    } else {
      outgoing = { ...outgoing, input: fullInput };
      delete outgoing.previous_response_id;
      if (previousId) stats.upstreamWebSocketReplays += 1;
    }
    const sanitized = normalizeToolCallIds(stripRouterImageArtifacts(stripBridgeArtifacts({ input: outgoing.input })));
    outgoing.input = sanitized.input;
    outgoing = plaintextAgentPayloads(outgoing);
    outgoing.type = "response.create";
    traceCache(history.usage, "responses", outgoing);
    return outgoing;
  };

  const forward = (event) => {
    rememberHistoryEvent(history, event);
    sendWebSocketJson(socket, event);
    stats.websocketEvents += 1;
  };

  for (const chain of canChain ? [true, false] : [false]) {
    // 沒有完整歷史時，交給 HTTP 回退的明確錯誤處理，不能把增量冒充完整輸入。
    if (!chain && previousId && !fullInput) return false;
    let outcome;
    try {
      outcome = await runUpstreamWebSocketTurn(session, buildPayload(chain), {
        onEvent: forward,
        signal: abortController.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "已取消") return true;
      connectionState.upstreamRetryAt = Date.now() + upstreamWebSocketRetryMs;
      connectionState.session = null;
      session.destroy();
      // 已把本輪內容送給 Codex 時不能再透明重播，否則會產生兩套輸出／工具呼叫。
      if (error.eventsForwarded) throw error;
      stats.upstreamWebSocketFallbacks += 1;
      recordRouterError(error, { transport: "upstream-websocket", route: "official", model: message?.model }, false);
      return false;
    }
    if (outcome.ok) {
      stats.upstreamWebSocketTurns += 1;
      stats.lastWebSocketStatus = 200;
      stats.official += 1;
      stats.lastRoute = "official-ws";
      stats.lastProvider = null;
      stats.lastModel = message?.model ?? null;
      stats.lastReasoningEffort = message?.reasoning?.effort ?? null;
      stats.lastForwardedReasoningEffort = message?.reasoning?.effort ?? null;
      markAuthValidated(request.headers);
      return true;
    }
  }
  return false;
}

// Codex 每次開新任務或打開舊任務，都會先用該任務記住的模型送一個 generate:false
// 的預熱（startup prewarm）：官方後端只預先處理提示詞前綴、不生成內容，下一輪再以
// 預熱回應的 id 增量接續。第三方上游與 HTTP 回退都沒有這種語意，而 generate 是
// WebSocket 專用欄位、轉送前會被剝掉，結果每打開一個任務就多付一次完整生成。
// 因此除了官方路由走得通上游 WebSocket 的情況，預熱一律由路由器本機回一個空的
// 完成回應，並把預熱輸入記成歷史，讓下一輪的 previous_response_id 照常在本機重建。
export function isPrewarmRequest(message) {
  return message?.type === "response.create" && message.generate === false;
}

function answerPrewarmLocally(request, socket, message, connectionState, { stale = false, quotaBlocked = false } = {}) {
  const createdAt = Math.floor(Date.now() / 1000);
  const response = {
    id: `${PREWARM_ID_PREFIX}${randomBytes(12).toString("hex")}`,
    object: "response",
    created_at: createdAt,
    status: "in_progress",
    model: typeof message?.model === "string" ? message.model : null,
    error: null,
    incomplete_details: null,
    output: [],
    usage: null,
  };
  const completed = { ...response, status: "completed", completed_at: createdAt };
  if (quotaBlocked) {
    // API Key 模式下打開官方模型的任務：預熱不算錯誤，等真的送出訊息才回報。
  } else if (stale) {
    // 任務仍記著已刪除的模型：打開任務本身不算錯誤，等真的送出訊息才回報 404。
    stats.stalePrewarms += 1;
    stats.lastStalePrewarmModel = message.model.slice(0, 160);
  } else {
    const probe = { ...message };
    delete probe.type;
    const historyKey = historyKeyFor(probe, request.headers, connectionState?.connectionNamespace ?? null);
    const previousId = typeof message.previous_response_id === "string" && message.previous_response_id
      ? message.previous_response_id : null;
    // 預熱本身若是接續，先在本機還原完整輸入；還原不了就不記，下一輪會要求完整重送。
    const input = previousId
      ? rebuildStatefulInput(historyKey, message.input, previousId)
      : (message.input ?? []);
    const history = input ? prepareHistory(historyKey, input, previousId) : null;
    if (history) {
      history.prewarm = true;
      rememberHistoryEvent(history, { type: "response.completed", response: completed });
    }
    stats.localPrewarms += 1;
  }
  sendWebSocketJson(socket, { type: "response.created", sequence_number: 0, response });
  sendWebSocketJson(socket, { type: "response.completed", sequence_number: 1, response: completed });
  stats.websocketEvents += 2;
}

export async function handleWebSocketResponseInner(
  request,
  socket,
  incomingUrl,
  message,
  abortController,
  connectionState = null,
) {
  const startedAt = Date.now();
  message = routeBackground(message, request.headers, connectionState?.connectionNamespace);
  const prewarm = isPrewarmRequest(message);
  let route;
  try {
    route = chooseRoute(request.headers, message);
  } catch (error) {
    if (prewarm && error?.code === "custom_model_not_configured") {
      answerPrewarmLocally(request, socket, message, connectionState, { stale: true });
      return;
    }
    throw error;
  }
  if (prewarm && route == null && isQuotaModeRequest(request.headers)) {
    answerPrewarmLocally(request, socket, message, connectionState, { quotaBlocked: true });
    return;
  }
  if (!prewarm && route == null && authDigest(request.headers)) {
    await checkOfficialQuotaProtection(request.headers, abortController.signal);
  }

  // 官方路由優先走上游 WebSocket；只有它支援連線內的 previous_response_id 接續。
  // 任何一步失敗都會回退到既有的 HTTP/SSE 路徑，且此時 Codex 尚未收到本輪事件。
  if (
    upstreamWebSocketEnabled &&
    connectionState &&
    !(connectionState.upstreamRetryAt > Date.now()) &&
    !upstreamWebSocketInCooldown() &&
    message?.type === "response.create" &&
    route == null &&
    authDigest(request.headers)
  ) {
    if (connectionState.upstreamRetryAt) {
      stats.upstreamWebSocketReprobes += 1;
      connectionState.upstreamRetryAt = 0;
    }
    const handled = await tryUpstreamWebSocketTurn(
      request,
      socket,
      message,
      abortController,
      connectionState,
      startedAt,
    );
    if (handled) return;
  }

  // 官方上游 WebSocket 沒接手（自訂路由、已停用或失敗回退）時，預熱不能變成完整生成。
  if (prewarm) {
    answerPrewarmLocally(request, socket, message, connectionState);
    return;
  }

  const body = { ...message, stream: true };
  delete body.type;
  for (const field of websocketOnlyFields) {
    if (field in body) {
      delete body[field];
      stats.websocketOnlyFieldsStripped += 1;
    }
  }
  const captureId = captureNext(
    typeof body.model === "string" && routeMap.has(body.model) ? "custom" : "official",
  );
  if (captureId) captureWrite(captureId, "request.json", JSON.stringify(body, null, 2));
  const stopHeartbeat = startWebSocketHeartbeat(socket);
  const meta = { connectionNamespace: connectionState?.connectionNamespace ?? null, transport: "websocket", startedAt,
    upstreamState: connectionState };
  try {
    const upstream = await fetchModelUpstream(
      request.headers,
      incomingUrl,
      body,
      null, // WebSocket 已解析為物件，只在最終轉送時序列化。
      abortController.signal,
      meta,
    );
    stats.websocketResponses += 1;
    if (captureId && meta.anthropicRequest) {
      captureWrite(captureId, "anthropic-request.json", JSON.stringify(meta.anthropicRequest, null, 2));
    }
    if (captureId && meta.chatRequest) captureWrite(captureId, "chat-request.json", JSON.stringify(meta.chatRequest, null, 2));
    if (meta.translate && upstream.status >= 200 && upstream.status < 300) {
      await bridgeTranslatedToWebSocket(upstream, socket, meta, captureId);
    } else {
      await bridgeSseToWebSocket(upstream, socket, captureId, meta.history);
    }
  } finally {
    stopHeartbeat();
  }
}

// 升級前就拒絕的連線：回應要先送完再關。write 之後立刻 destroy 可能把還沒送出的
// 狀態列一起丟掉，用戶端只看到連線被切斷。
function rejectUpgrade(socket, statusLine) {
  socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
}

function handleWebSocketUpgrade(request, socket, head) {
  if (hasDesktopToken(request.headers)) {
    rejectUpgrade(socket, "403 Forbidden");
    return;
  }
  if (!isLoopbackHost(request.headers.host)) {
    stats.foreignHostRejects += 1;
    rejectUpgrade(socket, "403 Forbidden");
    return;
  }
  let incomingUrl;
  try {
    incomingUrl = new URL(request.url || "/", `http://${listenHost}:${listenPort}`);
  } catch {
    socket.destroy();
    return;
  }
  if (
    incomingUrl.pathname !== "/responses" &&
    incomingUrl.pathname !== "/v1/responses"
  ) {
    rejectUpgrade(socket, "404 Not Found");
    return;
  }

  const websocketKey = request.headers["sec-websocket-key"];
  if (typeof websocketKey !== "string") {
    rejectUpgrade(socket, "400 Bad Request");
    return;
  }
  const accept = createHash("sha1")
    .update(websocketKey + websocketMagic)
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  stats.websockets += 1;

  const frameReader = createWebSocketFrameReader();
  let fragmentOpcode = null;
  let fragmentChunks = [];
  let incomingClosed = false;
  let activeAbortController = null;
  const pendingMessages = [];
  let pendingMessageBytes = 0;
  // 每條 Codex 連線對應一條上游 WebSocket；接續狀態不能跨連線共用。
  const connectionState = {
    session: null,
    upstreamRetryAt: 0,
    connectionNamespace: randomBytes(16).toString("hex"),
  };

  const handleMessage = (payload) => {
    let message;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch (error) {
      if (error?.code === "ERR_STRING_TOO_LONG") {
        recordRouterError(
          requestTooLargeError("websocket", payload.length, maxWebSocketMessageBytes),
          { transport: "websocket", route: "official" },
        );
        incomingClosed = true;
        closeWebSocket(socket, 1009, "訊息過大");
        return;
      }
      incomingClosed = true;
      closeWebSocket(socket, 1007, "JSON 無效");
      return;
    }
    if (message?.type === "response.cancel") {
      activeAbortController?.abort();
      return;
    }
    if (message?.type !== "response.create") {
      sendWebSocketJson(socket, {
        type: "error",
        error: {
          type: "unsupported_event",
          code: "unsupported_event",
          message: "僅支援 response.create 和 response.cancel",
        },
      });
      return;
    }
    // 上游送出 response.completed 之後，本路由仍在讀完串流尾端；Codex 一看到
    // completed 就會在同一條連線上送出下一個請求。若此時直接回 response_in_progress，
    // Codex 不處理該錯誤事件而會無聲卡死。因此改為排隊，仍維持逐一序列化執行。
    if (activeAbortController) {
      if (pendingMessages.length >= maxPendingMessages || pendingMessageBytes + payload.length > maxWebSocketMessageBytes) {
        sendWebSocketJson(socket, {
          type: "error",
          error: {
            type: "response_in_progress",
            code: "response_in_progress",
            message: "當前連線的待處理請求過多",
          },
        });
        stats.responseInProgressRejects += 1;
        return;
      }
      pendingMessages.push({ message, bytes: payload.length });
      pendingMessageBytes += payload.length;
      stats.queuedResponses += 1;
      return;
    }

    startResponse(message);
  };

  function startResponse(message) {
    activeAbortController = new AbortController();
    void handleWebSocketResponse(
      request,
      socket,
      incomingUrl,
      message,
      activeAbortController,
      connectionState,
    )
      .catch((error) => {
        const aborted = error instanceof Error && error.name === "AbortError";
        if (!aborted) {
          const detail = recordRouterError(error, {
            transport: "websocket", model: message?.model,
            route: typeof message?.model === "string" && message.model.startsWith("custom/") ? "custom" : "official",
          });
          const messageText = `${detail.message}（診斷 ID：${detail.requestId}）`;
          const clientCode = codexFailureCode(detail.code);
          if (clientCode === detail.code) {
            sendWebSocketJson(socket, {
              type: "error",
              error: {
                type: "router_error",
                code: detail.code,
                message: messageText,
              },
            });
          }
          // 網路層例外（fetch failed / terminated）同樣要送終止事件，
          // 否則 Codex 會停在「思考中」直到 idle timeout 才重試。
          sendResponseFailed(socket, clientCode, messageText);
          if (detail.code === "router_history_unavailable") {
            stats.statefulFallbacks += 1;
            closeWebSocket(socket, 1011, "history unavailable");
          }
        }
      })
      .finally(() => {
        activeAbortController = null;
        const next = pendingMessages.shift();
        if (next) {
          pendingMessageBytes -= next.bytes;
          if (!socket.destroyed && socket.writable) startResponse(next.message);
        }
      });
  }

  const consume = (chunk) => {
    if (incomingClosed) return;
    try {
      for (const frame of frameReader.push(chunk)) {
        if (frame.opcode === 0x8) {
          activeAbortController?.abort();
          incomingClosed = true;
          closeWebSocket(socket);
          return;
        }
        if (frame.opcode === 0x9) {
          sendWebSocketFrame(socket, 0x0a, frame.payload);
          continue;
        }
        if (frame.opcode === 0x0a) continue;
        if (frame.opcode === 0x1 || frame.opcode === 0x2) {
          fragmentOpcode = frame.opcode;
          fragmentChunks = [frame.payload];
        } else if (frame.opcode === 0x0 && fragmentOpcode != null) {
          fragmentChunks.push(frame.payload);
        } else {
          incomingClosed = true;
          closeWebSocket(socket, 1002, "幀類型不受支援");
          return;
        }
        const fragmentBytes = fragmentChunks.reduce(
          (total, item) => total + item.length,
          0,
        );
        if (fragmentBytes > maxWebSocketMessageBytes) {
          recordRouterError(
            requestTooLargeError("websocket", fragmentBytes, maxWebSocketMessageBytes),
            { transport: "websocket", route: "official" },
          );
          incomingClosed = true;
          closeWebSocket(socket, 1009, "訊息過大");
          return;
        }
        if (frame.fin) {
          const messagePayload = Buffer.concat(fragmentChunks);
          fragmentOpcode = null;
          fragmentChunks = [];
          handleMessage(messagePayload);
        }
      }
    } catch (error) {
      incomingClosed = true;
      if (error?.code === "WS_MESSAGE_TOO_LARGE") {
        recordRouterError(
          requestTooLargeError("websocket", error.payloadBytes ?? null, error.limit ?? maxWebSocketMessageBytes),
          { transport: "websocket", route: "official" },
        );
        closeWebSocket(socket, 1009, "訊息過大");
        return;
      }
      closeWebSocket(socket, 1002, "幀無效");
    }
  };

  socket.on("data", consume);
  const teardown = () => {
    activeAbortController?.abort();
    connectionState.session?.destroy();
    connectionState.session = null;
    connectionState.customSession?.destroy();
    connectionState.customSession = null;
  };
  socket.on("close", teardown);
  socket.on("error", teardown);
  // http.Server 的連線允許半關閉：用戶端沒送 Close 訊框就結束（例如行程被終止）時，
  // 這一端只會收到 end，連線與上游 WebSocket 會一直留著。WebSocket 不使用半關閉，直接收掉。
  socket.on("end", () => socket.destroy());
  if (head.length > 0) consume(head);
}

const handleClaudeDesktop = createDesktopHandler({
  settings, configPath: join(routerDirectory, DESKTOP_CONFIG_FILE), readBody: readRequestBody,
  fetchUpstream: async (route, path, headers, body, signal, usage) => {
    const provider = providerForRoute(route);
    stats.custom += 1;
    const upstream = await fetchCustom(provider, new URL(provider.apiRoot + path), headers, body, signal,
      { route, headerBuilder: desktopHeaders, usage });
    stats.lastCustomStatus = upstream.status;
    return upstream;
  },
  recordUsage: recordUsageEvent,
  recordError: (error, context) => recordRouterError(new RouterRequestError(error.status, error.code, error.message, "upstream"),
    context ? { ...context, provider: providerById.get(context.provider) || null }
      : { transport: "claude-desktop", route: "custom", provider: null }),
});

const server = http.createServer(async (request, response) => {
  stats.requests += 1;
  request.routerContext = { transport: "http", route: "official" };
  if (!isLoopbackHost(request.headers.host)) {
    stats.foreignHostRejects += 1;
    writeJson(response, 403, {
      error: { message: "只接受以 127.0.0.1 或 localhost 連線的請求。", type: "router_error", code: "forbidden_host" },
    });
    return;
  }
  try {
    const incomingUrl = new URL(request.url || "/", `http://${listenHost}:${listenPort}`);
    if (incomingUrl.pathname === DESKTOP_PREFIX || incomingUrl.pathname.startsWith(DESKTOP_PREFIX + "/")) {
      await handleClaudeDesktop(request, response, incomingUrl);
      return;
    }
    // The local Desktop credential must never escape to an official/API endpoint,
    // even after disabling the gateway or if a client uses the wrong base URL.
    if (hasDesktopToken(request.headers)) {
      writeJson(response, 403, { error: { type: "authentication_error", message: "Use the Claude Desktop gateway base URL." } });
      return;
    }
    if (request.method === "GET" && incomingUrl.pathname === "/healthz") {
      writeJson(response, 200, {
        status: "ok",
        claudeDesktopGateway: true,
        version: settings.version,
        requestLimits: {
          responses: maxRelayRequestBytes, messagesRelay: maxRelayRequestBytes,
          messagesDirect: maxDirectMessagesBytes, chatCompletions: maxUpstreamRequestBytes,
          imageBudget: Math.floor(maxUpstreamRequestBytes * 0.75),
        },
        uptimeSeconds: Math.floor(process.uptime()),
        historyCache: historyCacheInfo(),
        providers: providerSummary,
        keyPools: keyPoolSummary(),
        upstreamImageGuard: upstreamImageGuardEnabled(),
        classicSubagents: classicSubagentsEnabled(),
        claudeRefusalAutoContinue: claudeRefusalAutoContinueEnabled(),
        quotaProtection: officialQuotaProtectionSummary(),
        privacyFilter: privacyFilterSummary(),
        requestCompression: requestCompressionSummary(),
        stats,
      });
      return;
    }
    if (
      request.method === "GET" &&
      (incomingUrl.pathname === "/models" || incomingUrl.pathname === "/v1/models")
    ) {
      stats.models += 1;
      const catalog = await refreshOfficialCatalog(request.headers, incomingUrl.searchParams);
      response.setHeader("cache-control", "no-store");
      const visible = applyOfficialModelVisibility(catalog,
        officialModelsHidden(), isQuotaModeRequest(request.headers));
      writeJson(response, 200, applyClassicSubagents(visible, classicSubagentsEnabled()));
      return;
    }
    if (
      request.method === "POST" &&
      (incomingUrl.pathname.startsWith("/responses") ||
        incomingUrl.pathname.startsWith("/v1/responses"))
    ) {
      await handleResponses(request, response, incomingUrl);
      return;
    }
    if (request.method === "POST" && IMAGE_PATH_PATTERN.test(incomingUrl.pathname)) {
      await handleImages(request, response, incomingUrl);
      return;
    }
    if (incomingUrl.pathname.startsWith("/v2/extend/image/ark_gpt_image/")) {
      await handleArkImages(request, response, incomingUrl);
      return;
    }
    if (incomingUrl.pathname.startsWith("/v1/router-images/")) {
      await handleRouterImages(request, response, incomingUrl);
      return;
    }
    await proxyToOfficial(request, response, incomingUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const aborted =
      (error instanceof Error && error.name === "AbortError") ||
      message === "This operation was aborted";
    if (aborted) {
      if (!response.writableEnded) response.end();
      return;
    }
    const detail = recordRouterError(error, request.routerContext);
    const clientCode = codexFailureCode(detail.code);
    // Codex 串流會辨識這個終止事件；非串流 Responses 與 compact 仍使用 HTTP 錯誤。
    const terminalResponse = detail.code !== "tool_output_call_id_missing" || request.routerContext.responsesStream;
    if (!response.headersSent && terminalResponse && clientCode !== detail.code &&
        /\/responses(?:$|[/?])/.test(request.url || "")) {
      const event = responseFailedEvent(clientCode, `${detail.message}（診斷 ID：${detail.requestId}）`);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.end("event: response.failed\ndata: " + JSON.stringify(event) + "\n\n");
    } else if (!response.headersSent) {
      writeJson(response, detail.status, {
        error: {
          message: `${detail.message}（診斷 ID：${detail.requestId}）`,
          type: "router_error", code: detail.code, request_id: detail.requestId,
        },
      });
    } else if (!response.writableEnded) {
      if (response.routerResponsesStream && !response.routerTerminalSent) {
        const event = responseFailedEvent(detail.code, `${detail.message}（診斷 ID：${detail.requestId}）`);
        response.write("\n\nevent: response.failed\ndata: " + JSON.stringify(event) + "\n\n");
      }
      response.end();
    }
  }
});

server.on("upgrade", handleWebSocketUpgrade);
export { server as routerServer };

// launchd 與 schtasks 都只是把 stderr 以附加模式導進同一個檔案，沒有任何輪替。
// 上游長時間出錯時會持續寫入，因此啟動時把過大的日誌就地截斷——同一個 inode，
// 附加模式的後續寫入會從 0 重新開始，不會弄丟服務手上的檔案描述子。
// 只在啟動時檢查一次就夠：日誌長得最快的情境正好是服務反覆重啟。
const maxLogBytes =
  Number(settings.maxLogBytes) > 0 ? Number(settings.maxLogBytes) : 5 * 1024 * 1024;

export function truncateOversizedLog(logPath = settings.logPath) {
  if (typeof logPath !== "string" || !logPath) return false;
  try {
    if (statSync(logPath).size <= maxLogBytes) return false;
    writeFileSync(logPath, "");
    return true;
  } catch {
    // 日誌不存在或不可寫都不該擋住啟動。
    return false;
  }
}

// 測試會 import 本檔以驗證純函式，但不能讓它真的佔用連接埠。
// 這個旗標只跳過監聽與訊號處理，其餘模組載入行為完全一致。
if (!process.env.CODEX_MODEL_ROUTER_IMPORT_ONLY) {
  if (truncateOversizedLog()) {
    process.stderr.write(`model-router-log-truncated:${settings.logPath}\n`);
  }

  // /models 在 Codex 啟動時同步官方資料；不再以 bundled 背景覆蓋較新的官方目錄。
  const historyTimer = setInterval(historyCacheInfo, Math.min(historyTtlMs, 60000));
  historyTimer.unref();

  void enableUpstreamKeepAlive();
  enableRequestCompression();
  server.listen(listenPort, listenHost, () => {
    process.stderr.write(`model-router-ready:${listenHost}:${listenPort}\n`);
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}
