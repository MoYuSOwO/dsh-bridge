/**
 * dsh-config.mjs —— 跨平台 DSH 发现、动态配置读取与安全写入模块。
 *
 * 设计铁律：
 *   1. 所有 DSH 声明的选项（provider / model / reasoningEfforts / agent preset / permission preset / plugins）
 *      全部从本机 DSH 安装目录与 ~/.dsh/profiles/{sdk,desktop} 动态读取，绝不硬编码静态枚举。
 *   2. 保存任何设置时都在服务端按当前动态读取的白名单严格校验，拒绝非法值。
 *   3. 凭据检查严格只返回布尔状态与来源，绝不通过 HTTP 或日志暴露任何密钥明文。
 *   4. 修改 sdk/cordis.patch.yml 前自动写入 .bak 备份，并保留用户注释、!!js 表达式与桥接隔离约束。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function getStateDir() {
  return process.env.DSH_BRIDGE_STATE_DIR || path.join(os.homedir(), '.dsh-bridge');
}

export function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function getBridgeConfigPath() {
  return path.join(getStateDir(), 'config.json');
}

export function getProfileDir(profile = 'sdk') {
  return path.join(getDshHome(), 'profiles', profile);
}

// ── Bridge 本地配置 (~/.dsh-bridge/config.json) ──────────────────────────────

export function readBridgeConfig() {
  try {
    const raw = fs.readFileSync(getBridgeConfigPath(), 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function writeAtomic(filePath, content, mode) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  fs.renameSync(tmp, filePath);
}

export function writeBridgeConfig(patch) {
  const cur = readBridgeConfig();
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  for (const k of Object.keys(next)) {
    if (next[k] === undefined) delete next[k];
  }
  writeAtomic(getBridgeConfigPath(), JSON.stringify(next, null, 2) + '\n');
  return next;
}

// ── 跨平台 DSH 可执行文件与资源目录自动发现 ─────────────────────────────────

function isExecutableFile(p) {
  if (!p) return false;
  try {
    const st = fs.statSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

function searchInPath(names) {
  const envPath = process.env.PATH || process.env.Path || '';
  if (!envPath) return null;
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

export function getPlatformCandidateBins(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'darwin') {
    return [
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      path.join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'),
    ];
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const userProfile = env.USERPROFILE || home;
    return [
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.exe'),
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'),
      path.join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
      path.join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.exe'),
      path.join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'),
      path.join(userProfile, '.dsh', 'bin', 'dsh.cmd'),
    ];
  }
  return [
    '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh',
    '/opt/deepseek-harness/resources/runtime/cli/bin/dsh',
    '/usr/lib/deepseek-harness/resources/runtime/cli/bin/dsh',
    path.join(home, '.local', 'share', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'),
    '/usr/local/bin/dsh',
  ];
}

export function resolveDshBin(overrideBin) {
  const cfg = readBridgeConfig();
  const explicit = [process.env.DSH_BIN, overrideBin, cfg.dshBin].filter(Boolean);
  for (const cand of explicit) {
    if (isExecutableFile(cand)) return cand;
  }

  const pathNames = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh.bat', 'dsh'] : ['dsh'];
  const fromPath = searchInPath(pathNames);
  if (fromPath) return fromPath;

  for (const cand of getPlatformCandidateBins()) {
    if (isExecutableFile(cand)) return cand;
  }

  // 回退返回用户显式配置的值（哪怕路径尚未存在，方便错误提示）或 'dsh'
  return explicit[0] || (process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
}

export function resolveDshResourcesDir(dshBin) {
  if (process.env.DSH_RESOURCES_DIR && fs.existsSync(process.env.DSH_RESOURCES_DIR)) {
    return process.env.DSH_RESOURCES_DIR;
  }
  const bin = dshBin || resolveDshBin();
  const seeds = [];
  if (bin && fs.existsSync(bin)) {
    try {
      seeds.push(fs.realpathSync(bin));
    } catch {}
    seeds.push(path.resolve(bin));
  }
  for (const cand of getPlatformCandidateBins()) {
    if (fs.existsSync(cand)) seeds.push(cand);
  }

  for (const seed of seeds) {
    let dir = path.dirname(seed);
    for (let depth = 0; depth < 6; depth++) {
      if (fs.existsSync(path.join(dir, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-base'))) {
        return dir;
      }
      if (fs.existsSync(path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-base'))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export function getDshNodeModulesDir(resourcesDir) {
  if (!resourcesDir) return null;
  const nested = path.join(resourcesDir, 'app', 'dsh', 'node_modules');
  if (fs.existsSync(nested)) return nested;
  const direct = path.join(resourcesDir, 'node_modules');
  if (fs.existsSync(direct)) return direct;
  return null;
}

// ── YAML 解析（复用 DSH 内置 yaml v2，原生支持 !!js 自定义标签与注释保留）────

export class JsExpr {
  constructor(expr) {
    this.expr = String(expr ?? '');
  }
}

const JS_YAML_TAG = {
  tag: 'tag:yaml.org,2002:js',
  identify: (v) => v instanceof JsExpr,
  resolve: (str) => new JsExpr(str),
  stringify: (item) => item.value.expr,
};

let cachedYaml = undefined;

export function loadYamlLib(resourcesDir) {
  if (cachedYaml !== undefined) return cachedYaml;
  const localReq = createRequire(import.meta.url);
  try {
    cachedYaml = localReq('yaml');
    return cachedYaml;
  } catch {}

  const resDir = resourcesDir || resolveDshResourcesDir();
  const nm = getDshNodeModulesDir(resDir);
  if (nm) {
    const yamlPkg = path.join(nm, 'yaml', 'package.json');
    if (fs.existsSync(yamlPkg)) {
      try {
        const dshReq = createRequire(yamlPkg);
        cachedYaml = dshReq('.');
        return cachedYaml;
      } catch {}
    }
  }
  cachedYaml = null;
  return null;
}

export function parseYamlSafe(text, resourcesDir) {
  if (!text || !text.trim()) return null;
  const yaml = loadYamlLib(resourcesDir);
  if (yaml) {
    return yaml.parse(text, { customTags: [JS_YAML_TAG] });
  }
  throw new Error('未找到 YAML 解析器（请确认 DeepSeek Harness 已正确安装或安装 npm 包 yaml）');
}

function parseYamlDocSafe(text, resourcesDir) {
  const yaml = loadYamlLib(resourcesDir);
  if (!yaml) {
    throw new Error('未找到 YAML 解析器（请确认 DeepSeek Harness 已正确安装或安装 npm 包 yaml）');
  }
  return {
    yaml,
    doc: yaml.parseDocument(text || '[]\n', { customTags: [JS_YAML_TAG] }),
  };
}

function readPatchRows(filePath, resourcesDir) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const parsed = parseYamlSafe(text, resourcesDir);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 展平顶层 patch 数组（兼容 `- id: ...` 与 `- insert: [...]`）。 */
function flattenPatchEntries(rows) {
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.insert)) {
      for (const sub of item.insert) {
        if (sub && typeof sub === 'object') out.push({ ...sub, _viaInsert: true });
      }
    } else if (item.id || item.name) {
      out.push({ ...item, _viaInsert: false });
    }
  }
  return out;
}

// ── 1. 动态发现 Provider / Model / ReasoningEfforts ─────────────────────────

function normalizeModelEntry(m) {
  if (!m) return null;
  if (typeof m === 'string') {
    return { id: m, name: m, reasoningEfforts: [], contextWindow: null, maxTokens: null };
  }
  if (typeof m !== 'object' || !m.id) return null;
  let efforts = [];
  if (m.reasoningEfforts && typeof m.reasoningEfforts === 'object' && !Array.isArray(m.reasoningEfforts)) {
    efforts = Object.keys(m.reasoningEfforts);
  } else if (Array.isArray(m.reasoningEfforts)) {
    efforts = m.reasoningEfforts.map(String);
  }
  return {
    id: String(m.id),
    name: String(m.name || m.id),
    reasoningEfforts: efforts,
    contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
    maxTokens: typeof m.maxTokens === 'number' ? m.maxTokens : null,
  };
}

function readOfficialDeepSeekProvider(dshNodeModules, overrideRow) {
  const models = [];
  let officialEfforts = [];

  if (dshNodeModules) {
    const pkgDir = path.join(dshNodeModules, '@deepseek-ai', 'dsh-llm-deepseek');
    // 动态读取 config.ts / lib/config.js 里声明的 reasoningEffort 枚举
    for (const rel of ['src/config.ts', 'lib/config.js']) {
      const p = path.join(pkgDir, rel);
      if (fs.existsSync(p)) {
        try {
          const src = fs.readFileSync(p, 'utf8');
          const m = src.match(/reasoningEffort\s*:\s*z\.union\(\s*\[([^\]]+)\]/);
          if (m) {
            const found = Array.from(m[1].matchAll(/['"]([^'"]+)['"]/g)).map((x) => x[1]);
            if (found.length) {
              officialEfforts = found;
              break;
            }
          }
        } catch {}
      }
    }
    // 动态读取 DEFAULT_MODELS
    for (const rel of ['src/models.ts', 'lib/models.js']) {
      const p = path.join(pkgDir, rel);
      if (fs.existsSync(p)) {
        try {
          const src = fs.readFileSync(p, 'utf8');
          const blocks = src.match(/\{[^{}]*id\s*:\s*['"][^'"]+['"][^{}]*\}/g) || [];
          for (const blk of blocks) {
            const idM = blk.match(/id\s*:\s*['"]([^'"]+)['"]/);
            if (!idM) continue;
            const nameM = blk.match(/name\s*:\s*['"]([^'"]+)['"]/);
            models.push({
              id: idM[1],
              name: nameM ? nameM[1] : idM[1],
              reasoningEfforts: [...officialEfforts],
              contextWindow: 1048576,
              maxTokens: null,
            });
          }
          if (models.length) break;
        } catch {}
      }
    }
  }

  // 如果用户在 cordis.patch.yml 覆盖了 llm-deepseek.config.models
  const overrideModels = overrideRow?.config?.models;
  const finalModels = Array.isArray(overrideModels) && overrideModels.length
    ? overrideModels.map((m) => {
        const norm = normalizeModelEntry(m);
        if (norm && !norm.reasoningEfforts.length && officialEfforts.length) {
          norm.reasoningEfforts = [...officialEfforts];
        }
        return norm;
      }).filter(Boolean)
    : models;

  if (!finalModels.length) return null;
  return {
    id: 'deepseek-official',
    name: 'DeepSeek Official',
    kind: 'builtin',
    pluginName: '@deepseek-ai/dsh-llm-deepseek-api-key',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    baseURL: overrideRow?.config?.baseURL || 'https://api.deepseek.com/anthropic',
    models: finalModels,
  };
}

function extractProvidersFromPatch(rows) {
  const entries = flattenPatchEntries(rows);
  const providers = new Map();
  let defaultModel = null;
  let llmDeepSeekRow = null;

  for (const e of entries) {
    if (e.disabled === true) continue;
    if (e.id === 'agent-default-model' && e.config) {
      defaultModel = {
        provider: e.config.provider || '',
        model: e.config.model || '',
        reasoningEffort: e.config.reasoningEffort || '',
      };
    }
    if (e.id === 'llm-deepseek') {
      llmDeepSeekRow = e;
    }
    if (e.id === 'llm-pi-ai' && e.config?.providers && typeof e.config.providers === 'object') {
      for (const [pid, pcfg] of Object.entries(e.config.providers)) {
        if (!pcfg || typeof pcfg !== 'object') continue;
        const models = Array.isArray(pcfg.models) ? pcfg.models.map(normalizeModelEntry).filter(Boolean) : [];
        providers.set(pid, {
          id: pid,
          name: pid,
          kind: 'pi-ai',
          pluginName: '@deepseek-ai/dsh-llm-pi-ai',
          apiKeyEnv: pcfg.apiKeyEnv || null,
          baseURL: pcfg.baseURL || null,
          api: pcfg.api || null,
          models,
          rawConfig: pcfg,
        });
      }
    } else if (e.id && e.config && Array.isArray(e.config.models) && e.id !== 'llm-deepseek') {
      // 独立 adapter 插件路由（例如 mistral-response / dsh-mistral-response）
      const models = e.config.models.map(normalizeModelEntry).filter(Boolean);
      providers.set(e.id, {
        id: e.id,
        name: e.id,
        kind: 'standalone',
        pluginName: e.name || e.id,
        apiKeyEnv: e.config.apiKeyEnv || null,
        baseURL: e.config.baseURL || null,
        models,
        rawEntry: { id: e.id, name: e.name, config: e.config },
      });
    }
  }

  return { providers, defaultModel, llmDeepSeekRow };
}

export function discoverProviders(resourcesDir) {
  const resDir = resourcesDir || resolveDshResourcesDir();
  const nm = getDshNodeModulesDir(resDir);
  const baseRows = nm ? readPatchRows(path.join(nm, '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'), resDir) : [];
  const sdkRows = readPatchRows(path.join(getProfileDir('sdk'), 'cordis.patch.yml'), resDir);
  const desktopRows = readPatchRows(path.join(getProfileDir('desktop'), 'cordis.patch.yml'), resDir);

  const baseInfo = extractProvidersFromPatch(baseRows);
  const sdkInfo = extractProvidersFromPatch(sdkRows);
  const desktopInfo = extractProvidersFromPatch(desktopRows);

  const sdkMap = new Map();
  // 先挂 SDK 显式声明的供应商
  for (const [id, p] of sdkInfo.providers) sdkMap.set(id, p);
  // 再挂 dsh-base 内置的 deepseek-official
  const officialSdk = readOfficialDeepSeekProvider(nm, sdkInfo.llmDeepSeekRow);
  if (officialSdk && !sdkMap.has(officialSdk.id)) {
    sdkMap.set(officialSdk.id, officialSdk);
  }

  const desktopOnly = [];
  for (const [id, p] of desktopInfo.providers) {
    if (!sdkMap.has(id)) {
      desktopOnly.push({
        id: p.id,
        name: p.name,
        kind: p.kind,
        pluginName: p.pluginName,
        apiKeyEnv: p.apiKeyEnv,
        baseURL: p.baseURL,
        modelCount: p.models.length,
        models: p.models.map((m) => ({ id: m.id, name: m.name, reasoningEfforts: m.reasoningEfforts })),
      });
    }
  }

  const sdkProviders = Array.from(sdkMap.values()).map(({ rawConfig, rawEntry, ...pub }) => pub);
  const sdkDefaultModel = sdkInfo.defaultModel || baseInfo.defaultModel || {
    provider: sdkProviders[0]?.id || 'deepseek-official',
    model: sdkProviders[0]?.models?.[0]?.id || '',
    reasoningEffort: '',
  };

  return {
    sdkProviders,
    desktopOnlyProviders: desktopOnly,
    sdkDefaultModel,
    _desktopRawProviders: desktopInfo.providers,
  };
}

// ── 2. 动态发现执行模式（Agent Presets：官方 + 桌面自定义）──────────────────

function flattenPresetPlugins(plugins, out = []) {
  if (!Array.isArray(plugins)) return out;
  for (const p of plugins) {
    if (!p || typeof p !== 'object') continue;
    if (p.group && Array.isArray(p.config)) {
      flattenPresetPlugins(p.config, out);
    } else {
      out.push(p);
    }
  }
  return out;
}

const UNSUPPORTED_IN_SDK_NAMES = [
  '@deepseek-ai/dsh-terminal',
  '@deepseek-ai/dsh-terminal-bash',
  '@deepseek-ai/dsh-tool-bash-persistent',
  '@deepseek-ai/dsh-tool-pwsh-persistent',
  '@deepseek-ai/dsh-client-ui-',
];

function summarizePresetEntry(presetEntry, source) {
  const cfg = presetEntry.config || {};
  const id = String(cfg.id || presetEntry.id || '').replace(/^preset-/, '');
  if (!id) return null;
  const flat = flattenPresetPlugins(cfg.plugins || []);
  const enabledNames = new Set();
  const enabledIds = new Set();
  const disabledIds = new Set();
  const sdkNotes = [];
  const byId = new Map();

  for (const p of flat) {
    if (!p.id) continue;
    byId.set(p.id, p);
    if (p.disabled === true) {
      disabledIds.add(p.id);
    } else {
      enabledIds.add(p.id);
      if (p.name) enabledNames.add(String(p.name));
    }
    const pkg = String(p.name || '');
    if (UNSUPPORTED_IN_SDK_NAMES.some((u) => pkg.startsWith(u))) {
      sdkNotes.push(`${p.id} (${pkg}) 仅桌面交互终端/UI可用，SDK 模式将跳过`);
    }
  }

  const usesPtc = enabledIds.has('tool-executor-ptc') || enabledNames.has('@deepseek-ai/dsh-tool-executor-ptc');
  return {
    id,
    order: typeof cfg.order === 'number' ? cfg.order : 99,
    source, // 'builtin' | 'desktop' | 'desktop-plugin'
    executor: usesPtc ? 'ptc' : 'native',
    hasCordis: enabledIds.has('tool-cordis'),
    hasWeb: enabledIds.has('tool-web'),
    hasTodo: enabledIds.has('tool-todo'),
    hasOffice: enabledIds.has('tool-office'),
    sdkNotes: Array.from(new Set(sdkNotes)),
    _plugins: flat,
    _byId: byId,
  };
}

export function discoverPresets(resourcesDir) {
  const resDir = resourcesDir || resolveDshResourcesDir();
  const nm = getDshNodeModulesDir(resDir);
  const map = new Map();

  // 1) DSH 官方内置预设 (@deepseek-ai/dsh-web-app/presets/*.patch.yml)
  if (nm) {
    const presetsDir = path.join(nm, '@deepseek-ai', 'dsh-web-app', 'presets');
    if (fs.existsSync(presetsDir)) {
      const files = fs.readdirSync(presetsDir).filter((f) => f.endsWith('.patch.yml')).sort();
      for (const f of files) {
        const rows = readPatchRows(path.join(presetsDir, f), resDir);
        for (const e of flattenPatchEntries(rows)) {
          if (e.name === '@deepseek-ai/dsh-agent-preset' && e.disabled !== true) {
            const s = summarizePresetEntry(e, 'builtin');
            if (s) map.set(s.id, s);
          }
        }
      }
    }
  }

  // 2) 桌面版已装插件中的预设声明
  const desktopNm = path.join(getProfileDir('desktop'), 'node_modules');
  const desktopPkg = readJsonSafe(path.join(getProfileDir('desktop'), 'package.json'));
  const desktopDeps = Object.keys(desktopPkg?.dependencies || {});
  for (const dep of desktopDeps) {
    const patchFile = path.join(desktopNm, dep, 'cordis.patch.yml');
    if (fs.existsSync(patchFile)) {
      for (const e of flattenPatchEntries(readPatchRows(patchFile, resDir))) {
        if (e.name === '@deepseek-ai/dsh-agent-preset' && e.disabled !== true) {
          const s = summarizePresetEntry(e, `plugin:${dep}`);
          if (s) map.set(s.id, s);
        }
      }
    }
  }

  // 3) 桌面版用户自定义 / 覆盖预设 (desktop/cordis.patch.yml)
  const desktopRows = readPatchRows(path.join(getProfileDir('desktop'), 'cordis.patch.yml'), resDir);
  let desktopSelectedPreset = null;
  for (const e of flattenPatchEntries(desktopRows)) {
    if (e.id === 'agent-preset-registry' && e.config) {
      desktopSelectedPreset = e.config.selectedDefault || e.config.default || null;
    }
    if (e.name === '@deepseek-ai/dsh-agent-preset' && e.disabled !== true) {
      const s = summarizePresetEntry(e, 'desktop');
      if (s) map.set(s.id, s);
    }
  }

  const list = Array.from(map.values()).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

  // 检测当前 sdk/cordis.patch.yml 实际激活的预设
  const bridgeCfg = readBridgeConfig();
  let activePreset = bridgeCfg.preset && map.has(bridgeCfg.preset) ? bridgeCfg.preset : null;
  if (!activePreset) {
    const sdkEntries = flattenPatchEntries(readPatchRows(path.join(getProfileDir('sdk'), 'cordis.patch.yml'), resDir));
    const ptcRow = [...sdkEntries].reverse().find((e) => e.id === 'tool-executor-ptc');
    const cordisRow = [...sdkEntries].reverse().find((e) => e.id === 'tool-cordis');
    if (ptcRow && ptcRow.disabled === false && map.has('ptc')) activePreset = 'ptc';
    else if (cordisRow && cordisRow.disabled !== true && map.has('cordis')) activePreset = 'cordis';
    else if (map.has('standard')) activePreset = 'standard';
    else activePreset = list[0]?.id || '';
  }

  return {
    presets: list.map(({ _plugins, _byId, ...pub }) => pub),
    activePreset,
    desktopSelectedPreset,
    _presetMap: map,
  };
}

// ── 3. 动态发现权限模式（Permission Presets）────────────────────────────────

export function discoverPermissionPresets(resourcesDir) {
  const resDir = resourcesDir || resolveDshResourcesDir();
  const nm = getDshNodeModulesDir(resDir);
  const sources = [
    { label: 'dsh-base', file: nm ? path.join(nm, '@deepseek-ai', 'dsh-base', 'cordis.patch.yml') : null },
    { label: 'desktop', file: path.join(getProfileDir('desktop'), 'cordis.patch.yml') },
    { label: 'sdk', file: path.join(getProfileDir('sdk'), 'cordis.patch.yml') },
  ];

  const merged = new Map();
  let defaultPreset = '';

  for (const src of sources) {
    if (!src.file || !fs.existsSync(src.file)) continue;
    const entries = flattenPatchEntries(readPatchRows(src.file, resDir));
    for (const e of entries) {
      if ((e.id === 'permission' || e.name === '@deepseek-ai/dsh-permission-presets') && e.config) {
        if (e.config.defaultPreset) defaultPreset = String(e.config.defaultPreset);
        if (e.config.presets && typeof e.config.presets === 'object') {
          for (const [pid, pcfg] of Object.entries(e.config.presets)) {
            if (!pcfg || typeof pcfg !== 'object') continue;
            merged.set(pid, {
              id: pid,
              sandbox: String(pcfg.sandbox || pid),
              approval: String(pcfg.approval || 'ask'),
              source: src.label,
              needsApprovalWarning: String(pcfg.approval || 'ask') !== 'never',
            });
          }
        }
      }
    }
  }

  const presets = Array.from(merged.values());
  if (!defaultPreset && presets.length) {
    defaultPreset = presets.find((p) => p.approval === 'never')?.id || presets[0].id;
  }

  return { presets, defaultPreset };
}

// ── 4. 动态发现 SDK / Desktop 插件 ──────────────────────────────────────────

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

const CORE_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-web-app',
]);

const UI_ONLY_PATTERNS = [
  /dsh-web-app/i,
  /dsh-client-ui/i,
  /git-panel/i,
  /skills-manager/i,
  /claude-design/i,
  /design-studio/i,
  /terminal-bundle/i,
  /plugin-market-bundle/i,
  /cua-bundle/i,
  /forge-bundle/i,
  /dsh-purge-community/i,
  /dsh-remotion/i,
];

function classifyDesktopPlugin(pkgName, profileDir) {
  if (CORE_BUNDLES.has(pkgName)) return { uiOnly: true, reason: 'DSH 核心包' };
  if (UI_ONLY_PATTERNS.some((re) => re.test(pkgName))) {
    return { uiOnly: true, reason: '桌面端 UI / 浏览器面板专用插件' };
  }
  const pkgDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'));
  const patchPath = path.join(pkgDir, 'cordis.patch.yml');
  if (fs.existsSync(patchPath)) {
    try {
      const content = fs.readFileSync(patchPath, 'utf8');
      if (/client-ui|web-app|ui-settings|ui-chat|sidebar/i.test(content) && !/mcp|tool-|web-search|llm/i.test(content)) {
        return { uiOnly: true, reason: '包含桌面端 UI 扩展点' };
      }
    } catch {}
  }
  return { uiOnly: false, reason: null };
}

export function discoverPlugins(resourcesDir) {
  const sdkDir = getProfileDir('sdk');
  const desktopDir = getProfileDir('desktop');
  const sdkPkg = readJsonSafe(path.join(sdkDir, 'package.json')) || {};
  const desktopPkg = readJsonSafe(path.join(desktopDir, 'package.json')) || {};

  const sdkDeps = sdkPkg.dependencies || {};
  const sdkBundles = new Set(sdkPkg.dsh?.profile?.bundles || []);
  const sdkRows = flattenPatchEntries(readPatchRows(path.join(sdkDir, 'cordis.patch.yml'), resourcesDir));
  const patchByName = new Map();
  for (const r of sdkRows) {
    if (r.name) patchByName.set(String(r.name), r);
  }

  const sdkPlugins = [];
  const sdkNameSet = new Set();

  for (const [name, version] of Object.entries(sdkDeps)) {
    if (CORE_BUNDLES.has(name)) continue;
    sdkNameSet.add(name);
    const inBundles = sdkBundles.has(name);
    const patchRow = patchByName.get(name);
    const viaPatch = Boolean(patchRow);
    const enabled = inBundles || (viaPatch && patchRow.disabled !== true);
    const pkgPath = path.join(sdkDir, 'node_modules', ...name.split('/'), 'package.json');
    const meta = readJsonSafe(pkgPath);
    sdkPlugins.push({
      name,
      version: meta?.version || String(version),
      spec: String(version),
      description: meta?.description || '',
      enabled,
      mode: inBundles ? 'bundle' : (viaPatch ? 'patch' : 'dependency'),
      installed: fs.existsSync(pkgPath),
    });
  }

  // 也收录写在 bundles 里但不在 dependencies 的非核心包
  for (const b of sdkBundles) {
    if (CORE_BUNDLES.has(b) || sdkNameSet.has(b)) continue;
    sdkNameSet.add(b);
    sdkPlugins.push({
      name: b,
      version: 'builtin',
      spec: 'bundle',
      description: '',
      enabled: true,
      mode: 'bundle',
      installed: true,
    });
  }

  const desktopDeps = desktopPkg.dependencies || {};
  const desktopImportable = [];
  const desktopUiOnly = [];

  for (const [name, version] of Object.entries(desktopDeps)) {
    if (CORE_BUNDLES.has(name) || sdkNameSet.has(name)) continue;
    const pkgPath = path.join(desktopDir, 'node_modules', ...name.split('/'), 'package.json');
    const meta = readJsonSafe(pkgPath);
    const cls = classifyDesktopPlugin(name, desktopDir);
    const item = {
      name,
      version: meta?.version || String(version),
      spec: String(version),
      description: meta?.description || '',
      uiOnly: cls.uiOnly,
      reason: cls.reason,
    };
    if (cls.uiOnly) desktopUiOnly.push(item);
    else desktopImportable.push(item);
  }

  return { sdkPlugins, desktopImportable, desktopUiOnly };
}

// ── 5. 凭据健康检查（严格只返回布尔状态，绝不暴露明文！）────────────────────

function readCredentialKeysOnly(resourcesDir) {
  const dshHome = getDshHome();
  const credYamlKeys = new Set();
  const envFileKeys = new Set();

  // ~/.dsh/.credentials.yaml
  const credPath = path.join(dshHome, '.credentials.yaml');
  if (fs.existsSync(credPath)) {
    try {
      const parsed = parseYamlSafe(fs.readFileSync(credPath, 'utf8'), resourcesDir);
      const refs = parsed?.refs && typeof parsed.refs === 'object' ? parsed.refs : parsed;
      if (refs && typeof refs === 'object') {
        for (const [k, v] of Object.entries(refs)) {
          if (typeof v === 'string' ? v.trim().length > 0 : Boolean(v)) {
            credYamlKeys.add(k);
          }
        }
      }
    } catch {
      // 兜底用行级正则只抽键名，绝不保留值
      try {
        const lines = fs.readFileSync(credPath, 'utf8').split(/\r?\n/);
        for (const l of lines) {
          const m = l.match(/^\s*([A-Z][A-Z0-9_]{1,63})\s*:\s*\S+/);
          if (m) credYamlKeys.add(m[1]);
        }
      } catch {}
    }
  }

  // ~/.dsh/.env
  const envPath = path.join(dshHome, '.env');
  if (fs.existsSync(envPath)) {
    try {
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const l of lines) {
        const trimmed = l.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const k = trimmed.slice(0, eq).replace(/^export\s+/, '').trim();
        const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        if (k && v.length > 0) envFileKeys.add(k);
      }
    } catch {}
  }

  return { credYamlKeys, envFileKeys };
}

export function checkCredentialsHealth({ activeProvider, sdkProviders, sdkPlugins, resourcesDir }) {
  const required = new Map(); // ref -> owner

  const activeProvObj = sdkProviders.find((p) => p.id === activeProvider);
  if (activeProvObj?.apiKeyEnv) {
    required.set(activeProvObj.apiKeyEnv, `当前供应商 (${activeProvObj.id})`);
  }

  // 扫描 sdk/cordis.patch.yml 里的 tavilyKeyRefs 与 ${credential:XXX}
  const sdkPatchPath = path.join(getProfileDir('sdk'), 'cordis.patch.yml');
  if (fs.existsSync(sdkPatchPath)) {
    try {
      const raw = fs.readFileSync(sdkPatchPath, 'utf8');
      for (const m of raw.matchAll(/\$\{credential:([A-Z][A-Z0-9_]*)\}/g)) {
        if (!required.has(m[1])) required.set(m[1], 'SDK 配置引用');
      }
      const entries = flattenPatchEntries(readPatchRows(sdkPatchPath, resourcesDir));
      for (const e of entries) {
        if (e.id === 'web-search-plus' && Array.isArray(e.config?.tavilyKeyRefs)) {
          for (const ref of e.config.tavilyKeyRefs) {
            if (typeof ref === 'string' && !required.has(ref)) {
              required.set(ref, 'web-search-plus');
            }
          }
        }
      }
    } catch {}
  }

  if (sdkPlugins.some((p) => p.name === 'dsh-mcp-context7' && p.enabled)) {
    if (!required.has('CONTEXT7_API_KEY')) {
      required.set('CONTEXT7_API_KEY', 'dsh-mcp-context7（可选，提升限额）');
    }
  }

  const { credYamlKeys, envFileKeys } = readCredentialKeysOnly(resourcesDir);
  const items = [];
  for (const [ref, owner] of required.entries()) {
    let source = null;
    if (credYamlKeys.has(ref)) source = 'credentials.yaml';
    else if (process.env[ref] && String(process.env[ref]).trim().length > 0) source = 'process.env';
    else if (envFileKeys.has(ref)) source = '~/.dsh/.env';
    items.push({
      ref,
      owner,
      configured: Boolean(source),
      source,
    });
  }
  return items;
}

// ── 汇总当前有效运行配置（供 dsh-runtime.mjs & Sidecar GET /api/settings 使用）─

export function getEffectiveRuntimeConfig() {
  const bridgeCfg = readBridgeConfig();
  const dshBin = resolveDshBin(bridgeCfg.dshBin);
  const resourcesDir = resolveDshResourcesDir(dshBin);
  const { sdkDefaultModel, sdkProviders } = discoverProviders(resourcesDir);
  const { defaultPreset: defaultPerm } = discoverPermissionPresets(resourcesDir);

  const provider = process.env.DSH_BRIDGE_PROVIDER || bridgeCfg.provider || sdkDefaultModel.provider || 'deepseek-official';
  const provObj = sdkProviders.find((p) => p.id === provider);
  const model =
    process.env.DSH_BRIDGE_MODEL ||
    bridgeCfg.model ||
    (sdkDefaultModel.provider === provider ? sdkDefaultModel.model : '') ||
    provObj?.models?.[0]?.id ||
    sdkDefaultModel.model ||
    'deepseek-flash';

  const modelObj = provObj?.models?.find((m) => m.id === model);
  let reasoningEffort =
    process.env.DSH_BRIDGE_REASONING_EFFORT !== undefined
      ? process.env.DSH_BRIDGE_REASONING_EFFORT
      : (bridgeCfg.reasoningEffort !== undefined ? bridgeCfg.reasoningEffort : sdkDefaultModel.reasoningEffort || '');

  // 若选中的模型支持 reasoningEfforts 且当前值不在允许列表内，自动回退为空（由 DSH 默认处理）
  if (reasoningEffort && modelObj?.reasoningEfforts?.length && !modelObj.reasoningEfforts.includes(reasoningEffort)) {
    reasoningEffort = '';
  }

  const permissionMode =
    process.env.DSH_BRIDGE_PERMISSION_MODE ||
    bridgeCfg.permissionMode ||
    defaultPerm ||
    'danger-full-access';

  return {
    dshBin,
    dshBinExists: isExecutableFile(dshBin),
    resourcesDir,
    provider,
    model,
    reasoningEffort,
    permissionMode,
    preset: bridgeCfg.preset || '',
    notifications: bridgeCfg.notifications !== false,
  };
}

export function getFullSettingsSnapshot() {
  const bridgeCfg = readBridgeConfig();
  const dshBin = resolveDshBin(bridgeCfg.dshBin);
  const resourcesDir = resolveDshResourcesDir(dshBin);

  const { sdkProviders, desktopOnlyProviders, sdkDefaultModel } = discoverProviders(resourcesDir);
  const { presets, activePreset, desktopSelectedPreset } = discoverPresets(resourcesDir);
  const { presets: permissionPresets, defaultPreset: defaultPermissionPreset } = discoverPermissionPresets(resourcesDir);
  const { sdkPlugins, desktopImportable, desktopUiOnly } = discoverPlugins(resourcesDir);

  const effective = getEffectiveRuntimeConfig();
  const credentials = checkCredentialsHealth({
    activeProvider: effective.provider,
    sdkProviders,
    sdkPlugins,
    resourcesDir,
  });

  return {
    platform: process.platform,
    dshHome: getDshHome(),
    stateDir: getStateDir(),
    dshBin: {
      resolved: dshBin,
      exists: isExecutableFile(dshBin),
      override: bridgeCfg.dshBin || '',
      resourcesFound: Boolean(resourcesDir),
    },
    current: {
      provider: effective.provider,
      model: effective.model,
      reasoningEffort: effective.reasoningEffort,
      permissionMode: effective.permissionMode,
      preset: activePreset || effective.preset || '',
      notifications: effective.notifications,
    },
    sdkDefaultModel,
    providers: sdkProviders,
    desktopOnlyProviders,
    presets,
    desktopSelectedPreset,
    permissionPresets,
    defaultPermissionPreset,
    plugins: {
      sdk: sdkPlugins,
      desktopImportable,
      desktopUiOnly,
    },
    credentials,
  };
}

// ── 安全修改 sdk/cordis.patch.yml（带 .bak 备份 + 保留注释与 !!js）────────────

function mutateSdkPatchYaml(mutator, resourcesDir) {
  const sdkPatchPath = path.join(getProfileDir('sdk'), 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(sdkPatchPath), { recursive: true });
  const existed = fs.existsSync(sdkPatchPath);
  const raw = existed ? fs.readFileSync(sdkPatchPath, 'utf8') : '[]\n';

  if (existed) {
    fs.copyFileSync(sdkPatchPath, `${sdkPatchPath}.bak`);
  }

  const { yaml, doc } = parseYamlDocSafe(raw, resourcesDir);
  if (!doc.contents || !Array.isArray(doc.contents.items)) {
    doc.contents = doc.createNode([]);
  }

  mutator(doc, yaml);

  const out = doc.toString({ lineWidth: 120 });
  writeAtomic(sdkPatchPath, out);
}

function findTopLevelRowNode(doc, id) {
  const items = doc.contents?.items || [];
  for (let i = items.length - 1; i >= 0; i--) {
    const node = items[i];
    if (node && typeof node.get === 'function' && node.get('id') === id) {
      return { index: i, node };
    }
  }
  return null;
}

function upsertTopLevelRow(doc, id, obj) {
  const found = findTopLevelRowNode(doc, id);
  const newNode = doc.createNode(obj);
  if (found) {
    doc.contents.items[found.index] = newNode;
  } else {
    doc.contents.items.push(newNode);
  }
}

function removeTopLevelRow(doc, id) {
  const items = doc.contents?.items || [];
  for (let i = items.length - 1; i >= 0; i--) {
    const node = items[i];
    if (node && typeof node.get === 'function' && node.get('id') === id) {
      items.splice(i, 1);
    }
  }
}

function upsertInsertEntry(doc, id, entryObj) {
  const items = doc.contents?.items || [];
  for (const item of items) {
    if (item && typeof item.get === 'function' && item.has('insert')) {
      const seq = item.get('insert', true);
      if (seq && Array.isArray(seq.items)) {
        for (let j = 0; j < seq.items.length; j++) {
          if (seq.items[j]?.get?.('id') === id) {
            seq.items[j] = doc.createNode(entryObj);
            return;
          }
        }
      }
    }
  }
  // 追加新的 - insert: [entryObj]
  doc.contents.items.push(doc.createNode({ insert: [entryObj] }));
}

function applyPresetToSdkPatchDoc(doc, presetObj) {
  if (!presetObj) return;
  const byId = presetObj._byId || new Map();
  const usesPtc = presetObj.executor === 'ptc';

  // 1) 执行器切换：native vs ptc
  upsertTopLevelRow(doc, 'tool-executor-native', { id: 'tool-executor-native', disabled: usesPtc });
  upsertTopLevelRow(doc, 'tool-executor-ptc', { id: 'tool-executor-ptc', disabled: !usesPtc });

  // 2) workflow-ptc / tool-workflow（始终遵循预设，但桥接保持单层 subagent.maxDepth: 0）
  const wfPtc = byId.get('workflow-ptc');
  const toolWf = byId.get('tool-workflow');
  upsertTopLevelRow(doc, 'workflow-ptc', { id: 'workflow-ptc', disabled: usesPtc || wfPtc?.disabled === true || !wfPtc });
  upsertTopLevelRow(doc, 'tool-workflow', { id: 'tool-workflow', disabled: usesPtc || toolWf?.disabled === true || !toolWf });

  if (usesPtc && !findTopLevelRowNode(doc, 'ptc-runtime')) {
    upsertTopLevelRow(doc, 'ptc-runtime', {
      id: 'ptc-runtime',
      name: '@deepseek-ai/dsh-ptc-runtime-node',
      config: { executionMode: 'persistent-in-memory', scriptPersistence: false },
    });
  }

  // 3) 可选工具：tool-cordis / tool-todo / tool-web / tool-office
  const cordis = byId.get('tool-cordis');
  if (cordis && cordis.disabled !== true) {
    upsertInsertEntry(doc, 'tool-cordis', { id: 'tool-cordis', name: '@deepseek-ai/dsh-tool-cordis' });
  } else {
    // 如果之前启用过 tool-cordis，禁用之
    const existingInsert = (doc.contents?.items || []).some((it) =>
      it?.has?.('insert') && it.get('insert', true)?.items?.some?.((sub) => sub?.get?.('id') === 'tool-cordis'),
    );
    if (existingInsert) {
      upsertTopLevelRow(doc, 'tool-cordis', { id: 'tool-cordis', disabled: true });
    } else {
      removeTopLevelRow(doc, 'tool-cordis');
    }
  }

  const todo = byId.get('tool-todo');
  upsertTopLevelRow(doc, 'tool-todo', {
    id: 'tool-todo',
    disabled: !todo || todo.disabled === true,
    ...(todo?.config ? { config: todo.config } : {}),
  });

  const office = byId.get('tool-office');
  upsertTopLevelRow(doc, 'tool-office', {
    id: 'tool-office',
    disabled: !office || office.disabled === true,
  });

  // 4) 强制保留桥接隔离底线：禁止递归 subagent + 独立会话目录
  if (!findTopLevelRowNode(doc, 'subagent')) {
    upsertTopLevelRow(doc, 'subagent', {
      id: 'subagent',
      name: '@deepseek-ai/dsh-subagent',
      config: { maxDepth: 0 },
    });
  }
  if (!findTopLevelRowNode(doc, 'session-persistence-jsonl')) {
    upsertTopLevelRow(doc, 'session-persistence-jsonl', {
      id: 'session-persistence-jsonl',
      name: '@deepseek-ai/dsh-session-persistence-jsonl',
      config: { root: new JsExpr("dshHomePath('bridge-sessions')") },
    });
  }
}

// ── 保存运行时设置（严格按动态白名单校验）────────────────────────────────────

export function saveRuntimeSettings(payload = {}) {
  const curCfg = readBridgeConfig();
  const nextDshBinOverride = payload.dshBin !== undefined ? String(payload.dshBin).trim() : (curCfg.dshBin || '');
  if (nextDshBinOverride && !isExecutableFile(nextDshBinOverride)) {
    throw new Error(`指定的 DSH 路径不存在或不是文件: ${nextDshBinOverride}`);
  }

  const dshBin = resolveDshBin(nextDshBinOverride);
  const resourcesDir = resolveDshResourcesDir(dshBin);

  const { sdkProviders } = discoverProviders(resourcesDir);
  const { presets, _presetMap } = discoverPresets(resourcesDir);
  const { presets: permissionPresets } = discoverPermissionPresets(resourcesDir);

  const effective = getEffectiveRuntimeConfig();
  const provider = payload.provider !== undefined ? String(payload.provider) : effective.provider;
  const provObj = sdkProviders.find((p) => p.id === provider);
  if (!provObj) {
    throw new Error(`无效的供应商 "${provider}"（可选：${sdkProviders.map((p) => p.id).join(', ') || '无'}）`);
  }

  const model = payload.model !== undefined ? String(payload.model) : effective.model;
  const modelObj = provObj.models.find((m) => m.id === model);
  if (!modelObj) {
    throw new Error(`供应商 "${provider}" 下不存在模型 "${model}"（可选：${provObj.models.map((m) => m.id).join(', ') || '无'}）`);
  }

  const reasoningEffort = payload.reasoningEffort !== undefined ? String(payload.reasoningEffort) : effective.reasoningEffort;
  if (reasoningEffort !== '') {
    if (!modelObj.reasoningEfforts.length) {
      throw new Error(`模型 "${model}" 未声明 reasoningEfforts，不能设置推理强度 "${reasoningEffort}"`);
    }
    if (!modelObj.reasoningEfforts.includes(reasoningEffort)) {
      throw new Error(`模型 "${model}" 不支持推理强度 "${reasoningEffort}"（仅允许：${modelObj.reasoningEfforts.join(', ')}）`);
    }
  }

  const permissionMode = payload.permissionMode !== undefined ? String(payload.permissionMode) : effective.permissionMode;
  if (permissionPresets.length && !permissionPresets.some((p) => p.id === permissionMode)) {
    throw new Error(`无效的权限模式 "${permissionMode}"（仅允许：${permissionPresets.map((p) => p.id).join(', ')}）`);
  }

  const preset = payload.preset !== undefined ? String(payload.preset) : (curCfg.preset || '');
  if (preset && presets.length && !_presetMap.has(preset)) {
    throw new Error(`无效的执行模式预设 "${preset}"（仅允许：${presets.map((p) => p.id).join(', ')}）`);
  }

  const notifications = payload.notifications !== undefined ? Boolean(payload.notifications) : (curCfg.notifications !== false);

  // 1) 写入 ~/.dsh-bridge/config.json
  writeBridgeConfig({
    provider,
    model,
    reasoningEffort,
    permissionMode,
    preset,
    dshBin: nextDshBinOverride,
    notifications,
  });

  // 2) 同步写入 sdk/cordis.patch.yml（agent-default-model + 可选预设变更）
  mutateSdkPatchYaml((doc) => {
    const modelCfg = { provider, model };
    if (reasoningEffort) modelCfg.reasoningEffort = reasoningEffort;
    upsertTopLevelRow(doc, 'agent-default-model', {
      id: 'agent-default-model',
      name: '@deepseek-ai/dsh-agent-default-model',
      config: modelCfg,
    });
    if (preset && _presetMap.has(preset)) {
      applyPresetToSdkPatchDoc(doc, _presetMap.get(preset));
    }
  }, resourcesDir);

  return { ok: true, snapshot: getFullSettingsSnapshot() };
}

// ── 从桌面版一键同步 Provider 到 SDK ────────────────────────────────────────

export function syncProviderFromDesktop(providerId) {
  const pid = String(providerId || '').trim();
  if (!pid) throw new Error('缺少 providerId');
  const dshBin = resolveDshBin();
  const resourcesDir = resolveDshResourcesDir(dshBin);
  const { _desktopRawProviders } = discoverProviders(resourcesDir);
  const prov = _desktopRawProviders.get(pid);
  if (!prov) {
    throw new Error(`桌面版配置中未找到供应商 "${pid}"`);
  }

  mutateSdkPatchYaml((doc) => {
    if (prov.kind === 'pi-ai') {
      const existing = findTopLevelRowNode(doc, 'llm-pi-ai');
      if (existing) {
        const curObj = existing.node.toJS(doc) || {};
        curObj.id = 'llm-pi-ai';
        curObj.name = '@deepseek-ai/dsh-llm-pi-ai';
        curObj.config = curObj.config || {};
        curObj.config.providers = curObj.config.providers || {};
        curObj.config.providers[pid] = prov.rawConfig;
        doc.contents.items[existing.index] = doc.createNode(curObj);
      } else {
        upsertTopLevelRow(doc, 'llm-pi-ai', {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: { providers: { [pid]: prov.rawConfig } },
        });
      }
    } else if (prov.kind === 'standalone' && prov.rawEntry) {
      upsertInsertEntry(doc, pid, prov.rawEntry);
    }
  }, resourcesDir);

  // 若独立插件包在桌面版已安装但 SDK 未安装，自动链接过去
  if (prov.kind === 'standalone' && prov.pluginName && !prov.pluginName.startsWith('@deepseek-ai/')) {
    try {
      linkOrCopyPackageFromDesktop(prov.pluginName, false);
    } catch {}
  }

  return { ok: true, providerId: pid, snapshot: getFullSettingsSnapshot() };
}

// ── SDK 插件管理（从桌面导入 / npm 安装 / 本地目录安装 / 启停 / 卸载）────────

function ensureSdkPackageJson() {
  const sdkDir = getProfileDir('sdk');
  const pkgPath = path.join(sdkDir, 'package.json');
  fs.mkdirSync(sdkDir, { recursive: true });
  let pkg = readJsonSafe(pkgPath);
  if (!pkg) {
    pkg = {
      name: 'dsh-profile-sdk',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] } },
    };
  }
  pkg.dependencies = pkg.dependencies || {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles)
    ? pkg.dsh.profile.bundles
    : ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'];
  return { pkgPath, pkg };
}

function saveSdkPackageJson(pkgPath, pkg) {
  writeAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
}

function linkOrCopyPackageFromDesktop(pkgName, addToBundles = true) {
  const desktopDir = getProfileDir('desktop');
  const sdkDir = getProfileDir('sdk');
  const desktopPkg = readJsonSafe(path.join(desktopDir, 'package.json')) || {};
  const spec = desktopPkg.dependencies?.[pkgName];
  const srcDir = path.join(desktopDir, 'node_modules', ...pkgName.split('/'));
  if (!fs.existsSync(srcDir)) {
    throw new Error(`桌面版 node_modules 中未找到插件 "${pkgName}"`);
  }

  const destDir = path.join(sdkDir, 'node_modules', ...pkgName.split('/'));
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  if (fs.existsSync(destDir) || isSymlink(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  // 拷贝真实目录（支持跨平台且不因桌面版卸载而断裂），若原本是本地开发 symlink 则保留 symlink
  const lst = fs.lstatSync(srcDir);
  if (lst.isSymbolicLink()) {
    const target = fs.readlinkSync(srcDir);
    const absTarget = path.resolve(path.dirname(srcDir), target);
    fs.symlinkSync(absTarget, destDir, process.platform === 'win32' ? 'junction' : 'dir');
  } else {
    fs.cpSync(srcDir, destDir, { recursive: true });
  }

  const { pkgPath, pkg } = ensureSdkPackageJson();
  pkg.dependencies[pkgName] = spec || '*';
  const desktopBundles = new Set(desktopPkg.dsh?.profile?.bundles || []);
  if (addToBundles && desktopBundles.has(pkgName) && !pkg.dsh.profile.bundles.includes(pkgName)) {
    pkg.dsh.profile.bundles.push(pkgName);
  }
  saveSdkPackageJson(pkgPath, pkg);
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export async function manageSdkPlugin(payload = {}) {
  const action = String(payload.action || '');
  const dshBin = resolveDshBin();
  const resourcesDir = resolveDshResourcesDir(dshBin);

  if (action === 'import-desktop') {
    const pkgName = String(payload.name || '').trim();
    if (!pkgName) throw new Error('缺少插件名');
    linkOrCopyPackageFromDesktop(pkgName, true);

    // 同步桌面版 cordis.patch.yml 中同插件的相关配置行（如 web-search-plus + web）
    const desktopRows = flattenPatchEntries(readPatchRows(path.join(getProfileDir('desktop'), 'cordis.patch.yml'), resourcesDir));
    const related = desktopRows.filter((r) => r.name === pkgName || (pkgName === 'dsh-web-search-plus' && r.id === 'web'));
    if (related.length) {
      mutateSdkPatchYaml((doc) => {
        for (const r of related) {
          const clean = { id: r.id, name: r.name, ...(r.config ? { config: r.config } : {}) };
          if (r._viaInsert) upsertInsertEntry(doc, r.id, clean);
          else upsertTopLevelRow(doc, r.id, clean);
        }
      }, resourcesDir);
    }
    return { ok: true, action, name: pkgName, snapshot: getFullSettingsSnapshot() };
  }

  if (action === 'install-npm') {
    const spec = String(payload.source || '').trim();
    if (!/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[a-z0-9-._^~>=<+]+)?$/i.test(spec)) {
      throw new Error(`非法的 npm 包名: ${spec}`);
    }
    const sdkDir = getProfileDir('sdk');
    const { pkgPath, pkg } = ensureSdkPackageJson();
    saveSdkPackageJson(pkgPath, pkg);

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    await execFileAsync(npmCmd, ['install', '--no-audit', '--no-fund', '--save', spec], {
      cwd: sdkDir,
      timeout: 120000,
    });

    // 解析出不带版本后缀的包名并按需加入 bundles
    const pkgName = spec.startsWith('@')
      ? spec.replace(/^(@[^/]+\/[^@]+)(?:@.*)?$/, '$1')
      : spec.replace(/^([^@]+)(?:@.*)?$/, '$1');
    const updated = readJsonSafe(pkgPath) || pkg;
    const installedDir = path.join(sdkDir, 'node_modules', ...pkgName.split('/'));
    if (fs.existsSync(path.join(installedDir, 'cordis.patch.yml'))) {
      updated.dsh = updated.dsh || {};
      updated.dsh.profile = updated.dsh.profile || {};
      updated.dsh.profile.bundles = updated.dsh.profile.bundles || [];
      if (!updated.dsh.profile.bundles.includes(pkgName)) {
        updated.dsh.profile.bundles.push(pkgName);
        saveSdkPackageJson(pkgPath, updated);
      }
    }
    return { ok: true, action, name: pkgName, snapshot: getFullSettingsSnapshot() };
  }

  if (action === 'install-local') {
    const rawPath = String(payload.source || '').trim();
    if (!rawPath) throw new Error('请输入本地插件目录路径');
    const absDir = path.resolve(rawPath.replace(/^~(?=$|[\\/])/, os.homedir()));
    const localPkg = readJsonSafe(path.join(absDir, 'package.json'));
    if (!localPkg?.name) {
      throw new Error(`目录 "${absDir}" 下未找到有效的 package.json`);
    }
    const pkgName = String(localPkg.name);
    const sdkDir = getProfileDir('sdk');
    const destDir = path.join(sdkDir, 'node_modules', ...pkgName.split('/'));
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    if (fs.existsSync(destDir) || isSymlink(destDir)) {
      fs.rmSync(destDir, { recursive: true, force: true });
    }
    fs.symlinkSync(absDir, destDir, process.platform === 'win32' ? 'junction' : 'dir');

    const { pkgPath, pkg } = ensureSdkPackageJson();
    pkg.dependencies[pkgName] = `file:${absDir}`;
    if (fs.existsSync(path.join(absDir, 'cordis.patch.yml')) && !pkg.dsh.profile.bundles.includes(pkgName)) {
      pkg.dsh.profile.bundles.push(pkgName);
    }
    saveSdkPackageJson(pkgPath, pkg);
    return { ok: true, action, name: pkgName, snapshot: getFullSettingsSnapshot() };
  }

  if (action === 'toggle') {
    const pkgName = String(payload.name || '').trim();
    const enabled = Boolean(payload.enabled);
    if (!pkgName || CORE_BUNDLES.has(pkgName)) throw new Error('不能修改核心包状态');

    const { pkgPath, pkg } = ensureSdkPackageJson();
    const bundles = pkg.dsh.profile.bundles;
    const idx = bundles.indexOf(pkgName);
    const installedDir = path.join(getProfileDir('sdk'), 'node_modules', ...pkgName.split('/'));
    const hasBundlePatch = fs.existsSync(path.join(installedDir, 'cordis.patch.yml'));

    if (hasBundlePatch || idx !== -1) {
      if (enabled && idx === -1) bundles.push(pkgName);
      if (!enabled && idx !== -1) bundles.splice(idx, 1);
      saveSdkPackageJson(pkgPath, pkg);
    } else {
      // 非 bundle 插件（例如通过 patch - insert 挂载的 adapter）：切换其 disabled 字段
      mutateSdkPatchYaml((doc) => {
        for (const item of doc.contents?.items || []) {
          if (item?.get?.('name') === pkgName) {
            item.set('disabled', !enabled);
          } else if (item?.has?.('insert')) {
            const seq = item.get('insert', true);
            for (const sub of seq?.items || []) {
              if (sub?.get?.('name') === pkgName) sub.set('disabled', !enabled);
            }
          }
        }
      }, resourcesDir);
    }
    return { ok: true, action, name: pkgName, enabled, snapshot: getFullSettingsSnapshot() };
  }

  if (action === 'remove') {
    const pkgName = String(payload.name || '').trim();
    if (!pkgName || CORE_BUNDLES.has(pkgName)) throw new Error('不能移除核心包');

    const { pkgPath, pkg } = ensureSdkPackageJson();
    delete pkg.dependencies[pkgName];
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== pkgName);
    saveSdkPackageJson(pkgPath, pkg);

    const target = path.join(getProfileDir('sdk'), 'node_modules', ...pkgName.split('/'));
    if (isSymlink(target)) {
      fs.unlinkSync(target);
    } else if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
    return { ok: true, action, name: pkgName, snapshot: getFullSettingsSnapshot() };
  }

  throw new Error(`不支持的插件操作: ${action}`);
}

// ── 只写凭据更新（写入 ~/.dsh/.env，永不回显明文）────────────────────────────

export function setCredentialInDshEnv(ref, value) {
  const key = String(ref || '').trim();
  const val = String(value || '').trim();
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(key)) {
    throw new Error('非法的凭据变量名（仅支持大写字母、数字与下划线，如 DEEPSEEK_API_KEY）');
  }
  if (!val || /[\r\n]/.test(val)) {
    throw new Error('凭据值不能为空且不能包含换行符');
  }

  const envPath = path.join(getDshHome(), '.env');
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  const lines = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split(/\r?\n/) : [];
  const safeVal = /[\s#'"]/.test(val) ? JSON.stringify(val) : val;

  let replaced = false;
  const nextLines = lines.map((line) => {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/);
    if (m && m[1] === key) {
      replaced = true;
      return `${key}=${safeVal}`;
    }
    return line;
  });
  if (!replaced) {
    if (nextLines.length && nextLines[nextLines.length - 1] !== '') nextLines.push('');
    nextLines.push(`${key}=${safeVal}`);
  }

  const content = nextLines.join('\n').replace(/\n*$/, '\n');
  writeAtomic(envPath, content, process.platform === 'win32' ? undefined : 0o600);
  return { ok: true, ref: key, configured: true, source: '~/.dsh/.env' };
}
