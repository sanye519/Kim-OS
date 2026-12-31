import { useEffect } from 'react';
import { SelectPicker } from '../../shared/select-picker.jsx';
import { SecBlock, SettingRow, StatusPill, Switch } from './primitives.jsx';

const HOTKEY_PRESETS = [
  { value: 'Alt+A', label: 'Alt+A' },
  { value: 'Alt+Shift+A', label: 'Alt+Shift+A' },
  { value: 'Ctrl+Shift+A', label: 'Ctrl+Shift+A' },
  { value: 'Alt+Q', label: 'Alt+Q' },
  { value: 'Alt+S', label: 'Alt+S' },
  { value: 'F9', label: 'F9' },
];

function ensureShotState(state) {
  if (!state.screenshot) {
    state.screenshot = { data: null, loading: false, busy: false };
  }
  return state.screenshot;
}

export function ScreenshotDetail({ ctx, state, rerender }) {
  const { api, toast } = ctx;
  const st = ensureShotState(state);

  const isActive = () => state.activeSection === 'plugins'
    && state.pluginDetail === 'screenshot'
    && !document.getElementById('settings')?.hidden;

  const fetchStatus = async ({ silent = false } = {}) => {
    if (!silent) st.loading = true;
    try {
      const r = await api('/api/screenshot/status');
      st.data = r;
      if (isActive()) rerender();
      return r;
    } catch (e) {
      if (!silent) toast(e?.message || '读取截屏助手状态失败', { tone: 'err' });
      return null;
    } finally {
      st.loading = false;
    }
  };

  useEffect(() => {
    if (!st.data && !st.loading) fetchStatus({ silent: false });
    const timer = setInterval(() => { if (isActive()) fetchStatus({ silent: true }); }, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const postConfig = async (patch) => {
    st.busy = true;
    try {
      const r = await api('/api/screenshot/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      st.data = r;
      state.modulesCache = null;
      if (isActive()) rerender();
      return r;
    } catch (e) {
      toast(e?.message || '保存截屏配置失败', { tone: 'err' });
      return null;
    } finally {
      st.busy = false;
    }
  };

  if (!st.data && st.loading) {
    return (
      <div className="set-card">
        <SettingRow label="桌面截屏助手"><span className="kvm-muted-val">加载中…</span></SettingRow>
      </div>
    );
  }

  const data = st.data || { supported: true, config: {} };
  const cfg = data.config || {};
  const isMac = data.platform === 'darwin';
  const fmtHotkey = (hk) => (isMac ? String(hk || '').replace(/\bAlt\b/g, 'Option') : String(hk || ''));
  const hotkey = String(cfg.hotkey || 'Alt+A');
  const basePresets = HOTKEY_PRESETS.map((x) => ({ value: x.value, label: fmtHotkey(x.label) }));
  const hotkeyOptions = basePresets.some((x) => x.value === hotkey)
    ? basePresets
    : [{ value: hotkey, label: fmtHotkey(hotkey) }, ...basePresets];

  let statusLabel = '未启用';
  let statusTone = 'idle';
  if (!data.supported) { statusLabel = '仅支持 Windows / macOS'; statusTone = 'err'; }
  else if (data.compilerReady === false) { statusLabel = isMac ? '缺少 swiftc' : '缺少编译器'; statusTone = 'err'; }
  else if (cfg.enabled && data.running && data.hotkeyRegistered) { statusLabel = `已就绪 · ${fmtHotkey(data.activeHotkey || hotkey)}`; statusTone = 'live'; }
  else if (cfg.enabled && data.hotkeyConflict) { statusLabel = `热键 ${fmtHotkey(hotkey)} 被占用`; statusTone = 'err'; }
  else if (cfg.enabled && data.lastError) { statusLabel = '运行异常'; statusTone = 'err'; }
  else if (cfg.enabled) { statusLabel = data.state === 'compiling' ? '编译引擎中…' : '启动中…'; statusTone = 'wait'; }

  return (
    <>
      <SecBlock title="桌面截屏引擎" searchId="sec:桌面截屏">
        <SettingRow label="启用桌面截屏助手" searchId="row:shot:启用">
          <div className="row-inline">
            <StatusPill tone={statusTone} label={statusLabel} />
            <Switch
              checked={Boolean(cfg.enabled)}
              disabled={st.busy || !data.supported}
              onChange={(next) => postConfig({ enabled: next })}
            />
          </div>
        </SettingRow>

        <SettingRow label="全局截屏快捷键" searchId="row:shot:快捷键">
          <SelectPicker
            className="sval sval-model"
            ariaLabel="全局截屏快捷键"
            value={hotkey}
            disabled={st.busy}
            options={hotkeyOptions}
            onChange={(nextVal) => postConfig({ hotkey: nextVal })}
          />
        </SettingRow>

        {data.lastError && (
          <SettingRow label="提示信息">
            <span className="opt-inline-err">{data.lastError}</span>
          </SettingRow>
        )}
      </SecBlock>
    </>
  );
}
