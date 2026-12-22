# codex-model-router — 模型路由器（Codex / Claude Desktop）

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md)

**讓 Codex Desktop 和 Claude Desktop 都能用上 Claude 與第三方 API 模型。** 在 Codex 的模型選單裡加入自訂模型，官方 GPT 照常使用；也能一鍵把第三方 Claude API 接入 Claude Desktop。兩者擇一安裝即可，支援 macOS 與 Windows。

首次安裝預設使用標準版（Standard）。重新執行安裝指令或更新時，會保留已安裝的版本類型和設定。

**交給 AI 安裝**：把下面這段話複製給 Codex 或 Claude（Claude Code），它會替你下載並執行安裝器。

```text
請幫我安裝 codex-model-router（https://github.com/funkeyyou/codex-model-router）。
先判斷我的系統，再執行對應的指令：
- macOS：curl -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
- Windows（PowerShell）：curl.exe -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
如果下載失敗，去掉網址開頭的 https://gh-proxy.com/ 改用 GitHub 直連再試一次。
如果提示缺少 Node.js 22.15 以上，先幫我安裝 Node.js LTS 再重試。
安裝器會在瀏覽器開啟管理頁，供應商和 API Key 由我自己在頁面裡填寫，不要向我索取 API Key。
完成後告訴我管理頁是否已經開啟。
```

這是一個在本機執行的小型路由器（本機 LLM proxy），附帶網頁管理頁。在 Codex 選官方模型時，請求照常送往 OpenAI；選自訂模型時，才送到你設定的 API。Codex 的登入、既有對話與官方模型不受影響。

- **支援的 API**：OpenAI Responses API、Anthropic Claude Messages API，以及只提供 Chat Completions 的相容端點（DeepSeek、Qwen、GLM、Kimi、Gemini、Ollama、vLLM 等，加入時會實測能力）。
- **多家供應商**：可同時接多家，API Key 各自加密保存（macOS 鑰匙圈／Windows DPAPI）。在供應商頁點「修改」可直接改名稱、前綴、Base URL 或更換 API Key（改 Base URL 會先驗證再重啟，其餘不重啟），也支援加入備用 Key 自動切換。
- **網頁管理頁與使用記錄**：在瀏覽器加減與排序模型、依供應商篩選或搜尋、檢視近 24 小時統計，也能一鍵更新。在「修改模型」分別選擇 Tab 預測與後續建議的模型。預設跟隨 Codex，Gemini 的 Tab 預測暫時使用官方 GPT-6-Luna。預測會將對話歷史送給所選模型。標題、分支描述、獨立的官方背景任務與記憶整理在「背景任務模型」設定。「使用記錄」記下每次請求的 token、快取命中、首次輸出、總耗時與輸出 TPS，只記數字，不記對話內容。
- **Codex 設定**：帳號模式下可在「Codex設定 → 隱藏官方模型選項」整理選單（API Key 模式下停用），也能調整全域上下文與單筆工具輸出預算。
- **Antigravity CLI**：安裝 `agy` 並登入後，在管理頁「新增供應商」或「新增模型」加入。同模型的推理檔位會自動合併並在 Codex 切換；支援文字、圖片、Codex 工具呼叫與快取記錄，閒置後再追問會接回原對話。
- **組合模型**：在「模型 → 新增組合模型」把兩個已添加的模型組成大腦與雙手（API、Claude 訂閱、Antigravity CLI 皆可），大腦規劃、派工與驗收，雙手呼叫工具執行。預設用 Codex 的子 Agent 派工，可以同時派多個，進度直接顯示在 Codex；關閉「委派方式」可切回路由器內建流程。支援一般／嚴格驗收與「給大腦的指令」。
- **Claude Desktop 接入**：不必安裝 Codex，在「Claude → Claude 客戶端」一鍵設定或回退第三方 Claude API。原設定自動備份，聊天與偏好保留；暫不支援 GPT 或 CLI 訂閱路由。[使用說明](docs/claude-desktop.md)
- **可選功能**：中轉 API 生圖、Claude Code 訂閱路由。

## 安裝

開始前請準備：

- 要使用的客戶端：Claude Desktop 或 Codex Desktop（ChatGPT Desktop）；只安裝管理頁時兩者都不是必需
- 連接 API 模型時準備供應商的 Base URL 與 API Key；只安裝管理頁可暫不添加
- macOS，或 Windows 10 1809 以上／Windows 11；需要 Node.js 22.15 以上，建議使用 [Node.js LTS](https://nodejs.org/)。已有 Codex 內建的相容 Node.js 時也可直接使用

**macOS**：在「終端機」執行

```bash
curl -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
```

**Windows**：在 PowerShell 執行

```powershell
curl.exe -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
```

建議使用上方的加速指令；只有加速服務無法使用時，才改用下方的 GitHub 直連指令，兩者擇一即可。

<details>
<summary>GitHub 直連（加速無法使用時選用）</summary>

macOS：

```bash
curl -fsSL --connect-timeout 10 --max-time 120 https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
```

Windows（PowerShell）：

```powershell
curl.exe -fsSL --connect-timeout 10 --max-time 120 https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
```

</details>

<details>
<summary>下載來源與校驗說明</summary>

安裝指令優先推薦第三方加速服務 `gh-proxy.com`，同時提供獨立的 GitHub 直連指令。安裝器的版本檢查和管理頁更新會優先使用代理，失敗後自動直連 GitHub。僅代理本專案的公開檔案，不轉發模型請求或 API Key；更新仍檢查 SHA-256、安裝器格式與版本。代理提供的檔案及校驗清單經過同一服務，校驗不代表獨立的發布簽章驗證。

</details>

執行後會先安裝網頁管理頁與捷徑並在瀏覽器開啟；偵測到 Codex 時才建立 Codex 入口，不要求安裝 Codex。在管理頁點「連接供應商」，選擇常用供應商或填入 Base URL 與 API Key，勾選模型即可完成。選中的模型會先送測試請求確認可用，可能產生少量費用。

只用 Claude Desktop 的話，添加 Claude API 模型後，到「Claude → Claude 客戶端」一鍵接入即可。Codex 的全域上下文等功能需安裝並連接 Codex，後續可在「Codex設定」手動連接。如果已經安裝過，執行指令會直接開啟管理頁；習慣終端操作可在指令後加 `menu`。

想固定版本或先核對檔案雜湊，見[固定版本並驗證下載](docs/guide.zh-TW.md#固定版本並驗證下載可選)。

完成後重新開啟 Codex，就能在模型選單選到新模型：

<img src="docs/images/codex-model-picker.png" alt="Codex Desktop 模型選單：官方 GPT、ark 自訂 GPT 與兩家供應商的 Claude 模型並列" width="420">

*實際模型選單示例。前綴與模型可用性取決於你的供應商及帳號；截圖不是預裝模型清單。*

## 使用

日常操作都在網頁管理頁完成，開啟方式任選一種：

- Codex 裡的「自訂模型管理」入口（名稱跟隨 Codex 介面語言；安裝後重開 Codex 一次才會出現）
- 「模型路由器」捷徑（Windows 在開始功能表，macOS 在 `~/Applications`）
- 執行 `ui` 指令

<img src="docs/images/codex-manager-entry-zh-Hant.png" alt="Codex 側邊欄「更多」選單中的自訂模型管理入口" width="300">

<img src="docs/images/manager-models-zh-Hant.png" alt="網頁管理頁的模型頁：近 24 小時統計、背景任務模型，以及依供應商篩選的模型列表與組合模型">

<img src="docs/images/manager-providers-zh-Hant.png" alt="網頁管理頁的供應商頁：API Key 供應商、備用 Key 與 Antigravity CLI">

*截圖中的供應商名稱與網址已替換或模糊處理。*

也可以直接下指令（在安裝器所在的資料夾執行）：macOS 用 `bash codex-model-router.sh <指令>`，Windows 用 `powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 <指令>`。不帶指令會開啟網頁管理頁，`menu` 顯示終端選單。

| 指令 | 用途 |
| --- | --- |
| `ui` | 開啟網頁管理頁 |
| `menu` | 終端選單（網頁管理頁的備用方式） |
| `update` | 升級到新版，保留所有設定 |
| `add`、`remove` | 加入、刪除自訂模型 |
| `providers` | 新增或移除供應商、更換 API Key |
| `imagegen` | 設定中轉 API 生圖 |
| `repair-models` | 模型選單出現舊名稱或已刪除的模型時修復 |
| `status` | 查看安裝與服務狀態 |
| `diagnostics` | 匯出診斷包到桌面（自動遮蔽 Key），回報問題時附上 |
| `rollback` | 移除路由器 |

其他指令見[完整說明](docs/guide.zh-TW.md#其他指令)。

## 升級與移除

**升級**：在網頁管理頁左上角的版本選單一鍵更新，或執行 `update` 指令。Base URL、API Key 與已加入的模型都會保留，更新失敗會自動還原。

**移除**：執行 `rollback`。用過 Claude 模型的舊對話，移除後切回官方模型可能無法繼續，請改開新對話（[原因](docs/troubleshooting.zh-TW.md#回退之後用過-claude-模型的舊對話會壞掉)）。

## 注意事項

- 第三方 API 的費用由供應商計算；本工具不提供模型額度，也不解鎖帳號未開放的功能。
- Claude 與 Chat Completions 模型能用終端機、檔案編輯、MCP 等一般工具（Chat Completions 需上游支援工具呼叫），但不能用 OpenAI 平台內建的網頁搜尋、內建生圖等工具；生圖可改用中轉 API 生圖。詳見[工具相容性](docs/guide.zh-TW.md#工具可用性與相容範圍)。
- 非官方社群專案，與 OpenAI、Anthropic 無隸屬關係。

## 更多文件

- [完整說明](docs/guide.zh-TW.md)：網頁管理頁、升級細節、多家供應商、Chat Completions 模型、中轉生圖、相容性與運作細節
- [疑難排解與健康檢查](docs/troubleshooting.zh-TW.md)
- [Claude Code 訂閱路由](docs/claude-cli.md)
- [開發與發布](docs/development.zh-TW.md)
- [版本更新內容](https://github.com/funkeyyou/codex-model-router/releases)

回報問題請到 [Issues](https://github.com/funkeyyou/codex-model-router/issues)，附上作業系統、桌面版版本、路由器版本與錯誤訊息；請勿貼出 API Key 或登入權杖。

## 授權

MIT
