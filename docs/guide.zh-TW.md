# 完整使用說明

[简体中文](guide.md) · [繁體中文](guide.zh-TW.md) · [English](guide.en.md) · [回到 README](../README.zh-TW.md)

快速安裝與常用指令見 [README](../README.zh-TW.md)；遇到錯誤請看[疑難排解與健康檢查](troubleshooting.zh-TW.md)，開發與發布流程見[開發文件](development.zh-TW.md)。

**目錄**

- [適合哪些使用情境？](#適合哪些使用情境)
- [請求如何路由？](#請求如何路由)
- [需求](#需求)
- [安裝](#安裝)
- [網頁管理介面](#網頁管理介面)
- [升級](#升級)
- [其他指令](#其他指令)
- [版本資訊與更新內容](#版本資訊與更新內容)
- [同時使用多家供應商](#同時使用多家供應商)
- [只有 Chat Completions 的模型](#只有-chat-completions-的模型)
- [Claude Code 訂閱路由](#claude-code-訂閱路由)
- [中轉 API 生圖（可選）](#中轉-api-生圖可選)
- [工具可用性與相容範圍](#工具可用性與相容範圍)
- [平台差異](#平台差異)
- [功能細節](#功能細節)

**獨立安裝**：v1.40.0 起不再依賴 Codex。只用 Claude Desktop 時準備 Node.js 22.15+，安裝管理頁、添加 Claude API 模型後，在「Claude → Claude 客戶端」接入。以下 Codex 相關設定只適用於已安裝並連接 Codex 的環境。

## 適合哪些使用情境？

- 想在 Codex 中使用 Claude，並保留官方 GPT 模型與既有工作流程。
- 想讓 Codex 連接自訂 Base URL、第三方 API 或中轉 API，並分別管理多家供應商的 Key。
- 想嘗試 DeepSeek、Qwen（通義千問）、GLM、Kimi、Gemini，或透過 Ollama／vLLM 提供的 OpenAI 相容端點。是否可用及工具能力以實際探測為準，不代表所有模型或部署方式都已驗證。

<img src="images/codex-model-picker.png" alt="Codex Desktop 模型選單：官方 GPT、ark 自訂 GPT 與兩家供應商的 Claude 模型並列" width="420">

*實際模型選單示例。前綴與模型可用性取決於你的供應商及帳號；截圖不是預裝模型清單。*

## 請求如何路由？

官方 ChatGPT 模型仍直接送往 OpenAI，只有你選取的自訂模型會送往你設定的 Base URL。
可以同時設定多家供應商，各自保存 API Key（見「[同時使用多家供應商](#同時使用多家供應商)」）；
只提供 `/chat/completions` 的模型也能用（見「[只有 Chat Completions 的模型](#只有-chat-completions-的模型)」）。
Codex 仍使用內建的 `openai` 供應商 ID，所以桌面版與手機 Remote 既有的對話都不受影響。

支援 macOS 與 Windows：兩邊跑的是同一份路由器與轉譯程式碼，只有「憑證存放」與
「背景常駐」兩件事按平台走各自的原生機制。

## 需求

- **macOS / Windows**：Node.js v22.15 以上（建議 LTS；路由器需要 `node:zlib` 的 zstd 支援）。Windows 要求 Windows 10 1809 以上或 Windows 11。
- **客戶端可選**：Claude Desktop 或 Codex Desktop；不需要為了使用 Claude 而安裝 Codex。已有 Codex 內建的相容 Node.js 也可使用。
- **API 模型**：供應商的 Base URL 與 API Key，支援的協議包括 Responses、Anthropic Messages 與 Chat Completions。

## 安裝

兩個平台各有一支進入點——macOS 是 bash 腳本，Windows 是 PowerShell 腳本。兩邊的
shell 與下載工具不同，沒辦法共用同一行指令；但裝出來的東西完全一樣：同一份路由器
與轉譯程式碼、同一套設定流程。

### macOS

```bash
curl -fsSL https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
```

> 用 `curl` 下載不會被加上隔離屬性，所以不會跳 Gatekeeper 警告。
> 若改用瀏覽器下載，請以 `bash codex-model-router.sh` 執行，不要在 Finder 雙擊。

### Windows

在 PowerShell 視窗裡執行（`.ps1` 直接雙擊只會用記事本開啟）：

```powershell
curl.exe -fsSL https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1
```

> 同樣地，用 `curl.exe` 下載不會被標上「來自網際網路」，不會觸發 SmartScreen 警告。
> 若改用瀏覽器下載，先在檔案內容裡按「解除封鎖」再執行。

從 1.31.0 起，不帶指令執行會先只安裝網頁管理頁（捷徑與 Codex 入口，不改動模型設定）並開啟它：在管理頁「連接 API 供應商」才會安裝路由器，也可以先只調整全域上下文。只裝了管理頁時，`rollback` 只移除管理頁、捷徑與 Codex 入口。以下是終端選單（`menu` → 第 1 項）的流程：

終端安裝時會詢問三件事：Base URL、API Key、以及要加入哪些模型。
輸入 API Key 時畫面不會顯示任何字元（跟 `sudo` 一樣），貼上後直接按 Enter。
選模型時可以輸入編號、範圍或 `all`；閘道的 `/models` 沒列出的模型，也可以直接輸入模型 ID
（例如 `1,3,qwen3-max`），一樣要通過探測才會加入。選中的模型會平行探測，同時最多 3 個；
閘道限流較嚴時可設環境變數 `CODEX_MODEL_ROUTER_PROBE_CONCURRENCY=1` 改回逐一探測。
路由器安裝成功後，另會詢問是否使用中轉 API 生圖，預設為否；同意後才偵測圖片模型並安裝獨立技能。

### 固定版本並驗證下載（可選）

上面的指令下載的是 `main` 上的最新安裝器。想固定某個版本，或下載後先確認檔案沒被竄改，
可以改從 [Releases](https://github.com/funkeyyou/codex-model-router/releases) 下載：
每個版本都附有兩支安裝器、診斷腳本與 `SHA256SUMS`。
`releases/latest/download/` 永遠指向最新的正式版本。

macOS：

```bash
curl -fsSLO https://github.com/funkeyyou/codex-model-router/releases/latest/download/codex-model-router.sh
curl -fsSLO https://github.com/funkeyyou/codex-model-router/releases/latest/download/SHA256SUMS
shasum -a 256 -c SHA256SUMS --ignore-missing && bash codex-model-router.sh
```

Windows：

```powershell
curl.exe -fsSLO https://github.com/funkeyyou/codex-model-router/releases/latest/download/codex-model-router.ps1
curl.exe -fsSLO https://github.com/funkeyyou/codex-model-router/releases/latest/download/SHA256SUMS
(Get-FileHash .\codex-model-router.ps1 -Algorithm SHA256).Hash.ToLower()
Select-String codex-model-router.ps1 .\SHA256SUMS
```

兩行輸出的雜湊相同再執行安裝器。

## 網頁管理介面

從 1.27.0 起，選單第 2 項「開啟網頁管理介面」或 `ui` 指令會在瀏覽器打開本機管理頁：

```bash
bash codex-model-router.sh ui
```

```powershell
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 ui
```

安裝或更新完成後，安裝器會在路由器目錄放一份安裝器副本，並建立「模型路由器」捷徑（macOS 在 `~/Applications`，Windows 在開始功能表），之後雙擊即可開啟，不必再找當初下載的安裝器。

從 1.27.5 起，安裝或更新會自動加入 Codex 的「自訂模型管理」全域入口；從 1.30.1 起入口名稱跟隨 Codex 介面語言（繁中、簡中，其他語言顯示英文），切換語言後重開 Codex 生效。重新開啟 Codex 後，點擊入口即可在瀏覽器開啟本機管理頁，不需要下載倉庫或設定專案 Actions。入口使用官方支援的 [MCP Apps 全域擴充](https://developers.openai.com/plugins/build/extensions#sidebar-apps)，需要支援 MCP Apps 的桌面版本；不同版本會顯示在頂部或側邊欄。開啟入口不需要模型推理或消耗中轉額度。若只想重新註冊入口，可執行 `ui-setup`，不重啟路由器。

這個本機 MCP 只提供「開啟管理頁」工具，不暴露設定讀寫或 API Key。管理操作仍在原有的本機網頁中完成。安裝器只管理自己的 `mcp_servers.model_router_manager` 項目；同名項目已被使用者設定時會保留並提示，其他 MCP 伺服器不受影響。回退會移除仍由本工具管理的入口。

Git 專案也可選用倉庫提供的 [Actions 設定](../.codex/environments/environment.toml)。Actions 受 Codex 專案環境支援範圍限制，不作為通用入口。

- **總覽**：路由器狀態、請求統計、最近的錯誤與診斷 ID、執行環境。
- **模型**：拖曳排序，修改顯示名稱、上下文與輸出，勾選刪除。新增模型時可選中轉供應商或 Claude 訂閱；預設上下文 1,000,000、輸出 128,000，上游回報的上限較小時以上游為準。
  - **SUB2API**：在「修改模型」選 Responses 並儲存，再開啟同一模型重新偵測 WebSocket。固定 Chat Completions 或 Anthropic Messages 只使用 HTTP/SSE。下列轉譯探測適用於自動模式。
  - **WebSocket**：Claude 與 Chat Completions 轉譯模型（含使用 Chat 的 Gemini）可在「修改模型」重新偵測。路由器測試的是閘道的 `/responses` WebSocket，並非閘道到模型的連線。自動模式確認能接續才送增量。手動開啟時，即使未通過探測，同一連線且歷史相符也會嘗試增量；只對可信任的閘道使用，因為無法辨識上游是否默默忽略前文。手動試用在輸出前遭明確拒絕時會重送一次完整歷史，預設暫停增量 5 分鐘。用量日誌的 `webSocketMode` 為 `full`（完整）、`incremental`（增量）或 `recovered`（拒絕後重送）。連不上時仍以 HTTP/SSE 轉譯至 `/messages` 或 `/chat/completions`。CLI 與組合模型不適用。
  - 在 **修改模型** 中，為 **Ultra**（自動分工）和 **Persistent**（持續執行）分別選擇上游推理強度。Ultra 優先使用 `xhigh`，Claude 優先使用 `max`。Persistent 一般優先使用 `high`。選項只包含這個模型已啟用的檔位，一般對話仍沿用 Codex 的選擇。固定強度、沒有可用檔位的模型和組合模型沿用原設定。
  - 各供應商新加入的 GPT-6.3 Astra（Responses）預設採用 **原生優先**。若上游明確拒絕 `reasoning.effort=disabled`，路由器會改用已啟用的最高檔重試一次。重試成功後，同一供應商、端點、上游模型與 API Key 的 Persistent 請求會在接下來 24 小時直接使用目前已啟用的最高檔。快取在重啟後仍有效，到期後用下一次實際請求再試原生，不另發探測請求。限流、逾時與工具錯誤不會觸發快取。只支援 Chat Completions 的 Astra 直接使用最高檔。更新時保留已儲存的固定檔位，可在「修改模型」改選「原生優先」。
  - 儲存後路由器會重新啟動。首次更新或修改 Ultra 後，請重新啟動桌面版來更新模型選擇器。若模式未顯示，請在桌面版的 **設定 → 一般** 確認對應選項已啟用。實際分工和長時間接續的表現取決於模型的工具呼叫能力。
  - **組合模型**：把兩個已添加的模型組成一個，大腦負責規劃、派工與驗收，雙手負責呼叫工具完成工作。1.48.0 起預設用 Codex 的子 Agent 委派：大腦直接處理對話，需要動手時派子 Agent 給雙手（可平行派多個），子 Agent 沿用選擇器的推理強度，大腦固定用組合裡設定的推理強度；子 Agent 看不到主對話，大腦會把需要的背景寫進派工內容。關閉「委派方式」開關，或 Codex 沒有提供子 Agent 工具時，改用路由器內建流程：大腦先寫計畫（顯示在思考區），再由雙手執行，雙手卡住時可詢問大腦。驗收設定與「給大腦的指令」在兩種方式都有效。
- **供應商**：新增「API Key 連接」（中轉站、OpenAI 相容服務或官方 Anthropic API）或「Claude 訂閱帳號（Claude CLI）」，以及移除供應商。選 Claude 訂閱時會依序檢查 CLI 是否安裝、版本與訂閱登入，缺少的步驟可直接處理。1.28.0 起可修改供應商的顯示名稱與模型前綴：名稱只影響顯示，內部 ID、既有對話與 API Key 不變；前綴決定選擇器裡的「前綴/模型名」，會取代上游自帶的前綴（如 `ark/`），只改自動產生的名稱，手動改過的名稱保留，之後新增的模型也會套用。修改前可預覽，不重啟路由器。Claude 訂閱目前只能改前綴。1.48.0 起「修改」也能變更 Base URL，並在同一個視窗更換 API Key（留空就保留原本的 Key）：變更 Base URL 時會先連線確認 API 根地址並驗證 Key，失敗不改動設定，通過後重新啟動路由器；只改名稱、前綴或 Key 時不重新啟動。
  - **常用供應商**：新增「API Key 連接」時可直接點選 DeepSeek、Kimi、通義千問、智譜 GLM／Z.ai、MiniMax、OpenRouter、xAI 等預設（分國際與中國大陸端點），自動帶入 Base URL 並附上取得 API Key 的官方頁面；終端的 `providers add` 也可以輸入編號。端點整理自 [CC Switch](https://github.com/farion1231/cc-switch) 的公開預設，實際可用的模型以你的 Key 查詢結果為準。
  - 每家供應商可一次添加最多 5 把**備用 Key**。可在新增供應商、安裝或重新配置時填寫，也可稍後到供應商頁或用 `providers backup` 添加。供應商卡片會顯示各 Key 的末四碼與狀態。增減備用 Key 即時生效。
  - 添加模型時，管理頁會合併各 Key 的模型清單，並標示「僅備用 Key」的模型。路由器依清單決定探測順序，遇到探測失敗會試同一家供應商的下一把 Key。模型由備用 Key 測通時，後續請求會優先使用那把 Key。
  - 正式請求收到 401／403（被拒）、402（額度用完）或 429（限流）時，路由器會暫時冷卻該 Key，並換下一把可用的 Key 重送。429 的冷卻時間會參考上游的 `Retry-After`。若上游以 HTTP 404 明確回報 `model_not_found`，該請求也可試下一把 Key。
- **生圖**：偵測、啟用或停用中轉 API 生圖。
- **設定**：設定或移除全域上下文；「診斷包」可下載或複製一份診斷資料，回報問題時附上（見[疑難排解](troubleshooting.zh-TW.md)）。
- **免費方案（free）**：帳號模式下會讀 Codex 登入資料裡的方案（總覽「環境」可看到，診斷包也會附上）。免費方案添加第三方模型後，
  若從未設定過，會自動勾選「隱藏官方模型選項」（之後可在「Codex設定」改回），並提示內建 image_gen 不可用、建議啟用中轉生圖。
- **版本**：左上角顯示目前版本，有新版時列出更新內容，可一鍵更新。

背後沿用選單的流程：寫入前備份，失敗自動還原；會產生費用或使用訂閱額度的探測、生圖偵測與 Claude 測試，都會先列出內容再確認。排序、改名與修改上下文只寫入模型目錄，不重啟路由器；修改輸出、添加或刪除模型會重啟路由器。輸出上限只對 Claude 模型有效（送往 Claude 的 `max_tokens`，或 Claude CLI 的 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`），GPT 與 Chat Completions 模型不送這個值，由上游決定。

管理頁只監聽 `127.0.0.1`，網址附帶這次的存取權杖（請勿分享），並檢查 Host 與 Origin、只接受 JSON 請求、啟用 CSP。API Key 只寫入鑰匙圈或 DPAPI，不會回傳到頁面。1.27.5 起預設在背景執行，開啟命令完成即退出；Windows 的 Codex 入口與開始功能表捷徑不會留下 CMD／PowerShell 視窗。重複開啟沿用同一個管理頁，請按「結束管理頁」關閉，或閒置 20 分鐘後自動結束；`ui --foreground` 可保留終端診斷模式。常駐的路由器本身不提供網頁。首次安裝與回退仍在終端執行。

1.28.0 起介面支援繁體中文、簡體中文與英文，預設跟隨瀏覽器語言（都不符合時用英文），可在左下角切換並記住選擇。安裝器產生的操作記錄與錯誤細節在簡體介面會自動轉成簡體；英文介面會翻譯常見錯誤，操作記錄仍以中文顯示。

## 升級

已經裝過的話，日常升級用 `update`，不要重跑 `install`：

```bash
bash codex-model-router.sh update
```

```powershell
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 update
```

從 1.27.0 起，也可以在網頁管理介面左上角的版本選單一鍵更新：從 GitHub Release 下載新版安裝器、核對 `SHA256SUMS` 後執行同樣的 `update`；macOS 上可選擇完成後重新啟動 ChatGPT。

1.27.3 起，更新成功後會自動交接新版管理程序，沿用同一個網址並恢復操作記錄，不需要瀏覽器保持輪詢；桌面重啟由獨立程序執行，重開後確認 App 確實啟動。若交接或重啟失敗，可查看路由器目錄內的 `manager-worker.log`。從 1.27.0～1.27.2 升級時，請先使用新安裝器的 `update` 與 `ui` 命令重新開啟管理頁，舊版頁面無法自行套用這項修正。

`update` 只換掉路由器與轉譯層的程式碼並重寫服務定義，然後重啟服務並做健康檢查。
Base URL、API Key、連接埠與所有已設定的自訂模型全部沿用，不會重問任何一項。
從 1.22.0 起，更新會透過 Codex CLI 備份並移除本工具舊版寫入的
`model_catalog_json`，讓啟動時可以同步官方清單；其他全域配置與使用者自行指定的目錄保留。
從 1.19.1 起，沒有上游前綴的預設模型名稱會補上 `api/`，自訂模型 ID、能力與手動名稱保留。
更新前的 `router.mjs`、`claude-bridge.mjs`、`settings.json`、
`install.json` 與服務定義都會備份到 `~/.codex/backups/model-router/update-<時間戳>/`，
需要遷移名稱時也會備份 `models.json`，移除固定目錄設定前會備份 `config.toml`。
任何一步失敗都會自動還原並重啟回原本的版本。
已啟用的中轉生圖技能也會獨立備份與更新，保留手動修改的檔案；技能更新失敗時維持原狀並提示，
不影響已完成的路由器更新。尚未啟用的技能不會被 `update` 自動安裝。

`install` 保留給第一次安裝、重新挑選模型，或整個重新配置主要供應商的情況；只換 Base URL 或 API Key 時，用管理頁供應商的「修改」即可。
設定了多家供應商時，`install` 只重新配置主要供應商，其他家與它們的模型保持不變。

`add` 只探測新選的模型；完成後，自訂模型會按本次探測清單的順序排列。
已配置但未出現在本次清單的模型會留在後方，原有名稱與能力設定不變。

`remove` 或選單第 5 項可複選刪除已配置的自訂模型；空白／`cancel` 返回，刪除前會再確認。
安裝器先備份設定、模型目錄與路由程式，再移除選中的模型並驗證 Codex 選單；失敗會還原。
官方模型、API Key 與中轉生圖技能不受影響；若刪除全域預設模型，會清除指向該模型的 `model` 設定。
可以刪到零個自訂模型，日後仍可更新或重新添加。
既有任務若仍使用已刪除的模型，需先切換模型才能繼續。

## 其他指令

選單第 9 項「設定全域上下文 100 萬」也可用
`bash codex-model-router.sh context-1m` 執行；Windows 使用
`powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 context-1m`。
功能會備份使用者配置，只將全域 `model_context_window` 設為 1000000，並讀回驗證。
最大輸出、模型目錄與路由器設定均不修改，也不重啟路由器。選單第 10 項為中轉 API 生圖，第 13 項為退出。
網頁管理介面的「設定」頁也能把全域上下文改成其他值或移除。
完成後重新開啟桌面版並建立新任務。配置不會增加上游模型本身的能力或帳號權限。

不帶參數執行會出現選單，也可以直接指定動作。

macOS：

```bash
bash codex-model-router.sh update     # 升級程式碼，保留現有設定
bash codex-model-router.sh ui         # 開啟網頁管理介面
bash codex-model-router.sh add        # 添加自訂模型
bash codex-model-router.sh remove     # 刪除自訂模型
bash codex-model-router.sh providers  # 新增／移除供應商、更換 API Key
bash codex-model-router.sh hidden-models # 單獨管理被隱藏的官方模型
bash codex-model-router.sh imagegen   # 單獨添加／設定中轉 API 生圖
bash codex-model-router.sh status     # 檢視安裝狀態與健康度
bash codex-model-router.sh diagnostics # 匯出診斷包到桌面（自動遮蔽 Key）
bash codex-model-router.sh rollback   # 回退（安裝檔會封存，不會刪除）
```

Windows：

```powershell
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 update
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 ui
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 add
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 remove
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 providers
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 hidden-models
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 imagegen
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 status
powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 rollback
```

> 回退前請先看「[回退之後，用過 Claude 模型的舊對話會壞掉](troubleshooting.zh-TW.md#回退之後用過-claude-模型的舊對話會壞掉)」。

## 版本資訊與更新內容

安裝器啟動時會顯示「已安裝版本」、「目前這支安裝器版本」與「GitHub 線上最新版本」。
若有更新，會按版本順序列出從已安裝版本到最新版之間的所有變更；若手上的安裝器本身
已落後，也會先提示重新下載最新版，避免用舊腳本覆蓋新安裝。

版本資料來自 repo 根目錄的 `releases.json`。檢查逾時或離線時只會顯示無法檢查，
不會阻塞安裝、添加模型、狀態檢查或回退流程，也不會上傳任何本機設定。

## 同時使用多家供應商

從 1.24.0 起可以同時設定多家中轉供應商，各自保存 API Key，模型都會出現在 Codex 的選單上，
可以混用，也可以把另一家當備援。用 `providers`（選單第 6 項）管理：

```bash
bash codex-model-router.sh providers add      # 新增一家：Base URL、API Key，探測並添加它的模型
bash codex-model-router.sh providers remove   # 移除一家與它的全部模型
bash codex-model-router.sh providers key      # 更換某一家的 API Key
```

Windows 同樣是 `powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 providers add` 等。

- 第一家是主要供應商：`install` 重新配置的是它，Codex 內建的 `image_gen` 也送到它。
- 已有前綴的模型保留上游原名，例如 `ark/gpt-6-sol`；無前綴的模型才補上供應商名稱。
  新增時若所選模型都有前綴，會跳過名稱輸入，自動從網址產生唯一的供應商管理名稱；
  其他情況可按 Enter 接受預設名稱。內部選擇器 ID 仍按供應商隔離，兩家提供同名模型也不會混用 Key，
  但選單可能顯示相同名稱；既有手動名稱與已保存的顯示名稱保留。
- 有多家時，`add` 會先問要替哪一家添加模型；`remove` 可以一次刪不同家的模型。
- 移除供應商會一併移除它的模型；全域預設模型是其中之一時會清除該設定，中轉 API 生圖用的是
  這家時會停用技能（之後可重新設定）。最後一家不能移除，要整個移除請用 `rollback`。
  移除前會備份，任何一步失敗都會還原。
- `imagegen` 在有多家時會問要用哪一家生圖。
- 更換 API Key 後，Windows 下一個請求就改用新 Key；macOS 最晚 5 分鐘內生效，
  上游拒絕舊 Key 時立即改用。修改 Base URL 會重新啟動路由器，存檔後立即生效。
- 從舊版更新時，原本唯一的供應商成為主要供應商（名稱 `default`），模型、選擇器 ID 與
  名稱都不變，既有對話照常使用。

## 只有 Chat Completions 的模型

Codex 只會說 Responses API。以前只有 `/chat/completions` 的模型在探測時會被跳過，例如
DeepSeek、通義千問、GLM、Kimi、Gemini 的 OpenAI 相容介面、Ollama、vLLM。從 1.25.0 起，
`/responses` 探測不通時安裝器會改探 `/chat/completions`；通過的模型由路由器在本機轉譯，
和 Claude 走 `/messages` 的做法一樣，在 Codex 選單上照常出現。

探測時會另外確認三件事，結果記在路由設定裡：

- **工具呼叫**：上游收不收 `tools` 參數。不收的模型在 Codex 裡只能用文字回答，歷史裡的
  工具呼叫與結果會改成文字給它看。
- **推理強度**：逐一測試 low／medium／high／xhigh／max，另送無效值做對照。若無法驗證，僅開啟通過的基本檔位及已知支援的額外檔位。探測可能計費。
- **用量**：上游收不收 `stream_options`。不收的閘道不會回報用量，Codex 顯示的上下文用量會比較不準。

轉譯時的幾個規則：

- 這些模型用一般的函式工具（`exec_command`、`apply_patch` 等），不用 Code Mode：Code Mode 要模型
  把整段 JavaScript 塞進單一工具參數，一般的函式呼叫是這些模型熟悉得多的形式。
- 模型的推理（`reasoning_content`、`reasoning`，或內文開頭的 `<think>…</think>`）顯示成 Codex 的
  推理摘要。同一輪的工具往返裡會送回給模型（DeepSeek、Kimi 等需要），更早的輪次不送；切到官方或
  其他路由時會先剝掉。
- Chat Completions 要求每個工具呼叫後面緊接著它的結果。中斷後沒有結果的呼叫會補上
  `(no output)`；太晚送達的結果改成標明來源的文字；工具回傳的圖片改在結果後面以使用者訊息附上。
- Codex 可能要求一次只呼叫一個工具（`parallel_tool_calls: false`）。上游明確拒絕這個欄位時，路由器會省略它
  重送一次；成功後，同一模型在路由器重啟前都直接省略。這時模型可能一次回傳多個工具呼叫。

限制：

- 這些模型的工具呼叫能力參差不齊，在 Codex 裡的效果可能不如 GPT 或 Claude，建議先用簡單任務試。
- 平台內建工具（網頁搜尋、內建生圖等）與 PDF 等檔案附件不支援，會明確告知模型或回報錯誤，
  不會默默丟掉。生圖可以用中轉 API 生圖技能。
- 上游多半不回報上下文上限。沒有同名的官方模型可以參考時，會沿用通用模板的上限並在安裝時提示；
  與實際不符時請手動修改 `models.json`。

## Claude Code 訂閱路由

「[Claude CLI 訂閱路由](claude-cli.md)」可從主選單第 7 項或 `claude-cli` 開啟，1.27.0 起也可在網頁管理介面的「新增供應商」或「新增模型」選擇 Claude 訂閱。缺少 CLI 或版本過舊時會先詢問是否安裝／更新，未登入時引導官方登入。

從 1.26.1 起，優先讀取 Claude CLI 當前模型清單並以編號列出完整版本。輸入 `1` 選一個、`1,3` 複選、`1-3` 選範圍，也支援 `all`、完整模型 ID 及 `cancel` 返回。編號依當次清單排列，已添加的項目會標示；相同版本的別名會合併。

列清單不發送推理請求，只有選中的模型會做短測試並使用訂閱用量。CLI 未提供可辨識清單時才使用備援候選，畫面會標示來源；CLI 清單可能與 Claude 桌面版不同，也不代表所有項目均有可用額度。未列出的版本仍可輸入完整 ID 測試。

真實訂閱已通過短文字與一般工具往返測試，Chrome、生圖、長對話及 Windows 訂閱執行流程仍待驗收。上下文上限是手動配置值，不代表已驗證該容量；設定 1M 並保留 95% 可用比例時，Codex 顯示約 950K。

1.26.5 起改善訂閱路由的提示快取：重播歷史的結尾加上一個 1 小時快取斷點，CLI 自己的快取也固定為 1 小時，下一輪可直接讀取上一輪的歷史。本機以假 API 模擬 4 輪、10 次請求，快取命中率從約 37% 提高到約 85%；實際用量仍依對話內容與 Anthropic 計算方式而定。同版本起 Codex 工具說明完整送出，不再被 CLI 在 2,048 字元處截斷。

1.29.0 起，Claude 訂閱的 Opus 模型在 Codex 選單提供 Fast（快速模式）開關，對應 Claude Code 的 fast mode：輸出更快，但改扣 Claude 帳號的使用點數（usage credits），不使用訂閱方案額度。帳號未開使用點數、方案不支援或模型不支援時，CLI 會自動改用一般速度；可從 `/healthz` 的 `claudeCliFastRequests`、`lastClaudeCliFastState`（`on` 表示實際生效）與 `lastClaudeCliFastDisabledReason` 確認。Sonnet、Haiku 與其他自訂模型不顯示 Fast；同一任務中途切換可能讓提示快取重新建立一次。

## 中轉 API 生圖（可選）

安裝時同意啟用，或事後選擇選單第 10 項／執行 `imagegen`／在網頁管理介面的「生圖」頁，即可添加獨立的 `$router-imagegen` 技能。
不修改官方 `.system/imagegen`，也不需要內建 `image_gen` 工具。請求經本機路由器使用已保存的
API Key；圖片費用由你的中轉供應商計算，不使用 ChatGPT 方案內含生圖額度。
設定了多家供應商時會先問要用哪一家；技能會記住這個選擇，之後的生圖都送到那一家，
那一家被移除時技能會一併停用，不會改用別家的帳號計費。

設定時先選供應商，工具會讀取它的模型清單（不生圖、不計費），把清單裡的生圖模型放在最上方「自動偵測」；
清單中不在內建清單的生圖模型（例如之後才推出的新模型）也會列出，特性未知時只用 `auto` 尺寸與品質。
下方「已知清單」是內建的模型，供應商沒有列出也可以勾選，部分中轉本來就不公開圖片模型。
再選擇要偵測的模型（可複選），工具會自動測試並添加成功的項目。
先使用目前 API Key 呼叫通用 `/v1/images/generations`；已選模型全部未通過時，才自動改測 Ark 任務介面。
只測試勾選的模型，只有成功取得 PNG 圖片的模型才會添加；未選模型不會測試，也不會作為失敗後的替代。
通用介面只要有一個成功，就保留這次成功的模型，不再額外呼叫 Ark。
新設定預選 2.6 Flare（或清單偵測到的第一個模型），已有技能則預選目前啟用的模型；也可輸入 `all` 選擇全部。
`/models` 只協助判斷名稱與前綴；即使清單沒有圖片模型或查詢失敗，也能進行實測。
清單未列出的模型自動沿用既有設定中的共同前綴；無法推斷時使用原始模型名稱。
清單已列出的模型保留原始名稱。Ark 任務介面使用模型的原始 ID。

**偵測會真的生圖，可能產生費用。** 選完模型後自動執行，不再詢問介面類型、前綴或測試確認。
每個已選模型每種介面最多提交一次；選一個最多兩次、選兩個最多四次，通用成功時不會執行第二輪。
通用測試使用一張 `1024x1024`、`quality=low`、PNG；Ark 每次單張，尺寸與品質由上游決定。每次最多等待 300 秒。
同一介面內不自動重送，Ark 查詢任務不會重新提交。成功的測試圖片保留在 `$CODEX_HOME/model-router/imagegen-probes/<時間戳>/`。
兩種流程都未通過就顯示「沒找到可用模型」，不新增技能，現有生圖設定保留。
最近一次偵測的內部錯誤會保存到 `$CODEX_HOME/model-router/imagegen-last-check.json`，不含 API Key，方便診斷而不增加畫面提示。
測試只能確認當下文字生圖可用，尚未測試編輯端點，也不保證日後配額或服務狀態。

| 選項 | API 模型 ID | 選用方向 |
| --- | --- | --- |
| Image 2 | `gpt-image-2` | 上一代模型，保留給既有流程或相容需求 |
| Image 2.5 Sunburst | `gpt-image-2.5-sunburst` | 偏重編輯精準度，適合精細改圖與保留原圖細節 |
| Image 2.5 Flare | `gpt-image-2.5-flare` | 偏重速度，適合一般生圖與快速迭代 |
| Image 2.6 Sunburst | `gpt-image-2.6-sunburst` | Sunburst 新一代：偏重編輯精準度，適合精細改圖 |
| Image 2.6 Flare | `gpt-image-2.6-flare` | Flare 新一代：偏重速度，適合一般生圖與快速迭代 |
| Nano Banana 2.1 | `gemini-nano-banana-2.1` | Google 目前主力：快、便宜，畫質、文字與多輪改圖一致性比 Nano Banana 2 好 |
| Nano Banana Pro | `gemini-3-pro-image` | Google 品質最高：複雜構圖、精準文字、品牌一致性，較慢較貴 |
| Nano Banana 2 | `gemini-3.1-flash-image` | 上一代主力：兼顧速度、4K 與多張參考圖一致性 |
| Nano Banana 2 Lite | `gemini-3.1-flash-lite-image` | 最快最便宜，適合大量出圖；不擅長多參考圖或連續改圖 |
| Nano Banana | `gemini-2.5-flash-image` | 初代舊型號；Google 建議改用 Nano Banana 2 Lite |

從 1.31.0 起支援 Google 的 Nano Banana（Gemini 圖片模型），ID 依 [Google 官方模型清單](https://ai.google.dev/gemini-api/docs/image-generation)；
清單裡帶 `-preview` 的名稱（例如 `gemini-3-pro-image-preview`）也會辨識。每個 Nano Banana 模型各自依序測試
Chat Completions（`chat/completions`，可解析 `message.images`、內容裡的圖片或 Markdown 圖片）、
Gemini 原生 `/v1beta/models/<模型>:generateContent`（以 `x-goog-api-key` 帶 Key）與通用 Images API，通過就停，並記住各自的介面。
Nano Banana 的 `--size`、`--quality` 只能 `auto`，不支援透明背景，比例與構圖寫在提示詞裡；
輸出格式由上游決定，與 `--out` 副檔名不同時改用實際格式的副檔名儲存。
Google AI Studio 的免費方案沒有生圖額度（會回 429），需要付費方案或支援這些模型的中轉站。

偵測前可輸入模型編號（例如 `1,2`）或 `all`；輸入 `cancel` 返回，不送生圖請求。
成功後自動添加通過的已選模型並記住介面類型，正式生圖不會重新探測或切換介面重送。
只啟用一個就固定使用；多選時由 AI 按需求
在命令中明確指定，使用者指定優先。命令拒絕未勾選的模型，失敗不會自動切換模型或重送付費請求。
模型差異參考 [OpenAI 圖片指南](https://developers.openai.com/api/docs/guides/image-generation)，速度與價格以中轉商為準。

技能安裝在 `$CODEX_HOME/skills/router-imagegen/`（未設定 `CODEX_HOME` 時為 `~/.codex/skills/router-imagegen/`），
內含 `SKILL.md`、模型設定、UI 資訊與 `scripts/imagegen.mjs` 命令。不含 API Key，不需 Python 或額外套件。
新任務中可直接說：

```text
使用 $router-imagegen 幫我畫一隻貓。
使用 $router-imagegen 的 Sunburst 修改這張圖片，只替換背景。
```

也可用安裝器選定的 Node 執行技能目錄內的命令：

```bash
node "$HOME/.codex/skills/router-imagegen/scripts/imagegen.mjs" list
node "$HOME/.codex/skills/router-imagegen/scripts/imagegen.mjs" generate --model flare --prompt-file prompt.txt --out cat.png
node "$HOME/.codex/skills/router-imagegen/scripts/imagegen.mjs" edit --model sunburst --prompt-file edit.txt --image cat.png --out cat-v2.png
```

Windows 範例（`node` 不在 PATH 時，使用生成的 `SKILL.md` 內記錄的完整 Node 路徑）：

```powershell
node "$env:USERPROFILE\.codex\skills\router-imagegen\scripts\imagegen.mjs" list
node "$env:USERPROFILE\.codex\skills\router-imagegen\scripts\imagegen.mjs" generate --model flare --prompt-file prompt.txt --out cat.png
```

每次生成一張圖，預設 `size=auto`、`quality=auto`、輸出 PNG，保留已存在的輸出檔。
`--image` 可重複提供參考圖，`--dry-run` 不送出生成請求。`--model` 省略時，生圖依
Flare 2.6 → 2.5 → Sunburst 2.6 → 2.5 → Image 2、改圖依 Sunburst 2.6 → 2.5 → Flare 2.6 → 2.5 → Image 2，使用第一個已啟用模型。
`--model sunburst`／`flare` 會選已啟用的最新版；要指定版本用 `sunburst2.5`、`flare2.6` 這類寫法。
Nano Banana 排在 GPT Image 之後：生圖依 2.1 → Pro → 2 → 2 Lite → 初代，改圖優先 Pro。
通用模式需支援 Images API 的 JSON／multipart 請求與 `b64_json` 圖片回應。
Ark 模式使用同一供應商 origin 下的 `/v2/extend/image/ark_gpt_image/generations`、`edits` 及 `tasks/{task_id}`：
提交取得任務編號後查詢結果，再下載公開 HTTPS 圖片；下載不附帶 API Key，並驗證目的位址與圖片格式。
若代理 DNS 返回 `198.18.0.0/15` 假 IP，會透過 Cloudflare HTTPS DNS 查詢該圖片網域的真實公開 IP，再驗證並固定連線位址；查詢不包含圖片路徑、簽名或 API Key。
Ark 不支援指定尺寸／品質或透明背景，`--size`、`--quality` 須保持 `auto`，`--background` 使用 `auto` 或 `opaque`。
改圖時命令將本機參考圖轉為 JSON Base64，API 仍經本機路由器讀取憑證；查詢或下載失敗不重新提交付費任務。
舊路由器須先用新版安裝器執行 `update`，才能使用 Ark 任務端點；命令會在提交前檢查支援情況。

重新執行 `imagegen` 可重新選擇並自動實測模型；選擇模型時輸入 `none` 或直接執行 `imagegen-disable` 可停用（兩者都不生圖），技能會封存到
`$CODEX_HOME/backups/model-router/`。`rollback` 也會封存由此路由器建立的技能。手動修改會保留，
同名但不屬於此路由器的技能不會被覆寫。重新開任務讓技能清單刷新，必要時重開 Codex。

## 工具可用性與相容範圍

路由器只能轉送 Codex 已提供的工具與請求，不能替帳號解鎖功能，或把未掛載的工具加進
目前任務。OpenAI 的[工具文件](https://developers.openai.com/api/docs/guides/tools)也區分
平台內建工具與由呼叫端執行的函式工具；改用 Claude Messages API 不會自動取得前者。

| 功能 | 路由處理與限制 |
| --- | --- |
| 終端機、檔案編輯、MCP、瀏覽器等 function/custom 工具 | GPT 保留定義；Claude 與 Chat Completions 做雙向轉譯，包含 namespace 與自由格式輸入。仍需 Codex 本身掛載工具並允許執行。 |
| Codex 的搜尋、筆記、歷史 HTTP 端點 | 繼續送往官方後端，由官方驗證帳號權限；不會因選擇自訂模型而改用中轉 Key。 |
| 平台內建 image_generation、web_search、file_search 等工具 | 自訂 GPT 依中轉能力而定；Claude 與 Chat Completions 轉譯無法執行這些內建工具，會告知模型限制。明確強制使用不可用工具時回報 422，不自動改投其他供應商。官方 GPT 回合已完成的這類項目，切到 Claude 時會轉成文字摘要（本機命令轉成配對的工具呼叫），同一條對話可以繼續。 |
| 中轉 API 生圖 | 使用已啟用的 router-imagegen 技能與既有 Images／Ark 路徑，無需內建 image_gen。 |
| 圖片與 MCP 圖片結果 | Claude 支援 URL、data URL 及 MCP 的 data/mimeType 圖片區塊。圖片數量與大小限制仍適用。 |
| PDF、MCP 資源 | PDF data URL／文件 URL 轉為 Claude document；Chat Completions 轉譯不支援 PDF，明確回報。MCP 文字資源與連結保留為文字，不額外下載。上游仍需支援文件功能。 |
| 私有 file_id、音訊或未知內容類型 | Claude 轉譯明確回報不支援，不默默刪除。可先用本機讀檔／轉錄工具轉成文字或圖片。 |
| 嚴格結構化輸出 | Claude 轉譯尚未適配，明確回報 422；請改用文字或函式工具。Chat Completions 轉譯對到 `response_format`，上游需支援。GPT 路徑維持原樣轉發。 |

**1.22.3 起，Claude Code Mode 預設按需讀取外部工具說明。** 可辨識的巢狀工具
先提供名稱與摘要，模型呼叫前從 Codex 的 `ALL_TOOLS` 取得完整說明、參數 schema
及權限要求。實際工具註冊與執行權限不變；核心執行工具、網頁、生圖仍保留完整說明。
不支援這種格式的工具保留原文，不直接啟用 Responses 原生 `tool_search`。
此方式可降低工具較多時的初始上下文，但可能增加查找工具的往返；實際節省依工具組合而定。
健康檢查的 `lastClaudeToolContext` 顯示最近一次轉譯的工具縮減數、原始／轉送字元數，
`claudeToolDefinitionsDeferred` 與 `claudeToolDescriptionCharsSaved` 為啟動後累計值。
這些是字元統計，不是 token 數，也不是帳單節省。

**選擇 API 介面**。在管理頁新增 API Key 模型時，可為這批模型選擇「自動」、Responses 或 Chat Completions。已加入的模型可在「修改模型」中個別切換。儲存後路由器會重啟，請依提示重開桌面版並用新對話測試。

- 「自動」沿用原有的探測或快速新增規則。相容性有問題時，路由器可能改用 Chat。
- 指定 Responses 時，路由器會把 Codex 的命名空間與自由格式工具轉成標準函式，經 `/responses` 送出並還原回應。壓縮時也透過同一端點產生摘要。若上游拒絕請求，路由器會回報錯誤，保留所選介面。
- 指定 Chat Completions 時，路由器只使用 `/chat/completions`。Anthropic Messages 和本機 CLI 沿用原有介面。

**延後載入工具**。Code Mode 依官方模板設定，透過 `ALL_TOOLS` 取得工具定義。支援函式的 Chat、手動指定的 Responses 和 Antigravity CLI 預設讓 Codex 在本機執行 `tool_search`。模型取得搜尋結果後，下一輪才會收到相應的完整工具定義。組合模型維持關閉。

實測同一份工具組合，第一輪輸入
GPT 自訂模型從約 10.9 萬 tokens 降到約 3.5 萬，Antigravity CLI 的 Gemini 從約 9.3 萬降到約 3.5 萬。第一次
用到某組插件時會多一輪搜尋。只有新對話受益：更新前已開始的對話會補送一份精簡清單，原本的完整清單仍留在
歷史裡。上面的 Claude 摘要化仍保留，處理沒有被延後的工具。

**1.48.4 起，換模型後送出的請求會拿掉舊工具定義。** Codex 換模型時會把工具清單整份再送一次，並宣告
哪些舊工具不再可用，舊清單卻仍留在歷史裡、每一輪跟著重送。自訂模型在換模型之後，送出前會拿掉已被
重新定義或宣告不可用的舊定義；歷史裡呼叫過的工具保留定義，保存的歷史維持原文。換模型那一輪新模型
本來就沒有快取，之後每一輪精簡的結果都相同，不會額外打斷快取；若在快取有效期內切回先前用過的模型，
那一輪不會沿用該模型先前的快取。同一個模型中途補送清單（例如插件晚連上）不處理，以免已命中的快取
前綴失效。健康檢查的 `lastSwitchToolPrune` 顯示最近一次拿掉的工具數與字元數，
`switchToolDefinitionsPruned` 與 `switchToolDefinitionCharsPruned` 為啟動後累計值。

**1.22.4 起，同一個工具呼叫的多筆輸出會合併成一個結果。** Code Mode 的 `exec` 每呼叫一次
`notify()`，Codex 就替同一個 `call_id` 追加一筆輸出；Responses 接受這種歷史，Anthropic 則規定
每個 `tool_use` 只能有一個 `tool_result`。Claude 轉譯會把同一則訊息內的後續輸出依序併回原本的結果；
模型已往下執行後才送達的輸出，改成標明來源的文字放在當下的位置，不改寫先前的結果，提示快取不受影響。
user 訊息中的 `tool_result` 也一律排在文字之前。GPT 路由維持原樣轉發。

**1.22.5 起，Claude 的推理改以短索引往返。** Anthropic 回報的輸入用量已包含送回去的
歷史推理；Codex 會對舊版的長 `encrypted_content` 再估一次 token，可能在畫面顯示上下文
仍約半滿時就達到自動精簡門檻。新版把完整 thinking 和簽章以 gzip 壓縮存於
`$CODEX_HOME/model-router/reasoning-store/`，交給 Codex 的歷史只放短索引；下輪依索引
還原，原有完整內容格式也繼續支援。檔案不隨時間自動刪除，因為舊任務仍可能引用；
更新會保留目錄，回退會把整個安裝目錄封存。備份或搬移 `CODEX_HOME` 時須連同該目錄一起保留。
磁碟不可寫時會回退舊格式並在錯誤日誌記一筆提示，不會中斷當前回應。
更新前已經記在 Codex 歷史裡的長推理不能由路由器直接縮短，會在下一次精簡後退出歷史；
新版產生的推理立即使用短索引。若手動降版到 1.22.4 或更早，舊版無法還原短索引；
要繼續使用這些 Claude 任務，請重新升級並保留 `reasoning-store`。

同版本也調整了 Claude 的圖片預算：啟用提示快取的路由在超過 20 張圖時一次把最舊的
8 張換成佔位文字；接下來新增 7 張圖都不會再修改早期歷史，頂層滾動快取能繼續命中。
第 29 張起會再整批省略 8 張。未啟用提示快取的路由仍只省略超過 20 張的數量。
實際快取命中仍取決於上游的快取保存時間與閘道實作，可從上游回報的
`cached_input_tokens`、`cache_write_input_tokens` 判斷。

因此「模型看不到工具」應先查任務工具清單；「工具可見但執行失敗」才往權限、工具服務、
路由及上游檢查。安裝路由器不會自動安裝所有 MCP／插件或更改其權限。

## 平台差異

安裝流程、模型探測、路由與 Claude 轉譯在兩個平台完全相同，差別只有這兩項：

| | macOS | Windows |
| --- | --- | --- |
| API Key 存放 | 鑰匙圈（`security`） | 憑證保護 DPAPI，以目前使用者身分加密後存成檔案 |
| 背景常駐 | LaunchAgent（`launchctl`） | 工作排程器，登入時啟動 |

Windows 的常駐做法是：工作排程器以 `wscript.exe` 執行一支守護迴圈，迴圈再用隱藏視窗
啟動 `router.mjs`，路由器結束就重跑——等同 LaunchAgent 的 `KeepAlive`，而且全程不會
有主控台視窗跳出來。排程另外每 10 分鐘檢查一次，守護行程本身若被殺掉也能自動補回。

守護迴圈是 JScript 寫的 `router-launcher.js`。1.22.5 以前用 VBScript（`.vbs`），但微軟
預計約 2027 年起預設停用 VBScript，屆時新裝的服務會起不來；執行 `update` 就會換成新版。
工作若是以系統管理員身分建立的，一般權限可能無法重新註冊，`update` 會沿用舊定義並提示，
此時以系統管理員身分執行一次 `update` 即可。安裝前會先確認 Windows Script Host 沒被系統
原則停用。

API Key 只有目前的 Windows 使用者帳號解得開，換帳號或搬到別台機器都無法解密；
兩個平台都不會把金鑰寫進 `config.toml` 或安裝器檔案。

## 功能細節

- **區分自訂模型名稱**——上游模型名稱沒有 `/` 前綴時，預設在選單顯示為 `api/模型名`；
  例如 `gpt-test` 顯示為 `api/gpt-test`，`ark/gpt-test` 則保持原樣。
  請求仍使用上游原名，既有 `custom/*` 選擇器 ID 不變，舊對話不需要改模型 ID。
  手動取過的顯示名稱保留。未配置的 `custom/*` 會直接回報路由遺失，不會轉送官方。
- **重試保留正確歷史**——成功終止後才保存對話快照，502、網路失敗、串流截斷與取消
  不會將半輪內容混入後續重試。官方 WebSocket 接續遭拒後重播、或回退 HTTP 時，也不會
  重複加入工具結果；若對應快照已不存在，會明確要求重新送出完整對話。
  1.21.0 起取消會關閉該上游 WebSocket，避免遲到的舊事件混進下一輪；切換官方模型時
  重播完整歷史。GPT 的 HTTP/SSE 回退同樣檢查終止事件，提早結束會明確回報失敗。
  HTTP 接收、zstd 解壓與 WebSocket 單則訊息預設上限均為 256 MiB；歷史快照依序列化位元組計帳，總預算
  預設 256 MiB（並隨調高的 `maxHttpBodyBytes` 同步放大）、30 分鐘過期，同時保留原本最多 32 組、每組 4 個回應的限制。可在 settings.json
  設定 `maxHttpBodyBytes`（最高 512 MiB，同時作用於 HTTP、zstd 解壓與 WebSocket）、`maxHistoryBytes`、`historyTtlMs`，重啟路由器後生效。
  這些是路由器的資源限制，不改 Codex 的上下文設定；快照淘汰後要求完整重送，不截斷內容。
- **可定位的網路錯誤**——DNS、TLS、連線中斷、逾時與登入驗證遭拒分開回報，附診斷 ID。
  `/healthz` 的 `stats.lastError` 與 `router.err.log` 可對照時間、上游主機、階段與原因碼，
  診斷紀錄不包含金鑰、認證標頭或對話內容。ChatGPT 驗證探測設有 15 秒上限，暫時性
  故障不會被誤報為需要重新登入，也不會快取成驗證成功。
- **自動偵測上下文上限**——Anthropic 模型透過供應商的驗證錯誤精確取得（該探測不計費），
  其餘沿用官方同名模板；找不到時明確警告，不會靜默填入錯誤的預設值。
- **官方 Anthropic API**——1.29.4 起可直接以 `https://api.anthropic.com` 為 Base URL 添加 Claude 模型：送往官方時改用 `x-api-key` 與 `anthropic-version` 認證，Key 不會以 Bearer 送出；中轉站仍用 Bearer，Claude 原生 `/messages` 請求一律補上 `anthropic-version`。
- **自動判斷是否需要轉譯**——優先依 `/v1/models` 的 `owned_by`；部分自架閘道完全不回
  這個欄位（例如直接回 Anthropic 格式的 `{id, type, display_name}`），此時改用模型名推斷，
  再以原生 `/messages` 驗證。推斷錯誤是安全的：探測不通會回退到通用 Responses 路由並提示。
- **Claude 模型本機轉譯**——部分閘道的 Responses 相容層對 Claude 有缺陷：有的串流回
  `stream_options` 錯誤、非串流內容為空；有的會把 Codex Code Mode 的 `namespace`
  工具包裝原樣轉給 Anthropic 而被拒（`Input tag 'namespace' does not match...`），
  導致模型調不到任何工具。此時改走 Anthropic 原生 `/v1/messages` 並在本機做雙向轉譯：
  送往 Anthropic 時把 namespace 編成不重名的工具別名，回到 Codex 時再拆回獨立的
  `name` 與 `namespace` 欄位，歷史重播也做相同的反向轉換；同時掛上 `cache_control`
  以啟用提示快取。
  1.21.0 起也接受頂層 `instructions` / `tools`、簡寫訊息、指定函式工具與
  `parallel_tool_calls: false`。過長或容易碰撞的工具名稱使用穩定別名，回程還原原名稱。
  工具 JSON 損壞或自由格式工具缺少字串輸入時回報失敗，不以空參數繼續執行。
- **推理強度真的會生效**——`thinking.budget_tokens` 在較新的模型上已被移除（官方直接
  400，部分閘道靜默丟棄），結果是在 Codex 裡選 low 或 max 毫無差別、而且一律跑在高強度。
  安裝時會探測 `output_config.effort`，支援的話把五檔直接透傳。實測 low 檔耗時從
  約 17 秒降到約 9.5 秒。
- **閘道生的圖不再石沉大海**——部分閘道會自行啟用 `image_generation`，回應帶著整張圖，
  但 Codex 只在自己發起生圖時才會建立可渲染項目，收到了也只是塞進歷史。路由器因此把它
  翻成 Codex 的內建 `view_image` 呼叫：圖先落地（預設是使用者的「下載」，安裝時解析後
  寫進 `settings.json` 的 `imageOutputDir`，可自行改掉；Windows 會讀已知資料夾的實際
  位置，「下載」被搬到別的磁碟也不會寫錯地方），
  再合成一次工具呼叫，Codex 就會產生 `ImageView` 項目顯示出來（在工具活動區塊裡），
  模型自己也拿得到那張圖。合成的呼叫用可辨識的 `call_id` 前綴，送往上游前連同輸出一起剝除
  ——上游不認得這個工具，留著會讓下一輪被拒。`viewImageBridge = false` 可只保留存檔。
- **顯示推理摘要**——這些模型預設 `display` 是 `omitted`：thinking 區塊照樣送來，
  但文字是空的。安裝時探測 `adaptive`／`summarized`，支援就明確要求摘要，並把它串成
  `reasoning_summary` 事件、寫進 reasoning 項目的 `summary` 欄位——Codex 顯示的是
  這個欄位，`encrypted_content` 只負責往返，兩者都要處理才看得到。
- **對話歷史可被快取**——Anthropic 的快取前綴是 `tools → system → messages`，只在
  system 掛斷點的話，會長大的歷史每輪都要重算。安裝時探測頂層 `cache_control`，
  支援就加上滾動斷點。實測約 2 萬 token 的歷史，未快取輸入從 19650 降到 2。
  兩項探測失敗或不支援時都自動沿用原有行為。
  1.26.5 起，對話中途補送的 developer 訊息（技能清單、協作模式、切換模型等）留在原位，
  以 `<system-reminder>` 標示來源，不再改寫 system；開頭那組仍放在 system。
- **Claude 會回報進度，最後答案標成最終答案**——Codex 送給自訂模型的是 GPT 版系統提示，
  要求把進度送到 `commentary` 頻道；Claude 的輸出沒有頻道，實測在 Codex 裡很少於工具之間說話。
  1.26.6 起在 Claude 路由的 system 最後加一段固定說明，把頻道對應到 Claude 的文字輸出，
  並比照 Claude Code 要求「第一次呼叫工具前說明要做什麼、有重要發現時簡短更新」。
  同版本起轉譯路由（Claude 與 Chat Completions）把整輪最後一段、沒有接工具呼叫的文字標成
  `final_answer`，其餘維持 `commentary`；串流時先以進度更新顯示，完成時才定案。
- **有狀態接續的本機重建**——Codex 在工具接續回合只送工具結果並倚賴
  `previous_response_id`。2026-11-27 對官方 Codex 後端實測（`store: false`）：在 HTTP POST 中使用剛關閉的 WebSocket 回應 ID，或上一輪 HTTP 回應 ID，都得到 HTTP 400（不支援此參數）；送完整歷史則都成功。這不是 HTTP 協定本身的限制。回退時本路由改以
  「上次完整輸入 + 該輪輸出 + 本次新項目」在本機重建等價的完整請求；每條
  WebSocket 都有獨立的歷史 namespace，背景任務即使重複使用同一個 `session_id`
  也不會覆蓋目前對話。
- **打開任務不會多付一次生成**——Codex 開新任務或打開舊任務時，會先用該任務記住的模型
  送一個 `generate:false` 的預熱：官方後端只預先處理提示詞、不生成內容，下一輪再以它的 id
  增量接續。第三方上游沒有這種語意，1.27.x 以前路由器會把它當成一次完整生成轉給上游，
  每打開一個自訂模型的任務就多消耗一次初始上下文的用量。1.28.0 起自訂模型與 HTTP 回退的
  預熱由路由器本機完成，並把預熱輸入記成歷史，下一輪照常重建；官方模型走得通上游
  WebSocket 時仍交給官方處理。
- **上游不通時自動收斂重試**——官方的上游 WebSocket 連續握手失敗後，整個路由器
  暫停嘗試一段時間並直接走 HTTP，避免每個新對話的第一輪都先賠一次握手；
  上游恢復後立刻解除。門檻與冷卻時間可用 `settings.json` 的
  `upstreamWebSocketFailureThreshold` 與 `upstreamWebSocketCooldownMs` 調整。
  單條連線回退 HTTP 後，預設等 60 秒（`upstreamWebSocketRetryMs`），由下一個符合條件的官方回合重試 WebSocket；若全域仍在冷卻則繼續用 HTTP。不會中斷或重播已經轉發輸出的回合。
- **首次輸出慢在哪裡**——官方 WebSocket 可在原上游連線只送增量，HTTP 回退與一般中轉則要重送完整歷史，即使上游回報 token 快取命中也一樣。在管理頁「使用記錄」點選最近請求的「首次輸出」，可看 HTTP 送出前、連線與送出、等標頭、標頭到首次輸出，以及重試花的時間。上傳完成是本機傳輸層的觀測點，不代表供應商已收到；各段不能單獨當成模型推理時間。舊紀錄與非 HTTP 上游沒有這些數字。
- **重啟時同步最新模型**——Codex 啟動向本機 `/models` 請求時，路由器先用該請求的
  ChatGPT 登入資訊讀取官方清單，再合併既有 `custom/*` 模型與強制顯示設定。
  Codex 啟動瞬間可能先顯示自己的快取，背景同步完成後再次開啟模型選單即可讀取新清單。
  不需等待 Codex 執行檔更新；不呼叫推理或付費探測。不再配置固定 `model_catalog_json`。
  官方查詢最長等待 10 秒；網路、登入或資料格式失敗時保留本地清單。
  `settings.json` 的 `catalogRefresh = false` 可停用遠端同步，重啟路由器後生效。
  `/healthz` 的 `stats.lastCatalogSync` 顯示最近一次來源、HTTP 狀態及時間，不含憑證。
- **被藏起來的官方模型可以叫出來**——內建目錄會把尚未普及的模型標成 `hide`，但實際
  能不能用是後端依帳號決定的。透過獨立的 `hidden-models` 選單可選擇強制顯示，
  選擇記在 `settings.json` 的 `forceListedModels`。
- **連線保活**——長請求期間送出 WebSocket ping，避免客戶端閒置逾時。
- **錯誤可見**——上游錯誤會轉為標準的 `response.failed` 事件，不會讓客戶端無聲卡住。
  這包含最難察覺的一種：閘道在回應中途把串流丟掉。此時讀取端收到的是乾淨的 EOF 而不是
  例外，狀態碼當初又是 200，兩種既有的錯誤處理都接不到——三條串流路徑因此都會在讀完後
  確認終止事件真的送出去了，沒有就補上。同樣地，請求大到上游一定會拒收時，
  在送出前就擋下來並講明原因——否則客戶端只會收到閘道那句通用的錯誤，然後不停重試，
  每次都把整份歷史再上傳一遍。
