#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TEST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-state-'));
const TEST_CWD = path.join(os.tmpdir(), 'verify-dsh-run');
fs.mkdirSync(TEST_CWD, { recursive: true });

process.env.DSH_BRIDGE_STATE_DIR = TEST_STATE_DIR;

const {
  writeRunState,
  writeRunBlobs,
  waitForAnswerFile,
  watchCancel,
} = await import('./state-store.mjs');

function startSidecarServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', [path.join(ROOT, 'sidecars/dsh_panel/main.mjs'), '--port', '0'], {
      env: { ...process.env, DSH_BRIDGE_STATE_DIR: TEST_STATE_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const t = setTimeout(() => reject(new Error('Sidecar server start timeout: ' + err)), 10000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      const m = out.match(/LISTENING (\d+)/);
      if (m) {
        clearTimeout(t);
        resolve({ proc, port: Number(m[1]) });
      }
    });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('exit', (code) => {
      clearTimeout(t);
      reject(new Error(`Sidecar server exited early (${code}): ${err}`));
    });
  });
}

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', [path.join(ROOT, 'dsh-run.mjs'), ...args], {
      env: { ...process.env, DSH_BRIDGE_STATE_DIR: TEST_STATE_DIR, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

let sidecar = null;
try {
  // 1. Validate sidecar.json schema
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'sidecars/dsh_panel/sidecar.json'), 'utf8'));
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['main.mjs']);
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  assert.equal(manifest.ui_config?.views?.[0]?.path, '/');
  console.log('✓ 1. sidecar.json schema valid');

  // 2. Boot standalone Sidecar server and test static + API endpoints
  sidecar = await startSidecarServer();
  const baseUrl = `http://127.0.0.1:${sidecar.port}`;

  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('/preload.js'), 'index.html should include /preload.js');
  assert.ok(html.includes('/styles.css'), 'index.html should include /styles.css');
  assert.ok(html.includes('/app.js'), 'index.html should include /app.js');

  const cssRes = await fetch(`${baseUrl}/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.ok((await cssRes.text()).includes('.switcher'), 'styles.css should include .switcher');

  const jsRes = await fetch(`${baseUrl}/app.js`);
  assert.equal(jsRes.status, 200);
  assert.ok((await jsRes.text()).length > 1000, 'app.js should be bundled');
  console.log('✓ 2. Sidecar static assets (/, /styles.css, /app.js) served');

  // 3. Seed synthetic runs to test etag, conversation filtering, stepsLimit, detail, thinking, answer, cancel
  const runA = {
    runId: 'run-synth-a',
    pid: 999999,
    conversationId: 'conv-alpha',
    status: 'waiting-answer',
    task: 'Alpha task',
    startedAt: Date.now() - 2000,
    steps: Array.from({ length: 10 }, (_, i) => ({ kind: 'step', n: i + 1, done: true })),
    totalSteps: 10,
    totalTools: 1,
    failedTools: 0,
    output: ['hello'],
    thinkingCount: 1,
    thinkingChars: 12,
    pendingQuestion: { requestId: 'req-123', questions: [{ id: 'q1', question: 'Pick one' }] },
    rev: 3,
    updatedAt: Date.now(),
  };
  const runB = {
    runId: 'run-synth-b',
    pid: 999998,
    conversationId: 'conv-beta',
    status: 'done',
    task: 'Beta task',
    startedAt: Date.now() - 1000,
    endedAt: Date.now(),
    steps: [],
    totalSteps: 0,
    output: ['beta done'],
    rev: 2,
    updatedAt: Date.now(),
  };
  writeRunState(runA, { immediate: true });
  writeRunState(runB, { immediate: true });
  writeRunBlobs({
    runId: 'run-synth-a',
    details: { c1: { name: 'bash', args: '{"command":"ls"}', result: 'ok', isError: false } },
    thinking: ['deep thought'],
    thinkingCount: 1,
    thinkingChars: 12,
    updatedAt: Date.now(),
  }, { immediate: true });

  const st1 = await (await fetch(`${baseUrl}/api/state?conversationId=conv-alpha&stepsLimit=4`)).json();
  assert.equal(st1.active.runId, 'run-synth-a');
  assert.equal(st1.active.steps.length, 4);
  assert.equal(st1.active.totalSteps, 10);
  assert.equal(st1.runs.length, 1);
  assert.ok(st1.etag);

  const stCached = await (await fetch(`${baseUrl}/api/state?conversationId=conv-alpha&stepsLimit=4&etag=${encodeURIComponent(st1.etag)}`)).json();
  assert.equal(stCached.unchanged, true);

  const stAll = await (await fetch(`${baseUrl}/api/state?conversationId=conv-alpha&scope=all`)).json();
  assert.equal(stAll.runs.length, 2);

  const det = await (await fetch(`${baseUrl}/api/detail?runId=run-synth-a&callId=c1`)).json();
  assert.equal(det.result, 'ok');

  const thk = await (await fetch(`${baseUrl}/api/thinking?runId=run-synth-a`)).json();
  assert.deepEqual(thk.thinking, ['deep thought']);
  console.log('✓ 3. Sidecar /api/state (etag, conv filter, stepsLimit), /api/detail, /api/thinking verified');

  // 4. Answer & Cancel round-trips
  const ansPromise = waitForAnswerFile('req-123');
  const ansRes = await (await fetch(`${baseUrl}/api/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: 'run-synth-a', requestId: 'req-123', answers: [{ id: 'q1', selected: ['Yes'] }] }),
  })).json();
  assert.equal(ansRes.ok, true);
  const ansData = await ansPromise;
  assert.equal(ansData.answers[0].selected[0], 'Yes');

  let cancelFired = false;
  const stopCancel = watchCancel('run-synth-a', () => { cancelFired = true; });
  const cancelRes = await (await fetch(`${baseUrl}/api/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: 'run-synth-a' }),
  })).json();
  assert.equal(cancelRes.ok, true);
  await new Promise((r) => setTimeout(r, 350));
  stopCancel();
  assert.equal(cancelFired, true);
  console.log('✓ 4. Interactive POST /api/answer & POST /api/cancel round-trips verified');

  // 5. Real dsh-run.mjs end-to-end execution (Task 1 & Task 2)
  console.log('… Running real dsh-run.mjs Task 1');
  const r1 = await runCli(['--cwd', TEST_CWD, '--conversation-id', 'conv-e2e', '--task', '只回两个字：收到']);
  assert.equal(r1.code, 0, `Task 1 failed (${r1.code}): ${r1.stderr}\n${r1.stdout}`);
  assert.ok(r1.stdout.includes('status: done'), 'Task 1 stdout should report status: done');

  const stReal1 = await (await fetch(`${baseUrl}/api/state?conversationId=conv-e2e`)).json();
  assert.equal(stReal1.active.status, 'done');
  const runId1 = stReal1.active.runId;

  console.log('… Running real dsh-run.mjs Task 2');
  const r2 = await runCli(['--cwd', TEST_CWD, '--conversation-id', 'conv-e2e', '--task', '只回两个字：明白']);
  assert.equal(r2.code, 0, `Task 2 failed (${r2.code}): ${r2.stderr}\n${r2.stdout}`);

  const stReal2 = await (await fetch(`${baseUrl}/api/state?conversationId=conv-e2e`)).json();
  assert.equal(stReal2.active.status, 'done');
  assert.notEqual(stReal2.active.runId, runId1, 'Task 2 should have a fresh runId');
  assert.ok(stReal2.runs.length >= 2, 'Run switcher should list both real runs');
  console.log('✓ 5. Real dsh-run.mjs 2-task execution & Sidecar live state verified');

  // 6. Verify MCP server.mjs stdio startup & no MCP App UI
  const transport = new StdioClientTransport({
    command: 'node',
    args: [path.join(ROOT, 'server.mjs')],
    env: { ...process.env, DSH_BRIDGE_STATE_DIR: TEST_STATE_DIR },
  });
  const client = new Client({ name: 'verify-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  const toolsRes = await client.listTools();
  const toolNames = toolsRes.tools.map((t) => t.name);
  assert.ok(toolNames.includes('dsh_dispatch'));
  assert.ok(toolNames.includes('dsh_status'));
  assert.ok(toolNames.includes('dsh_cancel'));
  assert.equal(toolNames.filter((n) => n.startsWith('dsh_app_')).length, 0, 'Should not expose dsh_app_* tools');
  const dispatchTool = toolsRes.tools.find((t) => t.name === 'dsh_dispatch');
  assert.equal(dispatchTool?._meta?.ui, undefined, 'dsh_dispatch should not have _meta.ui');

  let resources = [];
  try {
    const resList = await client.listResources();
    resources = resList.resources || [];
  } catch {}
  assert.equal(resources.filter((r) => String(r.uri).startsWith('ui://')).length, 0, 'Should have no ui:// resources');
  await client.close();
  console.log('✓ 6. MCP server.mjs stdio verified (no MCP App iframe/resources)');

  console.log('\nALL VERIFICATIONS PASSED!');
} finally {
  if (sidecar?.proc) {
    try { sidecar.proc.kill('SIGTERM'); } catch {}
  }
  try { fs.rmSync(TEST_STATE_DIR, { recursive: true, force: true }); } catch {}
}
