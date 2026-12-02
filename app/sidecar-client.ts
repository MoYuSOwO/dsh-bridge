// app/sidecar-client.ts —— Antigravity 原生 Sidecar 前端客户端。
// 复用 render.ts 进行增量 DOM 更新；通过 window.sidecar?.fetch 与 main.mjs 通信。
import { renderState, fmtClock, type State, type Actions, type RunSummary, type RenderOpts } from './render';
import { SettingsController, type SettingsSnapshot } from './settings-ui';

declare global {
  interface Window {
    sidecar?: {
      conversationId?: string;
      fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      agent?: {
        sendMessage?: (text: string) => Promise<unknown>;
      };
    };
  }
}

const root = document.getElementById('root') as HTMLElement;

// 顶栏（任务 / ⚙ 设置）+ 两个独立容器，切换视图时不丢失任务面板展开状态
root.innerHTML =
  '<div class="topbar">' +
    '<div class="topbar-tabs">' +
      '<button class="top-tab active" data-view="task">任务</button>' +
      '<button class="top-tab" data-view="settings">⚙ 设置</button>' +
    '</div>' +
    '<span class="topbar-badge mono" data-topbar-badge></span>' +
  '</div>' +
  '<div id="task-view" class="view-pane"></div>' +
  '<div id="settings-view" class="view-pane" hidden></div>';

const taskRoot = document.getElementById('task-view') as HTMLElement;
const settingsRoot = document.getElementById('settings-view') as HTMLElement;
const topbarBadge = root.querySelector('[data-topbar-badge]') as HTMLElement;
let activeView: 'task' | 'settings' = 'task';

let state: State | null = null;
let runs: RunSummary[] = [];
let scope: 'conv' | 'all' = 'conv';
let hasConvRuns = false;
let totalAllRuns = 0;
let selectedRunId: string | null = null;
let knownRunIds = new Set<string>();
let lastEtag = '';
let stepsLimit = 80;
let elapsedTimer: number | null = null;
let pollTimer: number | null = null;
let inFlight = false;

const isHidden = () => document.hidden || window.innerWidth === 0 || window.innerHeight === 0;

function getConversationId(): string {
  if (window.sidecar?.conversationId) return String(window.sidecar.conversationId);
  try {
    const u = new URL(window.location.href);
    return u.searchParams.get('conversationId') || '';
  } catch {
    return '';
  }
}

async function apiFetch(url: string, init?: RequestInit): Promise<any> {
  const fn = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window);
  const res = await fn(url, init);
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    if (parsed && typeof parsed === 'object' && 'error' in parsed) return parsed;
    throw new Error(`HTTP ${res.status}`);
  }
  return parsed;
}

// ── 主题同步：通过临时 probe 元素解析 --background（支持 rgb() 与 color(srgb ...)）
function parseComputedColor(val: string): [number, number, number] | null {
  const v = val.trim();
  if (!v) return null;
  const srgb = v.match(/color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
  if (srgb) {
    return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255];
  }
  const rgb = v.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

function syncScheme() {
  try {
    const parent = document.body || document.documentElement;
    if (!parent) return;
    const probe = document.createElement('span');
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;color:var(--background, #f7f7f8)';
    parent.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    const rgb = parseComputedColor(computed);
    if (!rgb) return;
    const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  } catch {}
}

syncScheme();
const styleObserver = new MutationObserver(() => syncScheme());
styleObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

// ── 渲染与计时器
function paint() {
  const opts: RenderOpts = {
    runs,
    scope,
    hasConvRuns,
    totalAllRuns,
    canSendToAgent: Boolean(window.sidecar?.agent?.sendMessage),
  };
  renderState(taskRoot, state, actions, opts);
}

function updateTopbarBadge(snap: SettingsSnapshot) {
  if (!topbarBadge || !snap?.current) return;
  const parts = [snap.current.model || snap.current.provider];
  if (snap.current.preset) parts.push(snap.current.preset);
  topbarBadge.textContent = parts.filter(Boolean).join(' · ');
  topbarBadge.title = `provider=${snap.current.provider} model=${snap.current.model} effort=${snap.current.reasoningEffort || 'default'} permission=${snap.current.permissionMode}`;
}

const settingsCtrl = new SettingsController(settingsRoot, {
  fetchSettings: () => apiFetch('/api/settings'),
  saveSettings: (payload) =>
    apiFetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  syncProvider: (providerId) =>
    apiFetch('/api/settings/sync-provider', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId }),
    }),
  managePlugin: (payload) =>
    apiFetch('/api/settings/plugin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  setCredential: (ref, value) =>
    apiFetch('/api/settings/credential', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref, value }),
    }),
  onSnapshot: updateTopbarBadge,
});

function setView(view: 'task' | 'settings') {
  activeView = view;
  taskRoot.hidden = view !== 'task';
  settingsRoot.hidden = view !== 'settings';
  root.querySelectorAll('.top-tab').forEach((el) => {
    el.classList.toggle('active', (el as HTMLElement).dataset.view === view);
  });
  if (view === 'settings') {
    void settingsCtrl.load();
  } else {
    void refresh(false);
  }
}

root.querySelector('.topbar-tabs')?.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement | null)?.closest('.top-tab') as HTMLElement | null;
  if (!btn) return;
  const v = btn.dataset.view === 'settings' ? 'settings' : 'task';
  if (v !== activeView) setView(v);
});

function syncElapsedTimer() {
  const running = state?.status === 'running' && Boolean(state.startedAt) && !state.endedAt;
  if (running && elapsedTimer === null) {
    elapsedTimer = window.setInterval(() => {
      const el = taskRoot.querySelector('[data-elapsed]');
      if (el && state?.status === 'running' && state.startedAt && !state.endedAt) {
        el.textContent = '(' + fmtClock(Date.now() - state.startedAt) + ')';
      }
    }, 1000);
  } else if (!running && elapsedTimer !== null) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  }
}

const actions: Actions = {
  cancel: () => {
    if (!state?.runId) return;
    const rid = state.runId;
    void apiFetch('/api/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: rid }),
    })
      .then(() => {
        lastEtag = '';
        return refresh(true);
      })
      .catch((e) => {
        console.error('cancel failed', e);
      });
  },
  sendReply: () => {
    const text = state?.result ?? '(无输出)';
    if (window.sidecar?.agent?.sendMessage) {
      void window.sidecar.agent.sendMessage(text).catch((e) => {
        console.error('sendMessage failed', e);
      });
    } else {
      void copyText(text);
    }
  },
  answer: (requestId, answers) => {
    if (!state?.runId) return;
    void apiFetch('/api/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: state.runId, requestId, answers }),
    }).then(() => refresh(true)).catch(() => {});
  },
  copy: (text) => { void copyText(text); },
  detail: async (callId) => {
    if (!state?.runId) return { args: '', result: '', isError: false };
    const q = new URLSearchParams({ runId: state.runId, callId });
    const d = await apiFetch('/api/detail?' + q.toString());
    return { args: d.args ?? '', result: d.result ?? '', isError: Boolean(d.isError) };
  },
  thinking: async () => {
    if (!state?.runId) return [];
    const q = new URLSearchParams({ runId: state.runId });
    const d = await apiFetch('/api/thinking?' + q.toString());
    return Array.isArray(d.thinking) ? d.thinking : [];
  },
  setStepsLimit: (limit: number) => {
    stepsLimit = limit;
    void refresh(true);
  },
  selectRun: (runId: string) => {
    selectedRunId = runId;
    stepsLimit = 80;
    lastEtag = '';
    void refresh(true);
  },
  setScope: (nextScope: 'conv' | 'all') => {
    scope = nextScope;
    selectedRunId = null;
    stepsLimit = 80;
    lastEtag = '';
    void refresh(true);
  },
};

async function refresh(forceFull = false) {
  if (isHidden()) return;
  try {
    const params = new URLSearchParams({
      stepsLimit: String(stepsLimit),
      scope,
    });
    const convId = getConversationId();
    if (convId) params.set('conversationId', convId);
    if (selectedRunId) params.set('runId', selectedRunId);
    if (!forceFull && lastEtag) params.set('etag', lastEtag);

    const data = await apiFetch('/api/state?' + params.toString());
    if (!data) return;
    if (data.unchanged) return;

    lastEtag = data.etag || '';
    const nextRuns: RunSummary[] = Array.isArray(data.runs) ? data.runs : [];
    hasConvRuns = Boolean(data.hasConvRuns);
    totalAllRuns = Number(data.totalAllRuns ?? nextRuns.length);
    if (data.scope === 'conv' || data.scope === 'all') scope = data.scope;

    // 自动切换到新启动/新出现的任务（即使用户之前钉选了旧任务，或新任务 <3.5s 已完成）
    if (knownRunIds.size > 0 && nextRuns.length > 0) {
      const newest = nextRuns[0];
      if (newest && !knownRunIds.has(newest.runId)) {
        knownRunIds = new Set(nextRuns.map((r) => r.runId));
        selectedRunId = null;
        stepsLimit = 80;
        lastEtag = '';
        await refresh(true);
        return;
      }
    }
    knownRunIds = new Set(nextRuns.map((r) => r.runId));
    runs = nextRuns;

    const nextActive = (data.active ?? null) as State | null;
    if (state && nextActive && state.runId !== nextActive.runId) {
      stepsLimit = 80;
    }
    state = nextActive;
    paint();
    syncElapsedTimer();
  } catch (e) {
    console.error('sidecar refresh failed', e);
  }
}

function schedule() {
  if (pollTimer !== null || isHidden()) return;
  const active = state?.status === 'running' || state?.status === 'waiting-answer';
  const delay = active ? 1200 : 3500;
  pollTimer = window.setTimeout(async () => {
    pollTimer = null;
    if (isHidden()) return;
    if (inFlight) { schedule(); return; }
    inFlight = true;
    await refresh();
    inFlight = false;
    schedule();
  }, delay);
}

function wakeAndRefresh() {
  if (isHidden()) {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    return;
  }
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!inFlight) {
    inFlight = true;
    void refresh().finally(() => {
      inFlight = false;
      schedule();
    });
  } else {
    schedule();
  }
}

let wasHidden = isHidden();

function wakeIfVisible() {
  const nowHidden = isHidden();
  if (nowHidden) {
    wasHidden = true;
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    return;
  }
  if (!wasHidden) return;
  wasHidden = false;
  wakeAndRefresh();
}

document.addEventListener('visibilitychange', () => wakeIfVisible());
window.addEventListener('resize', () => wakeIfVisible());
window.addEventListener('focus', () => wakeAndRefresh());

async function main() {
  await refresh(true);
  void settingsCtrl.load(true);
  schedule();
}

main().catch((e) => {
  root.innerHTML = '<div class="error"><span class="error-mark">!</span>面板启动失败：' + String(e?.message ?? e) + '</div>';
});
