---
name: dispatch-to-dsh
description: >-
  Delegate development tasks to the local DeepSeek Harness agent (backed by a
  compact DeepSeek Flash model) using the native background CLI runner and
  Sidecar live panel. Covers model strengths/limits (300k context drift,
  precise UI specs, scoped bug hunting, non-exploratory execution) and the
  exact dispatch workflow. Use for well-scoped multi-file implementation or
  bug-fixing tasks; do not use for quick questions or open-ended exploration.
---

# 把任务派给 DeepSeek Harness（模型特性与派单指南）

DeepSeek Harness（DSH）是一个**独立进程**的编码执行 agent（带 superpowers 方法论：先复现/计划、写测试、系统排查、完成前验证），底层通常配置为**轻量编码模型（如 `deepseek-flash` / `deepseek-v4-1-flash-1017`，可在 Sidecar 面板「⚙ 设置」中切换）**。它**看不到本对话**，只能看到你写进任务文本的内容。

把它当成一个**执行力强、一板一眼、抓 bug 很准，但需要主 agent 把方向和设计翻译清楚的工程师**来配合。

---

## 一、底层模型画像（派单前必看）

| 维度 | 表现与特性 | 主 Agent 应对策略 |
|---|---|---|
| **抓 bug & 规范执行** | **强项**。给清问题范围和现象就能自己全链路定位并修准，不需要喂到「第几行」；一板一眼、按 spec 落地和补测试表现稳定。 | 放心交给它做完整模块内的 bug 排查/修复、测试补齐、目标清晰的前后端实现。 |
| **上下文容量（300k 红线）** | 模型体量偏小，**对话超过 ~300k token 后会出现注意力漂移**（忘约束、漏细节、跑偏）。 | 控制单次任务体量，大需求拆成中短程子任务；**不要硬续已经很长的旧会话**，宁可开新会话并由主 agent 写精炼交接。 |
| **模糊 / 探索 / 长程自主任务** | **弱项**。需求模糊或需要大量自主决策的长程任务容易走偏；探索性任务遇到卡点可能钻牛角尖出不来。 | **探索、方案拍板、架构拆解由主 agent 完成**；只派收敛后的确定性任务，并写明「遇到卡点先停下汇报、不要死磕」。 |
| **前后端实现 & 审美理解** | 前后端写代码都扎实，但**对抽象视觉风格/观感理解偏弱**。 | **审美与风格设计必须由主 agent 完成，再翻译成精确的视觉与交互参数**（色值/尺寸/间距/布局/状态），严禁丢抽象形容词。 |
| **输出风格** | **比较「GPT 腔」、不太说人话**（偏模板化、冗长）。 | **主 agent 必须做二次转述**：核对改动与验收结果后，用简洁自然的人话向用户汇报，不要原样照搬它的长篇八股文。 |

---

## 二、什么时候派 / 什么时候别派

### 适合派给 DSH
- **边界明确的 bug 排查与修复**：不用指定到行号，但要说清症状、复现路径、涉及模块/目录范围和验收标准。
- **规范清晰的功能实现 / 重构**：多文件改动、前后端逻辑、有明确接口契约或验收测试的任务。
- **需要反复跑命令验证的活**：先写复现测试再修、补单测、跑构建和回归检查。

### 不要派给 DSH
- **一两句话的模糊需求**（反例：「帮我修掉登录功能」「优化一下这个页面」）。
- **开放式探索 / 架构选型 / 长程高自主度任务**：主 agent 先调研清楚、定好方案再拆分派单。
- **容易撑爆 300k 上下文的巨型全仓任务**：必须拆成多个边界清晰的短/中程任务分别派。
- **常识问答、单文件几行小改、一句话能答完的事**：起独立进程有秒级开销，主 agent 自己做更快。

---

## 三、写好任务单（必须自包含）

DSH 看不到主对话，**禁止只写一两句话**，按四段式写清边界：

```text
【背景】问题现象 / 复现方式 / 相关模块与关键文件路径（缩小搜索范围，省上下文）
【目标】明确要达成什么、涉及哪些模块或接口行为（抓 bug 时给清范围即可，无需精确到行号）
【验收】客观可验证的完成标准（具体测试命令全过 / 文件存在 / 接口返回或交互行为）
【约束】不要动什么、技术栈限制、防卡死退出条件（如：若同一卡点排查 3 轮仍无进展，停止并汇报已验证线索）
```

### 前端 / UI 任务铁律（重要）
派任何带界面的任务时，**主 agent 必须先把「观感 / 风格」翻译成硬规格**：
- **禁止使用**：`高级感`、`现代极简`、`美观大气`、`有呼吸感`、`观感舒服`、`像 XX 产品风格` 等抽象描述。
- **必须写具体**：
  - **配色**：具体 Hex / CSS 变量（背景、表面、主文字、次文字、边框、主强调色、错误/成功色，以及明暗模式值）。
  - **排版与尺寸**：字体栈、标题/正文/辅助文字字号与行高、圆角、内边距、元素间距。
  - **布局结构**：容器宽度/断点、分栏比例、固定头部/底部、滚动区域与溢出处理（`ellipsis` / 换行）。
  - **交互与状态**：hover / active / focus / disabled / loading / empty / error 各状态的具体样式与文案，键盘快捷键行为。

### 会话与 300k 防漂移策略
- **每次派任务默认开全新会话**，不继承上一轮上下文。
- 仅在上一轮很短、且紧接着做小修补时，才传 `--session-id <sid>` 续接。
- 若上一轮已经跑了很多步骤/读了大量文件，**不要续接**——开新会话，由主 agent 把「已改了什么 + 当前剩余问题」浓缩成 10 行背景重新派单。

---

## 四、执行流程（原生后台运行 + Sidecar 实时面板 + 自动唤醒）

1. **写入任务文件**：任务较长或多行时，先用 `write_file` 写到当前会话的 `scratch/` 目录或系统临时目录（避免 shell 转义）；极短单行任务可直接 `--task`。
2. **用 `run_command` 后台启动执行器**（使用干净的字面绝对路径，不要用 `$(...)` 或 `$VAR`，方便用户「Always Allow」一次放行）：
   - 插件执行器路径为本机用户主目录下的 `.gemini/config/plugins/dsh-bridge/dsh-run.mjs`（macOS/Linux 如 `/Users/<you>/.gemini/config/plugins/dsh-bridge/dsh-run.mjs`，Windows 如 `C:\Users\<you>\.gemini\config\plugins\dsh-bridge\dsh-run.mjs`）
   - `CommandLine`：`node <plugin-root>/dsh-run.mjs --cwd <abs-project-path> --task-file <abs-task-file>`
   - 需要续接轻量会话时追加 `--session-id <sid>`
   - `WaitMsBeforeAsync`：`500`
   - `BypassSandbox`：先按常规尝试，若因权限/网络需放行则使用 `true`
3. **立即给出原生 Sidecar 面板入口并结束本轮**：

   [DeepSeek Harness](sidecar://dsh-bridge/dsh_panel/)

4. **无需轮询**：`dsh-run.mjs` 结束时会将完整结果输出到 stdout，Antigravity 的原生后台任务唤醒机制会自动把结果投递回本对话——无论侧边栏面板是否打开。
5. **收到结果后（主 agent 收尾）**：
   - 不要把 DSH 的 GPT 腔原文整段甩给用户；
   - 自己快速核对关键改动、测试输出和是否有遗漏，再**用简明自然的人话**向用户总结结果与后续建议。

---

## 五、追问与辅助工具

- `waiting-answer` 表示 DSH 在等**用户本人**在 Sidecar 面板里回答产品/偏好类问题，主 agent 不要替用户拍板代答。
- `dsh_status`：用户主动问「跑得怎么样了」时，可读取共享 state-store 的当前快照。
- `dsh_cancel`：仅在用户明确要求取消或方向完全错误时使用（也可直接在 Sidecar 面板点「停止」）。
