import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  listRuns,
  readRunState,
  readRunStateWithMeta,
  readRunBlobs,
  writeRunState,
  writeAnswer,
  writeCancel,
  markRunCancelled,
  reconcileStaleRun,
  touchPanelHeartbeat,
} from '../../state-store.mjs';
import { isPidAlive, signalCancelProcess } from '../../dsh-runtime.mjs';
import {
  getFullSettingsSnapshot,
  saveRuntimeSettings,
  syncProviderFromDesktop,
  manageSdkPlugin,
  setCredentialInDshEnv,
} from '../../dsh-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readAsset = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');

function compactSummary(r) {
  return {
    runId: r.runId,
    conversationId: r.conversationId || '',
    status: r.status,
    title: r.title || null,
    task: String(r.task || '').replace(/\s+/g, ' ').slice(0, 80),
    startedAt: r.startedAt || r.updatedAt || 0,
    endedAt: r.endedAt || null,
    rev: r.rev || 0,
  };
}

function sliceSteps(state, stepsLimit) {
  if (!state) return null;
  const limit = Math.max(1, Math.min(2000, Number(stepsLimit) || 80));
  const steps = Array.isArray(state.steps) ? state.steps : [];
  const totalSteps = state.totalSteps ?? steps.length;
  const sliced = steps.length > limit ? steps.slice(steps.length - limit) : steps;
  return {
    ...state,
    steps: sliced,
    totalSteps,
    elapsedMs: state.startedAt ? (state.endedAt ?? Date.now()) - state.startedAt : (state.elapsedMs ?? 0),
  };
}

function createApiHandlers(getDefaultConvId = () => '') {
  return {
    getState(data = {}) {
      touchPanelHeartbeat();
      const convId = String(data.conversationId || getDefaultConvId() || '');
      const requestedScope = data.scope === 'all' ? 'all' : 'conv';
      const stepsLimit = Math.max(1, Math.min(2000, Number(data.stepsLimit) || 80));

      const allRuns = listRuns({ limit: 30 }).map((r) =>
        reconcileStaleRun(r, { isPidAliveFn: isPidAlive, graceMs: 5000 }),
      );
      const convRuns = convId ? allRuns.filter((r) => r.conversationId === convId) : [];
      const useConv = requestedScope === 'conv' && convRuns.length > 0;
      const visibleRuns = useConv ? convRuns : allRuns;
      const effectiveScope = useConv ? 'conv' : 'all';

      let activeMeta = null;
      let activeState = null;
      const requestedRunId = data.runId ? String(data.runId) : '';
      if (requestedRunId) {
        activeMeta = readRunStateWithMeta(requestedRunId);
        activeState = activeMeta?.data ?? null;
      }
      if (!activeState) {
        const pick = convRuns[0] ?? allRuns[0] ?? null;
        if (pick) {
          activeMeta = readRunStateWithMeta(pick.runId);
          activeState = activeMeta?.data ?? pick;
        }
      }
      if (activeState) {
        activeState = reconcileStaleRun(activeState, { isPidAliveFn: isPidAlive, graceMs: 5000 });
      }

      const activeRunId = activeState?.runId || '';
      const activeMtime = activeMeta?.mtimeMs ?? activeState?._mtimeMs ?? activeState?.updatedAt ?? 0;
      const runsSig = visibleRuns.map((r) => `${r.runId}:${r.status}:${r.rev ?? 0}`).join(',');
      const etag = `${activeRunId}|${activeMtime}|${runsSig}|${stepsLimit}|${effectiveScope}|${convId}`;

      if (data.etag && data.etag === etag) {
        return {
          unchanged: true,
          etag,
          conversationId: convId,
        };
      }

      return {
        etag,
        conversationId: convId,
        scope: effectiveScope,
        hasConvRuns: convRuns.length > 0,
        totalAllRuns: allRuns.length,
        runs: visibleRuns.map(compactSummary),
        active: sliceSteps(activeState, stepsLimit),
      };
    },

    getDetail(data = {}) {
      const runId = String(data.runId || '');
      const callId = String(data.callId || '');
      if (!runId || !callId) return { callId, name: '', args: '', result: '', isError: false };
      const blobs = readRunBlobs(runId);
      const det = blobs?.details?.[callId];
      if (det) {
        return {
          callId,
          name: det.name ?? '',
          args: det.args ?? '',
          result: det.result ?? '',
          isError: Boolean(det.isError),
        };
      }
      return { callId, name: '', args: '', result: '', isError: false };
    },

    getThinking(data = {}) {
      const runId = String(data.runId || '');
      if (!runId) return { runId: '', thinking: [], thinkingCount: 0, thinkingChars: 0 };
      const blobs = readRunBlobs(runId);
      return {
        runId,
        thinking: Array.isArray(blobs?.thinking) ? blobs.thinking : [],
        thinkingCount: blobs?.thinkingCount ?? 0,
        thinkingChars: blobs?.thinkingChars ?? 0,
      };
    },

    postAnswer(data = {}) {
      const runId = String(data.runId || '');
      const requestId = String(data.requestId || '');
      const answers = Array.isArray(data.answers) ? data.answers : [];
      if (!requestId) return { ok: false, error: 'missing requestId' };
      writeAnswer(requestId, { runId, answers });

      if (runId) {
        const st = readRunState(runId);
        if (st && st.pendingQuestion?.requestId === requestId) {
          st.pendingQuestion = null;
          if (st.status === 'waiting-answer') st.status = 'running';
          st.rev = (st.rev || 0) + 1;
          st.updatedAt = Date.now();
          writeRunState(st, { immediate: true });
        }
      }
      return { ok: true };
    },

    postCancel(data = {}) {
      const runId = String(data.runId || '');
      if (!runId) return { ok: false, error: 'missing runId' };
      const st = readRunState(runId);
      writeCancel(runId);
      signalCancelProcess(st?.pid, { dshPid: st?.dshPid });
      const updated = markRunCancelled(runId);
      return { ok: true, status: updated?.status || 'cancelled' };
    },

    getSettings() {
      try {
        return { ok: true, ...getFullSettingsSnapshot() };
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    },

    postSettings(data = {}) {
      try {
        return saveRuntimeSettings(data);
      } catch (e) {
        return { ok: false, error: e?.message || String(e), statusCode: 400 };
      }
    },

    postSyncProvider(data = {}) {
      try {
        return syncProviderFromDesktop(data.providerId);
      } catch (e) {
        return { ok: false, error: e?.message || String(e), statusCode: 400 };
      }
    },

    async postPlugin(data = {}) {
      try {
        return await manageSdkPlugin(data);
      } catch (e) {
        return { ok: false, error: e?.message || String(e), statusCode: 400 };
      }
    },

    postCredential(data = {}) {
      try {
        return setCredentialInDshEnv(data.ref, data.value);
      } catch (e) {
        return { ok: false, error: e?.message || String(e), statusCode: 400 };
      }
    },
  };
}

let sdk = null;
try {
  sdk = await import('sidecar_sdk');
} catch {
  sdk = null;
}

if (sdk?.SidecarApp && sdk?.Response) {
  const { SidecarApp, Response } = sdk;
  const app = new SidecarApp();
  const handlers = createApiHandlers(() => app.config?.conversationId || '');

  app.page('/', () => readAsset('index.html'));
  app.api('/styles.css', () => new Response(readAsset('styles.css'), { contentType: 'text/css' }), 'GET');
  app.api('/app.js', () => new Response(readAsset('app.js'), { contentType: 'application/javascript' }), 'GET');
  app.api('/api/state', (data) => handlers.getState(data), 'GET');
  app.api('/api/detail', (data) => handlers.getDetail(data), 'GET');
  app.api('/api/thinking', (data) => handlers.getThinking(data), 'GET');
  app.api('/api/answer', (data) => handlers.postAnswer(data), 'POST');
  app.api('/api/cancel', (data) => handlers.postCancel(data), 'POST');
  app.api('/api/settings', () => handlers.getSettings(), 'GET');
  app.api('/api/settings', (data) => handlers.postSettings(data), 'POST');
  app.api('/api/settings/sync-provider', (data) => handlers.postSyncProvider(data), 'POST');
  app.api('/api/settings/plugin', (data) => handlers.postPlugin(data), 'POST');
  app.api('/api/settings/credential', (data) => handlers.postCredential(data), 'POST');
  app.run();
} else {
  // Standalone node:http fallback for local automated testing outside Antigravity
  const handlers = createApiHandlers(() => '');
  let port = Number(process.env.PORT || 0);
  const idx = process.argv.indexOf('--port');
  if (idx !== -1 && process.argv[idx + 1]) port = Number(process.argv[idx + 1]);

  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  };

  const readJsonBody = (req) =>
    new Promise((resolve) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
      });
    });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const query = Object.fromEntries(u.searchParams.entries());
    try {
      if (req.method === 'GET' && u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(readAsset('index.html'));
      } else if (req.method === 'GET' && u.pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(readAsset('styles.css'));
      } else if (req.method === 'GET' && u.pathname === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(readAsset('app.js'));
      } else if (req.method === 'GET' && u.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end('');
      } else if (req.method === 'GET' && u.pathname === '/api/state') {
        sendJson(res, 200, handlers.getState(query));
      } else if (req.method === 'GET' && u.pathname === '/api/detail') {
        sendJson(res, 200, handlers.getDetail(query));
      } else if (req.method === 'GET' && u.pathname === '/api/thinking') {
        sendJson(res, 200, handlers.getThinking(query));
      } else if (req.method === 'POST' && u.pathname === '/api/answer') {
        sendJson(res, 200, handlers.postAnswer(await readJsonBody(req)));
      } else if (req.method === 'POST' && u.pathname === '/api/cancel') {
        sendJson(res, 200, handlers.postCancel(await readJsonBody(req)));
      } else if (req.method === 'GET' && u.pathname === '/api/settings') {
        sendJson(res, 200, handlers.getSettings());
      } else if (req.method === 'POST' && u.pathname === '/api/settings') {
        const r = handlers.postSettings(await readJsonBody(req));
        sendJson(res, r.statusCode || 200, r);
      } else if (req.method === 'POST' && u.pathname === '/api/settings/sync-provider') {
        const r = handlers.postSyncProvider(await readJsonBody(req));
        sendJson(res, r.statusCode || 200, r);
      } else if (req.method === 'POST' && u.pathname === '/api/settings/plugin') {
        const r = await handlers.postPlugin(await readJsonBody(req));
        sendJson(res, r.statusCode || 200, r);
      } else if (req.method === 'POST' && u.pathname === '/api/settings/credential') {
        const r = handlers.postCredential(await readJsonBody(req));
        sendJson(res, r.statusCode || 200, r);
      } else {
        sendJson(res, 404, { error: 'Not found' });
      }
    } catch (e) {
      sendJson(res, 500, { error: e?.message || String(e) });
    }
  });

  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    process.stdout.write(`LISTENING ${addr.port}\n`);
  });
}
