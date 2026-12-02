// app/render.ts —— 纯渲染：把 bridge 推来的 state 增量更新到 DOM。
// 不碰 MCP，方便用 mock 数据在浏览器里单独预览（app/preview.html）。

export type ToolRow = {
  kind: 'tool';
  name: string;
  args?: string;          // 完整参数（展开时按需取）
  result?: string;        // 完整返回（展开时按需取）
  argSummary?: string;    // 服务端预计算的一行摘要
  argsPreview?: string;   // 轮询包里的摘要
  hasMore?: boolean;
  resultChars?: number;
  isError?: boolean;
  detail?: string;
  durationMs?: number;
  done?: boolean;
  at?: number;
  callId?: string;
};
export type StepRow = { kind: 'step'; turn?: number; n?: number; text?: string; at?: number; done?: boolean; durationMs?: number };
export type Row = StepRow | ToolRow;

export type Question = {
  id: string;
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multi?: boolean;
};

export type State = {
  runId: string;
  status: 'idle' | 'running' | 'waiting-answer' | 'done' | 'error' | 'cancelled';
  task: string;
  title?: string | null;
  sessionId?: string | null;
  cwd?: string;
  steps: Row[];
  totalSteps?: number;
  totalTools?: number;
  failedTools?: number;
  output: string[];
  thinking?: string[];    // 仅 mock/预览直接传数组；实机走 thinkingCount/thinkingChars + 按需拉取
  thinkingCount?: number;
  thinkingChars?: number;
  pendingQuestion: { requestId: string; questions: Question[] } | null;
  result: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  filesChanged?: string[];
  tokens?: any;
  permission?: { preset?: string; sandbox?: string; approval?: string } | null;
  delivered?: boolean;
  rev?: number;
  elapsedMs?: number;
};

export type RunSummary = {
  runId: string;
  conversationId?: string;
  status: State['status'];
  title?: string | null;
  task?: string;
  startedAt?: number;
  endedAt?: number | null;
  rev?: number;
};

export type RenderOpts = {
  runs?: RunSummary[];
  scope?: 'conv' | 'all';
  hasConvRuns?: boolean;
  totalAllRuns?: number;
  canSendToAgent?: boolean;
};

export type Actions = {
  cancel(): void;
  sendReply(): void;
  answer(requestId: string, answers: { id: string; selected: string[]; custom?: string }[]): void;
  copy(text: string): void;
  detail(callId: string): Promise<{ args?: string; result?: string; isError?: boolean }>;
  thinking?: () => Promise<string[]>;
  setStepsLimit?: (limit: number) => void;
  selectRun?: (runId: string) => void;
  setScope?: (scope: 'conv' | 'all') => void;
};

type RegionEls = {
  switcher: HTMLElement;
  head: HTMLElement;
  meta: HTMLElement;
  task: HTMLElement;
  timeline: HTMLElement;
  thinking: HTMLDetailsElement;
  output: HTMLElement;
  result: HTMLElement;
  error: HTMLElement;
  foot: HTMLElement;
  questions: HTMLElement;
};

type UiState = {
  runId: string | null;
  skeletonMounted: boolean;
  emptyMounted: boolean;
  els: RegionEls | null;
  fps: Record<string, string>;
  open: Set<string>;
  showTask: boolean;
  steps: number;
  details: Map<string, { args?: string; result?: string; isError?: boolean }>;
  argCache: Map<string, string>;
  thinkingOpen: boolean;
  thinkingLoaded: boolean;
  thinkingLoading: boolean;
  thinkingCharsLoaded: number;
  thinkingText: string | null;
  questionRequestId: string | null;
};

// ── 小工具
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function fmtDur(ms?: number): string {
  if (!ms || ms < 0) return '';
  if (ms < 1000) return ms + 'ms';
  const s = ms / 1000;
  if (s < 60) return (s < 10 ? s.toFixed(1) : Math.round(s)) + 's';
  const m = Math.floor(s / 60);
  return m + 'm' + String(Math.round(s % 60)).padStart(2, '0') + 's';
}

export function fmtClock(ms?: number): string {
  const t = Math.max(0, Math.floor((ms ?? 0) / 1000));
  const m = Math.floor(t / 60);
  return String(m).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
}

// 极简 markdown：代码块、行内代码、粗体、标题、列表、段落。够面板用，不引依赖。
export function md(src: string): string {
  const blocks = String(src ?? '').split(/```/);
  let out = '';
  blocks.forEach((chunk, i) => {
    if (i % 2 === 1) {
      const firstNl = chunk.indexOf('\n');
      const lang = firstNl > 0 ? chunk.slice(0, firstNl).trim() : '';
      const code = firstNl > 0 ? chunk.slice(firstNl + 1) : chunk;
      out += '<pre class="code"' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '>' + esc(code.replace(/\n$/, '')) + '</pre>';
      return;
    }
    for (const para of chunk.split(/\n{2,}/)) {
      const p = para.trim();
      if (!p) continue;
      if (/^#{1,4}\s/.test(p)) {
        const level = (p.match(/^#+/) ?? ['#'])[0].length;
        out += '<h' + Math.min(level + 2, 6) + '>' + inline(p.replace(/^#+\s*/, '')) + '</h' + Math.min(level + 2, 6) + '>';
        continue;
      }
      const lines = p.split('\n');
      if (lines.every((l) => /^\s*([-*]|\d+\.)\s/.test(l))) {
        const ordered = /^\s*\d+\./.test(lines[0]);
        const items = lines
          .map((l) => l.replace(/^\s*([-*]|\d+\.)\s+/, ''))
          .map((l) => '<li>' + inline(l) + '</li>')
          .join('');
        out += (ordered ? '<ol>' : '<ul>') + items + (ordered ? '</ol>' : '</ul>');
        continue;
      }
      out += '<p>' + inline(lines.join('\n')) + '</p>';
    }
  });
  return out;
}

function inline(s: string): string {
  // 先转义再加行内标记：反过来的话自己生成的 <br> 会被转义成字面量。
  return esc(s)
    .replace(/\n/g, '<br>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}

// 工具行的一行摘要：优先用服务端算好的 argSummary，否则本地按 callId 缓存。
export function argSummary(args?: string): string {
  if (!args) return '';
  let a: any;
  try { a = typeof args === 'string' ? JSON.parse(args) : args; } catch { return String(args).slice(0, 120); }
  if (!a || typeof a !== 'object') return String(a ?? '').slice(0, 140);
  const pick =
    a?.command ?? a?.file_path ?? a?.path ?? a?.pattern ?? a?.query ?? a?.description ?? a?.task ??
    a?.prompt ?? a?.url ?? Object.values(a)[0];
  const one = typeof pick === 'string' ? pick : JSON.stringify(pick ?? '');
  return String(one).replace(/\s+/g, ' ').slice(0, 140);
}

function getToolArgSummary(ui: UiState, row: ToolRow, key: string): string {
  if (row.argSummary !== undefined) return row.argSummary;
  const cached = ui.argCache.get(key);
  if (cached !== undefined) return cached;
  const computed = argSummary(row.args ?? row.argsPreview);
  if (row.done || row.args || row.argsPreview) ui.argCache.set(key, computed);
  return computed;
}

const STATUS_TEXT: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  'waiting-answer': '等你回答',
  done: '完成',
  error: '出错',
  cancelled: '已取消',
};

function getUi(root: HTMLElement): UiState {
  return ((root as any).__ui ??= {
    runId: null,
    skeletonMounted: false,
    emptyMounted: false,
    els: null,
    fps: {},
    open: new Set<string>(),
    showTask: false,
    steps: 80,
    details: new Map(),
    argCache: new Map(),
    thinkingOpen: false,
    thinkingLoaded: false,
    thinkingLoading: false,
    thinkingCharsLoaded: -1,
    thinkingText: null,
    questionRequestId: null,
  } satisfies UiState);
}

function resetRunUi(ui: UiState, runId: string) {
  ui.runId = runId;
  ui.fps = {};
  ui.open.clear();
  ui.showTask = false;
  ui.steps = 80;
  ui.details.clear();
  ui.argCache.clear();
  ui.thinkingOpen = false;
  ui.thinkingLoaded = false;
  ui.thinkingLoading = false;
  ui.thinkingCharsLoaded = -1;
  ui.thinkingText = null;
  ui.questionRequestId = null;
  if (ui.els?.thinking) {
    ui.els.thinking.open = false;
    ui.els.thinking.hidden = true;
    const bodyEl = ui.els.thinking.querySelector('.md');
    if (bodyEl) bodyEl.innerHTML = '';
  }
}

function bindRootEventsOnce(root: HTMLElement) {
  if ((root as any).__delegated) return;
  (root as any).__delegated = true;

  root.addEventListener('click', (e) => {
    const s = (root as any).__state as State | null;
    const actions = (root as any).__actions as Actions | undefined;
    if (!s || !actions) return;
    const ui = getUi(root);
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const qopt = target.closest('.qopt') as HTMLElement | null;
    if (qopt) {
      const multi = qopt.dataset.multi === '1';
      if (multi) qopt.classList.toggle('sel');
      else {
        const group = qopt.parentElement;
        group?.querySelectorAll('.qopt').forEach((x) => x.classList.remove('sel'));
        qopt.classList.add('sel');
      }
      return;
    }

    const actEl = target.closest('[data-act]') as HTMLElement | null;
    if (!actEl) return;
    const act = actEl.dataset.act;

    if (act === 'toggle-tool') {
      const key = (actEl.closest('.tool') as HTMLElement | null)?.dataset.key ?? '';
      if (!key) return;
      if (ui.open.has(key)) {
        ui.open.delete(key);
      } else {
        ui.open.add(key);
        if (!ui.details.has(key)) {
          void actions.detail(key).then((d) => {
            ui.details.set(key, d);
            const cur = (root as any).__state as State | null;
            if (cur && cur.runId === ui.runId) renderState(root, cur, actions);
          }).catch(() => {});
        }
      }
      renderState(root, s, actions);
    } else if (act === 'more-steps') {
      ui.steps += 200;
      if (actions.setStepsLimit) {
        actions.setStepsLimit(ui.steps);
      }
      renderState(root, s, actions);
    } else if (act === 'select-run') {
      const runId = actEl.dataset.runId;
      if (runId && actions.selectRun) actions.selectRun(runId);
    } else if (act === 'toggle-scope') {
      const next = actEl.dataset.next === 'all' ? 'all' : 'conv';
      if (actions.setScope) actions.setScope(next);
    } else if (act === 'toggle-task') {
      ui.showTask = !ui.showTask;
      renderState(root, s, actions);
    } else if (act === 'cancel') {
      actions.cancel();
    } else if (act === 'send') {
      actions.sendReply();
    } else if (act === 'copy-result') {
      actions.copy(s.result ?? '');
    } else if (act === 'copy-sid') {
      actions.copy(s.sessionId ?? '');
    } else if (act === 'submit-answer' && s.pendingQuestion) {
      const pq = s.pendingQuestion;
      const answers = pq.questions.map((q) => {
        const box = root.querySelector('[data-q="' + q.id + '"]');
        const selected = box
          ? Array.from(box.querySelectorAll('.qopt.sel')).map((x) => (x as HTMLElement).dataset.label ?? '')
          : [];
        const custom = (box?.querySelector('.q-input') as HTMLInputElement | null)?.value.trim();
        return { id: q.id, selected, ...(custom ? { custom } : {}) };
      });
      actions.answer(pq.requestId, answers);
    } else if (act === 'skip-answer' && s.pendingQuestion) {
      const pq = s.pendingQuestion;
      actions.answer(pq.requestId, pq.questions.map((q) => ({ id: q.id, selected: [] })));
    }
  });

  // <details> 的 toggle 事件不冒泡，必须在捕获阶段监听。
  root.addEventListener(
    'toggle',
    (e) => {
      const target = e.target as HTMLElement | null;
      if (!target || !target.matches('details.thinking')) return;
      const ui = getUi(root);
      ui.thinkingOpen = (target as HTMLDetailsElement).open;
      const s = (root as any).__state as State | null;
      const actions = (root as any).__actions as Actions | undefined;
      if (s && actions && ui.thinkingOpen) {
        renderState(root, s, actions);
      }
    },
    true,
  );
}

function ensureSkeleton(root: HTMLElement, ui: UiState): RegionEls {
  if (ui.skeletonMounted && ui.els) return ui.els;
  root.innerHTML =
    '<nav class="switcher" hidden></nav>' +
    '<header class="head" hidden></header>' +
    '<div class="meta" hidden></div>' +
    '<section class="task" hidden></section>' +
    '<section class="timeline" hidden></section>' +
    '<details class="thinking" hidden><summary>思考过程<span class="count"></span></summary><div class="md small"></div></details>' +
    '<section class="output" hidden></section>' +
    '<section class="result" hidden></section>' +
    '<section class="error" hidden></section>' +
    '<footer class="foot" hidden></footer>' +
    '<div class="questions-slot" hidden></div>';

  const els: RegionEls = {
    switcher: root.children[0] as HTMLElement,
    head: root.children[1] as HTMLElement,
    meta: root.children[2] as HTMLElement,
    task: root.children[3] as HTMLElement,
    timeline: root.children[4] as HTMLElement,
    thinking: root.children[5] as HTMLDetailsElement,
    output: root.children[6] as HTMLElement,
    result: root.children[7] as HTMLElement,
    error: root.children[8] as HTMLElement,
    foot: root.children[9] as HTMLElement,
    questions: root.children[10] as HTMLElement,
  };
  ui.els = els;
  ui.skeletonMounted = true;
  ui.emptyMounted = false;
  ui.fps = {};
  ui.questionRequestId = null;
  return els;
}

function updateRegion(el: HTMLElement, ui: UiState, key: string, fp: string, html: string | null) {
  if (ui.fps[key] === fp) return;
  ui.fps[key] = fp;
  if (html === null) {
    el.hidden = true;
    if (el.innerHTML) el.innerHTML = '';
  } else {
    el.hidden = false;
    el.innerHTML = html;
  }
}

function fmtTimeShort(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

export function renderState(root: HTMLElement, s: State | null, actions: Actions, opts?: RenderOpts) {
  bindRootEventsOnce(root);
  (root as any).__state = s;
  (root as any).__actions = actions;

  const ui = getUi(root);

  if (!s) {
    if (!ui.emptyMounted) {
      root.innerHTML = '<div class="empty"><div class="empty-mark">◍</div><div>等待任务…</div>' +
        '<div class="empty-hint">Antigravity 派任务后这里显示进度、工具调用和结果</div></div>';
      ui.emptyMounted = true;
      ui.skeletonMounted = false;
      ui.els = null;
      ui.fps = {};
    }
    return;
  }

  if (ui.runId !== s.runId) {
    resetRunUi(ui, s.runId);
  }

  const els = ensureSkeleton(root, ui);
  const st = s.status;
  const elapsed = s.startedAt ? (s.endedAt ?? Date.now()) - s.startedAt : (s.elapsedMs ?? 0);
  const tools = s.steps.filter((r): r is ToolRow => r.kind === 'tool');
  const totalSteps = s.totalSteps ?? s.steps.length;
  const totalTools = s.totalTools ?? tools.length;
  const failed = s.failedTools ?? tools.filter((t) => t.isError).length;

  // ── 任务切换栏
  const runs = opts?.runs ?? [];
  const scope = opts?.scope ?? 'all';
  const hasConvRuns = Boolean(opts?.hasConvRuns);
  const totalAllRuns = opts?.totalAllRuns ?? runs.length;
  const showSwitcher = runs.length > 1 || (hasConvRuns && totalAllRuns > runs.length);
  const switcherFp = showSwitcher
    ? `${s.runId}|${scope}|${hasConvRuns ? 1 : 0}|${totalAllRuns}|` +
      runs.map((r) => `${r.runId}:${r.status}:${r.title ?? ''}:${r.task ?? ''}`).join(',')
    : 'none';
  if (ui.fps.switcher !== switcherFp) {
    if (!showSwitcher) {
      updateRegion(els.switcher, ui, 'switcher', switcherFp, null);
    } else {
      const tabs = runs.slice(0, 10).map((r) => {
        const active = r.runId === s.runId;
        const label = (r.title || r.task || r.runId).replace(/\s+/g, ' ').slice(0, 22);
        const tm = fmtTimeShort(r.startedAt);
        return '<button class="run-tab' + (active ? ' active' : '') + '" data-act="select-run" data-run-id="' + esc(r.runId) + '" title="' + esc(r.task || r.runId) + '">' +
          '<span class="dot st-' + esc(r.status) + '"></span>' +
          '<span class="run-tab-label">' + esc(label) + '</span>' +
          (tm ? '<span class="run-tab-time mono">' + tm + '</span>' : '') +
          '</button>';
      }).join('');
      const scopeBtn = hasConvRuns && totalAllRuns > 0
        ? '<button class="scope-btn" data-act="toggle-scope" data-next="' + (scope === 'conv' ? 'all' : 'conv') + '" title="切换当前对话/全部任务">' +
          (scope === 'conv' ? '本对话' : '全部') + '</button>'
        : '';
      updateRegion(
        els.switcher,
        ui,
        'switcher',
        switcherFp,
        '<div class="switcher-list">' + tabs + '</div>' + scopeBtn,
      );
    }
  }

  // ── 头部
  const canSend = opts?.canSendToAgent !== false;
  const headFp = `${st}|${Boolean(s.result)}|${canSend ? 1 : 0}|${st === 'running' ? 'running' : ''}`;
  if (ui.fps.head !== headFp) {
    ui.fps.head = headFp;
    els.head.hidden = false;
    const hp: string[] = [];
    hp.push('<span class="dot st-' + st + '"></span>');
    hp.push('<span class="status st-' + st + '">' + (STATUS_TEXT[st] ?? esc(st)) + '</span>');
    if (st === 'running') hp.push('<span class="elapsed mono" data-elapsed>(' + fmtClock(elapsed) + ')</span>');
    hp.push('<span class="grow"></span>');
    if (st === 'running' || st === 'waiting-answer') {
      hp.push('<button class="btn ghost" data-act="cancel">停止</button>');
    } else if (s.result) {
      hp.push('<button class="btn ghost" data-act="copy-result" title="复制结果">复制</button>');
      if (canSend) hp.push('<button class="btn primary" data-act="send">发给 Antigravity</button>');
    }
    els.head.innerHTML = hp.join('');
  }

  // ── 元信息
  const metaFp = `${s.sessionId ?? ''}|${s.permission?.sandbox ?? ''}|${s.permission?.approval ?? ''}|${s.cwd ?? ''}`;
  if (ui.fps.meta !== metaFp) {
    const meta: string[] = [];
    if (s.sessionId) {
      meta.push('<button class="chip mono" data-act="copy-sid" title="点击复制；要接着这次会话，下次 dispatch 传 sessionId=' +
        esc(s.sessionId) + '">' + esc(s.sessionId) + '</button>');
    }
    if (s.permission?.sandbox) {
      const full = s.permission.sandbox === 'danger-full-access';
      meta.push('<span class="chip ' + (full ? 'chip-ok' : 'chip-warn') + '" title="sandbox=' +
        esc(s.permission.sandbox) + ' approval=' + esc(s.permission.approval ?? '?') + '">' +
        (full ? '全权' : esc(s.permission.sandbox)) + '</span>');
    }
    if (s.cwd) meta.push('<span class="chip mono cwd" title="' + esc(s.cwd) + '">' + esc(s.cwd) + '</span>');
    updateRegion(els.meta, ui, 'meta', metaFp, meta.length ? meta.join('') : null);
  }

  // ── 任务
  const taskFp = `${s.task ?? ''}|${ui.showTask}|${failed}`;
  if (ui.fps.task !== taskFp) {
    if (!s.task) {
      updateRegion(els.task, ui, 'task', taskFp, null);
    } else {
      const long = s.task.length > 220 || s.task.split('\n').length > 4;
      const shown = ui.showTask || !long ? s.task : s.task.slice(0, 220).replace(/\s+\S*$/, '') + '…';
      const tp: string[] = [];
      tp.push('<div class="sec-label">任务' + (failed ? '<span class="bad">' + failed + ' 个工具失败</span>' : '') + '</div>');
      tp.push('<div class="task-text">' + md(shown) + '</div>');
      if (long) {
        tp.push('<button class="link" data-act="toggle-task">' + (ui.showTask ? '收起' : '展开全部') + '</button>');
      }
      updateRegion(els.task, ui, 'task', taskFp, tp.join(''));
    }
  }

  // ── 步骤 / 工具时间线
  const localHidden = Math.max(0, s.steps.length - ui.steps);
  const visibleSteps = s.steps.slice(localHidden);
  const hiddenCount = Math.max(0, totalSteps - visibleSteps.length);
  let tlFp = `${totalSteps}|${totalTools}|${hiddenCount}|${visibleSteps.length}`;
  for (let i = 0; i < visibleSteps.length; i++) {
    const r = visibleSteps[i];
    if (r.kind === 'step') {
      tlFp += `|s:${r.n ?? ''}:${r.done ? 1 : 0}:${r.durationMs ?? ''}`;
    } else {
      const key = r.callId ?? 'i' + i;
      const isOpen = ui.open.has(key);
      const det = isOpen ? ui.details.get(key) : undefined;
      tlFp += `|t:${key}:${r.done ? 1 : 0}:${r.isError ? 1 : 0}:${r.durationMs ?? ''}:${isOpen ? 1 : 0}:${det ? (det.args?.length ?? 0) + ':' + (det.result?.length ?? 0) : ''}`;
    }
  }
  if (ui.fps.timeline !== tlFp) {
    if (!s.steps.length) {
      updateRegion(els.timeline, ui, 'timeline', tlFp, null);
    } else {
      const lp: string[] = [];
      lp.push('<div class="sec-label">过程<span class="count">' + totalTools + ' 次工具</span></div>');
      if (hiddenCount > 0) {
        lp.push('<button class="link" data-act="more-steps">显示更早的 ' + hiddenCount + ' 行</button>');
      }
      visibleSteps.forEach((row, i) => {
        if (row.kind === 'step') {
          const dur = fmtDur(row.durationMs);
          lp.push('<div class="step-head"><span class="step-num mono">' + (row.n ?? '') + '</span>' +
            '<span class="step-title">第 ' + (row.n ?? '-') + ' 步</span>' +
            (dur ? '<span class="step-dur mono">' + dur + '</span>' : '') + '</div>');
          return;
        }
        const key = row.callId ?? 'i' + i;
        const open = ui.open.has(key);
        const bad = row.isError;
        const dur = fmtDur(row.durationMs);
        lp.push('<div class="tool' + (open ? ' open' : '') + (bad ? ' bad' : '') + '" data-key="' + esc(key) + '">');
        lp.push('<button class="tool-row" data-act="toggle-tool">');
        lp.push('<span class="tool-mark">' + (bad ? '✕' : row.done ? '✓' : '◐') + '</span>');
        lp.push('<span class="tool-name mono">' + esc(row.name) + '</span>');
        const argText = getToolArgSummary(ui, row, key);
        lp.push('<span class="tool-arg mono" title="' + esc(String(row.args ?? row.argsPreview ?? argText)) + '">' + esc(argText) + '</span>');
        if (dur) lp.push('<span class="tool-dur mono">' + dur + '</span>');
        lp.push('</button>');
        if (open) {
          lp.push('<div class="tool-detail">');
          const det = ui.details.get(key);
          if (!det) {
            lp.push('<div class="detail-note">加载中…</div>');
          } else {
            if (det.args) {
              let pretty = String(det.args);
              try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch {}
              lp.push('<div class="detail-label">参数</div><pre class="code small">' + esc(pretty) + '</pre>');
            }
            if (det.result) {
              lp.push('<div class="detail-label">' + (det.isError ? '错误' : '结果') + '</div>' +
                '<pre class="code small' + (det.isError ? ' err' : '') + '">' + esc(det.result) + '</pre>');
            }
            if (!det.args && !det.result) lp.push('<div class="detail-note">（没有可显示的输入/输出）</div>');
          }
          lp.push('</div>');
        }
        lp.push('</div>');
      });
      updateRegion(els.timeline, ui, 'timeline', tlFp, lp.join(''));
    }
  }

  // ── 思考（折叠；展开时才按需拉取并渲染 markdown）
  const thinkingCount = s.thinkingCount ?? s.thinking?.length ?? 0;
  const thinkingChars = s.thinkingChars ?? (s.thinking ? s.thinking.join('\n\n').length : 0);
  const thinkingFp = `${thinkingCount}|${thinkingChars}|${ui.thinkingOpen ? 1 : 0}|${ui.thinkingLoaded ? 1 : 0}|${ui.thinkingLoading ? 1 : 0}|${ui.thinkingText?.length ?? 0}`;
  if (ui.fps.thinking !== thinkingFp) {
    ui.fps.thinking = thinkingFp;
    if (thinkingCount === 0) {
      els.thinking.hidden = true;
      els.thinking.open = false;
      const bodyEl = els.thinking.querySelector('.md');
      if (bodyEl && bodyEl.innerHTML) bodyEl.innerHTML = '';
    } else {
      els.thinking.hidden = false;
      if (els.thinking.open !== ui.thinkingOpen) els.thinking.open = ui.thinkingOpen;
      const countEl = els.thinking.querySelector('summary .count');
      if (countEl) countEl.textContent = thinkingChars + ' 字';
      const bodyEl = els.thinking.querySelector('.md') as HTMLElement | null;
      if (bodyEl && ui.thinkingOpen) {
        if (s.thinking && s.thinking.length) {
          bodyEl.innerHTML = md(s.thinking.join('\n\n'));
        } else if (ui.thinkingLoaded && ui.thinkingCharsLoaded === thinkingChars && ui.thinkingText !== null) {
          bodyEl.innerHTML = md(ui.thinkingText);
        } else if (!ui.thinkingLoading && actions.thinking) {
          ui.thinkingLoading = true;
          bodyEl.innerHTML = '<div class="detail-note">加载思考过程…</div>';
          const targetRunId = s.runId;
          const targetChars = thinkingChars;
          void actions.thinking().then((list) => {
            if (ui.runId !== targetRunId) return;
            ui.thinkingText = list.join('\n\n');
            ui.thinkingLoaded = true;
            ui.thinkingCharsLoaded = targetChars;
            ui.thinkingLoading = false;
            const cur = (root as any).__state as State | null;
            if (cur && cur.runId === targetRunId) renderState(root, cur, actions);
          }).catch(() => {
            ui.thinkingLoading = false;
          });
        }
      }
    }
  }

  // ── 输出（流式文本）
  const outText = s.output.length && st === 'running' ? s.output.join('\n\n') : '';
  const outFp = outText;
  if (ui.fps.output !== outFp) {
    updateRegion(
      els.output,
      ui,
      'output',
      outFp,
      outText ? '<div class="sec-label">输出</div><div class="md">' + md(outText) + '</div>' : null,
    );
  }

  // ── 结果
  const resText = s.result && st !== 'running' ? s.result : '';
  const resFp = resText;
  if (ui.fps.result !== resFp) {
    updateRegion(
      els.result,
      ui,
      'result',
      resFp,
      resText ? '<div class="sec-label">结果</div><div class="md">' + md(resText) + '</div>' : null,
    );
  }

  // ── 错误
  const errFp = s.error ?? '';
  if (ui.fps.error !== errFp) {
    updateRegion(
      els.error,
      ui,
      'error',
      errFp,
      s.error ? '<span class="error-mark">!</span>' + esc(s.error) : null,
    );
  }

  // ── 页脚：文件改动 + token
  const tk = s.tokens;
  const tokenText = tk
    ? (tk.inputTokens ?? tk.promptTokens ?? tk.input) != null
      ? '↑' + (tk.inputTokens ?? tk.promptTokens ?? tk.input) + ' ↓' + (tk.outputTokens ?? tk.completionTokens ?? tk.output ?? 0)
      : ''
    : '';
  const filesKey = (s.filesChanged ?? []).join('|');
  const footFp = `${filesKey}#${tokenText}`;
  if (ui.fps.foot !== footFp) {
    const foot: string[] = [];
    if (s.filesChanged && s.filesChanged.length) {
      foot.push('<div class="foot-row"><span class="foot-label">改动</span><div class="chips">' +
        s.filesChanged.slice(0, 8).map((f) => '<span class="chip mono" title="' + esc(f) + '">' + esc(f.split('/').pop() ?? f) + '</span>').join('') +
        (s.filesChanged.length > 8 ? '<span class="chip">+' + (s.filesChanged.length - 8) + '</span>' : '') +
        '</div></div>');
    }
    if (tokenText) foot.push('<div class="foot-row"><span class="foot-label">token</span><span class="mono small">' + tokenText + '</span></div>');
    updateRegion(els.foot, ui, 'foot', footFp, foot.length ? foot.join('') : null);
  }

  // ── 追问表单（贴底）：仅在 requestId 变化时重绘，绝不打断用户输入！
  const nextReqId = s.pendingQuestion?.requestId ?? null;
  if (ui.questionRequestId !== nextReqId) {
    ui.questionRequestId = nextReqId;
    if (s.pendingQuestion) {
      els.questions.hidden = false;
      els.questions.innerHTML = renderQuestion(s.pendingQuestion);
    } else {
      els.questions.hidden = true;
      if (els.questions.innerHTML) els.questions.innerHTML = '';
    }
  }
}

function renderQuestion(pq: { requestId: string; questions: Question[] }): string {
  const qs = pq.questions
    .map((q) => {
      const opts = (q.options ?? [])
        .map((o) => '<button class="qopt" data-label="' + esc(o.label) + '"' + (q.multi ? ' data-multi="1"' : '') +
          (o.description ? ' title="' + esc(o.description) + '"' : '') + '>' + esc(o.label) + '</button>')
        .join('');
      return '<div class="q" data-q="' + esc(q.id) + '">' +
        '<div class="q-head">' + (q.header ? '<span class="q-tag">' + esc(q.header) + '</span>' : '') + '</div>' +
        '<div class="q-text">' + esc(q.question) + '</div>' +
        (opts ? '<div class="q-opts">' + opts + '</div>' : '') +
        '<input class="q-input" placeholder="或自己写…" />' +
        '</div>';
    })
    .join('');
  return '<div class="questions"><div class="q-title">DSH 在等你回答</div>' + qs +
    '<div class="q-actions"><button class="btn primary" data-act="submit-answer">提交</button>' +
    '<button class="btn ghost" data-act="skip-answer">跳过</button></div></div>';
}
