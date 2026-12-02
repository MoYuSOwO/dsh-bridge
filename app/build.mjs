// app/build.mjs —— 构建 Sidecar 前端资源（sidecars/dsh_panel/app.js + styles.css）
// 以及本地设计预览（app/preview.html）。
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.dirname(dir);
const sidecarDir = path.join(rootDir, 'sidecars', 'dsh_panel');
fs.mkdirSync(sidecarDir, { recursive: true });

const css = fs.readFileSync(path.join(dir, 'panel.css'), 'utf8');
const layout = fs.readFileSync(path.join(dir, 'layout.html'), 'utf8');

async function bundle(entry) {
  const r = await build({
    entryPoints: [path.join(dir, entry)],
    bundle: true,
    format: 'iife',
    target: 'es2022',
    minify: true,
    write: false,
    logLevel: 'warning',
  });
  return r.outputFiles[0].text;
}

const sidecarJs = await bundle('sidecar-client.ts');
const mockJs = await bundle('mock.ts');

fs.writeFileSync(path.join(sidecarDir, 'app.js'), sidecarJs);
fs.writeFileSync(path.join(sidecarDir, 'styles.css'), css);

fs.writeFileSync(
  path.join(dir, 'preview.html'),
  layout.replace('/*__CSS__*/', () => css).replace('/*__SCRIPT__*/', () => mockJs),
);

console.log(
  'built:',
  'sidecars/dsh_panel/app.js ' + (sidecarJs.length / 1024).toFixed(1) + 'kb',
  '| sidecars/dsh_panel/styles.css ' + (css.length / 1024).toFixed(1) + 'kb',
  '| app/preview.html',
);
