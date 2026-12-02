#!/usr/bin/env node
/**
 * dsh-run.mjs —— Antigravity 原生后台任务执行器（CLI）。
 *
 * 用法：
 *   node dsh-run.mjs --cwd /abs/path --task "任务描述" [--session-id sid] [--conversation-id cid]
 *   node dsh-run.mjs --cwd /abs/path --task-file /tmp/task.txt [--session-id sid] [--conversation-id cid]
 *
 * 生命周期：
 *   1. 创建 runId，立即向 state-store 写入初始 running 状态（含 pid）。
 *   2. 启动 DshRuntime，把事件流实时节流写入 runs/<runId>.state.json 和 .blobs.json。
 *   3. 遇到 user-question/ask 时切到 waiting-answer，仅在面板不活跃时发 macOS 通知，
 *      等待 Sidecar 面板写入 answers/<requestId>.json 后继续执行。
 *   4. 监听 cancels/<runId>.cancel 与 SIGINT/SIGTERM，干净取消并退出 130。
 *   5. 完成或出错后 flush 最终状态，关闭 DSH 进程，向 stdout 输出结构化结果供 Antigravity 自动唤醒投递。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DshRuntime,
  RunModel,
  createLogger,
  pruneSessions,
  notifyDesktop,
} from './dsh-runtime.mjs';
import {
  writeRunState,
  writeRunBlobs,
  flushRunWrites,
  waitForAnswerFile,
  watchCancel,
  isPanelActive,
  pruneRuns,
} from './state-store.mjs';

const log = createLogger('dsh-run');

function parseArgs(argv) {
  const out = {
    cwd: process.cwd(),
    task: '',
    taskFile: '',
    sessionId: '',
    conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
    debug: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cwd' && i + 1 < argv.length) out.cwd = argv[++i];
    else if (a === '--task' && i + 1 < argv.length) out.task = argv[++i];
    else if (a === '--task-file' && i + 1 < argv.length) out.taskFile = argv[++i];
    else if (a === '--session-id' && i + 1 < argv.length) out.sessionId = argv[++i];
    else if (a === '--conversation-id' && i + 1 < argv.length) out.conversationId = argv[++i];
    else if (a === '--debug') out.debug = true;
  }
  return out;
}

function notifyUser(kind, detail) {
  notifyDesktop(kind, detail, { panelActive: isPanelActive(6000) });
}

function printReport(model) {
  const s = model.toCompactState();
  const lines = [
    `=== DeepSeek Harness 任务报告 ===`,
    `runId: ${s.runId}`,
    `status: ${s.status}`,
    `sessionId: ${s.sessionId || '(none)'}`,
    `cwd: ${s.cwd}`,
  ];
  if (s.filesChanged?.length) {
    lines.push(`filesChanged: ${s.filesChanged.join(', ')}`);
  }
  if (s.error) {
    lines.push(`error: ${s.error}`);
  }
  if (s.result) {
    lines.push('', '--- 结果 ---', s.result);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cwd = path.resolve(args.cwd || process.cwd());
  let task = args.task;
  if (!task && args.taskFile) {
    task = fs.readFileSync(args.taskFile, 'utf8');
  }
  if (!task || !task.trim()) {
    process.stderr.write('错误: 必须提供 --task 或 --task-file\n');
    process.exit(1);
  }

  const runtime = new DshRuntime({ log });
  const sid = args.sessionId || runtime.newSessionId(cwd);
  const runId = 'run-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 4);
  const model = new RunModel({
    runId,
    task,
    sessionId: sid,
    cwd,
    conversationId: args.conversationId,
    pid: process.pid,
  });
  model.reset({
    runId,
    task,
    sessionId: sid,
    cwd,
    conversationId: args.conversationId,
    pid: process.pid,
  });

  flushRunWrites(model);
  log('started runId=', runId, 'sid=', sid, 'cwd=', cwd, 'conv=', args.conversationId || '(none)');

  const abortCtrl = new AbortController();
  let finishing = false;
  let cancelled = false;
  let stopCancelWatch = () => {};

  const finalize = async (exitCode, { forceShutdown = false } = {}) => {
    if (finishing) return;
    finishing = true;
    stopCancelWatch();
    try { pruneSessions(log); } catch {}
    try { pruneRuns(30); } catch {}
    flushRunWrites(model);
    await runtime.shutdown({ force: forceShutdown });
    printReport(model);
    process.exit(exitCode);
  };

  const handleCancel = async (reason = 'cancelled') => {
    if (cancelled || finishing) return;
    cancelled = true;
    log('cancelling runId=', runId, 'reason=', reason);
    abortCtrl.abort();
    model.status = 'cancelled';
    model.endedAt = Date.now();
    model.rev++;
    model.updatedAt = Date.now();
    // DSH SDK 协议无 session/cancel，finalize() 会通过 runtime.shutdown({ force: true }) 终止进程树。
    await finalize(130, { forceShutdown: true });
  };

  stopCancelWatch = watchCancel(runId, () => {
    void handleCancel('cancel-file');
  });
  process.on('SIGINT', () => { void handleCancel('SIGINT'); });
  process.on('SIGTERM', () => { void handleCancel('SIGTERM'); });

  let resolveIdleDone = null;
  let idleGraceTimer = null;
  const idleDonePromise = new Promise((resolve) => {
    resolveIdleDone = resolve;
  });

  runtime.onEvent((type, payload) => {
    if (args.debug) {
      const ev = type === 'session-event' ? (payload?.event ?? payload) : payload;
      process.stderr.write(`[debug] ${type} ${ev?.type ?? ''} ${JSON.stringify(ev).slice(0, 600)}\n`);
    }
    if (cancelled) return;
    if (type === 'runtime-started') {
      model.dshPid = payload?.pid || null;
      model.rev++;
      model.updatedAt = Date.now();
      writeRunState(model, { immediate: true });
      return;
    }
    if (type === 'runtime-exit') {
      if (idleGraceTimer) { clearTimeout(idleGraceTimer); idleGraceTimer = null; }
      if (model.status === 'running' || model.status === 'waiting-answer') {
        model.status = 'error';
        model.error = model.error || `DSH 进程意外退出 (code=${payload?.code})`;
        model.endedAt = Date.now();
        model.rev++;
        model.updatedAt = Date.now();
        flushRunWrites(model);
      }
      return;
    }

    const changed = model.applyEvent(type, payload);
    if (model.status === 'running' || model.status === 'waiting-answer') {
      if (idleGraceTimer) { clearTimeout(idleGraceTimer); idleGraceTimer = null; }
    } else if (type === 'status' && payload?.status === 'idle' && model.status === 'done') {
      if (!idleGraceTimer) {
        idleGraceTimer = setTimeout(() => {
          idleGraceTimer = null;
          if (model.status === 'done' && resolveIdleDone) resolveIdleDone();
        }, 3000);
      }
    }
    if (!changed) return;

    if (model.status === 'done' || model.status === 'error') {
      flushRunWrites(model);
    } else {
      writeRunState(model, { throttleMs: 250 });
      writeRunBlobs(model, { throttleMs: 500 });
    }
  });

  runtime.questionHandler = async (params) => {
    if (cancelled) return { cancelled: true };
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
    notifyUser('waiting-answer', params.questions?.[0]?.question || model.task);

    const ans = await waitForAnswerFile(params.requestId, abortCtrl.signal);
    model.pendingQuestion = null;
    if (!cancelled) {
      model.status = 'running';
      model.rev++;
      model.updatedAt = Date.now();
      flushRunWrites(model);
    }
    if (ans?.cancelled) return { cancelled: true };
    return { answers: ans?.answers ?? [] };
  };

  try {
    await runtime.prompt(cwd, task, { sessionId: sid, resume: Boolean(args.sessionId) });
    if (!cancelled) {
      const waitP = runtime.wait(0);
      waitP.catch(() => {});
      await Promise.race([waitP, idleDonePromise]);
    }
    if (idleGraceTimer) { clearTimeout(idleGraceTimer); idleGraceTimer = null; }
    if (cancelled) return;
    if (model.status === 'running' || model.status === 'waiting-answer') {
      model.status = 'done';
      model.endedAt ??= Date.now();
      if (!model.result && model.output.length) {
        model.result = model.output[model.output.length - 1];
      }
      model.rev++;
      model.updatedAt = Date.now();
    }
    if (model.status === 'done') notifyUser('done', model.result || model.task);
    await finalize(model.status === 'error' ? 1 : 0);
  } catch (e) {
    if (cancelled) return;
    model.status = 'error';
    model.error = e.message || String(e);
    model.endedAt = Date.now();
    model.rev++;
    model.updatedAt = Date.now();
    log('run failed:', model.error);
    notifyUser('error', model.error);
    await finalize(1);
  }
}

main().catch((e) => {
  process.stderr.write(`dsh-run fatal: ${e?.stack || e}\n`);
  process.exit(1);
});
