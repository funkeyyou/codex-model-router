# codex-model-router — Model router for Codex and Claude Desktop

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md)

**Use Claude and third-party API models in Codex Desktop and Claude Desktop.** Add custom models to the Codex model picker alongside the official GPT models, or connect third-party Claude APIs to Claude Desktop in one click. Either app is enough; works on macOS and Windows.

New installations use Standard by default. Running the installer again or updating preserves your current edition and settings.

**Install with an AI agent**: copy the prompt below into Codex or Claude (Claude Code) and it will download and run the installer for you.

```text
Please install codex-model-router (https://github.com/funkeyyou/codex-model-router).
Check my operating system first, then run the matching command:
- macOS: curl -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
- Windows (PowerShell): curl.exe -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
If the download fails, remove the https://gh-proxy.com/ prefix from the URL and retry with a direct GitHub download.
If it reports that Node.js 22.15 or later is missing, install Node.js LTS for me and retry.
The installer opens a web manager in my browser. I will enter providers and API keys there myself, so do not ask me for an API key.
When finished, tell me whether the web manager opened.
```

This is a small local router (LLM proxy) with a web manager. In Codex, official models still go straight to OpenAI; only the custom models you add go to your configured API. Your Codex sign-in, existing chats, and official models are unaffected.

- **Supported APIs**: OpenAI Responses API, Anthropic Claude Messages API, and Chat Completions-only endpoints (DeepSeek, Qwen, GLM, Kimi, Gemini, Ollama, vLLM, and more; capabilities are probed when adding models).
- **Multiple providers**: connect several at once; each API key is stored encrypted (macOS Keychain / Windows DPAPI). Use **Edit** on a provider to update its name, prefix, Base URL, or API key (changing Base URL verifies and restarts the router; other edits don't), and add backup keys for automatic failover.
- **Web manager and Usage**: add, remove, reorder, filter, and search models, view 24-hour stats, and update in one click from your browser. Use **Edit model** to choose separate models for Tab predictions and follow-up suggestions. Both follow Codex by default, except Gemini Tab predictions temporarily use official GPT-6-Luna. Predictions send chat history to the selected model. **Background task model** controls titles, fork descriptions, standalone official tasks and memory consolidation. **Usage** records tokens, cache hits, time to first output, total duration, and output TPS for each request (numbers only, never conversation content).
- **Codex settings**: hide or restore official models under **Codex settings → Hide official models in the picker** (disabled in API key mode), and set the global context or the per-tool output budget.
- **Antigravity CLI**: install `agy` and sign in, then add it under **Add provider** or **Add models**. Reasoning levels for the same model are grouped and selectable in Codex. It handles text, images, and Codex tool calls, records cache usage, and picks up the same conversation after an idle pause.
- **Combo models**: under **Models → Add combo model**, pair two added models (API, Claude subscription, or Antigravity CLI) as planner and executor. The planner plans, delegates, and reviews; the executor calls tools. By default the planner hands work to executor sub-agents through Codex, several at a time if needed, with progress shown in Codex. Turn **Delegation** off to use the router's built-in flow. Supports standard/strict review and **Instructions for the planner**.
- **Claude Desktop integration**: works without Codex. Connect or revert third-party Claude APIs in one click under **Claude → Claude Desktop**; existing settings are backed up, and chats and preferences are preserved. GPT and CLI subscription routes are not supported in Claude Desktop yet. [Setup and limitations](docs/claude-desktop.md)
- **Optional**: relay image generation and Claude Code subscription routing.

## Install

Before you start, you need:

- The client you want to use: Claude Desktop or Codex Desktop (ChatGPT Desktop). Neither is required to install just the manager
- Your provider's Base URL and API key when connecting API models; these are optional for manager-only installation
- macOS, or Windows 10 1809+ / Windows 11, and Node.js 22.15+. [Node.js LTS](https://nodejs.org/) is recommended; a compatible runtime bundled with Codex can also be used

**macOS**: run in Terminal

```bash
curl -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
```

**Windows**: run in PowerShell

```powershell
curl.exe -fsSL --connect-timeout 10 --max-time 120 https://gh-proxy.com/https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
```

Use the accelerated commands above first. If the proxy is unavailable, use the direct GitHub commands below instead. Choose one method; do not run both.

<details>
<summary>Direct GitHub download (if the proxy is unavailable)</summary>

macOS:

```bash
curl -fsSL --connect-timeout 10 --max-time 120 https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.sh -o codex-model-router.sh && bash codex-model-router.sh
```

Windows (PowerShell):

```powershell
curl.exe -fsSL --connect-timeout 10 --max-time 120 https://github.com/funkeyyou/codex-model-router/raw/refs/heads/main/codex-model-router.ps1 -o codex-model-router.ps1; if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 }
```

</details>

<details>
<summary>Download sources and verification</summary>

The recommended installation commands use the third-party service `gh-proxy.com`; separate direct GitHub commands are also available. Installer version checks and web manager updates try the proxy first, then automatically fall back to GitHub on failure. Only public files from this project use the proxy; model requests and API keys do not. Updates retain SHA-256, installer format and version checks. Files and checksums pass through the same proxy, so these checks are not independent release signature verification.

</details>

It first installs the web manager and a shortcut, then opens your browser. A Codex entry is added only if Codex is detected; installing Codex is optional. Click **Connect a provider**, pick a common provider or enter a Base URL and API key, and choose models to finish setup. Selected models are tested with real API requests, which may incur small charges.

For Claude Desktop only, add your Claude API models and connect under **Claude → Claude Desktop**. Global context and other Codex settings require Codex; if you install Codex later, connect it under **Codex settings**. If already installed, running the command opens the manager directly. To use the terminal menu instead, append `menu` (terminal prompts are currently in Traditional Chinese).

For a pinned version, download the installers and `SHA256SUMS` from [Releases](https://github.com/funkeyyou/codex-model-router/releases).

Restart Codex afterwards and the new models appear in the model picker:

<img src="docs/images/codex-model-picker.png" alt="Codex Desktop model picker showing official GPT models alongside custom GPT and Claude models from multiple providers" width="420">

*An actual model picker example. Prefixes and available models depend on your providers and account; these models are not bundled with the installer.*

## Usage

Day-to-day tasks live in the web manager. Open it from any of:

- the "Custom Model Manager" entry in Codex (named in the Codex display language), which appears after restarting Codex once
- the "模型路由器" shortcut (Start menu on Windows, `~/Applications` on macOS)
- the `ui` command

<img src="docs/images/codex-manager-entry-en.png" alt="The Custom Model Manager entry in the Codex sidebar More menu" width="300">

<img src="docs/images/manager-models-en.png" alt="Web manager models page: 24-hour stats, background task model, and the model list filtered by provider, including a combo model">

<img src="docs/images/manager-providers-en.png" alt="Web manager providers page: API key providers, backup keys, and Antigravity CLI">

*Provider names and URLs in the screenshots are replaced or blurred.*

You can also run commands from the folder containing the installer: `bash codex-model-router.sh <command>` on macOS, or `powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 <command>` on Windows. Without a command it opens the web manager; `menu` shows the terminal menu.

| Command | What it does |
| --- | --- |
| `ui` | Open the web manager |
| `menu` | Terminal menu (fallback for the web manager) |
| `update` | Upgrade, keeping all settings |
| `add`, `remove` | Add or remove custom models |
| `providers` | Add or remove providers, change API keys |
| `imagegen` | Configure relay image generation |
| `repair-models` | Fix stale or removed models in the picker |
| `status` | Check installation and service status |
| `diagnostics` | Export a diagnostics bundle to the desktop (keys masked) to attach to bug reports |
| `rollback` | Remove the router |

## Update and uninstall

**Update**: use the version menu at the top left of the web manager, or run `update`. Your Base URL, API keys, and models are kept; a failed update rolls back automatically.

**Uninstall**: run `rollback`. Chats that used Claude models may stop working with official models afterwards, so start a new chat for them ([details in Chinese](docs/troubleshooting.zh-TW.md#回退之後用過-claude-模型的舊對話會壞掉)).

## Limits

- Provider API usage is billed by your provider. This tool doesn't supply credits or unlock features your account lacks.
- Claude and Chat Completions models can use terminal, file editing, MCP, and other function tools (Chat Completions needs upstream tool-call support), but not OpenAI-hosted tools such as native web search or image generation. Use the relay image skill for images.
- Unofficial community project, not affiliated with OpenAI or Anthropic.

## More docs

- [More details in English](docs/guide.en.md): web manager, providers, updates, Claude subscription routing
- Complete reference in Chinese: [简体中文](docs/guide.md) · [繁體中文](docs/guide.zh-TW.md)
- Troubleshooting and health checks in Chinese: [简体中文](docs/troubleshooting.md) · [繁體中文](docs/troubleshooting.zh-TW.md)
- [Releases and changelogs](https://github.com/funkeyyou/codex-model-router/releases)

When [reporting an issue](https://github.com/funkeyyou/codex-model-router/issues), include your OS, desktop/CLI version, router version, and redacted error output. Do not include API keys or login tokens.

## License

MIT
