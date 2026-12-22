# More details

[简体中文](guide.md) · [繁體中文](guide.zh-TW.md) · [English](guide.en.md) · [Back to README](../README.en.md)

Quick install and everyday commands are in the [README](../README.en.md). The complete reference, including troubleshooting and health-check fields, is in Chinese: [简体中文](guide.md) · [繁體中文](guide.zh-TW.md).

**Contents**

- [What it does](#what-it-does)
- [Requirements and limits](#requirements-and-limits)
- [Web manager](#web-manager)
- [Manage models and providers](#manage-models-and-providers)
- [Update and rollback](#update-and-rollback)
- [Claude Code subscription routing](#claude-code-subscription-routing)
- [Model picker shows stale or removed models](#model-picker-shows-stale-or-removed-models)
- [Development and help](#development-and-help)

**Standalone installation**: Since v1.40.0, Codex is optional. For Claude Desktop alone, install Node.js 22.15+, install the manager, add Claude API models, and connect under **Claude → Claude Desktop**. The Codex-specific settings below apply only when Codex is installed and connected.

## What it does

A local model router for macOS and Windows. Add your own API providers to the Codex model picker, keep their API keys separate, and switch models without repeatedly changing the global provider configuration.

- Keeps official ChatGPT model requests going to OpenAI; selected custom models use your configured API endpoint.
- Supports OpenAI Responses API endpoints, translates Claude Messages, and probes Chat Completions as a fallback for compatible models.
- Manages multiple providers, API keys, model discovery, model removal, and provider-scoped routing IDs.
- Answers the warm-up request Codex sends when you open or create a chat locally for custom models, so it no longer becomes an extra paid generation (since v1.28.0). Chats still set to a deleted model stay quiet until you send a message, then name the model to replace.
- Provides interactive macOS and Windows installers, backups during updates, and rollback.
- Includes a local [web manager](#web-manager) for models, providers, the Claude subscription, image generation, settings, and one-click updates.
- Optionally installs a separate relay image-generation skill using your provider's supported image models.

When adding API key models, choose **Auto**, **Responses** or **Chat Completions** for the batch. Change individual routes in **Edit model**. Auto keeps the existing detection and fallback rules. Selecting Responses converts Codex namespaces and freeform tools into standard functions, restores calls on return and uses `/responses` for summaries too. An error is reported if the upstream rejects the request. Selecting Chat pins `/chat/completions`. Both support client-side tool search. Anthropic Messages and local CLI routes keep their existing interfaces.

Chat Completions support can be useful for compatible DeepSeek, Qwen, GLM, Kimi, Gemini, Ollama, or vLLM endpoints. Availability and tool support depend on the endpoint and the model; installation probes capabilities rather than assuming support.

## Requirements and limits

The manager and router require Node.js 22.15 or newer (LTS recommended) on macOS or Windows 10 1809+ / Windows 11. Codex is optional: Claude Desktop can use Claude API models independently. A compatible runtime bundled with Codex also works. Prepare a provider's Base URL and API key when adding API models.

Provider API usage is billed by the provider. This tool does not supply credits, a Claude subscription, or access to account-restricted native tools. It is an unofficial community project, not affiliated with OpenAI or Anthropic.

Tool and attachment support varies. Claude and Chat Completions translation cannot execute OpenAI-hosted tools such as native web search or native image generation. The optional relay image skill is a separate capability. See the [full compatibility reference in Chinese](guide.md#工具可用性与兼容范围).

## Web manager

Since v1.31.0, running the installer without a command installs only the web manager (shortcut and Codex entry, no model settings changed) and opens it. The router is installed when you connect an API provider in the manager; until then you can still adjust the global context under Settings. With only the manager installed, `rollback` removes just the manager, its shortcut and the Codex entry. Use `menu` for the terminal menu.

Since v1.27.0, menu item 2 or the `ui` command opens a local management page in your browser:

```bash
bash codex-model-router.sh ui
```

After installing or updating, the installer keeps a copy of itself in the router directory and creates a "模型路由器" shortcut (`~/Applications` on macOS, the Start menu on Windows), so you can reopen the page without finding the downloaded installer.

Since v1.27.5, installation and updates add "Custom Model Manager" as a global Codex entry. Since v1.30.1 its name follows the Codex display language (Traditional Chinese, Simplified Chinese, otherwise English) and updates after Codex restarts. Restart Codex once to load it, then click the entry to open the local manager in your browser. No repository checkout or project Actions setup is required. It uses the officially supported [MCP Apps global extensions](https://developers.openai.com/plugins/build/extensions#sidebar-apps) and requires a desktop version that supports MCP Apps; placement in the header or sidebar depends on the client version. Opening it makes no model inference request and uses no provider quota. Run `ui-setup` to repair the entry without restarting the router.

This local MCP exposes only an "open manager" tool, with no configuration writes or API-key access. Management stays in the existing local web page. The installer manages only its own `mcp_servers.model_router_manager` entry; conflicting user configurations are preserved with a warning, and other MCP servers remain unchanged. Rollback removes the entry only while it is still managed by the router.

Git projects may also use the optional [Actions configuration](../.codex/environments/environment.toml). Its visibility depends on Codex's project environment support; it is not the general entry point.

- **Overview**: router status, request counts, recent errors with diagnostic IDs, and the runtime environment.
- **Models**: drag to reorder; edit display names, context and output limits; remove models. When adding models you can pick an API provider or the Claude subscription. New models default to a 1,000,000-token context and 128,000-token output, capped by any smaller limit the upstream reports.
  - **Combo models**: pair two added models; the planner plans, delegates and reviews, and the executor calls tools and does the work. Since v1.48.0 combos delegate through Codex sub-agents by default: the planner handles the chat itself and spawns executor sub-agents for hands-on work (several can run in parallel). Sub-agents follow the reasoning level chosen in the picker, while the planner always uses the level set in the combo. Sub-agents don't see the main conversation, so the planner writes the needed context into each task. With the **Delegation** switch off, or when Codex doesn't offer sub-agent tools, the router's built-in flow is used: the planner writes a plan (shown in the thinking area), then the executor carries it out and can ask the planner when stuck. Review settings and instructions for the planner apply in both modes.
- **Providers**: add an API key provider (a relay, OpenAI-compatible service, or the official Anthropic API) or a Claude subscription (Claude CLI), and remove providers. The Claude subscription path checks the CLI installation, version, and subscription sign-in in order, and lets you fix each step in place. Since v1.28.0 you can edit a provider's display name and model prefix: the name is display-only, so the internal ID, existing chats, and API key stay the same; the prefix sets "prefix/model" in the picker, replaces an upstream prefix such as `ark/`, changes only auto-generated names (manual renames are kept), and also applies to models added later. Changes are previewed first and don't restart the router. For the Claude subscription, only the prefix can be changed for now. Since v1.48.0 **Edit** can also change the Base URL and replace the API key in the same dialog (leave the key empty to keep the current one). A new Base URL is checked first: the router confirms the API root and verifies the key, leaves everything unchanged if that fails, and restarts once the change is saved. Changing only the name, prefix, or key doesn't restart the router.
  - **Common providers**: when adding an API key provider you can pick presets such as DeepSeek, Kimi, Qwen, Zhipu GLM / Z.ai, MiniMax, OpenRouter, and xAI (international and mainland China endpoints). The Base URL is filled in and a link to the provider's API key page is shown; `providers add` in the terminal accepts a number too. Endpoints come from [CC Switch](https://github.com/farion1231/cc-switch)'s public presets; the models you can use depend on what your key returns.
  - Each provider supports up to five **backup keys**, which you can enter all at once during provider setup, on the Providers page, or with `providers backup`. The provider card shows each key's last four characters and status. Adding or removing backup keys takes effect immediately.
  - The Add models dialog combines each key's model list and marks models listed only by a backup key. If a key fails the model test, the router tries the next key for that provider. A backup key that passes the test is preferred for that model's future requests.
  - During inference, the router puts the current key on cooldown and retries with the next eligible key after 401/403 (rejected), 402 (quota exhausted), or 429 (rate limited). The 429 cooldown follows the upstream `Retry-After` when available. An explicit `model_not_found` error with HTTP 404 can also retry with the next key for that request.
- **Image generation**: detect, enable, or disable relay image generation. Since v1.31.0 this includes Google's Nano Banana models (`gemini-nano-banana-2.1`, `gemini-3-pro-image` / Pro, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, `gemini-2.5-flash-image`; `-preview` names are recognized). Each one is tested through Chat Completions, the native Gemini `generateContent` API, and the standard Images API in turn, and keeps the first interface that works. Size and quality stay `auto`; the output format is chosen upstream. Google AI Studio's free tier has no image quota.
- **Settings**: set or remove the global context window, force-show official models hidden by Codex's bundled catalog, and download or copy a diagnostics bundle to attach to bug reports (see [troubleshooting](troubleshooting.md)).
- **Version**: shows the current version, lists changes when a new release exists, and updates in one click.

It uses the same backup-and-restore flows as the menu. Probes that cost money or subscription quota are listed and confirmed first. Reordering, renaming, and context changes only rewrite the model catalog; output changes and adding or removing models restart the router. Output limits apply only to Claude models (Claude's `max_tokens`, or `CLAUDE_CODE_MAX_OUTPUT_TOKENS` for Claude CLI); GPT and Chat Completions routes leave output length to the upstream.

The page listens only on `127.0.0.1`. Its URL carries this session's access token (do not share it), and it checks Host and Origin, accepts only JSON requests, and sets a strict CSP. API keys go only to the macOS Keychain or Windows DPAPI and are never sent back to the page. Since v1.27.5, it runs in the background and the launch command exits once it is ready; Windows Codex entries and Start menu shortcuts leave no CMD or PowerShell window. Repeated launches reuse the same manager. Use "Quit manager" to close it, or let it exit after 20 idle minutes; `ui --foreground` retains terminal diagnostics. The background router serves no web pages. First-time installation and rollback still run in the terminal.

Since v1.28.0 the page is available in English, Simplified Chinese, and Traditional Chinese. It follows your browser language (English when none of them matches) and can be switched at the bottom left; the choice is remembered. Common errors are translated in English, while operation logs from the installer stay in Chinese (they're converted automatically in the Simplified Chinese interface).

## Manage models and providers

Under **Models → Edit model**, choose separate reasoning efforts for **Ultra** (automatic delegation) and **Persistent** (long-running work). Ultra prefers `xhigh` and uses `max` for Claude when available. Persistent usually prefers `high`. Both menus use the model’s enabled efforts. Regular chats keep the effort selected in Codex. Fixed-effort models, models with no enabled efforts, and combo models keep their existing behavior.

New GPT-6.3 Astra Responses routes from any provider default to **Native first**. If the provider explicitly rejects `reasoning.effort=disabled`, the router retries once at the highest enabled effort. After a successful retry, Persistent requests for the same provider, endpoint, upstream model and API key go straight to the highest currently enabled effort for 24 hours. The cache survives restarts. After expiry, the router tries native again on the next real request without a separate probe. Rate limits, timeouts and tool errors do not trigger caching. Chat Completions-only Astra routes use their highest enabled effort directly. Updates keep saved fixed efforts. You can switch to **Native first** in the editor.

Saving these settings restarts the router. Restart the desktop app after upgrading or changing Ultra to refresh the picker. If a mode is missing, check **Settings → General** in the desktop app. Delegation and resuming long tasks depend on the model’s tool support.

Run these commands from the directory containing the downloaded installer:

```bash
bash codex-model-router.sh ui                 # Open the web manager
bash codex-model-router.sh add                # Add custom models
bash codex-model-router.sh remove             # Remove custom models
bash codex-model-router.sh providers add      # Add an API provider
bash codex-model-router.sh providers key      # Change a provider's API key
bash codex-model-router.sh providers remove   # Remove a provider and its models
bash codex-model-router.sh imagegen           # Configure relay image generation
bash codex-model-router.sh status             # Check installation and service status
bash codex-model-router.sh diagnostics        # Export a diagnostics bundle to the desktop
```

On Windows, replace `bash codex-model-router.sh` with `powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1`.

Models that already have a prefix, such as `ark/model-name`, keep that name when newly added. Provider-specific internal IDs keep different providers' credentials separate even if their model display names match.

Since v1.29.4, you can add Claude models with the official `https://api.anthropic.com` Base URL: requests to it authenticate with `x-api-key` and `anthropic-version` and never send the key as Bearer. Relays keep Bearer authentication, and native Claude `/messages` requests always include `anthropic-version`.

## Update and rollback

Use the version menu in the web manager, or download the latest installer with the [install command](../README.en.md#install) and run:

```bash
bash codex-model-router.sh update
```

Updates preserve configured providers and models and back up managed files. A failed update attempts to restore the prior installation and restart the service.

Since v1.27.0 you can also update from the version menu in the web manager. It downloads the new installer from GitHub Releases, verifies it against `SHA256SUMS`, and runs the same `update`; on macOS it can restart ChatGPT afterwards.

Since v1.27.3, updates hand off to the new manager automatically, keeping the URL and operation log even if the browser stops polling. An independent process restarts the desktop app and checks that it is running afterwards. See `manager-worker.log` in the router directory for handoff or restart errors. When upgrading from v1.27.0–1.27.2, run the new installer's `update` and `ui` commands to reopen the manager; the old page cannot apply this fix to itself.

To remove the router configuration:

```bash
bash codex-model-router.sh rollback
```

**Before rollback:** conversations containing translated Claude history may no longer work with the official backend once the router is removed. Start a new conversation after rollback, or keep the router for those existing conversations. Read the [rollback details](troubleshooting.zh-TW.md#回退之後用過-claude-模型的舊對話會壞掉) first.

## Claude Code subscription routing

[Claude CLI subscription routing](claude-cli.md) is available through menu item 7 or the `claude-cli` command, and since v1.27.0 also from Add provider or Add model in the [web manager](#web-manager). It asks before installing or updating Claude Code and guides subscription sign-in when needed.

Since v1.26.1, the installer reads the CLI's current model list first and shows numbered entries with full model IDs. Enter `1`, `1,3`, `1-3`, or `all`; you can also enter an explicit model ID or `cancel`. Numbers follow the current list order. Aliases resolving to the same version are deduplicated, and previously configured models remain listed.

Listing models sends no inference request. Only selected models are tested, using subscription quota. If discovery fails, the installer clearly labels its built-in fallback candidates. The CLI list may differ from Claude Desktop and does not guarantee available quota for every model; unlisted versions can still be tested by explicit ID.

Short text and tool roundtrips passed with a live subscription on macOS; Chrome, image generation, long conversations and Windows subscription execution still need validation. Context limits are manual settings, not verified capacities: a 1M setting with the retained 95% usable ratio appears as about 950K in Codex.

Since v1.26.5, the replayed history ends with a one-hour prompt-cache breakpoint and the CLI's own cache TTL is pinned to one hour, so each turn can read the previous turn's history from cache. In a local fake-API simulation of 4 turns and 10 requests, the cache hit rate rose from about 37% to about 85%; real usage still depends on the conversation and Anthropic's accounting. Codex tool descriptions are now sent in full instead of being truncated by the CLI at 2,048 characters. Developer messages that Codex adds mid-conversation stay in place, marked with `<system-reminder>`, instead of rewriting the system prompt.

Since v1.26.6, Claude routes add a fixed note at the end of the system prompt that maps Codex's GPT-specific `commentary` and `final` channels to Claude's text output and asks for Claude Code-style progress updates, so Claude no longer runs through tool calls in silence. The CLI route requests summarized thinking (`--thinking-display summarized`; billing is unchanged), and translated routes label the last text of a turn without tool calls as `final_answer` instead of `commentary`.

Since v1.29.0, Claude subscription Opus models offer a Fast toggle in the Codex picker, mapped to Claude Code fast mode: faster output, billed to your Claude usage credits instead of the subscription allowance. If credits are off or the plan or model is ineligible, the CLI falls back to standard speed; check `claudeCliFastRequests`, `lastClaudeCliFastState` (`on` means it took effect) and `lastClaudeCliFastDisabledReason` in `/healthz`. Sonnet, Haiku and other custom models do not show Fast; switching mid-task may rebuild the prompt cache once.

## Model picker shows stale or removed models

If the picker shows stale names or removed models, v1.27.8 adds **Sync and repair model list** in the web manager overview (`同步與修復模型清單`), or run `bash codex-model-router.sh repair-models` (Windows: `powershell -ExecutionPolicy Bypass -File .\codex-model-router.ps1 repair-models`). It backs up and invalidates the rebuildable model cache, checks names and visibility, and repairs invalid custom defaults without inference requests. Migration requires an unambiguous old route with the same provider and upstream model; otherwise the invalid default is cleared. Reopen the picker afterward. If the UI remains stale, fully quit and reopen Desktop (⌘Q on macOS). Existing tasks may still need their saved model selection changed manually.

## Development and help

**Slow first output.** If an official upstream WebSocket fails, that client connection uses HTTP for 60 seconds by default (`upstreamWebSocketRetryMs`). The next eligible official turn tries WebSocket again unless the global cooldown is still active. The first turn on a fresh upstream socket may need the full history; later turns can send just the new items. An in-flight response with forwarded output is never replayed by this retry.

On 2026-11-27 the **Codex backend** (not the public Responses API) rejected HTTP POSTs with `previous_response_id` as an unsupported parameter (400, `store: false`), both after closing a WebSocket and after a successful HTTP parent. Both full-history controls returned 200 and recalled a random marker. To repeat this small, billable live test explicitly, run `node tools/probe-official-http-continuation.mjs --live`.

HTTP fallback and ordinary relay requests send full history, even if the provider reports a token cache hit. In the manager's usage log, select a recent request's **First output** time for its HTTP stages: before dispatch, earlier attempts, connection/upload, wait for headers, and headers to first output. Upload completion is measured locally, not at the provider. Older records and non-HTTP upstreams don't have a breakdown.

Source files live in `src/`; the single-file installers are generated with `node tools/build.mjs`. Run `npm ci` and `npm run check` for build consistency, lint, and tests.

For troubleshooting, advanced settings, and architecture, see the Chinese [guide](guide.md) and [troubleshooting](troubleshooting.md) pages. When [reporting an issue](https://github.com/funkeyyou/codex-model-router/issues), include your OS, desktop/CLI version, router version, and redacted error output. Do not include API keys or login tokens.
