# dsh-bridge — DeepSeek Harness × Antigravity

[English](README.md) | 简体中文

跨平台（**macOS / Windows / Linux**）**Antigravity** 插件：通过**原生 Sidecar 实时面板 + 内置可视化设置菜单 + 原生后台执行器 + MCP 桥接**驱动本机 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)。

```text
Antigravity ── node dsh-run.mjs (推荐) / dsh_dispatch ──▶ dsh-runtime ──stdio JSON-RPC──▶ dsh --profile sdk
                                                               │
                                                               └──▶ ~/.dsh-bridge/runs/*.json ──▶ Sidecar 面板 (任务 | ⚙ 设置)
```

---

## 核心特性

- **原生 Antigravity Sidecar 面板**
  - 实时展示步骤时间线、工具调用参数与返回（按需展开）、折叠思考过程（按需拉取）。
  - 按当前对话自动过滤多任务历史，并自动跟随新启动的任务。
  - 支持 DSH 追问（`user-question/ask`）贴底表单交互，面板未打开时自动发送系统通知提醒。
  - 面板隐藏时零轮询休眠 + `etag` 增量短路，极低资源占用。
- **内置「⚙ 设置」菜单（100% 动态读取 DSH，零硬编码）**
  - **供应商与模型**：动态解析 `~/.dsh/profiles/sdk/cordis.patch.yml` 与内置 `@deepseek-ai/dsh-llm-deepseek`，支持**一键从桌面版同步供应商**。
  - **推理强度 (`reasoningEffort`)**：严格按选中模型声明的 `reasoningEfforts` 动态联动 + 服务端白名单校验，杜绝乱填。
  - **执行模式（Agent Presets）**：自动同步 DSH 官方内置预设（`standard` / `ptc` / `minimal` / `cordis`）与桌面版/插件自定义的 `@deepseek-ai/dsh-agent-preset`，扁平化写入 `sdk/cordis.patch.yml`，修改前自动生成 `.bak` 备份，并始终保留 `subagent.maxDepth: 0` 与 `bridge-sessions` 会话隔离。
  - **权限模式（Permission Presets）**：动态层叠读取 `dsh-base` / `desktop` / `sdk` 中的 `permission` 预设，展示 `{ sandbox, approval }` 并在需要审批时给出无头模式提示。
  - **SDK 插件管理**：查看/启停/卸载 SDK 插件、**一键从桌面版导入兼容的无头插件**（自动过滤桌面 UI 专用插件）、支持按 npm 包名或本地目录路径安装。
  - **凭据健康检查（只写不读明文）**：仅显示 `已配置 / 缺失` 状态与来源（`~/.dsh/.credentials.yaml` / `process.env` / `~/.dsh/.env`），支持安全写入 `~/.dsh/.env`，**绝不暴露密钥明文**。
- **真正跨平台支持**
  - 自动探测 macOS / Windows（`dsh.cmd` / `dsh.exe`）/ Linux 上的 `dsh` 可执行文件与资源目录。
  - 跨平台优雅取消信号、系统通知与零依赖 Node 安装器（`install-plugin.mjs`）。
- **原生后台执行 + MCP 双入口**
  - 推荐通过 `dsh-run.mjs` 后台执行，任务完成后由 Antigravity 原生后台任务机制自动唤醒并投递结果，无需轮询、不依赖侧边栏是否打开。
  - 同时保留 `dsh_dispatch` / `dsh_status` / `dsh_cancel` MCP 工具，共用同一套状态存储与 Sidecar 面板。

---

## 前置条件

- **Node.js** `>= 20`
- 本机已安装 **DeepSeek Harness (DSH)**（桌面版或 CLI）
- **Antigravity** IDE

---

## 快速安装（macOS / Windows / Linux 通用）

```bash
git clone https://github.com/MoYuSOwO/dsh-bridge.git
cd dsh-bridge
npm install
npm run build
npm run install-plugin -- --dry-run   # 先预览同步文件
npm run install-plugin                # 安装到 ~/.gemini/config/plugins/dsh-bridge
```

安装完成后重启 Antigravity，在 **Customizations → Installed** 中确认 **DeepSeek Harness** 已启用，然后打开 Sidecar 面板：

```markdown
[DeepSeek Harness](sidecar://dsh-bridge/dsh_panel/)
```

首次使用建议点击面板顶部 **「⚙ 设置」** 标签页：
1. 确认自动探测到的 `dsh` 路径。
2. 选择 **供应商 / 模型 / 推理强度 / 执行模式 / 权限模式**（支持一键同步桌面版配置与插件）。
3. 检查所需 API 密钥状态为「已配置」（缺失时可直接安全写入 `~/.dsh/.env`）。

---

## 两种执行入口（共用同一套状态与面板）

1. **原生后台 CLI（推荐，`skills/dispatch-to-dsh/SKILL.md` 默认方式）**
   - 主 agent 通过后台命令启动 `dsh-run.mjs`（`--cwd` + `--task-file` / `--task`，可选 `--session-id`），并立刻输出 Sidecar 面板链接。
   - 任务结束后输出结构化报告，由 Antigravity 自动唤醒投递回对话。
2. **MCP 工具（`server.mjs`）**
   - `dsh_dispatch`：异步派发或续接任务，返回状态与 Sidecar 面板链接。
   - `dsh_status`：读取共享 state-store 的最近任务快照。
   - `dsh_cancel`：优雅终止当前运行中的任务（支持 MCP 任务与 `dsh-run.mjs` 后台任务）。

---

## 项目结构

```text
dsh-bridge/
├── plugin.json              # Antigravity 插件 manifest
├── mcp_config.json          # 注册 MCP server：node ${PLUGIN_ROOT}/server.mjs
├── dsh-config.mjs           # 跨平台 DSH 自动发现、动态配置读取与白名单校验写入
├── dsh-runtime.mjs          # DSH SDK 进程管理、JSON-RPC 与 RunModel 事件流规约
├── dsh-run.mjs              # 原生后台 CLI 执行器
├── state-store.mjs          # 磁盘态共享状态中心（~/.dsh-bridge/{runs,answers,cancels}）
├── server.mjs               # MCP server（dsh_dispatch / dsh_status / dsh_cancel）
├── sidecars/dsh_panel/      # Antigravity 原生 Sidecar 服务端与前端产物
├── skills/dispatch-to-dsh/  # 派单规范与模型画像 Skill
├── app/                     # Sidecar 前端 TypeScript/CSS 源码与 esbuild 构建脚本
├── install-plugin.mjs       # 跨平台零依赖安装器
├── verify-config.mjs        # 单元测试：跨平台发现、白名单校验、!!js 保留与密钥零泄漏
└── verify-sidecar.mjs       # 集成测试：Sidecar HTTP API、CLI runner 与 MCP stdio
```

---

## 环境变量（可选覆盖）

日常配置推荐直接在 Sidecar 面板「⚙ 设置」中可视化管理（持久化至 `~/.dsh-bridge/config.json` 与 `~/.dsh/profiles/sdk/cordis.patch.yml`）。也支持环境变量临时覆盖：

| 变量名 | 说明 |
| --- | --- |
| `DSH_BIN` | 覆盖自动探测的 `dsh` 可执行文件路径 |
| `DSH_BRIDGE_PROVIDER` | 临时覆盖供应商 ID |
| `DSH_BRIDGE_MODEL` | 临时覆盖模型 ID |
| `DSH_BRIDGE_REASONING_EFFORT` | 临时覆盖推理强度（须为该模型支持的值） |
| `DSH_BRIDGE_PERMISSION_MODE` | 临时覆盖权限模式（如 `danger-full-access`、`workspace-write`） |
| `DSH_BRIDGE_STATE_DIR` | 自定义状态与日志目录（默认 `~/.dsh-bridge`） |
| `DSH_BRIDGE_SESSION_ROOT` | 自定义 DSH 会话隔离目录（默认 `~/.dsh/bridge-sessions`） |

---

## 开发与测试

```bash
npm run build        # 构建 sidecars/dsh_panel/{app.js,styles.css} 与 app/preview.html
npm run test:config  # 运行跨平台配置发现、白名单校验与密钥防泄漏单元测试
npm test             # 运行完整单元测试与 Sidecar/MCP 集成验证
```

## 故障排查

- **桥接日志**：`~/.dsh-bridge/bridge.log`
- **本地配置**：`~/.dsh-bridge/config.json`
- **DSH SDK 补丁**：`~/.dsh/profiles/sdk/cordis.patch.yml`（每次修改自动生成 `.bak` 备份）
- **插件安装目录**：`~/.gemini/config/plugins/dsh-bridge/`

## License

[MIT](LICENSE)
