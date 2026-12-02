#!/usr/bin/env node
/**
 * verify-config.mjs —— 独立单元测试：验证 dsh-config.mjs 的跨平台发现、
 * 动态白名单校验、YAML !!js 保留、插件导入/本地安装与密钥防泄漏。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-cfgtest-'));
const mockHome = path.join(tmpRoot, 'dsh-home');
const mockState = path.join(tmpRoot, 'bridge-state');
const mockRes = path.join(tmpRoot, 'dsh-resources');
const mockLocalPlugin = path.join(tmpRoot, 'my-local-plugin');

// 1. 构造模拟 DSH 资源目录（含 dsh-base / dsh-web-app presets / dsh-llm-deepseek / yaml）
const mockNm = path.join(mockRes, 'app', 'dsh', 'node_modules');
fs.mkdirSync(path.join(mockNm, '@deepseek-ai', 'dsh-base'), { recursive: true });
fs.mkdirSync(path.join(mockNm, '@deepseek-ai', 'dsh-web-app', 'presets'), { recursive: true });
fs.mkdirSync(path.join(mockNm, '@deepseek-ai', 'dsh-llm-deepseek', 'src'), { recursive: true });
fs.mkdirSync(path.join(mockHome, 'profiles', 'sdk', 'node_modules'), { recursive: true });
fs.mkdirSync(path.join(mockHome, 'profiles', 'desktop', 'node_modules', 'dsh-extra-tool'), { recursive: true });
fs.mkdirSync(path.join(mockHome, 'profiles', 'desktop', 'node_modules', '@xbzbing', 'dsh-git-panel'), { recursive: true });
fs.mkdirSync(mockLocalPlugin, { recursive: true });

// 创建 mock dsh 可执行文件
const mockBin = path.join(mockRes, 'runtime', 'cli', 'bin', 'dsh');
fs.mkdirSync(path.dirname(mockBin), { recursive: true });
fs.writeFileSync(mockBin, '#!/bin/sh\necho mock\n', { mode: 0o755 });

// 如果本机 DSH 安装了 yaml，把它链接进 mockNm，确保测试独立于 DSH 默认安装位置
const realYamlCandidates = [
  '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/yaml',
];
for (const c of realYamlCandidates) {
  if (fs.existsSync(c)) {
    fs.symlinkSync(c, path.join(mockNm, 'yaml'), 'dir');
    break;
  }
}

// dsh-base/cordis.patch.yml
fs.writeFileSync(
  path.join(mockNm, '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'),
  `- insert:
    - id: agent-default-model
      name: '@deepseek-ai/dsh-agent-default-model'
      config:
        provider: deepseek-official
        model: deepseek-flash
    - id: permission
      name: '@deepseek-ai/dsh-permission-presets'
      config:
        presets:
          read-only:
            sandbox: read-only
            approval: ask
          workspace-write:
            sandbox: workspace-write
            approval: ask
          danger-full-access:
            sandbox: danger-full-access
            approval: never
`,
);

// dsh-llm-deepseek src
fs.writeFileSync(
  path.join(mockNm, '@deepseek-ai', 'dsh-llm-deepseek', 'src', 'config.ts'),
  `export const deepSeekConfigFields = { reasoningEffort: z.union(['off', 'low', 'high', 'max']).volatile() };\n`,
);
fs.writeFileSync(
  path.join(mockNm, '@deepseek-ai', 'dsh-llm-deepseek', 'src', 'models.ts'),
  `export const DEFAULT_MODELS = [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }];\n`,
);

// dsh-web-app presets: standard + ptc
fs.writeFileSync(
  path.join(mockNm, '@deepseek-ai', 'dsh-web-app', 'presets', 'standard.patch.yml'),
  `- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        order: 1
        plugins:
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
          - id: tool-office
            name: '@deepseek-ai/dsh-tool-office'
`,
);
fs.writeFileSync(
  path.join(mockNm, '@deepseek-ai', 'dsh-web-app', 'presets', 'ptc.patch.yml'),
  `- insert:
    - id: preset-ptc
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ptc
        order: 2
        plugins:
          - id: tool-executor-ptc
            name: '@deepseek-ai/dsh-tool-executor-ptc'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
`,
);

// desktop profile: 自定义执行模式 + 自定义权限模式 + 桌面独有供应商 + 两个插件（1 无头 + 1 UI）
fs.writeFileSync(
  path.join(mockHome, 'profiles', 'desktop', 'cordis.patch.yml'),
  `- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      ci-safe:
        sandbox: workspace-write
        approval: never
    defaultPreset: danger-full-access
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      custom-openai:
        apiKeyEnv: CUSTOM_OPENAI_KEY
        baseURL: https://example.invalid/v1
        models:
          - id: model-no-effort
            name: Model Without Effort
          - id: model-with-effort
            name: Model With Effort
            reasoningEfforts:
              low: low
              medium: medium
              xhigh: xhigh
- insert:
    - id: preset-my-cordis
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: my-cordis
        order: 10
        plugins:
          - id: tool-cordis
            name: '@deepseek-ai/dsh-tool-cordis'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
`,
);
fs.writeFileSync(
  path.join(mockHome, 'profiles', 'desktop', 'package.json'),
  JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies: {
      'dsh-extra-tool': '^1.0.0',
      '@xbzbing/dsh-git-panel': '^1.0.0',
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-extra-tool', '@xbzbing/dsh-git-panel'] } },
  }),
);
fs.writeFileSync(
  path.join(mockHome, 'profiles', 'desktop', 'node_modules', 'dsh-extra-tool', 'package.json'),
  JSON.stringify({ name: 'dsh-extra-tool', version: '1.0.0', description: 'Headless helper' }),
);
fs.writeFileSync(
  path.join(mockHome, 'profiles', 'desktop', 'node_modules', 'dsh-extra-tool', 'cordis.patch.yml'),
  `- insert:\n    - id: extra-tool\n      name: dsh-extra-tool\n`,
);
fs.writeFileSync(
  path.join(mockHome, 'profiles', 'desktop', 'node_modules', '@xbzbing', 'dsh-git-panel', 'package.json'),
  JSON.stringify({ name: '@xbzbing/dsh-git-panel', version: '1.0.0', description: 'Git sidebar UI' }),
);

// sdk profile（含注释与 !!js 表达式，验证修改时不被破坏）
fs.writeFileSync(
  path.join(mockHome, 'profiles', 'sdk', 'cordis.patch.yml'),
  `# 用户手写注释：必须保留
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: high

- id: subagent
  name: '@deepseek-ai/dsh-subagent'
  config:
    maxDepth: 0

- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: !!js dshHomePath('bridge-sessions')
`,
);
fs.writeFileSync(
  path.join(mockHome, 'profiles', 'sdk', 'package.json'),
  JSON.stringify({
    name: 'dsh-profile-sdk',
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] } },
  }),
);

// 放入模拟密钥，用于严格检验“绝不泄漏明文”
const SECRET_TOKEN = 'SECRET_DO_NOT_LEAK_XYZ987';
fs.writeFileSync(path.join(mockHome, '.credentials.yaml'), `refs:\n  DEEPSEEK_API_KEY: ${SECRET_TOKEN}\n`);

// 本地开发插件
fs.writeFileSync(
  path.join(mockLocalPlugin, 'package.json'),
  JSON.stringify({ name: 'dsh-local-demo', version: '0.1.0', description: 'Local dev plugin' }),
);
fs.writeFileSync(path.join(mockLocalPlugin, 'cordis.patch.yml'), `- insert:\n    - id: local-demo\n      name: dsh-local-demo\n`);

// 注入环境变量后再动态 import dsh-config.mjs
process.env.DSH_HOME = mockHome;
process.env.DSH_BRIDGE_STATE_DIR = mockState;
process.env.DSH_RESOURCES_DIR = mockRes;
process.env.DSH_BIN = mockBin;

const cfg = await import('./dsh-config.mjs');

try {
  // 1. 跨平台候选路径检查
  const winBins = cfg.getPlatformCandidateBins('win32', { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' }, 'C:\\Users\\demo');
  assert.ok(winBins.some((p) => p.endsWith('dsh.cmd')), 'Windows candidates should include dsh.cmd');
  const linBins = cfg.getPlatformCandidateBins('linux', {}, '/home/demo');
  assert.ok(linBins.some((p) => p.includes('/opt/')), 'Linux candidates should include /opt');
  console.log('✓ 1. Cross-platform candidate bin resolution verified');

  // 2. 全量动态发现 + 密钥防泄漏
  const snap1 = cfg.getFullSettingsSnapshot();
  assert.ok(!JSON.stringify(snap1).includes(SECRET_TOKEN), 'Settings snapshot MUST NEVER contain secret values!');
  assert.ok(snap1.providers.some((p) => p.id === 'deepseek-official'), 'Should discover deepseek-official');
  const official = snap1.providers.find((p) => p.id === 'deepseek-official');
  assert.deepEqual(official.models[0].reasoningEfforts, ['off', 'low', 'high', 'max']);
  assert.ok(snap1.desktopOnlyProviders.some((p) => p.id === 'custom-openai'), 'Should discover desktop-only provider');
  assert.ok(snap1.presets.some((p) => p.id === 'ptc' && p.executor === 'ptc'), 'Should discover builtin ptc preset');
  assert.ok(snap1.presets.some((p) => p.id === 'my-cordis' && p.source === 'desktop'), 'Should discover custom desktop preset');
  assert.ok(snap1.permissionPresets.some((p) => p.id === 'ci-safe' && p.approval === 'never'), 'Should discover layered custom permission preset');
  assert.ok(snap1.plugins.desktopImportable.some((p) => p.name === 'dsh-extra-tool'), 'Should find headless desktop plugin');
  assert.ok(snap1.plugins.desktopUiOnly.some((p) => p.name === '@xbzbing/dsh-git-panel'), 'Should filter UI-only desktop plugin');
  const dsCred = snap1.credentials.find((c) => c.ref === 'DEEPSEEK_API_KEY');
  assert.equal(dsCred?.configured, true);
  assert.equal(dsCred?.source, 'credentials.yaml');
  console.log('✓ 2. Dynamic discovery (providers, efforts, presets, permissions, plugins, credentials) & zero-leak verified');

  // 3. 同步桌面版供应商到 SDK
  const synced = cfg.syncProviderFromDesktop('custom-openai');
  assert.equal(synced.ok, true);
  assert.ok(synced.snapshot.providers.some((p) => p.id === 'custom-openai'));
  console.log('✓ 3. Sync provider from desktop to SDK verified');

  // 4. 严格服务端白名单校验（拒绝非法 reasoningEffort / permissionMode / preset / provider）
  assert.throws(
    () => cfg.saveRuntimeSettings({ provider: 'custom-openai', model: 'model-no-effort', reasoningEffort: 'high' }),
    /未声明 reasoningEfforts/,
    'Must reject reasoningEffort when model defines none',
  );
  assert.throws(
    () => cfg.saveRuntimeSettings({ provider: 'custom-openai', model: 'model-with-effort', reasoningEffort: 'ultra' }),
    /不支持推理强度/,
    'Must reject reasoningEffort outside model allowlist',
  );
  assert.throws(
    () => cfg.saveRuntimeSettings({ provider: 'deepseek-official', model: 'deepseek-flash', permissionMode: 'yolo-invalid' }),
    /无效的权限模式/,
    'Must reject invalid permissionMode',
  );
  assert.throws(
    () => cfg.saveRuntimeSettings({ provider: 'deepseek-official', model: 'deepseek-flash', preset: 'fake-preset' }),
    /无效的执行模式预设/,
    'Must reject invalid preset',
  );
  console.log('✓ 4. Strict server-side allowlist validation verified');

  // 5. 合法保存 + 备份 + 保留注释与 !!js + 桥接隔离约束
  const saved = cfg.saveRuntimeSettings({
    provider: 'custom-openai',
    model: 'model-with-effort',
    reasoningEffort: 'xhigh',
    preset: 'ptc',
    permissionMode: 'ci-safe',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.snapshot.current.provider, 'custom-openai');
  assert.equal(saved.snapshot.current.model, 'model-with-effort');
  assert.equal(saved.snapshot.current.reasoningEffort, 'xhigh');
  assert.equal(saved.snapshot.current.preset, 'ptc');
  assert.equal(saved.snapshot.current.permissionMode, 'ci-safe');

  const sdkYamlAfter = fs.readFileSync(path.join(mockHome, 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8');
  assert.ok(fs.existsSync(path.join(mockHome, 'profiles', 'sdk', 'cordis.patch.yml.bak')), 'Should create .bak backup');
  assert.ok(sdkYamlAfter.includes("!!js dshHomePath('bridge-sessions')"), 'Should preserve !!js expression');
  assert.ok(sdkYamlAfter.includes('maxDepth: 0'), 'Should preserve subagent maxDepth: 0');
  assert.ok(sdkYamlAfter.includes('tool-executor-ptc'), 'Should apply ptc preset');
  console.log('✓ 5. Safe save, .bak backup, !!js preservation & preset flattening verified');

  // 6. 插件管理（从桌面导入、本地目录安装、停用、移除）
  const imp = await cfg.manageSdkPlugin({ action: 'import-desktop', name: 'dsh-extra-tool' });
  assert.ok(imp.snapshot.plugins.sdk.some((p) => p.name === 'dsh-extra-tool' && p.enabled));
  const loc = await cfg.manageSdkPlugin({ action: 'install-local', source: mockLocalPlugin });
  assert.ok(loc.snapshot.plugins.sdk.some((p) => p.name === 'dsh-local-demo' && p.enabled));
  const tog = await cfg.manageSdkPlugin({ action: 'toggle', name: 'dsh-local-demo', enabled: false });
  assert.ok(tog.snapshot.plugins.sdk.some((p) => p.name === 'dsh-local-demo' && !p.enabled));
  const rem = await cfg.manageSdkPlugin({ action: 'remove', name: 'dsh-local-demo' });
  assert.ok(!rem.snapshot.plugins.sdk.some((p) => p.name === 'dsh-local-demo'));
  // 确保移除本地 symlink 不会误删源目录！
  assert.ok(fs.existsSync(path.join(mockLocalPlugin, 'package.json')), 'Removing symlinked plugin MUST NOT delete source directory');
  console.log('✓ 6. SDK plugin lifecycle (import-desktop, install-local, toggle, safe remove) verified');

  // 7. 只写凭据接口（绝不回显明文）
  const NEW_SECRET = 'NEW_SECRET_VAL_ABC123';
  const credRes = cfg.setCredentialInDshEnv('CUSTOM_OPENAI_KEY', NEW_SECRET);
  assert.equal(credRes.ok, true);
  assert.ok(!JSON.stringify(credRes).includes(NEW_SECRET), 'setCredential response MUST NOT echo value');
  const snapAfterCred = cfg.getFullSettingsSnapshot();
  assert.ok(!JSON.stringify(snapAfterCred).includes(NEW_SECRET), 'Snapshot after write MUST NOT echo value');
  const customCred = snapAfterCred.credentials.find((c) => c.ref === 'CUSTOM_OPENAI_KEY');
  assert.equal(customCred?.configured, true);
  assert.equal(customCred?.source, '~/.dsh/.env');
  console.log('✓ 7. Write-only credential update & zero-leak verified');

  // 8. Cancel 孤儿进程收敛 & markRunCancelled 立即更新状态验证
  const store = await import('./state-store.mjs');
  const runtimeMod = await import('./dsh-runtime.mjs');
  assert.equal(runtimeMod.isPidAlive(process.pid), true, 'Current process PID should be alive');
  assert.equal(runtimeMod.isPidAlive(999999), false, 'Non-existent PID should be dead');

  const deadRun = {
    runId: 'run-dead-orphan',
    pid: 999999,
    status: 'running',
    task: 'dead task',
    startedAt: Date.now() - 20000,
    updatedAt: Date.now() - 15000,
    rev: 1,
  };
  store.writeRunState(deadRun, { immediate: true });
  const marked = store.markRunCancelled('run-dead-orphan');
  assert.equal(marked.status, 'cancelled', 'markRunCancelled should immediately mark dead run cancelled');
  assert.equal(store.readRunState('run-dead-orphan')?.status, 'cancelled');

  const zombieRun = {
    runId: 'run-zombie-auto',
    pid: 999998,
    status: 'running',
    task: 'zombie task',
    startedAt: Date.now() - 20000,
    updatedAt: Date.now() - 10000,
    rev: 1,
  };
  store.writeRunState(zombieRun, { immediate: true });
  const reconciled = store.reconcileStaleRun(zombieRun, { isPidAliveFn: runtimeMod.isPidAlive, graceMs: 5000 });
  assert.equal(reconciled.status, 'error', 'reconcileStaleRun should auto-reconcile dead PID without cancel file to error');
  assert.equal(store.readRunState('run-zombie-auto')?.status, 'error');
  console.log('✓ 8. Dead-PID cancel & zombie auto-reconciliation verified');

  console.log('\nALL CONFIG VERIFICATIONS PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
