// app/settings-ui.ts —— Sidecar 内置「⚙ 设置」视图（全动态读取 DSH 配置 + 严格白名单联动）

export type ModelInfo = {
  id: string;
  name: string;
  reasoningEfforts: string[];
  contextWindow: number | null;
  maxTokens: number | null;
};

export type ProviderInfo = {
  id: string;
  name: string;
  kind: string;
  pluginName?: string;
  apiKeyEnv?: string | null;
  baseURL?: string | null;
  models: ModelInfo[];
};

export type DesktopOnlyProvider = {
  id: string;
  name: string;
  kind: string;
  modelCount: number;
};

export type PresetInfo = {
  id: string;
  source: string;
  executor: string;
  hasCordis?: boolean;
  sdkNotes: string[];
};

export type PermissionPresetInfo = {
  id: string;
  sandbox: string;
  approval: string;
  source: string;
  needsApprovalWarning: boolean;
};

export type SdkPluginInfo = {
  name: string;
  version: string;
  spec: string;
  description: string;
  enabled: boolean;
  mode: string;
  installed: boolean;
};

export type DesktopPluginInfo = {
  name: string;
  version: string;
  description: string;
  uiOnly: boolean;
  reason: string | null;
};

export type CredentialInfo = {
  ref: string;
  owner: string;
  configured: boolean;
  source: string | null;
};

export type SettingsSnapshot = {
  ok?: boolean;
  error?: string;
  platform: string;
  dshHome: string;
  stateDir: string;
  dshBin: {
    resolved: string;
    exists: boolean;
    override: string;
    resourcesFound: boolean;
  };
  current: {
    provider: string;
    model: string;
    reasoningEffort: string;
    permissionMode: string;
    preset: string;
    notifications: boolean;
  };
  providers: ProviderInfo[];
  desktopOnlyProviders: DesktopOnlyProvider[];
  presets: PresetInfo[];
  desktopSelectedPreset: string | null;
  permissionPresets: PermissionPresetInfo[];
  defaultPermissionPreset: string;
  plugins: {
    sdk: SdkPluginInfo[];
    desktopImportable: DesktopPluginInfo[];
    desktopUiOnly: DesktopPluginInfo[];
  };
  credentials: CredentialInfo[];
};

export type SettingsApi = {
  fetchSettings: () => Promise<SettingsSnapshot>;
  saveSettings: (payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; snapshot?: SettingsSnapshot }>;
  syncProvider: (providerId: string) => Promise<{ ok: boolean; error?: string; snapshot?: SettingsSnapshot }>;
  managePlugin: (payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; snapshot?: SettingsSnapshot }>;
  setCredential: (ref: string, value: string) => Promise<{ ok: boolean; error?: string }>;
  onSnapshot?: (snap: SettingsSnapshot) => void;
};

const esc = (s: string) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function fmtCtx(n: number | null): string {
  if (!n) return '';
  if (n >= 1000000) return `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function sourceLabel(src: string): string {
  if (src === 'builtin') return '官方预设';
  if (src === 'desktop') return '桌面自定义';
  if (src.startsWith('plugin:')) return `插件:${src.slice(7)}`;
  return src;
}

export class SettingsController {
  private el: HTMLElement;
  private api: SettingsApi;
  private snap: SettingsSnapshot | null = null;
  private loading = false;
  private busy = false;
  private notice: { kind: 'ok' | 'err'; text: string } | null = null;
  private editingCredRef: string | null = null;
  private installKind: 'npm' | 'local' = 'npm';

  // 草稿表单态（在用户改下拉框时保持联动）
  private draft = {
    provider: '',
    model: '',
    reasoningEffort: '',
    preset: '',
    permissionMode: '',
    dshBin: '',
    notifications: true,
  };

  constructor(el: HTMLElement, api: SettingsApi) {
    this.el = el;
    this.api = api;
    this.bindEvents();
  }

  async load(silent = false) {
    if (!silent) {
      this.loading = true;
      this.render();
    }
    try {
      const data = await this.api.fetchSettings();
      if (data?.ok === false) {
        this.notice = { kind: 'err', text: data.error || '读取配置失败' };
      } else {
        this.applySnapshot(data);
      }
    } catch (e: any) {
      this.notice = { kind: 'err', text: '读取配置失败：' + (e?.message || String(e)) };
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private applySnapshot(snap: SettingsSnapshot) {
    this.snap = snap;
    this.draft = {
      provider: snap.current.provider || snap.providers[0]?.id || '',
      model: snap.current.model || '',
      reasoningEffort: snap.current.reasoningEffort || '',
      preset: snap.current.preset || snap.presets[0]?.id || '',
      permissionMode: snap.current.permissionMode || snap.defaultPermissionPreset || '',
      dshBin: snap.dshBin.override || '',
      notifications: snap.current.notifications !== false,
    };
    this.reconcileDraft();
    this.api.onSnapshot?.(snap);
  }

  private getSelectedProvider(): ProviderInfo | undefined {
    return this.snap?.providers.find((p) => p.id === this.draft.provider) ?? this.snap?.providers[0];
  }

  private getSelectedModel(): ModelInfo | undefined {
    const prov = this.getSelectedProvider();
    if (!prov) return undefined;
    return prov.models.find((m) => m.id === this.draft.model) ?? prov.models[0];
  }

  private reconcileDraft() {
    const prov = this.getSelectedProvider();
    if (prov) {
      this.draft.provider = prov.id;
      const m = prov.models.find((x) => x.id === this.draft.model) ?? prov.models[0];
      this.draft.model = m?.id || '';
      if (m) {
        if (!m.reasoningEfforts.length) {
          this.draft.reasoningEffort = '';
        } else if (this.draft.reasoningEffort && !m.reasoningEfforts.includes(this.draft.reasoningEffort)) {
          this.draft.reasoningEffort = '';
        }
      }
    }
  }

  private bindEvents() {
    this.el.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement | HTMLSelectElement | null;
      if (!target) return;
      const field = target.dataset.field;
      if (!field) return;

      if (field === 'provider') {
        this.draft.provider = target.value;
        this.reconcileDraft();
        this.render();
      } else if (field === 'model') {
        this.draft.model = target.value;
        this.reconcileDraft();
        this.render();
      } else if (field === 'reasoningEffort') {
        this.draft.reasoningEffort = target.value;
      } else if (field === 'preset') {
        this.draft.preset = target.value;
        this.render();
      } else if (field === 'permissionMode') {
        this.draft.permissionMode = target.value;
        this.render();
      } else if (field === 'notifications') {
        this.draft.notifications = (target as HTMLInputElement).checked;
      } else if (field === 'installKind') {
        this.installKind = target.value === 'local' ? 'local' : 'npm';
        this.render();
      }
    });

    this.el.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target) return;
      if (target.dataset.field === 'dshBin') {
        this.draft.dshBin = target.value;
      }
    });

    this.el.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest('[data-sact]') as HTMLElement | null;
      if (!btn || this.busy) return;
      const act = btn.dataset.sact;

      if (act === 'reload') {
        this.notice = null;
        void this.load();
      } else if (act === 'save-runtime') {
        void this.handleSaveRuntime();
      } else if (act === 'sync-provider') {
        const sel = this.el.querySelector('[data-ref="desktop-provider-select"]') as HTMLSelectElement | null;
        if (sel?.value) void this.handleSyncProvider(sel.value);
      } else if (act === 'import-plugin') {
        const name = btn.dataset.name;
        if (name) void this.handlePluginAction({ action: 'import-desktop', name });
      } else if (act === 'toggle-plugin') {
        const name = btn.dataset.name;
        const enabled = btn.dataset.enabled === '1';
        if (name) void this.handlePluginAction({ action: 'toggle', name, enabled });
      } else if (act === 'remove-plugin') {
        const name = btn.dataset.name;
        if (name) void this.handlePluginAction({ action: 'remove', name });
      } else if (act === 'install-plugin') {
        const inp = this.el.querySelector('[data-ref="install-source"]') as HTMLInputElement | null;
        const source = inp?.value.trim() || '';
        if (!source) {
          this.notice = { kind: 'err', text: '请先输入插件包名或本地目录路径' };
          this.render();
          return;
        }
        const action = this.installKind === 'local' ? 'install-local' : 'install-npm';
        void this.handlePluginAction({ action, source });
      } else if (act === 'edit-cred') {
        const ref = btn.dataset.credRef || null;
        this.editingCredRef = this.editingCredRef === ref ? null : ref;
        this.render();
      } else if (act === 'save-cred') {
        const ref = btn.dataset.credRef || '';
        const inp = this.el.querySelector('[data-ref="cred-input"]') as HTMLInputElement | null;
        const val = inp?.value.trim() || '';
        if (ref && val) {
          void this.handleSaveCredential(ref, val);
        } else {
          this.notice = { kind: 'err', text: '请输入有效的密钥值' };
          this.render();
        }
      }
    });
  }

  private async handleSaveRuntime() {
    this.busy = true;
    this.notice = null;
    this.render();
    try {
      const res = await this.api.saveSettings({
        provider: this.draft.provider,
        model: this.draft.model,
        reasoningEffort: this.draft.reasoningEffort,
        preset: this.draft.preset,
        permissionMode: this.draft.permissionMode,
        dshBin: this.draft.dshBin,
        notifications: this.draft.notifications,
      });
      if (!res.ok) {
        this.notice = { kind: 'err', text: res.error || '保存失败' };
      } else {
        if (res.snapshot) this.applySnapshot(res.snapshot);
        this.notice = { kind: 'ok', text: '已保存并同步到 sdk/cordis.patch.yml，下次任务立即生效。' };
      }
    } catch (e: any) {
      this.notice = { kind: 'err', text: '保存失败：' + (e?.message || String(e)) };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async handleSyncProvider(providerId: string) {
    this.busy = true;
    this.notice = null;
    this.render();
    try {
      const res = await this.api.syncProvider(providerId);
      if (!res.ok) {
        this.notice = { kind: 'err', text: res.error || '同步供应商失败' };
      } else {
        if (res.snapshot) {
          this.applySnapshot(res.snapshot);
          this.draft.provider = providerId;
          this.reconcileDraft();
        }
        this.notice = { kind: 'ok', text: `已将桌面版供应商 "${providerId}" 同步到 SDK 配置，可继续选择模型并保存。` };
      }
    } catch (e: any) {
      this.notice = { kind: 'err', text: '同步失败：' + (e?.message || String(e)) };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async handlePluginAction(payload: Record<string, unknown>) {
    this.busy = true;
    this.notice = null;
    this.render();
    try {
      const res = await this.api.managePlugin(payload);
      if (!res.ok) {
        this.notice = { kind: 'err', text: res.error || '插件操作失败' };
      } else {
        if (res.snapshot) this.applySnapshot(res.snapshot);
        this.notice = { kind: 'ok', text: '插件变更已完成，下次任务生效。' };
      }
    } catch (e: any) {
      this.notice = { kind: 'err', text: '插件操作失败：' + (e?.message || String(e)) };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async handleSaveCredential(ref: string, value: string) {
    this.busy = true;
    this.notice = null;
    this.render();
    try {
      const res = await this.api.setCredential(ref, value);
      if (!res.ok) {
        this.notice = { kind: 'err', text: res.error || '写入凭据失败' };
      } else {
        this.editingCredRef = null;
        this.notice = { kind: 'ok', text: `凭据 ${ref} 已安全写入 ~/.dsh/.env。` };
        await this.load(true);
      }
    } catch (e: any) {
      this.notice = { kind: 'err', text: '写入凭据失败：' + (e?.message || String(e)) };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  render() {
    if (this.loading && !this.snap) {
      this.el.innerHTML = '<div class="empty"><div class="empty-mark">⚙</div><div>正在读取本机 DSH 配置…</div></div>';
      return;
    }
    if (!this.snap) {
      this.el.innerHTML =
        (this.notice ? `<div class="error"><span class="error-mark">!</span>${esc(this.notice.text)}</div>` : '') +
        '<div class="empty"><button class="btn" data-sact="reload">重试加载配置</button></div>';
      return;
    }

    const s = this.snap;
    const prov = this.getSelectedProvider();
    const model = this.getSelectedModel();
    const presetObj = s.presets.find((p) => p.id === this.draft.preset);
    const permObj = s.permissionPresets.find((p) => p.id === this.draft.permissionMode);
    const efforts = model?.reasoningEfforts || [];

    const out: string[] = [];

    if (this.notice) {
      out.push(
        `<div class="s-notice ${this.notice.kind === 'ok' ? 'ok' : 'err'}">${esc(this.notice.text)}</div>`,
      );
    }

    // ── Section 1: 模型与运行参数
    out.push('<section class="s-card">');
    out.push(
      '<div class="s-card-head"><span>模型与运行参数</span>' +
        `<button class="btn-mini" data-sact="reload" ${this.busy ? 'disabled' : ''}>刷新</button></div>`,
    );

    // 供应商
    out.push('<label class="s-field"><span class="s-label">供应商（SDK 可用）</span>');
    out.push(`<select class="s-select" data-field="provider" ${this.busy ? 'disabled' : ''}>`);
    for (const p of s.providers) {
      const sel = p.id === this.draft.provider ? ' selected' : '';
      const tag = p.kind === 'builtin' ? ' · 内置' : p.kind === 'standalone' ? ' · 插件路由' : '';
      out.push(`<option value="${esc(p.id)}"${sel}>${esc(p.id)}${tag} (${p.models.length} 模型)</option>`);
    }
    out.push('</select></label>');

    // 从桌面版同步供应商
    if (s.desktopOnlyProviders.length > 0) {
      out.push('<div class="s-inline-sync">');
      out.push('<select class="s-select small" data-ref="desktop-provider-select">');
      for (const dp of s.desktopOnlyProviders) {
        out.push(`<option value="${esc(dp.id)}">桌面版：${esc(dp.id)} (${dp.modelCount} 模型)</option>`);
      }
      out.push('</select>');
      out.push(`<button class="btn-mini" data-sact="sync-provider" ${this.busy ? 'disabled' : ''}>同步到 SDK</button>`);
      out.push('</div>');
    }

    // 模型
    out.push('<label class="s-field"><span class="s-label">模型</span>');
    out.push(`<select class="s-select" data-field="model" ${this.busy ? 'disabled' : ''}>`);
    for (const m of prov?.models || []) {
      const sel = m.id === this.draft.model ? ' selected' : '';
      const ctx = fmtCtx(m.contextWindow);
      const label = m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id;
      out.push(`<option value="${esc(m.id)}"${sel}>${esc(label)}${ctx ? ' · ' + ctx : ''}</option>`);
    }
    out.push('</select></label>');

    // 推理强度（严格按当前模型的 reasoningEfforts 动态联动）
    out.push('<label class="s-field"><span class="s-label">推理强度（来自模型声明）</span>');
    if (efforts.length > 0) {
      out.push(`<select class="s-select" data-field="reasoningEffort" ${this.busy ? 'disabled' : ''}>`);
      out.push(`<option value=""${this.draft.reasoningEffort === '' ? ' selected' : ''}>跟随默认</option>`);
      for (const ef of efforts) {
        const sel = ef === this.draft.reasoningEffort ? ' selected' : '';
        out.push(`<option value="${esc(ef)}"${sel}>${esc(ef)}</option>`);
      }
      out.push('</select>');
    } else {
      out.push('<select class="s-select" disabled><option>该模型未声明推理强度选项</option></select>');
    }
    out.push('</label>');

    // 执行模式（动态从 DSH 内置 + 桌面自定义预设读取）
    out.push('<label class="s-field"><span class="s-label">执行模式（同步自 DSH 预设）</span>');
    out.push(`<select class="s-select" data-field="preset" ${this.busy ? 'disabled' : ''}>`);
    for (const pr of s.presets) {
      const sel = pr.id === this.draft.preset ? ' selected' : '';
      out.push(
        `<option value="${esc(pr.id)}"${sel}>${esc(pr.id)} · ${pr.executor.toUpperCase()} (${sourceLabel(pr.source)})</option>`,
      );
    }
    out.push('</select>');
    if (presetObj?.sdkNotes?.length) {
      out.push(`<div class="s-hint warn">${esc(presetObj.sdkNotes.join('；'))}</div>`);
    } else if (s.desktopSelectedPreset && s.desktopSelectedPreset !== this.draft.preset) {
      out.push(`<div class="s-hint">桌面版当前默认：<code>${esc(s.desktopSelectedPreset)}</code></div>`);
    }
    out.push('</label>');

    // 权限模式（动态从 DSH permission presets 读取）
    out.push('<label class="s-field"><span class="s-label">权限模式（来自 DSH permission 预设）</span>');
    out.push(`<select class="s-select" data-field="permissionMode" ${this.busy ? 'disabled' : ''}>`);
    for (const pm of s.permissionPresets) {
      const sel = pm.id === this.draft.permissionMode ? ' selected' : '';
      out.push(
        `<option value="${esc(pm.id)}"${sel}>${esc(pm.id)} (sandbox=${esc(pm.sandbox)}, approval=${esc(pm.approval)})</option>`,
      );
    }
    out.push('</select>');
    if (permObj?.needsApprovalWarning) {
      out.push(
        '<div class="s-hint warn">⚠ 当前权限模式 approval=' +
          esc(permObj.approval) +
          '，无头 SDK 模式无审批弹窗，需要审批的操作可能被拒绝；推荐 danger-full-access。</div>',
      );
    }
    out.push('</label>');

    // DSH 路径 & 通知
    out.push('<label class="s-field"><span class="s-label">DSH 可执行文件' +
      (s.dshBin.exists ? ' <span class="s-tag ok">已检测到</span>' : ' <span class="s-tag err">未找到</span>') +
      '</span>');
    out.push(
      `<input class="s-input mono" data-field="dshBin" value="${esc(this.draft.dshBin)}" placeholder="${esc(s.dshBin.resolved)}" ${this.busy ? 'disabled' : ''}>`,
    );
    out.push('</label>');

    out.push(
      '<label class="s-check">' +
        `<input type="checkbox" data-field="notifications" ${this.draft.notifications ? 'checked' : ''} ${this.busy ? 'disabled' : ''}>` +
        '<span>面板未打开时发送系统通知</span></label>',
    );

    out.push(
      `<div class="s-actions"><button class="btn primary" data-sact="save-runtime" ${this.busy ? 'disabled' : ''}>` +
        (this.busy ? '保存中…' : '保存设置') +
        '</button></div>',
    );
    out.push('</section>');

    // ── Section 2: SDK 插件管理
    out.push('<section class="s-card">');
    out.push(`<div class="s-card-head"><span>SDK 插件管理</span><span class="count">${s.plugins.sdk.length} 个已装</span></div>`);

    if (s.plugins.sdk.length === 0) {
      out.push('<div class="s-hint">当前 SDK profile 尚未安装额外插件。</div>');
    } else {
      out.push('<div class="s-list">');
      for (const pl of s.plugins.sdk) {
        out.push('<div class="s-row">');
        out.push(
          '<div class="s-row-main">' +
            `<div class="s-row-title mono">${esc(pl.name)} <span class="s-tag">${esc(pl.mode)}</span></div>` +
            `<div class="s-row-sub">${esc(pl.version)}${pl.description ? ' · ' + esc(pl.description) : ''}</div>` +
            '</div>',
        );
        out.push(
          '<div class="s-row-ops">' +
            `<button class="btn-mini ${pl.enabled ? 'active' : ''}" data-sact="toggle-plugin" data-name="${esc(pl.name)}" data-enabled="${pl.enabled ? '0' : '1'}" ${this.busy ? 'disabled' : ''}>${pl.enabled ? '已启用' : '已停用'}</button>` +
            `<button class="btn-mini danger" data-sact="remove-plugin" data-name="${esc(pl.name)}" ${this.busy ? 'disabled' : ''}>移除</button>` +
            '</div>',
        );
        out.push('</div>');
      }
      out.push('</div>');
    }

    if (s.plugins.desktopImportable.length > 0) {
      out.push('<div class="s-subhead">可从桌面版一键导入</div>');
      out.push('<div class="s-list">');
      for (const dp of s.plugins.desktopImportable) {
        out.push('<div class="s-row">');
        out.push(
          '<div class="s-row-main">' +
            `<div class="s-row-title mono">${esc(dp.name)}</div>` +
            `<div class="s-row-sub">${esc(dp.version)}${dp.description ? ' · ' + esc(dp.description) : ''}</div>` +
            '</div>',
        );
        out.push(
          `<button class="btn-mini" data-sact="import-plugin" data-name="${esc(dp.name)}" ${this.busy ? 'disabled' : ''}>导入</button>`,
        );
        out.push('</div>');
      }
      out.push('</div>');
    }

    if (s.plugins.desktopUiOnly.length > 0) {
      out.push(
        `<details class="s-details"><summary>已过滤 ${s.plugins.desktopUiOnly.length} 个桌面端 UI 专用插件</summary><div class="s-hint">` +
          s.plugins.desktopUiOnly.map((u) => `<code>${esc(u.name)}</code> (${esc(u.reason || 'UI')})`).join('、') +
          '</div></details>',
      );
    }

    out.push('<div class="s-subhead">安装新插件</div>');
    out.push('<div class="s-install-row">');
    out.push(
      '<select class="s-select small" data-field="installKind">' +
        `<option value="npm"${this.installKind === 'npm' ? ' selected' : ''}>npm 包</option>` +
        `<option value="local"${this.installKind === 'local' ? ' selected' : ''}>本地目录</option>` +
        '</select>',
    );
    out.push(
      `<input class="s-input mono" data-ref="install-source" placeholder="${this.installKind === 'local' ? '/path/to/plugin' : 'dsh-mcp-xxx'}" ${this.busy ? 'disabled' : ''}>`,
    );
    out.push(`<button class="btn-mini" data-sact="install-plugin" ${this.busy ? 'disabled' : ''}>安装</button>`);
    out.push('</div>');
    out.push('</section>');

    // ── Section 3: 凭据健康检查（严格只写不读明文）
    out.push('<section class="s-card">');
    out.push('<div class="s-card-head"><span>凭据状态检查</span><span class="count">只显示状态，不暴露明文</span></div>');
    if (s.credentials.length === 0) {
      out.push('<div class="s-hint">当前配置未声明额外密钥引用。</div>');
    } else {
      out.push('<div class="s-list">');
      for (const c of s.credentials) {
        out.push('<div class="s-cred-wrap">');
        out.push('<div class="s-row">');
        out.push(
          '<div class="s-row-main">' +
            `<div class="s-row-title mono">${esc(c.ref)} ` +
            (c.configured
              ? `<span class="s-tag ok">已配置 · ${esc(c.source || '')}</span>`
              : '<span class="s-tag err">缺失</span>') +
            '</div>' +
            `<div class="s-row-sub">${esc(c.owner)}</div>` +
            '</div>',
        );
        out.push(
          `<button class="btn-mini" data-sact="edit-cred" data-cred-ref="${esc(c.ref)}" ${this.busy ? 'disabled' : ''}>${this.editingCredRef === c.ref ? '取消' : (c.configured ? '更新' : '配置')}</button>`,
        );
        out.push('</div>');
        if (this.editingCredRef === c.ref) {
          out.push(
            '<div class="s-cred-edit">' +
              `<input class="s-input mono" type="password" autocomplete="off" data-ref="cred-input" placeholder="输入 ${esc(c.ref)} 写入 ~/.dsh/.env">` +
              `<button class="btn-mini" data-sact="save-cred" data-cred-ref="${esc(c.ref)}" ${this.busy ? 'disabled' : ''}>写入</button>` +
              '</div>',
          );
        }
        out.push('</div>');
      }
      out.push('</div>');
    }
    out.push('</section>');

    this.el.innerHTML = out.join('');
  }
}
