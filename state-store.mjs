/**
 * state-store.mjs —— 磁盘态共享状态中心（~/.dsh-bridge 或 DSH_BRIDGE_STATE_DIR）。
 * 供 dsh-run.mjs、server.mjs 与 sidecars/dsh_panel/main.mjs 共用。
 * 所有写入均采用 .tmp + renameSync 原子替换，确保读端永远不会读到半截 JSON。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

export function getStateDir() {
  return process.env.DSH_BRIDGE_STATE_DIR || path.join(os.homedir(), '.dsh-bridge');
}

function getPaths() {
  const base = getStateDir();
  return {
    base,
    runs: path.join(base, 'runs'),
    answers: path.join(base, 'answers'),
    cancels: path.join(base, 'cancels'),
    heartbeat: path.join(base, 'panel-heartbeat'),
  };
}

export function ensureStateDirs() {
  const p = getPaths();
  fs.mkdirSync(p.runs, { recursive: true });
  fs.mkdirSync(p.answers, { recursive: true });
  fs.mkdirSync(p.cancels, { recursive: true });
  return p;
}

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
}

export function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, filePath);
}

// ── 缓存读取（按 mtimeMs:size:ino 失效）
const fileCache = new Map();

function readJsonCached(filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    fileCache.delete(filePath);
    return null;
  }
  const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
  const cached = fileCache.get(filePath);
  if (cached && cached.sig === sig) {
    return cached;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    const entry = { sig, mtimeMs: st.mtimeMs, data };
    fileCache.set(filePath, entry);
    // 限制缓存大小
    if (fileCache.size > 200) {
      const firstKey = fileCache.keys().next().value;
      fileCache.delete(firstKey);
    }
    return entry;
  } catch {
    return null;
  }
}

export function runStatePath(runId) {
  return path.join(getPaths().runs, `${safeId(runId)}.state.json`);
}

export function runBlobsPath(runId) {
  return path.join(getPaths().runs, `${safeId(runId)}.blobs.json`);
}

export function readRunState(runId) {
  if (!runId) return null;
  return readJsonCached(runStatePath(runId))?.data ?? null;
}

export function readRunStateWithMeta(runId) {
  if (!runId) return null;
  return readJsonCached(runStatePath(runId));
}

export function readRunBlobs(runId) {
  if (!runId) return null;
  return readJsonCached(runBlobsPath(runId))?.data ?? null;
}

// ── 节流写入器（每个进程内按 runId 节流，支持 flush 与终态清理）
const stateThrottle = new Map(); // runId -> { timer, lastAt, pending }
const blobsThrottle = new Map();
const TERMINAL_STATUSES = new Set(['done', 'error', 'cancelled']);

function trimThrottleMap(map) {
  if (map.size <= 64) return;
  for (const [k, v] of map.entries()) {
    if (!v.timer && !v.pending) {
      map.delete(k);
      if (map.size <= 32) break;
    }
  }
}

function toStatePayload(runOrModel) {
  return typeof runOrModel?.toCompactState === 'function'
    ? runOrModel.toCompactState()
    : runOrModel;
}

function toBlobsPayload(runOrModel) {
  return typeof runOrModel?.toBlobs === 'function'
    ? runOrModel.toBlobs()
    : {
        runId: runOrModel.runId,
        details: runOrModel.details ?? {},
        thinking: runOrModel.thinking ?? [],
        thinkingCount: runOrModel.thinkingCount ?? (runOrModel.thinking?.length ?? 0),
        thinkingChars: runOrModel.thinkingChars ?? 0,
        updatedAt: runOrModel.updatedAt ?? Date.now(),
      };
}

export function writeRunState(runOrModel, { immediate = false, throttleMs = 250 } = {}) {
  ensureStateDirs();
  const runId = runOrModel?.runId;
  if (!runId) return;
  const target = runStatePath(runId);

  const flushNow = () => {
    const rec = stateThrottle.get(runId);
    if (rec?.timer) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
    const src = rec?.pending ?? runOrModel;
    const payload = toStatePayload(src);
    if (rec) rec.pending = null;
    if (TERMINAL_STATUSES.has(payload?.status)) {
      stateThrottle.delete(runId);
    } else {
      stateThrottle.set(runId, { timer: null, lastAt: Date.now(), pending: null });
      trimThrottleMap(stateThrottle);
    }
    atomicWriteJson(target, payload);
  };

  if (immediate) {
    flushNow();
    return;
  }

  const now = Date.now();
  const rec = stateThrottle.get(runId) ?? { timer: null, lastAt: 0, pending: null };
  rec.pending = runOrModel;
  const elapsed = now - rec.lastAt;
  if (elapsed >= throttleMs && !rec.timer) {
    stateThrottle.set(runId, rec);
    flushNow();
  } else {
    if (!rec.timer) {
      rec.timer = setTimeout(() => {
        flushNow();
      }, Math.max(20, throttleMs - elapsed));
    }
    stateThrottle.set(runId, rec);
  }
}

export function writeRunBlobs(runOrModel, { immediate = false, throttleMs = 500 } = {}) {
  ensureStateDirs();
  const runId = runOrModel?.runId;
  if (!runId) return;
  const target = runBlobsPath(runId);

  const flushNow = () => {
    const rec = blobsThrottle.get(runId);
    if (rec?.timer) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
    const src = rec?.pending ?? runOrModel;
    const payload = toBlobsPayload(src);
    if (rec) rec.pending = null;
    if (TERMINAL_STATUSES.has(src?.status)) {
      blobsThrottle.delete(runId);
    } else {
      blobsThrottle.set(runId, { timer: null, lastAt: Date.now(), pending: null });
      trimThrottleMap(blobsThrottle);
    }
    atomicWriteJson(target, payload);
  };

  if (immediate) {
    flushNow();
    return;
  }

  const now = Date.now();
  const rec = blobsThrottle.get(runId) ?? { timer: null, lastAt: 0, pending: null };
  rec.pending = runOrModel;
  const elapsed = now - rec.lastAt;
  if (elapsed >= throttleMs && !rec.timer) {
    blobsThrottle.set(runId, rec);
    flushNow();
  } else {
    if (!rec.timer) {
      rec.timer = setTimeout(() => {
        flushNow();
      }, Math.max(30, throttleMs - elapsed));
    }
    blobsThrottle.set(runId, rec);
  }
}

export function flushRunWrites(runOrModel) {
  writeRunState(runOrModel, { immediate: true });
  writeRunBlobs(runOrModel, { immediate: true });
}

export function listRuns({ conversationId = '', limit = 30 } = {}) {
  const { runs } = ensureStateDirs();
  let entries;
  try {
    entries = fs.readdirSync(runs, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.state.json')) continue;
    const full = path.join(runs, ent.name);
    const cached = readJsonCached(full);
    if (!cached?.data?.runId) continue;
    items.push({ ...cached.data, _mtimeMs: cached.mtimeMs });
  }
  items.sort((a, b) => (b.startedAt ?? b.updatedAt ?? 0) - (a.startedAt ?? a.updatedAt ?? 0));
  const filtered = conversationId
    ? items.filter((r) => r.conversationId === conversationId)
    : items;
  return filtered.slice(0, Math.max(1, limit));
}

// ── 追问回答文件（answers/<requestId>.json）
export function answerPath(requestId) {
  return path.join(getPaths().answers, `${safeId(requestId)}.json`);
}

export function writeAnswer(requestId, payload) {
  ensureStateDirs();
  atomicWriteJson(answerPath(requestId), {
    requestId,
    ...payload,
    writtenAt: Date.now(),
  });
}

export function waitForAnswerFile(requestId, signal) {
  const { answers } = ensureStateDirs();
  const target = answerPath(requestId);

  const tryRead = () => {
    try {
      if (!fs.existsSync(target)) return null;
      const raw = fs.readFileSync(target, 'utf8');
      const data = JSON.parse(raw);
      try { fs.unlinkSync(target); } catch {}
      return data;
    } catch {
      return null;
    }
  };

  const immediate = tryRead();
  if (immediate) return Promise.resolve(immediate);

  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let poll = null;

    const cleanup = () => {
      if (watcher) { try { watcher.close(); } catch {} watcher = null; }
      if (poll) { clearInterval(poll); poll = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const done = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const onAbort = () => done({ cancelled: true });
    if (signal) {
      if (signal.aborted) return done({ cancelled: true });
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const check = () => {
      const data = tryRead();
      if (data) done(data);
    };

    try {
      watcher = fs.watch(answers, () => check());
      watcher.on('error', () => {});
    } catch {}
    poll = setInterval(check, 250);
  });
}

// ── 取消信号文件（cancels/<runId>.cancel）
export function cancelPath(runId) {
  return path.join(getPaths().cancels, `${safeId(runId)}.cancel`);
}

export function writeCancel(runId) {
  ensureStateDirs();
  atomicWriteJson(cancelPath(runId), { runId, cancelledAt: Date.now() });
}

export function clearCancelFile(runId) {
  try {
    const p = cancelPath(runId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}
}

export function markRunCancelled(runId) {
  if (!runId) return null;
  const st = readRunState(runId);
  if (!st) return null;
  if (st.status === 'running' || st.status === 'waiting-answer') {
    const next = {
      ...st,
      status: 'cancelled',
      pendingQuestion: null,
      endedAt: Date.now(),
      rev: (st.rev || 0) + 1,
      updatedAt: Date.now(),
    };
    writeRunState(next, { immediate: true });
    return next;
  }
  return st;
}

/**
 * 若某条状态仍停留在 running/waiting-answer，但宿主进程 PID 已经死亡且超过宽限期，
 * 自动收敛为 cancelled（若存在取消信号文件）或 error，防止孤儿状态永远卡在“运行中”。
 */
export function reconcileStaleRun(st, { isPidAliveFn, graceMs = 5000 } = {}) {
  if (!st || (st.status !== 'running' && st.status !== 'waiting-answer')) return st;
  if (typeof isPidAliveFn !== 'function') return st;
  if (!Number.isInteger(st.pid) || st.pid <= 0 || st.pid === process.pid) return st;
  const lastAt = st.updatedAt || st.startedAt || 0;
  if (graceMs > 0 && Date.now() - lastAt < graceMs) return st;
  if (isPidAliveFn(st.pid)) return st;

  const hasCancel = fs.existsSync(cancelPath(st.runId));
  if (hasCancel) clearCancelFile(st.runId);
  const next = {
    ...st,
    status: hasCancel ? 'cancelled' : 'error',
    error: hasCancel ? st.error : (st.error || '后台进程已意外终止（未正常退出）'),
    pendingQuestion: null,
    endedAt: st.endedAt || lastAt || Date.now(),
    rev: (st.rev || 0) + 1,
    updatedAt: Date.now(),
  };
  writeRunState(next, { immediate: true });
  return next;
}

export function watchCancel(runId, onCancel) {
  const { cancels } = ensureStateDirs();
  const target = cancelPath(runId);
  if (fs.existsSync(target)) {
    try { fs.unlinkSync(target); } catch {}
    onCancel();
    return () => {};
  }

  let stopped = false;
  let watcher = null;
  let poll = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
    if (poll) { clearInterval(poll); poll = null; }
  };

  const check = () => {
    if (stopped) return;
    if (fs.existsSync(target)) {
      try { fs.unlinkSync(target); } catch {}
      stop();
      onCancel();
    }
  };

  try {
    watcher = fs.watch(cancels, () => check());
    watcher.on('error', () => {});
  } catch {}
  poll = setInterval(check, 250);

  return stop;
}

// ── 面板活跃心跳（panel-heartbeat mtime）
export function touchPanelHeartbeat() {
  const { base, heartbeat } = ensureStateDirs();
  try {
    fs.mkdirSync(base, { recursive: true });
    const now = new Date();
    try {
      fs.utimesSync(heartbeat, now, now);
    } catch {
      fs.writeFileSync(heartbeat, String(Date.now()), 'utf8');
    }
  } catch {}
}

export function isPanelActive(withinMs = 6000) {
  const { heartbeat } = getPaths();
  try {
    const st = fs.statSync(heartbeat);
    return Date.now() - st.mtimeMs <= withinMs;
  } catch {
    return false;
  }
}

// ── 清理旧 run 与过期 answer/cancel 文件
export function pruneRuns(keep = 30) {
  const { runs, answers, cancels } = ensureStateDirs();
  try {
    const stateFiles = fs.readdirSync(runs, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.state.json'))
      .map((e) => {
        const full = path.join(runs, e.name);
        let at = 0;
        try { at = fs.statSync(full).mtimeMs; } catch {}
        return { runId: e.name.replace(/\.state\.json$/, ''), full, at };
      })
      .sort((a, b) => b.at - a.at);

    for (const old of stateFiles.slice(Math.max(1, keep))) {
      try { fs.unlinkSync(old.full); } catch {}
      try { fs.unlinkSync(path.join(runs, `${old.runId}.blobs.json`)); } catch {}
    }
  } catch {}

  const maxAgeMs = 24 * 60 * 60 * 1000;
  const now = Date.now();
  for (const dir of [answers, cancels]) {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile()) continue;
        const full = path.join(dir, e.name);
        try {
          if (now - fs.statSync(full).mtimeMs > maxAgeMs) fs.unlinkSync(full);
        } catch {}
      }
    } catch {}
  }
}
