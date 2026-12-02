# dsh-bridge — DeepSeek Harness for Antigravity

English | [简体中文](README_zh.md)

A cross-platform (**macOS / Windows / Linux**) plugin for **Google Antigravity** that bridges your local [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) coding agent into Antigravity via a **native Sidecar live panel**, **built-in visual Settings menu**, **background CLI runner**, and **MCP server**.

```text
Antigravity ── node dsh-run.mjs (recommended) / dsh_dispatch ──▶ dsh-runtime ──stdio JSON-RPC──▶ dsh --profile sdk
                                                                     │
                                                                     └──▶ ~/.dsh-bridge/runs/*.json ──▶ Sidecar Panel (Tasks | ⚙ Settings)
```

---

## Features

- **Native Antigravity Sidecar Panel**
  - Live step & tool-call timeline with on-demand argument/result inspection and collapsible reasoning blocks.
  - Multi-run switcher scoped to the current conversation (with automatic follow for newly started runs).
  - Sticky interactive form for `user-question/ask` prompts from DSH, plus desktop notifications when the panel is closed.
  - Zero-polling sleep when the panel is hidden + `etag` short-circuiting when idle.
- **Built-in `⚙ Settings` UI (100% Dynamic — Zero Hardcoded Enums)**
  - **Providers & Models**: Dynamically reads providers and models from `~/.dsh/profiles/sdk/cordis.patch.yml` and built-in `@deepseek-ai/dsh-llm-deepseek`, with **one-click sync** for providers configured in DSH Desktop.
  - **Reasoning Effort (`reasoningEffort`)**: Populated strictly from the selected model's declared `reasoningEfforts` and validated on save against an allowlist.
  - **Execution Mode (Agent Presets)**: Dynamically discovers DSH's built-in presets (`standard`, `ptc`, `minimal`, `cordis`, etc.) as well as custom `@deepseek-ai/dsh-agent-preset` definitions in DSH Desktop or plugins, flattening them cleanly into `sdk/cordis.patch.yml` while always preserving `subagent.maxDepth: 0` and isolated `bridge-sessions` storage.
  - **Permission Mode**: Dynamically layers `permission.config.presets` from `dsh-base`, `desktop`, and `sdk`, showing each preset's `{ sandbox, approval }` policy and warning when `approval !== 'never'` in headless mode.
  - **SDK Plugin Manager**: Inspect, toggle, or remove SDK plugins; one-click import headless-compatible plugins from DSH Desktop (automatically filtering out desktop UI-only bundles); or install new plugins via npm package name or local directory path.
  - **Write-Only Credential Health Check**: Reports `Configured / Missing` status and source (`~/.dsh/.credentials.yaml`, `process.env`, or `~/.dsh/.env`) and allows writing keys into `~/.dsh/.env` — **never returning or logging plaintext secrets**.
- **True Cross-Platform Support**
  - Automatic `dsh` binary and resources discovery across macOS, Windows (`dsh.cmd` / `dsh.exe`), and Linux.
  - Graceful cancel handling across POSIX and Windows, plus zero-dependency Node installer (`install-plugin.mjs`).
- **Native Background Execution + MCP Compatibility**
  - Background CLI (`dsh-run.mjs`) outputs a structured report on completion so Antigravity automatically wakes up and delivers results even if the Sidecar pane was closed.
  - MCP tools (`dsh_dispatch`, `dsh_status`, `dsh_cancel`) share the exact same disk state store and Sidecar panel.

---

## Prerequisites

- **Node.js** `>= 20`
- **DeepSeek Harness (DSH)** installed locally (Desktop app or CLI)
- **Antigravity** IDE

---

## Quick Start (macOS / Windows / Linux)

```bash
git clone https://github.com/MoYuSOwO/dsh-bridge.git
cd dsh-bridge
npm install
npm run build
npm run install-plugin -- --dry-run   # preview files to be synced
npm run install-plugin                # install to ~/.gemini/config/plugins/dsh-bridge
```

Restart Antigravity and confirm **DeepSeek Harness** appears under **Customizations → Installed**.

Open the live Sidecar panel in Antigravity:

```markdown
[DeepSeek Harness](sidecar://dsh-bridge/dsh_panel/)
```

On first launch, click the **`⚙ 设置` (Settings)** tab in the top bar to:
1. Verify your auto-detected `dsh` binary path.
2. Pick your **Provider**, **Model**, **Reasoning Effort**, **Execution Mode**, and **Permission Mode** (or one-click sync providers/plugins from DSH Desktop).
3. Verify required API keys show **Configured** (or write missing keys directly into `~/.dsh/.env`).

---

## Two Ways to Run Tasks

1. **Native Background CLI (`dsh-run.mjs`, recommended via `skills/dispatch-to-dsh`)**
   - Antigravity runs `dsh-run.mjs` in the background (`--cwd`, `--task-file` / `--task`, optional `--session-id`) and surfaces the Sidecar panel link immediately.
   - When DSH finishes, Antigravity wakes up automatically with the structured report—no polling required.
2. **MCP Tools (`server.mjs`)**
   - `dsh_dispatch`: Start or resume a task asynchronously and return the Sidecar panel link.
   - `dsh_status`: Read the latest run snapshot from the shared state store.
   - `dsh_cancel`: Gracefully stop an active task (whether launched via MCP or `dsh-run.mjs`).

---

## Project Layout

```text
dsh-bridge/
├── plugin.json              # Antigravity plugin manifest
├── mcp_config.json          # MCP server entry: node ${PLUGIN_ROOT}/server.mjs
├── dsh-config.mjs           # Cross-platform DSH discovery, dynamic config & allowlist validation
├── dsh-runtime.mjs          # DSH SDK process lifecycle, JSON-RPC & RunModel event reducer
├── dsh-run.mjs              # Native background CLI runner
├── state-store.mjs          # Shared disk state store (~/.dsh-bridge/{runs,answers,cancels})
├── server.mjs               # MCP server (dsh_dispatch / dsh_status / dsh_cancel)
├── sidecars/dsh_panel/      # Antigravity native Sidecar server & built UI assets
├── skills/dispatch-to-dsh/  # Delegation skill & prompt guidelines for Antigravity
├── app/                     # Sidecar frontend TypeScript/CSS sources & esbuild script
├── install-plugin.mjs       # Cross-platform zero-dependency plugin installer
├── verify-config.mjs        # Unit tests: discovery, allowlists, !!js preservation & zero-leak
└── verify-sidecar.mjs       # Integration tests: Sidecar HTTP API, CLI runner & MCP stdio
```

---

## Environment Variables (Optional Overrides)

Most users can manage everything from the Sidecar **Settings** tab (persisted to `~/.dsh-bridge/config.json` and `~/.dsh/profiles/sdk/cordis.patch.yml`). Environment variables remain available as runtime overrides:

| Variable | Description |
| --- | --- |
| `DSH_BIN` | Override auto-detected `dsh` executable path |
| `DSH_BRIDGE_PROVIDER` | Override active LLM provider ID |
| `DSH_BRIDGE_MODEL` | Override active model ID |
| `DSH_BRIDGE_REASONING_EFFORT` | Override reasoning effort (must be supported by the selected model) |
| `DSH_BRIDGE_PERMISSION_MODE` | Override permission preset (e.g. `danger-full-access`, `workspace-write`) |
| `DSH_BRIDGE_STATE_DIR` | Custom state & log directory (default: `~/.dsh-bridge`) |
| `DSH_BRIDGE_SESSION_ROOT` | Custom isolated DSH session directory (default: `~/.dsh/bridge-sessions`) |

---

## Development & Testing

```bash
npm run build        # Bundle sidecars/dsh_panel/{app.js,styles.css} & app/preview.html
npm run test:config  # Run unit tests for cross-platform discovery, validation & secret safety
npm test             # Run config unit tests + full Sidecar & MCP integration verification
```

## Troubleshooting

- **Bridge logs**: `~/.dsh-bridge/bridge.log`
- **Bridge config**: `~/.dsh-bridge/config.json`
- **DSH SDK patch**: `~/.dsh/profiles/sdk/cordis.patch.yml` (a `.bak` backup is created automatically before every edit)
- **Installed plugin**: `~/.gemini/config/plugins/dsh-bridge/`

## License

[MIT](LICENSE)
