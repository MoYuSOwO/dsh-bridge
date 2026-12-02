#!/usr/bin/env node
/**
 * dsh-bridge —— MCP server：与原生后台 runner (dsh-run.mjs) 共用 state-store，
 * 并通过原生 Sidecar 面板 ([DeepSeek Harness](sidecar://dsh-bridge/dsh_panel/)) 展示进度与追问。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  DshRuntime,
  RunModel,
  createLogger,
  pruneSessions,
  notifyDesktop,
  isPidAlive,
  signalCancelProcess,
} from './dsh-runtime.mjs';
import {
  writeRunState,
  writeRunBlobs,
  flushRunWrites,
  waitForAnswerFile,
  watchCancel,
  writeCancel,
  markRunCancelled,
  reconcileStaleRun,
  listRuns,
  isPanelActive,
  pruneRuns,
} from './state-store.mjs';

const SIDECAR_LINK = '[DeepSeek Harness](sidecar://dsh-bridge/dsh_panel/)';
const log = createLogger('mcp');

const runtime = new DshRuntime({ log });
const model = new RunModel({ pid: process.pid });
let activeAbort = null;
let stopCancelWatch = () => {};

function maybeNotifyUser(kind, detail) {
  notifyDesktop(kind, detail || model.title || model.task, { panelActive: isPanelActive(6000) });
}

runtime.onEvent((type, payload) => {
  if (type === 'runtime-started') {
    model.dshPid = payload?.pid || null;
    model.rev++;
    model.updatedAt = Date.now();
    if (model.status === 'running' || model.status === 'waiting-answer') {
      writeRunState(model, { immediate: true });
    }
    return;
  }
  const changed = model.applyEvent(type, payload, {
    onTurnEnd: () => {
      pruneSessions(log);
      pruneRuns(30);
      if (model.status === 'done') maybeNotifyUser('done', model.result);
    },
  });
  if (!changed) return;

  if (model.status === 'done' || model.status === 'error') {
    flushRunWrites(model);
  } else {
    writeRunState(model, { throttleMs: 250 });
    writeRunBlobs(model, { throttleMs: 500 });
  }
});

runtime.questionHandler = async (params) => {
  log('question received:', JSON.stringify(params).slice(0, 600));
  if (params?.sessionId && model.sessionId && params.sessionId !== model.sessionId) {
    return { cancelled: true };
  }
  model.pendingQuestion = {
    requestId: params.requestId,
    questions: params.questions,
  };
  model.status = 'waiting-answer';
  model.rev++;
  model.updatedAt = Date.now();
  flushRunWrites(model);
  maybeNotifyUser('waiting-answer', params.questions?.[0]?.question);

  const ans = await waitForAnswerFile(params.requestId, activeAbort?.signal);
  model.pendingQuestion = null;
  if (model.status === 'waiting-answer') {
    model.status = 'running';
  }
  model.rev++;
  model.updatedAt = Date.now();
  flushRunWrites(model);
  if (ans?.cancelled) return { cancelled: true };
  return { answers: ans?.answers ?? [] };
};

function summarize(s) {
  const lines = [];
  lines.push(`【DSH 任务 ${s.runId}】状态: ${s.status}`);
  if (s.sessionId) lines.push('会话: ' + s.sessionId + '（要接着这个会话，下次 dispatch 传 sessionId）');
  if (s.task) lines.push('任务: ' + s.task.slice(0, 200));
  if (s.steps?.length) lines.push('步骤: ' + s.steps.slice(-8).map((x) => (x.done ? '✓' : '◐') + (x.text ?? x.name ?? '')).join(' '));
  if (s.error) lines.push('错误: ' + s.error);
  if (s.result) lines.push('结果:\n' + s.result);
  return lines.join('\n');
}

const INSTRUCTIONS = `DeepSeek Harness —— 本机的独立编码 agent，带 superpowers 方法论（先计划、先写测试、系统性调试、完成前验证）。

## 推荐执行方式
优先使用原生后台命令 \`dsh-run.mjs\` 并向用户展示 Sidecar 面板链接 ${SIDECAR_LINK}，任务完成后 Antigravity 会自动唤醒投递结果。
也可通过 \`dsh_dispatch\` / \`dsh_status\` / \`dsh_cancel\` 交互；两者共用 ~/.dsh-bridge/runs/ 状态目录与 Sidecar 面板。

## 硬约束
- 模型、推理强度、执行模式与权限策略由用户在 Sidecar 面板「⚙ 设置」或 \`~/.dsh/profiles/sdk/cordis.patch.yml\` 统一配置，主 agent 不要自行指定覆盖。
- DSH 内部不允许递归创建子 agent，它是单层执行者。`;

const server = new McpServer(
  { name: 'deepseek-harness', version: '2.0.0' },
  { capabilities: {}, instructions: INSTRUCTIONS },
);

server.registerTool(
  'dsh_dispatch',
  {
    title: '把开发任务委派给 DeepSeek Harness',
    description:
      '把一个完整的开发任务交给本机 DeepSeek Harness（独立编码 agent，带 superpowers 方法论）执行。' +
      '调用立即返回，进度显示在原生 Sidecar 面板。' +
      '\n\n关键：DSH 看不到本对话，task 必须自包含（背景/目标/验收/约束四要素），cwd 务必传绝对路径。',
    inputSchema: {
      task: z.string().optional().describe('自包含的任务描述。省略则仅返回当前状态。'),
      cwd: z.string().optional().describe('工作目录绝对路径（项目根目录）。'),
      sessionId: z.string().optional().describe('要续接的历史会话 id；不传则开全新会话。'),
    },
  },
  async ({ task, cwd, sessionId }) => {
    if (!task || !task.trim()) {
      const latest = model.status !== 'idle' ? model.toCompactState() : (listRuns({ limit: 1 })[0] ?? model.toCompactState());
      return {
        content: [{ type: 'text', text: `${summarize(latest)}\n\n实时面板：${SIDECAR_LINK}` }],
        structuredContent: latest,
      };
    }

    log('dsh_dispatch task=', task.slice(0, 200), 'cwd=', cwd ?? '(default)', 'resume=', sessionId ?? '(new)');
    if (activeAbort) {
      activeAbort.abort();
    }
    stopCancelWatch();
    activeAbort = new AbortController();

    const prevWasActive = model.status === 'running' || model.status === 'waiting-answer';

    const targetCwd = cwd ?? process.cwd();
    const sid = sessionId || runtime.newSessionId(targetCwd);
    const runId = 'run-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 4);
    model.reset({
      runId,
      task,
      sessionId: sid,
      cwd: targetCwd,
      conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
      pid: process.pid,
    });
    flushRunWrites(model);

    stopCancelWatch = watchCancel(runId, async () => {
      if (model.runId !== runId) return;
      activeAbort?.abort();
      model.status = 'cancelled';
      model.endedAt = Date.now();
      model.rev++;
      model.updatedAt = Date.now();
      flushRunWrites(model);
      await runtime.shutdown({ force: true });
    });

    (async () => {
      try {
        if (prevWasActive) {
          // DSH SDK 协议没有 session/cancel；终止进行中的旧任务需要关闭 runtime，
          // 后续 prompt() 会自动重启并在需要时通过 session/resume 续接持久化会话。
          await runtime.shutdown();
        }
        if (model.runId !== runId || model.status === 'cancelled') return;
        await runtime.prompt(model.cwd, task, { sessionId: sid, resume: Boolean(sessionId) });
      } catch (e) {
        if (model.runId !== runId || model.status === 'cancelled') return;
        model.status = 'error';
        model.error = e.message;
        model.endedAt = Date.now();
        model.rev++;
        model.updatedAt = Date.now();
        log('dispatch failed:', e.message);
        maybeNotifyUser('error', e.message);
        flushRunWrites(model);
      }
    })();

    const snap = model.toCompactState();
    return {
      content: [
        {
          type: 'text',
          text:
            `任务已交给 DeepSeek Harness（run_id=${snap.runId}）。` +
            (sessionId ? `续接会话 ${sessionId}。` : '本次是新会话，不继承之前的上下文。') +
            `\n打开实时面板：${SIDECAR_LINK}`,
        },
      ],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'dsh_status',
  {
    title: '查询 DSH 任务状态',
    description: '读取当前或最近一次 DSH 任务的状态快照（与 dsh-run.mjs 共用 state-store）。',
    inputSchema: {},
  },
  async () => {
    let latest = model.status !== 'idle' ? model.toCompactState() : (listRuns({ limit: 1 })[0] ?? model.toCompactState());
    latest = reconcileStaleRun(latest, { isPidAliveFn: isPidAlive, graceMs: 5000 });
    return {
      content: [{ type: 'text', text: summarize(latest) }],
      structuredContent: latest,
    };
  },
);

server.registerTool(
  'dsh_cancel',
  {
    title: '取消 DSH 任务',
    description: '中断正在运行的 DSH 任务（支持本 MCP 任务与 dsh-run.mjs 后台任务；可选指定 runId）。',
    inputSchema: {
      runId: z.string().optional().describe('要取消的任务 runId；省略则取消所有仍在运行/等待回答的任务。'),
    },
  },
  async ({ runId } = {}) => {
    const cancelledList = [];

    if (
      (model.status === 'running' || model.status === 'waiting-answer') &&
      (!runId || model.runId === runId)
    ) {
      activeAbort?.abort();
      stopCancelWatch();
      model.status = 'cancelled';
      model.endedAt = Date.now();
      model.rev++;
      model.updatedAt = Date.now();
      flushRunWrites(model);
      await runtime.shutdown({ force: true });
      cancelledList.push(model.runId);
    }

    const allRuns = listRuns({ limit: 30 }).map((r) =>
      reconcileStaleRun(r, { isPidAliveFn: isPidAlive, graceMs: 5000 }),
    );
    const activeRuns = allRuns.filter(
      (r) =>
        (r.status === 'running' || r.status === 'waiting-answer') &&
        !cancelledList.includes(r.runId) &&
        (!runId || r.runId === runId),
    );

    for (const r of activeRuns) {
      writeCancel(r.runId);
      signalCancelProcess(r.pid, { dshPid: r.dshPid });
      markRunCancelled(r.runId);
      cancelledList.push(r.runId);
    }

    if (cancelledList.length > 0) {
      return {
        content: [{ type: 'text', text: `已取消任务：${cancelledList.join(', ')}。` }],
        structuredContent: { ok: true, cancelled: cancelledList },
      };
    }
    return { content: [{ type: 'text', text: '当前没有正在运行的任务。' }], structuredContent: model.toCompactState() };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
log('=== dsh-bridge started (Sidecar mode) ===');
pruneSessions(log);
pruneRuns(30);

process.on('SIGINT', async () => { await runtime.shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await runtime.shutdown(); process.exit(0); });
