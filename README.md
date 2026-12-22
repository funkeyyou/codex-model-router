# codex-model-router — 模型路由器（Codex / Claude Desktop）

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md)

**让 Codex Desktop 和 Claude Desktop 都能用上 Claude 与第三方 API 模型。** 在 Codex 的模型菜单里加入自定义模型，官方 GPT 照常使用；也能一键把第三方 Claude API 接入 Claude Desktop。两者择一安装即可，支持 macOS 与 Windows。

首次安装默认使用标准版（Standard）。重新运行安装命令或更新时，会保留已安装的版本类型和设置。

**交给 AI 安装**：把下面这段话复制给 Codex 或 Claude（Claude Code），它会替你下载并运行安装器。

```text
请帮我安装 codex-model-router（https://github.com/funkeyyou/codex-model-router）。
先判断我的系统，再运行对应的命令：
- macOS：curl -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
- Windows（PowerShell）：curl.exe -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
如果下载失败，去掉网址开头的 https://gh-proxy.com/ 改用 GitHub 直连再试一次。
如果提示缺少 Node.js 22.15 以上，先帮我安装 Node.js LTS 再重试。
安装器会在浏览器打开管理页，供应商和 API Key 由我自己在页面里填写，不要向我索取 API Key。
完成后告诉我管理页是否已经打开。
```

这是一个运行在本机的小型路由器（本机 LLM proxy），附带网页管理页。在 Codex 选官方模型时，请求照常发往 OpenAI；选自定义模型时，才发往你设置的 API。Codex 的登录、已有对话和官方模型不受影响。

- **支持的 API**：OpenAI Responses API、Anthropic Claude Messages API，以及只提供 Chat Completions 的兼容端点（DeepSeek、Qwen、GLM、Kimi、Gemini、Ollama、vLLM 等，添加时会实测能力）。
- **多家供应商**：可同时接入多家，API Key 各自加密保存（macOS 钥匙串／Windows DPAPI）。在供应商页点「修改」可直接改名称、前缀、Base URL 或更换 API Key（改 Base URL 会先验证再重启，其余不重启），也支持添加备用 Key 自动切换。
- **网页管理页与使用记录**：在浏览器里增删和排序模型、按供应商筛选或搜索、查看近 24 小时统计，也能一键更新。在「修改模型」分别选择 Tab 预测与后续建议的模型。默认跟随 Codex，Gemini 的 Tab 预测暂时使用官方 GPT-6-Luna。预测会将对话历史发送给所选模型。标题、分支描述、独立的官方后台任务与记忆整理在「后台任务模型」设置。「使用记录」记下每次请求的 token、缓存命中、首次输出、总耗时与输出 TPS，只记数字，不记对话内容。
- **Codex 设置**：账号模式下可在「Codex设置 → 隐藏官方模型选项」整理菜单（API Key 模式下停用），也能调整全局上下文与单笔工具输出预算。
- **Antigravity CLI**：安装 `agy` 并登录后，在管理页「新增供应商」或「新增模型」添加。同模型的推理档位会自动合并并在 Codex 中切换；支持文字、图片、Codex 工具调用与缓存记录，闲置后再追问会接回原对话。
- **组合模型**：在「模型 → 新增组合模型」把两个已添加的模型组成大脑与双手（API、Claude 订阅、Antigravity CLI 均可），大脑规划、派工和验收，双手调用工具执行。默认用 Codex 的子 Agent 派工，可以同时派多个，进度直接显示在 Codex；关闭「委派方式」可切回路由器内置流程。支持一般／严格验收与「给大脑的指令」。
- **Claude Desktop 接入**：不必安装 Codex，在「Claude → Claude 客户端」一键配置或回退第三方 Claude API。原设置自动备份，聊天和偏好保留；暂不支持 GPT 或 CLI 订阅路由。[使用说明](docs/claude-desktop.md)
- **可选功能**：中转 API 生图、Claude Code 订阅路由。

## 安装

开始前请准备：

- 要使用的客户端：Claude Desktop 或 Codex Desktop（ChatGPT Desktop）；只安装管理页时两者都不是必需
- 连接 API 模型时准备供应商的 Base URL 和 API Key；只安装管理页可暂不添加
- macOS，或 Windows 10 1809 以上／Windows 11；需要 Node.js 22.15 以上，建议使用 [Node.js LTS](https://nodejs.org/)。已有 Codex 自带的兼容 Node.js 时也可直接使用

**macOS**：在「终端」中运行

```bash
curl -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
```

**Windows**：在 PowerShell 中运行

```powershell
curl.exe -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
```

推荐使用上方的加速指令；只有加速服务不可用时，才改用下方的 GitHub 直连指令，两者选一即可。

<details>
<summary>GitHub 直连（加速不可用时使用）</summary>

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
<summary>下载来源与校验说明</summary>

安装指令优先推荐第三方加速服务 `gh-proxy.com`，同时提供独立的 GitHub 直连指令。安装器的版本检查和管理页更新会优先使用代理，失败后自动直连 GitHub。仅代理本项目的公开文件，不转发模型请求或 API Key；更新仍检查 SHA-256、安装器格式与版本。代理提供的文件及校验清单经过同一服务，校验不代表独立的发布签名验证。

</details>

运行后会先安装网页管理页和快捷方式并在浏览器打开；检测到 Codex 时才建立 Codex 入口，不要求安装 Codex。在管理页点「连接供应商」，选择常用供应商或填写 Base URL 与 API Key，勾选模型即可完成。选中的模型会先发测试请求确认可用，可能产生少量费用。

只用 Claude Desktop 的话，添加 Claude API 模型后，到「Claude → Claude 客户端」一键接入即可。Codex 的全局上下文等功能需安装并连接 Codex，后续可在「Codex设置」手动连接。如果已经安装过，运行命令会直接打开管理页；习惯终端操作可在命令后加 `menu`（提示目前为繁体中文）。

想固定版本或先校验文件哈希，见[固定版本并验证下载](docs/guide.md#固定版本并验证下载可选)。

完成后重新打开 Codex，就能在模型菜单里选到新模型：

<img src="docs/images/codex-model-picker.png" alt="Codex Desktop 模型菜单：官方 GPT、ark 自定义 GPT 与两家供应商的 Claude 模型并列" width="420">

*实际模型菜单示例。前缀与模型可用性取决于你的供应商及账号；截图不是预装模型清单。*

## 使用

日常操作都在网页管理页完成，任选一种方式打开：

- Codex 里的「自定义模型管理」入口（名称跟随 Codex 界面语言；安装后需重启 Codex 一次才会出现）
- 「模型路由器」快捷方式（Windows 在开始菜单，macOS 在 `~/Applications`）
- 运行 `ui` 命令

<img src="docs/images/codex-manager-entry-zh-Hans.png" alt="Codex 侧边栏「更多」菜单中的自定义模型管理入口" width="300">

<img src="docs/images/manager-models-zh-Hans.png" alt="网页管理页的模型页：近 24 小时统计、后台任务模型，以及按供应商筛选的模型列表与组合模型">

<img src="docs/images/manager-providers-zh-Hans.png" alt="网页管理页的供应商页：API Key 供应商、备用 Key 与 Antigravity CLI">

*截图中的供应商名称与网址已替换或模糊处理。*

也可以直接用命令（在安装器所在的文件夹运行）：macOS 用 `bash codex-model-router.sh <命令>`，Windows 用 `powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 <命令>`。不带命令会打开网页管理页，`menu` 显示终端菜单。

| 命令 | 用途 |
| --- | --- |
| `ui` | 打开网页管理页 |
| `menu` | 终端菜单（网页管理页的备用方式） |
| `update` | 升级到新版，保留所有设置 |
| `add`、`remove` | 添加、删除自定义模型 |
| `providers` | 新增或移除供应商、更换 API Key |
| `imagegen` | 设置中转 API 生图 |
| `repair-models` | 模型菜单出现旧名称或已删除的模型时修复 |
| `status` | 查看安装与服务状态 |
| `diagnostics` | 导出诊断包到桌面（自动遮蔽 Key），反馈问题时附上 |
| `rollback` | 移除路由器 |

其他命令见[完整说明](docs/guide.md#其他指令)。

## 升级与移除

**升级**：在网页管理页左上角的版本菜单一键更新，或运行 `update` 命令。Base URL、API Key 和已添加的模型都会保留，更新失败会自动还原。

**移除**：运行 `rollback`。用过 Claude 模型的旧对话，移除后切回官方模型可能无法继续，请新开对话（[原因](docs/troubleshooting.md#回退之后用过-claude-模型的旧对话会坏掉)）。

## 注意事项

- 第三方 API 的费用由供应商计算；本工具不提供模型额度，也不解锁账号未开放的功能。
- Claude 与 Chat Completions 模型可以使用终端、文件编辑、MCP 等常规工具（Chat Completions 需上游支持工具调用），但不能使用 OpenAI 平台内置的联网搜索、内置生图等工具；生图可改用中转 API 生图。详见[工具兼容性](docs/guide.md#工具可用性与兼容范围)。
- 非官方社区项目，与 OpenAI、Anthropic 无隶属关系。

## 更多文档

- [完整说明](docs/guide.md)：网页管理页、升级细节、多家供应商、Chat Completions 模型、中转生图、兼容性与运行细节
- [疑难排解与健康检查](docs/troubleshooting.md)
- [Claude Code 订阅路由](docs/claude-cli.md)（繁体中文）
- [开发与发布](docs/development.md)
- [版本更新内容](https://github.com/funkeyyou/codex-model-router/releases)

反馈问题请到 [Issues](https://github.com/funkeyyou/codex-model-router/issues)，附上操作系统、桌面版版本、路由器版本和错误信息；请勿贴出 API Key 或登录令牌。

## 授权

MIT
