#!/usr/bin/env node
/**
 * install-plugin.mjs —— 跨平台（macOS / Windows / Linux）Antigravity 插件安装脚本。
 * 将当前仓库的运行时文件同步到 ~/.gemini/config/plugins/dsh-bridge。
 *
 * 用法：
 *   node install-plugin.mjs [--dry-run] [--dest /custom/path]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const destIdx = argv.indexOf('--dest');
const DEST =
  destIdx !== -1 && argv[destIdx + 1]
    ? path.resolve(argv[destIdx + 1])
    : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dsh-bridge');

// 仅同步插件运行时需要的文件与目录（排除源码 app/、开发测试脚本、git 元数据等）
const RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'package-lock.json',
  'LICENSE',
  'README.md',
  'server.mjs',
  'dsh-run.mjs',
  'dsh-runtime.mjs',
  'dsh-config.mjs',
  'state-store.mjs',
  'sidecars',
  'skills',
  'node_modules',
];

const STALE_ENTRIES = [
  'app',
  'e2e-check.mjs',
  'e2e-sessions.mjs',
  'bridge-test.mjs',
  'desc-check.mjs',
  'raw-init.mjs',
  'verify-sidecar.mjs',
  'verify-config.mjs',
  'verify-sync.mjs',
];

console.log(`src  = ${SRC}`);
console.log(`dest = ${DEST}`);
if (dryRun) console.log('mode = DRY RUN (no files will be modified)\n');

// 校验构建产物是否存在
const sidecarBundle = path.join(SRC, 'sidecars', 'dsh_panel', 'app.js');
if (!fs.existsSync(sidecarBundle)) {
  console.error('错误：缺少 sidecars/dsh_panel/app.js，请先运行 `npm run build`。');
  process.exit(1);
}

if (!dryRun) {
  fs.mkdirSync(DEST, { recursive: true });
}

for (const name of RUNTIME_ENTRIES) {
  const from = path.join(SRC, name);
  const to = path.join(DEST, name);
  if (!fs.existsSync(from)) continue;
  if (dryRun) {
    console.log(`  [sync] ${name}`);
    continue;
  }
  const st = fs.statSync(from);
  if (st.isDirectory()) {
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, {
      recursive: true,
      filter: (p) => path.basename(p) !== '.DS_Store',
    });
  } else {
    fs.copyFileSync(from, to);
  }
}

for (const name of STALE_ENTRIES) {
  const to = path.join(DEST, name);
  if (fs.existsSync(to)) {
    if (dryRun) {
      console.log(`  [remove stale] ${name}`);
    } else {
      fs.rmSync(to, { recursive: true, force: true });
    }
  }
}

if (!dryRun) {
  console.log('\ninstalled:');
  for (const f of fs.readdirSync(DEST).sort()) console.log(`  ${f}`);
  console.log('\nsidecars/dsh_panel:');
  for (const f of fs.readdirSync(path.join(DEST, 'sidecars', 'dsh_panel')).sort()) {
    console.log(`  ${f}`);
  }
  console.log('\n重启 Antigravity 后，Customizations → Installed 里即可看到 DeepSeek Harness。');
}
