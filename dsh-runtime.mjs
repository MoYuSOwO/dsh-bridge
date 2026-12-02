/**
 * dsh-runtime.mjs —— DeepSeek Harness SDK 进程管理与事件解析公共模块。
 * 供 dsh-run.mjs（原生后台 CLI）和 server.mjs（MCP server）共用。
 */
import { spawn, execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getEffectiveRuntimeConfig, getStateDir, getDshHome } from './dsh-config.mjs';

export const LOG_DIR = getStateDir();
export const LOG_FILE = path.join(LOG_DIR, 'bridge.log');
export const SESSION_ROOT = process.env.DSH_BRIDGE_SESSION_ROOT || path.join(getDshHome(), 'bridge-sessions');
export const KEEP_SESSIONS_PER_DIR = 50;

export function notifyDesktop(kind, detail, { panelActive = false } = {}) {
  if (panelActive) return;
  try {
    const cfg = getEffectiveRuntimeConfig();
    if (cfg.notifications === false) return;
  } catch {}
  const subtitle =
    kind === 'waiting-answer' ? '正在等你回答问题' :
    kind === 'error' ? '任务执行出错' : '任务已完成';
  const body = String(detail || '').replace(/\s+/g, ' ').slice(0, 120) || '请打开 DeepSeek Harness 面板查看详情';

  if (process.platform === 'darwin') {
    try {
      execFile(
        'osascript',
        ['-e', 'on run argv\n display notification (item 1 of argv) with title "DeepSeek Harness" subtitle (item 2 of argv)\nend run', body, subtitle],
        { timeout: 3000 },
        () => {},
      );
    } catch {}
  } else if (process.platform === 'linux') {
    try {
      execFile('notify-send', [`DeepSeek Harness · ${subtitle}`, body], { timeout: 3000 }, () => {});
    } catch {}
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function killPidBestEffort(pid, signal = 'SIGTERM', { processGroup = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') {
    if (signal === 'SIGKILL') {
      try {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 3000 }, () => {});
      } catch {}
    }
    return;
  }
  if (processGroup) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {}
  }
  try {
    process.kill(pid, signal);
  } catch {}
}

export function signalCancelProcess(pid, { dshPid = null, escalateMs = 2500 } = {}) {
  const validPid = Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : null;
  const validDshPid = Number.isInteger(dshPid) && dshPid > 0 && dshPid !== process.pid ? dshPid : null;

  // Windows 的 process.kill(pid, 'SIGTERM') 会强杀进程跳过 shutdown 清理；
  // Windows 下先依赖 writeCancel(runId) 文件信号让 dsh-run.mjs 优雅退出，超时后再 taskkill /T /F 兜底。
  if (process.platform !== 'win32') {
    if (validPid) killPidBestEffort(validPid, 'SIGTERM');
  }

  if (escalateMs > 0 && (validPid || validDshPid)) {
    const t = setTimeout(() => {
      if (validDshPid && isPidAlive(validDshPid)) {
        killPidBestEffort(validDshPid, 'SIGKILL', { processGroup: true });
      }
      if (validPid && isPidAlive(validPid)) {
        killPidBestEffort(validPid, 'SIGKILL');
      }
    }, escalateMs);
    if (typeof t.unref === 'function') t.unref();
  }
}

export function createLogger(prefix = '') {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch {}
  let stream = null;
  const getStream = () => {
    if (stream) return stream;
    try {
      stream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
      stream.on('error', () => {});
    } catch {}
    return stream;
  };
  const tag = prefix ? `[${prefix}] ` : '';
  return (...args) => {
    try {
      const s = getStream();
      if (!s) return;
      const line = args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      s.write(`[${new Date().toISOString()}] ${tag}${line}\n`);
    } catch {}
  };
}

const defaultLog = createLogger('runtime');

export function pruneSessions(log = defaultLog) {
  let dirs;
  try {
    dirs = fs.readdirSync(SESSION_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return;
  }
  let removed = 0;
  for (const d of dirs) {
    const base = path.join(SESSION_ROOT, d.name);
    let items;
    try {
      items = fs.readdirSync(base, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => {
          let at = 0;
          try {
            at = fs.statSync(path.join(base, e.name)).mtimeMs;
          } catch {}
          return { name: e.name, at };
        })
        .sort((a, b) => b.at - a.at);
    } catch {
      continue;
    }
    for (const old of items.slice(KEEP_SESSIONS_PER_DIR)) {
      try {
        fs.rmSync(path.join(base, old.name), { recursive: true, force: true });
        removed++;
      } catch {}
    }
  }
  if (removed) log('pruned old sessions:', removed, '(keep', KEEP_SESSIONS_PER_DIR, 'per dir)');
}

export function computeArgSummary(args) {
  if (!args) return '';
  let a;
  try {
    a = typeof args === 'string' ? JSON.parse(args) : args;
  } catch {
    return String(args).slice(0, 120);
  }
  if (!a || typeof a !== 'object') return String(a ?? '').slice(0, 140);
  const pick =
    a.command ?? a.file_path ?? a.path ?? a.pattern ?? a.query ?? a.description ?? a.task ??
    a.prompt ?? a.url ?? Object.values(a)[0];
  const one = typeof pick === 'string' ? pick : JSON.stringify(pick ?? '');
  return String(one).replace(/\s+/g, ' ').slice(0, 140);
}

export function recordFileChange(filesChanged, name, args) {
  if (!/^(write|edit|create_file|apply_patch|multi_edit|str_replace_editor)$/i.test(name || '')) return;
  let p = null;
  try {
    const a = typeof args === 'string' ? JSON.parse(args) : args;
    p = a?.file_path ?? a?.path ?? a?.filename ?? null;
  } catch {}
  if (p && !filesChanged.includes(p)) filesChanged.push(p);
}

export class DshRuntime {
  constructor({ log = defaultLog } = {}) {
    this.log = log;
    this.proc = null;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.initialized = false;
    this.cwd = null;
    this.sessionId = null;
    this.activeConfigSig = '';
    this.listeners = new Set();
    this.questionHandler = null;
  }

  _configSignature(cfg) {
    return `${cfg.dshBin}|${cfg.provider}|${cfg.model}|${cfg.reasoningEffort}|${cfg.permissionMode}`;
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(type, payload) {
    for (const fn of this.listeners) {
      try {
        fn(type, payload);
      } catch (e) {
        this.log('listener error', e.message);
      }
    }
  }

  async start(cwd) {
    const want = cwd ?? process.cwd();
    const cfg = getEffectiveRuntimeConfig();
    const sig = this._configSignature(cfg);
    if (this.proc && this.cwd === want && this.activeConfigSig === sig) return;
    if (this.proc) {
      this.log('cwd/config changed；重启 runtime');
      await this.shutdown();
    }
    this.cwd = want;
    this.sessionId = null;
    this.activeConfigSig = sig;
    this.log('starting dsh sdk runtime… bin=', cfg.dshBin, 'cwd=', want, 'permission=', cfg.permissionMode);
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cfg.dshBin);
    this.proc = spawn(cfg.dshBin, ['--profile', 'sdk'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: want,
      shell: useShell,
      // POSIX 下让 dsh 拥有独立进程组，取消时可一次性清理 dsh 及其 bash/测试子进程树
      detached: process.platform !== 'win32',
      env: { ...process.env, DSH_PERMISSION_MODE: cfg.permissionMode },
    });
    if (this.proc.pid) {
      this.emit('runtime-started', { pid: this.proc.pid });
    }

    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.on('data', (d) => this.log('[dsh stderr]', d.toString().slice(0, 800)));
    this.proc.on('error', (err) => {
      this.log('dsh spawn error:', err.message);
      this.proc = null;
      this.initialized = false;
      for (const { reject } of this.pending.values()) reject(new Error('DSH 启动失败: ' + err.message));
      this.pending.clear();
    });
    this.proc.on('exit', (code) => {
      this.log('dsh exited code=', code);
      this.proc = null;
      this.initialized = false;
      for (const { reject } of this.pending.values()) reject(new Error('DSH 进程已退出'));
      this.pending.clear();
      this.emit('runtime-exit', { code });
    });
  }

  _onData(d) {
    this.buf += d.toString();
    const lines = this.buf.split('\n');
    this.buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      this._onRequest(msg);
      return;
    }
    if (msg.method) this._onNotification(msg);
  }

  async _onRequest(msg) {
    const reply = (result) => this._write({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => this._write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

    if (msg.method === 'user-question/ask') {
      this.log('user-question/ask', JSON.stringify(msg.params).slice(0, 500));
      try {
        const answer = this.questionHandler
          ? await this.questionHandler(msg.params)
          : { cancelled: true };
        reply(answer);
      } catch (e) {
        fail(-32603, e.message);
      }
      return;
    }
    this.log('unsupported request:', msg.method, JSON.stringify(msg.params ?? {}).slice(0, 600));
    fail(-32601, 'unsupported request: ' + msg.method);
  }

  _onNotification(msg) {
    const { method, params } = msg;
    if (method === 'session.event') {
      this.emit('session-event', params);
    } else if (method === 'session.status') {
      this.emit('status', params);
    } else if (method === 'subagent.started' || method === 'subagent.finished') {
      this.log('subagent event (should not happen):', method);
    } else if (method === 'user-question.cancelled') {
      this.emit('question-cancelled', params);
    }
  }

  _write(obj) {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, timeoutMs = 120000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const wrap = (fn) => (val) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        fn(val);
      };
      this.pending.set(id, { resolve: wrap(resolve), reject: wrap(reject) });
      this._write({ jsonrpc: '2.0', id, method, params });
      if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = null;
          if (this.pending.has(id)) {
            this.pending.delete(id);
            reject(new Error(`请求超时: ${method}`));
          }
        }, timeoutMs);
      }
    });
  }

  newSessionId(cwd) {
    const h = createHash('sha1').update(cwd).digest('hex').slice(0, 6);
    return `dsh-${h}-${Date.now().toString(36)}-${randomUUID().replace(/-/g, '').slice(0, 4)}`;
  }

  async ensureInit(cwd) {
    await this.start(cwd);
    if (this.initialized) return;
    const cfg = getEffectiveRuntimeConfig();
    const initParams = {
      cwd: cwd ?? process.cwd(),
      provider: cfg.provider,
      model: cfg.model,
      capabilities: { userQuestions: true },
    };
    if (cfg.reasoningEffort) {
      initParams.reasoningEffort = cfg.reasoningEffort;
    }
    const r = await this.request('initialize', initParams, 60000);
    this.log(
      'initialized:',
      JSON.stringify(r),
      'provider=', cfg.provider,
      'model=', cfg.model,
      'effort=', cfg.reasoningEffort || '(default)',
      'permission=', cfg.permissionMode,
    );
    this.initialized = true;
  }

  async prompt(cwd, text, { sessionId, resume } = {}) {
    await this.ensureInit(cwd);
    const sid = sessionId || this.newSessionId(cwd);
    if (resume) {
      const alreadyOpen = this.proc && this.sessionId === sid;
      if (!alreadyOpen) {
        try {
          await this.request('session/resume', { sessionId: sid }, 30000);
          this.log('session resumed:', sid);
        } catch (e) {
          if (/already open|already exists/i.test(e.message)) {
            this.log('session already open, no resume needed:', sid);
          } else {
            this.log('session resume failed:', sid, e.message);
            throw new Error(`续不上会话 ${sid}：${e.message}`);
          }
        }
      }
    } else {
      this.log('new session:', sid);
    }
    this.sessionId = sid;
    const r = await this.request('session/query', {
      sessionId: sid,
      contentBlocks: [{ type: 'text', text }],
    }, 60000);
    return { ...(r || {}), sessionId: sid };
  }

  async wait(timeoutMs = 0) {
    if (!this.proc || !this.sessionId) return null;
    return this.request('session/wait', { sessionId: this.sessionId }, timeoutMs);
  }

  async shutdown({ force = false } = {}) {
    const proc = this.proc;
    if (!proc) return;
    const dshPid = proc.pid;
    try {
      await this.request('shutdown', {}, force ? 1500 : 5000);
    } catch {}

    this.proc = null;
    this.initialized = false;
    this.sessionId = null;

    if (proc.exitCode === null && !proc.killed) {
      if (process.platform !== 'win32' && dshPid) {
        killPidBestEffort(dshPid, 'SIGTERM', { processGroup: true });
      } else {
        try { proc.kill(); } catch {}
      }

      // 等最多 800ms 让子进程自然退出，不退则强制 SIGKILL / taskkill 清理整个进程树
      await new Promise((resolve) => {
        if (proc.exitCode !== null) return resolve();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        proc.once('exit', finish);
        const timer = setTimeout(() => {
          if (dshPid && isPidAlive(dshPid)) {
            killPidBestEffort(dshPid, 'SIGKILL', { processGroup: true });
          }
          finish();
        }, 800);
      });
    }
  }
}

const MAX_OUTPUT_BLOCKS = 40;
const MAX_OUTPUT_CHARS = 32 * 1024;
const MAX_THINKING_BLOCKS = 40;
const MAX_THINKING_CHARS = 80 * 1024;
const MAX_BLOB_FIELD_CHARS = 64 * 1024;

function trimWindow(arr, maxBlocks, maxChars) {
  while (arr.length > maxBlocks) arr.shift();
  let total = 0;
  for (let i = 0; i < arr.length; i++) total += arr[i].length;
  while (arr.length > 1 && total > maxChars) {
    total -= arr.shift().length;
  }
  if (arr.length === 1 && arr[0].length > maxChars) {
    arr[0] = '…' + arr[0].slice(-maxChars);
  }
}

function capBlobField(str, maxChars = MAX_BLOB_FIELD_CHARS) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars) + `\n…（已截断，原长 ${s.length} 字符）`;
}

/**
 * 共享 RunModel：把 DSH 事件流规约成内存态，可直接序列化为 state.json 与 blobs.json。
 */
export class RunModel {
  constructor({ runId, task, sessionId, cwd, conversationId = '', pid = process.pid } = {}) {
    this.runId = runId || 'run-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 4);
    this.pid = pid;
    this.dshPid = null;
    this.conversationId = conversationId || '';
    this.status = 'idle'; // idle | running | waiting-answer | done | error | cancelled
    this.task = task || '';
    this.title = null;
    this.sessionId = sessionId || null;
    this.cwd = cwd || process.cwd();
    this.steps = [];
    this.output = [];
    this.thinking = [];
    this.thinkingChars = 0;
    this.pendingQuestion = null;
    this.result = null;
    this.error = null;
    this.startedAt = null;
    this.endedAt = null;
    this.filesChanged = [];
    this.tokens = null;
    this.permission = null;
    this.rev = 0;
    this.updatedAt = Date.now();
    this.toolByCallId = new Map();
    this.toolCount = 0;
    this.failedToolCount = 0;
  }

  reset({ runId, task, sessionId, cwd, conversationId, pid }) {
    this.runId = runId;
    if (pid !== undefined) this.pid = pid;
    this.dshPid = null;
    if (conversationId !== undefined) this.conversationId = conversationId || '';
    this.status = 'running';
    this.task = task;
    this.title = null;
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.startedAt = Date.now();
    this.endedAt = null;
    this.steps = [{ kind: 'step', text: '已接收任务', done: true, at: Date.now() }];
    this.output = [];
    this.thinking = [];
    this.thinkingChars = 0;
    this.pendingQuestion = null;
    this.result = null;
    this.error = null;
    this.filesChanged = [];
    this.tokens = null;
    this.permission = null;
    this.toolByCallId.clear();
    this.toolCount = 0;
    this.failedToolCount = 0;
    this.rev++;
    this.updatedAt = Date.now();
  }

  applyEvent(type, payload, { onTurnEnd } = {}) {
    if (type === 'session-event') {
      const ev = payload?.event ?? payload;
      if (!ev || ev.type === undefined) return false;
      const evSid = payload?.sessionId ?? ev.sessionId ?? ev.data?.sessionId;
      if (evSid && this.sessionId && evSid !== this.sessionId) return false;

      switch (ev.type) {
        case 'turn/start':
          this.status = 'running';
          this.startedAt ??= Date.now();
          break;
        case 'turn/end': {
          this.endedAt = Date.now();
          const reasonObj = ev.data?.reason && typeof ev.data.reason === 'object' ? ev.data.reason : null;
          const turnErr = ev.data?.error ?? reasonObj?.error ?? ev.data?.message;
          const stopReason = ev.data?.stopReason ?? (typeof ev.data?.reason === 'string' ? ev.data.reason : reasonObj?.kind);
          const badStop = Boolean(stopReason && !['completed', 'stop', 'end_turn', 'max-tokens'].includes(stopReason));
          const isErr = Boolean(turnErr) || ev.data?.status === 'error' || badStop;
          if (isErr) {
            this.status = 'error';
            this.error = typeof turnErr === 'string'
              ? turnErr
              : (turnErr?.message ?? (stopReason ? `turn ended (${stopReason}): ${JSON.stringify(ev.data)}` : JSON.stringify(ev.data)));
          } else if (this.status === 'running') {
            this.status = 'done';
          }
          if (!this.result && this.output.length) this.result = this.output[this.output.length - 1];
          if (onTurnEnd) onTurnEnd();
          break;
        }
        case 'step/start':
          this.steps.push({ kind: 'step', turn: ev.data?.turn, n: ev.data?.step, at: ev.time ?? Date.now(), done: false });
          break;
        case 'step/end': {
          if (ev.data?.error) {
            const stepErr = ev.data.error;
            this.error = typeof stepErr === 'string'
              ? stepErr
              : (stepErr?.message ?? JSON.stringify(stepErr));
          }
          for (let i = this.steps.length - 1; i >= 0; i--) {
            const s = this.steps[i];
            if (s.kind === 'step' && s.n === ev.data?.step && !s.done) {
              s.done = true;
              s.durationMs = (ev.time ?? Date.now()) - s.at;
              break;
            }
          }
          break;
        }
        case 'tool/call': {
          const name = ev.data?.name ?? 'tool';
          const args = ev.data?.arguments ?? '';
          const row = {
            kind: 'tool',
            callId: ev.data?.callId,
            name,
            args,
            argSummary: computeArgSummary(args),
            at: ev.time ?? Date.now(),
            done: false,
          };
          this.steps.push(row);
          if (row.callId) this.toolByCallId.set(row.callId, row);
          this.toolCount++;
          recordFileChange(this.filesChanged, name, args);
          break;
        }
        case 'tool/result': {
          const callId = ev.data?.toolCallId ?? ev.data?.message?.toolCallId;
          const row = callId ? this.toolByCallId.get(callId) : null;
          if (row) {
            const m = ev.data?.message;
            const wasErr = Boolean(row.isError);
            row.result = (m?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
            row.isError = Boolean(m?.isError);
            if (row.isError && !wasErr) this.failedToolCount++;
            row.done = true;
            if (!row.durationMs) row.durationMs = (ev.time ?? Date.now()) - row.at;
          }
          break;
        }
        case 'job/settled': {
          const callId = ev.data?.toolCall?.callId;
          const row = callId ? this.toolByCallId.get(callId) : null;
          if (row) {
            if (ev.data?.startedAt && ev.data?.finishedAt) row.durationMs = ev.data.finishedAt - ev.data.startedAt;
            if (ev.data?.detail) row.detail = ev.data.detail;
          }
          break;
        }
        case 'assistant/message': {
          for (const b of ev.data?.message?.content ?? []) {
            if (b.type === 'text' && b.text) {
              this.output.push(b.text);
              trimWindow(this.output, MAX_OUTPUT_BLOCKS, MAX_OUTPUT_CHARS);
              this.result = b.text;
            } else if (b.type === 'reasoning' && b.text) {
              this.thinking.push(b.text);
              this.thinkingChars += b.text.length;
              trimWindow(this.thinking, MAX_THINKING_BLOCKS, MAX_THINKING_CHARS);
            }
          }
          if (ev.data?.usage) this.tokens = ev.data.usage;
          break;
        }
        case 'permission/preset':
          this.permission = { ...(this.permission ?? {}), preset: ev.data?.preset };
          break;
        case 'sandbox/mode':
          this.permission = { ...(this.permission ?? {}), sandbox: ev.data?.mode };
          break;
        case 'approval/policy':
          this.permission = { ...(this.permission ?? {}), approval: ev.data?.policy };
          break;
        case 'session/title':
          this.title = ev.data?.title ?? this.title;
          break;
        default:
          break;
      }
      this.rev++;
      this.updatedAt = Date.now();
      return true;
    }

    if (type === 'status') {
      if (payload?.sessionId && this.sessionId && payload.sessionId !== this.sessionId) return false;
      if (payload.status === 'idle' && this.status === 'running') {
        this.status = 'done';
        this.endedAt ??= Date.now();
        this.rev++;
        this.updatedAt = Date.now();
        return true;
      }
    }
    return false;
  }

  tailOutput(maxBytes = 12288) {
    if (!this.output.length) return [];
    const out = [];
    let total = 0;
    for (let i = this.output.length - 1; i >= 0 && out.length < 20; i--) {
      const blk = this.output[i];
      if (!blk) continue;
      if (total + blk.length > maxBytes) {
        if (out.length === 0) out.push('…' + blk.slice(-maxBytes));
        break;
      }
      out.push(blk);
      total += blk.length;
    }
    out.reverse();
    return out;
  }

  toCompactState(opts = {}) {
    const hasLimit = opts.stepsLimit !== undefined && opts.stepsLimit !== null;
    const totalSteps = this.steps.length;
    const sliced = hasLimit
      ? this.steps.slice(Math.max(0, totalSteps - Math.max(1, Math.min(2000, Number(opts.stepsLimit) || 80))))
      : this.steps;
    return {
      runId: this.runId,
      pid: this.pid,
      dshPid: this.dshPid,
      conversationId: this.conversationId,
      status: this.status,
      task: this.task,
      title: this.title,
      sessionId: this.sessionId,
      cwd: this.cwd,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      steps: sliced.map((r) =>
        r.kind === 'tool'
          ? {
              kind: 'tool',
              callId: r.callId,
              name: r.name,
              argSummary: r.argSummary ?? computeArgSummary(r.args),
              argsPreview: String(r.args ?? '').slice(0, 300),
              hasMore: String(r.args ?? '').length > 300 || Boolean(r.result),
              resultChars: (r.result ?? '').length,
              isError: Boolean(r.isError),
              done: Boolean(r.done),
              durationMs: r.durationMs,
              at: r.at,
            }
          : r,
      ),
      totalSteps,
      totalTools: this.toolCount,
      failedTools: this.failedToolCount,
      output: this.tailOutput(12288),
      thinkingCount: this.thinking.length,
      thinkingChars: this.thinkingChars,
      pendingQuestion: this.pendingQuestion,
      result: this.result,
      error: this.error,
      filesChanged: this.filesChanged,
      tokens: this.tokens,
      permission: this.permission,
      rev: this.rev,
      updatedAt: this.updatedAt,
      elapsedMs: this.startedAt ? (this.endedAt ?? Date.now()) - this.startedAt : 0,
    };
  }

  toBlobs() {
    const details = {};
    for (const r of this.steps) {
      if (r.kind === 'tool' && r.callId) {
        details[r.callId] = {
          name: r.name,
          args: capBlobField(r.args ?? ''),
          result: capBlobField(r.result ?? ''),
          isError: Boolean(r.isError),
        };
      }
    }
    return {
      runId: this.runId,
      details,
      thinking: this.thinking,
      thinkingCount: this.thinking.length,
      thinkingChars: this.thinkingChars,
      updatedAt: this.updatedAt,
    };
  }
}
