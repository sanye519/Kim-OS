import { BackIconBtn, KimiIcon, PickerButton, SecBlock, SettingRow, VendorIcon, friendlyAgyStatusError } from './primitives.jsx';

const PROVIDER_PROTOCOLS = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'openai_responses', label: 'OpenAI Responses' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'google-genai', label: 'Google GenAI' },
];

const PROVIDER_PRESETS = [
  { key: 'opencode-go', name: 'OpenCode Go', type: 'openai', baseUrl: 'https://opencode.ai/zen/go/v1', models: [{ model: 'deepseek-v4.1-flash', maxContextSize: '700000', displayName: 'DeepSeek v4.1 Flash' }] },
  { key: 'deepseek', name: 'DeepSeek', type: 'openai', baseUrl: 'https://api.deepseek.com/v1', models: [{ model: 'deepseek-chat', maxContextSize: '128000', displayName: 'DeepSeek Chat' }, { model: 'deepseek-reasoner', maxContextSize: '128000', displayName: 'DeepSeek R1' }] },
  { key: 'kimi-cn', name: 'Kimi Code', type: 'openai', baseUrl: 'https://api.kimi.com/coding/v1', models: [{ model: 'kimi-for-coding', maxContextSize: '1048576', displayName: 'Kimi for Coding' }] },
  { key: 'moonshot-cn', name: 'Kimi 开放平台', type: 'openai', baseUrl: 'https://api.moonshot.cn/v1', models: [{ model: 'kimi-k2.5', maxContextSize: '262144', displayName: 'Kimi K2.5' }] },
  { key: 'zhipu-cn', name: '智谱 GLM', type: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: [{ model: 'glm-4.5', maxContextSize: '128000', displayName: 'GLM-4.5' }] },
  { key: 'minimax-cn', name: 'MiniMax', type: 'openai', baseUrl: 'https://api.minimaxi.com/v1', models: [{ model: 'MiniMax-M1', maxContextSize: '256000', displayName: 'MiniMax M1' }] },
  { key: 'openrouter', name: 'OpenRouter', type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', models: [{ model: 'anthropic/claude-sonnet-4', maxContextSize: '200000', displayName: 'Claude Sonnet 4' }] },
  { key: 'anthropic', name: 'Anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com', models: [{ model: 'claude-sonnet-4-20250514', maxContextSize: '200000', displayName: 'Claude Sonnet 4' }] },
  { key: 'google-genai', name: 'Google Gemini', type: 'google-genai', baseUrl: 'https://generativelanguage.googleapis.com', models: [{ model: 'gemini-2.5-pro', maxContextSize: '1000000', displayName: 'Gemini 2.5 Pro' }] },
  { key: 'openai', name: 'OpenAI', type: 'openai', baseUrl: 'https://api.openai.com/v1', models: [{ model: 'gpt-4.1', maxContextSize: '1048576', displayName: 'GPT-4.1' }] },
];

const EFFORT_CHIPS = [
  { value: 'off', label: '关闭思考' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
];

const sharedCatalog = () => window.AgyCore?.catalog;
const sortEfforts = (list) => sharedCatalog().sortEfforts(list);
const canDisableOffInForm = (modelId, protocol, baseUrl, rowItem = null) => sharedCatalog().canModelDisableThinking(modelId, rowItem, protocol, baseUrl);
const inferModelEfforts = (modelId, protocol = '', providerName = '', upstream = null, baseUrl = '') => sharedCatalog().inferModelEfforts(modelId, protocol, providerName, upstream, baseUrl);

export const protocolLabel = (type) => (PROVIDER_PROTOCOLS.find((x) => x.value === type) || PROVIDER_PROTOCOLS[0]).label;

function parseContextSizeInput(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/,/g, '');
  if (!s) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
  if (!m) return 0;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const unit = (m[2] || '').toLowerCase();
  const mult = unit === 'm' ? 1_000_000 : (unit === 'k' ? 1_000 : 1);
  return Math.round(num * mult);
}

function mergeUpstreamModelRow(rowItem, remoteMeta, protocol = 'openai', providerName = '', baseUrl = '') {
  if (!rowItem || !remoteMeta || typeof remoteMeta !== 'object') return rowItem;
  const ctxSize = Number(remoteMeta.maxContextSize || 0);
  if (!rowItem.ctxManual && !String(rowItem.maxContextSize || '').trim() && Number.isFinite(ctxSize) && ctxSize > 0) {
    rowItem.maxContextSize = String(Math.round(ctxSize));
  }
  if (!String(rowItem.displayName || '').trim() && remoteMeta.name && remoteMeta.name !== remoteMeta.id) rowItem.displayName = String(remoteMeta.name);
  if (Array.isArray(remoteMeta.upstreamEfforts) && remoteMeta.upstreamEfforts.length) rowItem.upstreamEfforts = [...remoteMeta.upstreamEfforts];
  if (remoteMeta.thinkingType) rowItem.thinkingType = remoteMeta.thinkingType;
  if (remoteMeta.upstreamDefaultEffort) rowItem.upstreamDefaultEffort = remoteMeta.upstreamDefaultEffort;
  if (typeof remoteMeta.supportsReasoning === 'boolean') rowItem.supportsReasoning = remoteMeta.supportsReasoning;
  if (Number(remoteMeta.maxOutputTokens) > 0) rowItem.maxOutputTokens = Number(remoteMeta.maxOutputTokens);
  if (typeof remoteMeta.supportsImageIn === 'boolean') rowItem.supportsImageIn = remoteMeta.supportsImageIn;
  if (typeof remoteMeta.supportsVideoIn === 'boolean') rowItem.supportsVideoIn = remoteMeta.supportsVideoIn;
  if (typeof remoteMeta.supportsDynamicTools === 'boolean') rowItem.supportsDynamicTools = remoteMeta.supportsDynamicTools;
  if (rowItem.effortsSource !== 'manual') {
    const inf = inferModelEfforts(rowItem.model, protocol, providerName, remoteMeta, baseUrl);
    rowItem.supportEfforts = [...inf.supportEfforts];
    rowItem.defaultEffort = inf.defaultEffort;
    rowItem.effortsSource = 'auto';
  } else if (rowItem.thinkingType === 'only') {
    rowItem.supportEfforts = (rowItem.supportEfforts || []).filter((x) => x !== 'off');
    if (rowItem.defaultEffort === 'off') rowItem.defaultEffort = rowItem.supportEfforts[0] || '';
  }
  rowItem.metaSource = 'upstream';
  rowItem.metaSyncedAt = Date.now();
  return rowItem;
}

const emptyModelRow = (protocol = 'openai', providerName = '', baseUrl = '') => {
  const inf = inferModelEfforts('', protocol, providerName, null, baseUrl);
  return { model: '', maxContextSize: '', displayName: '', supportEfforts: [...inf.supportEfforts], defaultEffort: inf.defaultEffort };
};

function normalizeFormModels(models, protocol = 'openai', providerName = '', baseUrl = '') {
  if (!Array.isArray(models) || !models.length) return [emptyModelRow(protocol, providerName, baseUrl)];
  return models.map((m) => {
    const mid = typeof m === 'string' ? m : String(m.model || m.id || '');
    const inf = inferModelEfforts(mid, protocol, providerName, null, baseUrl);
    const effs = typeof m === 'object' && Array.isArray(m.supportEfforts)
      ? sortEfforts([...new Set(m.supportEfforts.map((x) => String(x || '').toLowerCase()).filter(Boolean))])
      : [...inf.supportEfforts];
    const def = typeof m === 'object' && m.defaultEffort ? String(m.defaultEffort) : (effs.includes(inf.defaultEffort) ? inf.defaultEffort : (effs[0] || ''));
    if (typeof m === 'string') return { model: m, maxContextSize: '', displayName: '', supportEfforts: effs, defaultEffort: def, effortsSource: 'auto' };
    const rawCtx = Number(m.maxContextSize || 0);
    return {
      ...m,
      model: mid,
      maxContextSize: rawCtx > 0 ? String(rawCtx) : '',
      displayName: String(m.displayName || m.name || ''),
      supportEfforts: effs,
      defaultEffort: def,
      effortsSource: m.effortsSource === 'manual' ? 'manual' : 'auto',
    };
  });
}

const eyeSvg = (shown) => shown
  ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-6.94"/><path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-3.17 4.52"/><path d="M1 1l22 22"/></svg>'
  : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';

export function ProvidersTab({ ctx, state, saveServerSettings, rerender }) {
  const { api, toast, S, loadState, openPicker } = ctx;
  const srv = S.serverSettings || {};
  const starred = new Set(srv.starredModels || []);
  const customList = [...(srv.customProviders || [])].sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
  const acpModels = S.models.filter((m) => !m.custom);

  if (state.providerView.kind === 'managed') {
    const hTitle = 'Antigravity CLI (ACP 内置内核)';
    return (
      <>
        <div className="pp-head">
          <div className="pp-title">
            <BackIconBtn onClick={() => { state.providerView = { kind: 'list' }; rerender(); }} />
            <span>{hTitle}</span>
          </div>
          <button
            type="button"
            className="sval-sm primary"
            title="只重启模型内核子进程，不重启本工作台服务；重启工作台服务请前往「设置 → 系统维护 → 强制重启」"
            onClick={async () => {
              toast(`正在重启 ${hTitle}…`);
              try {
                const r = await api('/api/agents/restart', { method: 'POST' });
                await loadState();
                toast(r?.ok ? `内核已就绪（${r.models} 个模型）` : `重启失败：${friendlyAgyStatusError(r?.error, '请检查路径、登录或网络')}`);
                rerender();
              } catch (e) { toast(friendlyAgyStatusError(e, '重启内核失败，请稍后重试')); }
            }}
          >刷新模型 / 重启内核</button>
        </div>
        <SecBlock title={null}>
          <SettingRow label="连接状态" hint={S.agyReady ? `已连接 · ${acpModels.length} 个模型可用` : (S.agyError ? friendlyAgyStatusError(S.agyError, '未启动') : '未启动')}>
            <span className={`badge ${S.agyReady ? 'ok' : 'warn'}`}>{S.agyReady ? '已托管' : '待连接'}</span>
          </SettingRow>
          {S.bases.length > 0 && (
            <div className="set-row col">
              <div className="star-grid">
                {S.bases.map((b) => {
                  const on = starred.has(b.base);
                  return (
                    <button
                      key={b.base}
                      type="button"
                      className={`star-chip${on ? ' on' : ''}`}
                      onClick={() => {
                        if (starred.has(b.base)) starred.delete(b.base); else starred.add(b.base);
                        if (S.serverSettings) S.serverSettings.starredModels = [...starred];
                        ctx.rebuildModelGroups();
                        rerender();
                        saveServerSettings({ starredModels: [...starred] }, true).catch(() => {});
                      }}
                    >
                      {on && <span className="sc-star">★</span>}
                      <VendorIcon group={b} className="vendor-ico-sm" />
                      {b.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </SecBlock>
      </>
    );
  }

  if (state.providerView.kind === 'form' && state.providerForm) {
    const f = state.providerForm;
    const cancelForm = () => { state.providerView = { kind: 'list' }; state.providerForm = null; rerender(); };
    const fetchModels = async () => {
      const cleanUrl = f.baseUrl.trim();
      if (!cleanUrl) { f.banner = { kind: 'err', text: '请先填写 Base URL' }; rerender(); return; }
      f.fetching = true; f.banner = null; rerender();
      try {
        const r = await api('/api/providers/models', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout ? AbortSignal.timeout(18000) : undefined,
          body: JSON.stringify({ id: f.id, type: f.type, baseUrl: cleanUrl, apiKey: f.apiKey.trim() }),
        });
        const remote = r.models || [];
        f.remoteCache = remote; f.remoteCachedAt = Date.now();
        if (!remote.length) f.banner = { kind: 'info', text: '该端点未返回任何模型' };
        else {
          const remoteById = new Map(remote.map((m) => [String(m.id || ''), m]));
          let updatedCount = 0;
          const kept = f.models.filter((x) => x.model.trim() || x.displayName.trim());
          for (const rowItem of kept) {
            const hit = remoteById.get(rowItem.model.trim());
            if (!hit) continue;
            const before = `${rowItem.maxContextSize}|${(rowItem.supportEfforts || []).join(',')}|${rowItem.defaultEffort}`;
            mergeUpstreamModelRow(rowItem, hit, f.type, f.name, f.baseUrl);
            if (before !== `${rowItem.maxContextSize}|${(rowItem.supportEfforts || []).join(',')}|${rowItem.defaultEffort}`) updatedCount += 1;
          }
          const existingIds = new Set(kept.map((x) => x.model.trim()).filter(Boolean));
          const addedRows = remote.filter((m) => !existingIds.has(m.id)).map((m) => {
            const inf = inferModelEfforts(m.id, f.type, f.name, m, f.baseUrl);
            return mergeUpstreamModelRow({
              model: m.id, maxContextSize: Number(m.maxContextSize) > 0 ? String(m.maxContextSize) : '',
              displayName: m.name && m.name !== m.id ? m.name : '', supportEfforts: [...inf.supportEfforts], defaultEffort: inf.defaultEffort, effortsSource: 'auto',
            }, m, f.type, f.name, f.baseUrl);
          });
          f.models = [...kept, ...addedRows];
          f.banner = { kind: 'ok', text: (addedRows.length || updatedCount) ? `已按上游同步模型：新增 ${addedRows.length} 个，更新 ${updatedCount} 个已有模型` : '远端模型均已同步，配置已是最新' };
        }
      } catch (e) {
        f.banner = { kind: 'err', text: e.name === 'TimeoutError' ? '请求超时，请检查 Base URL 或代理配置' : (e.message || '拉取模型失败') };
      } finally {
        f.fetching = false;
        if (state.activeSection === 'providers') rerender();
      }
    };

    const saveForm = async () => {
      const cleanName = f.name.trim();
      const cleanUrl = f.baseUrl.trim().replace(/\/+$/, '');
      const cleanModels = f.models.map((m) => {
        const parsedCtx = parseContextSizeInput(m.maxContextSize);
        return {
          ...m,
          id: m.model.trim(),
          model: m.model.trim(),
          maxContextSize: Number.isFinite(parsedCtx) && parsedCtx > 0 ? Math.round(parsedCtx) : 0,
          displayName: m.displayName.trim(),
          supportEfforts: Array.isArray(m.supportEfforts) ? m.supportEfforts : [],
          defaultEffort: m.defaultEffort || '',
          effortsSource: m.effortsSource === 'manual' ? 'manual' : 'auto',
        };
      }).filter((m) => m.model);
      if (!cleanName || !cleanUrl || !cleanModels.length) { f.banner = { kind: 'err', text: '请填写名称、Base URL 和至少一个有效的模型 ID' }; rerender(); return; }
      const next = customList.filter((x) => x.id !== f.id);
      next.push({ id: f.id, name: cleanName, type: f.type, baseUrl: cleanUrl, apiKey: f.apiKey.trim(), models: cleanModels });
      await saveServerSettings({ customProviders: next });
      state.providerView = { kind: 'list' };
      state.providerForm = null;
      await loadState();
      ctx.refreshQuota?.(true).catch(() => {});
      rerender();
    };

    return (
      <>
        <div className="pp-head">
          <div className="pp-title">
            <BackIconBtn onClick={cancelForm} />
            <span>{f.mode === 'add' ? '添加供应商' : `编辑供应商 · ${f.name || f.id}`}</span>
          </div>
        </div>

        {f.mode === 'add' && (
          <section className="set-sec">
            <h3 className="set-sec-title">快速预设 / 手动配置</h3>
            <div className="ap-chips">
              {PROVIDER_PRESETS.map((pre) => (
                <button
                  key={pre.key} type="button" className={`ap-chip${f.presetKey === pre.key ? ' on' : ''}`}
                  onClick={() => { f.presetKey = pre.key; f.name = pre.name; f.type = pre.type; f.baseUrl = pre.baseUrl; f.models = normalizeFormModels(pre.models, pre.type, pre.name); f.banner = null; rerender(); }}
                >
                  <VendorIcon group={{ name: pre.name, protocol: pre.type, baseUrl: pre.baseUrl }} className="vendor-ico-sm" />
                  {pre.name}
                </button>
              ))}
              <button
                type="button" className={`ap-chip${f.presetKey === 'manual' ? ' on' : ''}`}
                onClick={() => { f.presetKey = 'manual'; f.name = ''; f.type = 'openai'; f.baseUrl = 'https://api.openai.com/v1'; f.models = [emptyModelRow('openai', '')]; f.banner = null; rerender(); }}
              >手动配置</button>
            </div>
          </section>
        )}

        <div className="set-card pad">
          <div className="pf-grid">
            <div className="pf-field">
              <label className="pf-label">名称 <span className="req">*</span></label>
              <input className="set-input full" name="provider-display-name" autoComplete="off" value={f.name} onChange={(e) => { f.name = e.target.value; rerender(); }} />
            </div>
            <div className="pf-field">
              <label className="pf-label">API 协议 <span className="req">*</span></label>
              <PickerButton className="sval set-pick-btn" onOpen={(btn) => openPicker(btn, PROVIDER_PROTOCOLS, f.type, (v) => { f.type = v; f.banner = null; rerender(); })}>
                <span>{protocolLabel(f.type)}</span>
                <span>▾</span>
              </PickerButton>
            </div>
          </div>

          <div className="pf-field">
            <label className="pf-label">API Key</label>
            <div className="pf-key-wrap">
              <input
                type="text" className={`set-input${f.showKey ? '' : ' set-input-secret'}`}
                name="provider-api-key" autoComplete="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true"
                value={f.apiKey} onChange={(e) => { f.apiKey = e.target.value; rerender(); }}
              />
              <button
                type="button" className="pf-key-eye" title={f.showKey ? '隐藏 API Key' : '显示 API Key'} aria-label={f.showKey ? '隐藏 API Key' : '显示 API Key'}
                onClick={() => { f.showKey = !f.showKey; rerender(); }}
                dangerouslySetInnerHTML={{ __html: eyeSvg(f.showKey) }}
              />
            </div>
          </div>

          <div className="pf-field">
            <label className="pf-label">Base URL <span className="req">*</span></label>
            <input className="set-input full" autoComplete="off" value={f.baseUrl} onChange={(e) => { f.baseUrl = e.target.value; rerender(); }} />
          </div>

          <div className="pf-field">
            <div className="set-sec-head">
              <label className="pf-label">模型列表 <span className="req">*</span></label>
              <button type="button" className="sval-sm" disabled={f.fetching} onClick={fetchModels}>{f.fetching ? '拉取中…' : '获取模型列表'}</button>
            </div>
            {f.banner && <div className={`pf-banner ${f.banner.kind || 'info'}`}>{f.banner.text}</div>}

            <div className="pmt">
              <div className="pmt-grid pmt-head">
                <span>模型 ID <span className="req">*</span></span>
                <span>上下文限制 <span className="req">*</span></span>
                <span>显示名称</span>
                <span />
              </div>
              {f.models.map((rowItem, idx) => {
                const effSet = new Set(Array.isArray(rowItem.supportEfforts) ? rowItem.supportEfforts : inferModelEfforts(rowItem.model, f.type, f.name, null, f.baseUrl).supportEfforts);
                const labelMap = new Map(EFFORT_CHIPS.map((c) => [c.value, c.label]));
                const chipValues = sortEfforts([...new Set([...EFFORT_CHIPS.map((c) => c.value), ...effSet])]);
                return (
                  <div key={`m-${idx}`} className="pmt-item-card">
                    <div className="pmt-grid">
                      <input
                        className="set-input" value={rowItem.model}
                        onChange={(e) => { rowItem.model = e.target.value; rerender(); }}
                        onBlur={async () => {
                          const mid = rowItem.model.trim();
                          if (!mid) return;
                          try {
                            let remote = Array.isArray(f.remoteCache) ? f.remoteCache : null;
                            if (!remote || Date.now() - Number(f.remoteCachedAt || 0) > 60000) {
                              if (!f.baseUrl.trim()) return;
                              const r = await api('/api/providers/models', {
                                method: 'POST', headers: { 'content-type': 'application/json' },
                                signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined,
                                body: JSON.stringify({ id: f.id, type: f.type, baseUrl: f.baseUrl.trim(), apiKey: f.apiKey.trim() }),
                              });
                              remote = r.models || []; f.remoteCache = remote; f.remoteCachedAt = Date.now();
                            }
                            const hit = remote.find((m) => m.id === mid) || remote.find((m) => m.id === mid.replace(/-(?:off|minimal|low|medium|high|xhigh|max)$/i, ''));
                            if (hit) { mergeUpstreamModelRow(rowItem, hit, f.type, f.name, f.baseUrl); if (state.activeSection === 'providers' && state.providerForm === f) rerender(); }
                          } catch { /* ignore */ }
                        }}
                      />
                      <input
                        className="set-input" inputMode="text" value={rowItem.maxContextSize}
                        title="模型上下文窗口限制（支持填数字如 400000 或简写 400K / 1M），留空将自动按上游对齐"
                        onChange={(e) => { rowItem.maxContextSize = e.target.value; rowItem.ctxManual = Boolean(e.target.value.trim()); rerender(); }}
                      />
                      <input className="set-input" value={rowItem.displayName} onChange={(e) => { rowItem.displayName = e.target.value; rerender(); }} />
                      <button
                        type="button" className="pmt-del" title="移除模型" disabled={f.models.length <= 1}
                        onClick={() => { if (f.models.length > 1) { f.models.splice(idx, 1); rerender(); } }}
                      >
                        <KimiIcon name="trash" fallback="🗑" />
                      </button>
                    </div>
                    <div className="pmt-efforts-row">
                      <div className="pmt-eff-chips">
                        {chipValues.map((val) => {
                          if (val === 'off' && !effSet.has('off') && !canDisableOffInForm(rowItem.model, f.type, f.baseUrl, rowItem)) return null;
                          const on = effSet.has(val);
                          return (
                            <button
                              key={val} type="button" className={`pmt-eff-chip${on ? ' on' : ''}`}
                              onClick={() => {
                                const nextSet = new Set(effSet);
                                if (nextSet.has(val)) nextSet.delete(val); else nextSet.add(val);
                                rowItem.supportEfforts = sortEfforts([...nextSet]);
                                rowItem.effortsSource = 'manual';
                                if (!rowItem.supportEfforts.includes(rowItem.defaultEffort)) rowItem.defaultEffort = rowItem.supportEfforts.find((x) => x !== 'off') || rowItem.supportEfforts[0] || '';
                                rerender();
                              }}
                            >{labelMap.get(val) || val}</button>
                          );
                        })}
                        {rowItem.effortsSource === 'manual' && (
                          <button
                            type="button" className="pmt-eff-detect" title="取消手动指定，跟随上游接口与内置规则自动匹配档位"
                            onClick={() => {
                              const fresh = inferModelEfforts(rowItem.model, f.type, f.name, rowItem, f.baseUrl);
                              rowItem.supportEfforts = [...fresh.supportEfforts]; rowItem.defaultEffort = fresh.defaultEffort; rowItem.effortsSource = 'auto';
                              rerender();
                            }}
                          >恢复自动</button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              <div className="row-inline">
                <button type="button" className="sval-sm" onClick={() => { f.models.push(emptyModelRow(f.type, f.name, f.baseUrl)); rerender(); }}>＋ 添加模型</button>
              </div>
            </div>
          </div>

          <div className="row-inline end">
            {f.mode === 'edit' && (
              <button
                type="button" className="sval-sm danger"
                onClick={async () => {
                  const ok = await window.openConfirmDialog({
                    title: '删除模型供应商',
                    message: `确定删除供应商「${f.name || f.id}」？`,
                    confirmText: '删除',
                    cancelText: '取消',
                    danger: true,
                  });
                  if (!ok) return;
                  await saveServerSettings({ customProviders: customList.filter((x) => x.id !== f.id) });
                  state.providerView = { kind: 'list' }; state.providerForm = null;
                  await loadState(); ctx.refreshQuota?.(true).catch(() => {}); rerender();
                }}
              >删除供应商</button>
            )}
            <button type="button" className="sval-sm primary" onClick={saveForm}>保存</button>
          </div>
        </div>
      </>
    );
  }

  const openAdd = () => {
    state.providerForm = {
      mode: 'add', presetKey: 'manual', id: `p_${Math.random().toString(36).slice(2, 8)}`,
      name: '', type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: '', showKey: false,
      models: [emptyModelRow('openai', '')], fetching: false, testing: false, confirmDelete: false, banner: null,
    };
    state.providerView = { kind: 'form' };
    rerender();
  };

  return (
    <>
      <section className="set-sec" data-search-id="sec:托管供应商">
        <h3 className="set-sec-title">托管供应商</h3>
        <div className="set-card pp-list-card">
          <button type="button" className="pp-row" data-search-id="provider:managed" onClick={() => { state.providerView = { kind: 'managed' }; rerender(); }}>
            <span className="pp-avatar"><KimiIcon name="vendor-google" className="vendor-ico" fallback="A" /></span>
            <span className="pp-meta">
              <span className="pp-id">Antigravity CLI</span>
              <span className="badge">内置内核</span>
              {S.agyReady && <span className="badge ok">已就绪</span>}
            </span>
            <span className="pp-count">{acpModels.length} 个模型</span>
            <KimiIcon name="chevron-right" className="pp-chev" fallback="›" />
          </button>
        </div>
      </section>

      <section className="set-sec" data-search-id="sec:自定义供应商">
        <div className="set-sec-head">
          <h3 className="set-sec-title">自定义供应商</h3>
          <button type="button" className="sval-sm primary" data-search-id="row:添加供应商" onClick={openAdd}>＋ 添加供应商</button>
        </div>
        <div className="set-card pp-list-card">
          {!customList.length ? (
            <SettingRow label="暂无自定义供应商" hint="支持 OpenAI、Anthropic、Google Gemini 等协议" />
          ) : customList.map((p) => {
            const vInfo = window.modelVendorInfo?.({ name: p.name, provider: p.id, baseUrl: p.baseUrl, protocol: p.type });
            const modelNames = (p.models || []).map((m) => (typeof m === 'string' ? m : (m.displayName || m.model || m.id))).filter(Boolean);
            const countHint = modelNames.length ? `${modelNames.slice(0, 2).join('、')}${modelNames.length > 2 ? ` 等 ${modelNames.length} 个模型` : ''}` : '0 个模型';
            return (
              <button
                key={p.id} type="button" className="pp-row" data-search-id={`provider:${p.id}`}
                onClick={() => {
                  state.providerForm = {
                    mode: 'edit', presetKey: null, id: p.id, name: p.name || p.id, type: p.type || 'openai',
                    baseUrl: p.baseUrl || '', apiKey: p.apiKey || '', showKey: false,
                    models: normalizeFormModels(p.models, p.type, p.name, p.baseUrl),
                    fetching: false, testing: false, confirmDelete: false, banner: null,
                  };
                  state.providerView = { kind: 'form' };
                  rerender();
                }}
              >
                <span className="pp-avatar">
                  {vInfo && vInfo.key !== 'other' ? <KimiIcon name={vInfo.icon} className="vendor-ico" /> : (String(p.name || p.id).trim().charAt(0).toUpperCase() || '?')}
                </span>
                <span className="pp-meta">
                  <span className="pp-id">{p.name || p.id}</span>
                  <span className="badge">{protocolLabel(p.type || 'openai')}</span>
                  {!p.apiKeySet && <span className="badge warn">未填 Key</span>}
                </span>
                <span className="pp-count">{countHint}</span>
                <KimiIcon name="chevron-right" className="pp-chev" fallback="›" />
              </button>
            );
          })}
        </div>
      </section>
    </>
  );
}
