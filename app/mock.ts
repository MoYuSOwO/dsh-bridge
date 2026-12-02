// app/mock.ts —— 用假数据渲染同一个 render.ts，供 app/preview.html 预览。
import { renderState, type State } from './render';

const now = Date.now();
const state: State = {
  runId: 'run-mwup',
  status: 'running',
  task: '【背景】\n在 src/routes/messages.rs:373-384，流结束时会漏掉最后一次结算，看起来是 shutdown 信号和 drain 的竞争。\n\n【目标】修掉这个竞态，补一条回归测试。\n\n【验收】cargo test --test messages_e2e 通过，且新增测试在旧代码上必须失败。\n\n【约束】不要动数据库 schema；不要改公开 API。',
  sessionId: 'dsh-fb5864-mwup0qj9-e6c7',
  cwd: '/workspace/demo-app',
  permission: { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' },
  startedAt: now - 96000,
  endedAt: null,
  steps: [
    { kind: 'step', n: 1, done: true, durationMs: 8400 },
    { kind: 'tool', name: 'bash', args: JSON.stringify({ command: 'rg -n "shutdown" src/routes/messages.rs', description: 'Find shutdown wiring' }), result: '373:    if shutdown.is_cancelled() {\n384:    }', done: true, durationMs: 420 },
    { kind: 'tool', name: 'read', args: JSON.stringify({ file_path: '/workspace/demo-app/src/routes/messages.rs', offset: 360, limit: 40 }), result: '360: /// 流式响应结束时必须走完结算…', done: true, durationMs: 90 },
    { kind: 'step', n: 2, done: false },
    { kind: 'tool', name: 'edit', args: JSON.stringify({ file_path: 'src/routes/messages.rs', old_string: 'drain().await', new_string: 'drain().await?;' }), result: 'edited 1 hunk', done: true, durationMs: 60 },
    { kind: 'tool', name: 'bash', args: JSON.stringify({ command: 'cargo test --test messages_e2e', description: 'Run the e2e suite' }), result: 'running…', done: false, durationMs: 18900 },
  ],
  output: ['已找到竞态点：drain() 在 shutdown 检查之后仍然可能被取消。正在改结算顺序。'],
  thinking: ['先确认 shutdown 信号是在哪个 await 点被观察到的，再看结算是否在它之前。'],
  result: null,
  error: null,
  filesChanged: ['src/routes/messages.rs', 'tests/messages_e2e.rs'],
  tokens: { inputTokens: 18420, outputTokens: 3106 },
  pendingQuestion: null,
};

const actions = { cancel: () => {}, sendReply: () => {}, answer: () => {}, copy: (t: string) => console.log('copy', t) };
const root = document.getElementById('root') as HTMLElement;

// 设计预览：preview.html?s=done / ?s=question 可以直接看另外两个状态
const which = new URLSearchParams(location.search).get('s');
const doneState: State = {
  ...state,
  status: 'done',
  endedAt: now,
  output: [],
  result: '修好了。\n\n- src/routes/messages.rs：把 drain() 移到 shutdown 检查之前\n- 新增 tests/messages_e2e.rs 的回归用例\n\n**验收**：cargo test --test messages_e2e → 12 passed',
  steps: state.steps.map((r) => ({ ...r, done: true, isError: false, ...(r.kind === 'tool' ? { result: 'ok' } : {}) })),
};
const questionState: State = {
  ...state,
  status: 'waiting-answer',
  pendingQuestion: {
    requestId: 'q1',
    questions: [{
      id: 'sandbox',
      header: '写入被阻断',
      question: '当前工作区是 /tmp，写不到 /workspace/demo-app。要怎么继续？',
      options: [
        { label: '在 /tmp 副本里改并产出补丁', description: '不改原仓库' },
        { label: '换到项目目录重跑', description: '需要重启进程' },
      ],
    }],
  },
};
renderState(root, which === 'done' ? doneState : which === 'question' ? questionState : state, actions);

// 追问态预览：控制台执行 __mockQuestion()
(window as any).__mockQuestion = () => {
  renderState(document.getElementById('root') as HTMLElement, {
    ...state,
    status: 'waiting-answer',
    pendingQuestion: {
      requestId: 'q1',
      questions: [{
        id: 'sandbox',
        header: '写入被阻断',
        question: '当前工作区是 /tmp，写不到 /workspace/demo-app。要怎么继续？',
        options: [
          { label: '在 /tmp 副本里改并产出补丁', description: '不改原仓库' },
          { label: '换到项目目录重跑', description: '需要重启进程' },
        ],
      }],
    },
  }, actions);
};

// 完成态预览：控制台执行 __mockDone()
(window as any).__mockDone = () => {
  renderState(document.getElementById('root') as HTMLElement, {
    ...state,
    status: 'done',
    endedAt: now,
    result: '修好了。\n\n- messages.rs 里把 drain() 移到 shutdown 检查之前\n- 新增 tests/messages_e2e.rs 的回归用例\n\n**验收**：cargo test --test messages_e2e → 12 passed',
    steps: state.steps.map((r) => ({ ...r, done: true, isError: false })),
  }, actions);
};
