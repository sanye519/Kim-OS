import { useEffect, useRef, useState } from 'react';
import {
  ExternalMount,
  KimiIcon,
  PickerButton,
  SecBlock,
  Seg,
  SettingRow,
  Switch,
  VendorIcon,
  buildModelPickerItems,
  friendlyAgyStatusError,
  friendlySettingsError,
  tt,
} from './primitives.jsx';

export function GeneralTab({ ctx, saveServerSettings, rerender }) {
  const {
    UI, S, saveUI, applyTheme, applyMascots, applyFloatingComposer, applySidebarAutoHide, applyFontScale,
    playNotifySound, sendSystemNotify, toast, openPicker,
  } = ctx;

  const curLang = window.AgyI18n?.getLang?.() || 'zh-CN';
  const supportedLangs = window.AgyI18n?.SUPPORTED_LANGS || [{ id: 'zh-CN', label: '简体中文' }];
  const curLangMeta = supportedLangs.find((l) => l.id === curLang) || supportedLangs[0];
  const hasNotifApi = 'Notification' in window;
  const permDenied = (hasNotifApi ? Notification.permission : 'unsupported') === 'denied';
  const taskNotifyOn = Boolean(UI.notify || UI.notifySound);
  const actionFeedbackOn = UI.uiSounds !== false || UI.mobileHaptics !== false;

  return (
    <>
      <SecBlock title={tt('settings.general.appearance', '外观与画布')} searchId="sec:外观与画布" cardClass="appearance-seg-card">
        <div className="appearance-split">
          <SettingRow label={tt('settings.general.theme', '明暗外观')} className="appearance-seg-row" leftSearchId="row:明暗外观">
            <Seg
              withSeparators
              value={UI.theme === 'dark' ? 'dark' : 'light'}
              options={[
                { value: 'light', label: tt('settings.general.themeLight', '五彩斑斓的白') },
                { value: 'dark', label: tt('settings.general.themeDark', '五彩斑斓的黑') },
              ]}
              onChange={(v) => { UI.theme = v; saveUI({ userAction: true, immediate: true, changedKeys: ['theme'] }); applyTheme(); rerender(); }}
            />
          </SettingRow>
          <SettingRow label={tt('settings.general.fontSize', '字体大小')} className="appearance-seg-row" leftSearchId="row:字体大小">
            <Seg
              withSeparators
              value={UI.fontScale || 'medium'}
              options={[
                { value: 'small', label: tt('settings.general.fontSmall', '小') },
                { value: 'medium', label: tt('settings.general.fontMedium', '标准') },
                { value: 'large', label: tt('settings.general.fontLarge', '大') },
                { value: 'xlarge', label: tt('settings.general.fontXLarge', '特大') },
              ]}
              onChange={(v) => { UI.fontScale = v; saveUI({ userAction: true, immediate: true, changedKeys: ['fontScale'] }); applyFontScale(); rerender(); }}
            />
          </SettingRow>
        </div>
      </SecBlock>

      <SecBlock title="布局与界面" searchId="sec:布局与界面">
        <SettingRow label={tt('settings.general.language', '界面语言')} hint={tt('settings.general.languageDesc', '选择工作台界面的显示语言')} searchId="row:界面语言">
          <PickerButton
            onOpen={(btn) => openPicker(btn, supportedLangs.map((l) => ({ value: l.id, label: l.label })), curLang, (v) => {
              window.AgyI18n?.setLang?.(v, { notify: false });
            })}
          >
            <KimiIcon name="globe" className="sval-vico" />
            <span className="sval-lbl">{curLangMeta.label}</span>
            <span className="sval-caret">▾</span>
          </PickerButton>
        </SettingRow>
        <SettingRow label={tt('settings.general.sidebarAutoHide', '侧边栏自动隐藏')} searchId="row:侧边栏自动隐藏">
          <Switch checked={UI.sidebarAutoHide !== false} onChange={(v) => { UI.sidebarAutoHide = v; saveUI(); applySidebarAutoHide?.(); rerender(); }} />
        </SettingRow>
        <SettingRow label={tt('settings.general.floatingComposer', '输入框悬浮')} searchId="row:输入框悬浮">
          <Switch checked={UI.floatingComposer !== false} onChange={(v) => { UI.floatingComposer = v; saveUI(); applyFloatingComposer?.(); rerender(); }} />
        </SettingRow>
        <SettingRow label={tt('settings.general.leftMascot', '左上角吉祥物')} searchId="row:左上角吉祥物">
          <Switch checked={UI.showLeftMascot !== false} onChange={(v) => { UI.showLeftMascot = v; saveUI(); applyMascots?.(); rerender(); }} />
        </SettingRow>
        <SettingRow label={tt('settings.general.composerMascot', '输入框吉祥物')} searchId="row:输入框吉祥物">
          <Switch checked={UI.showComposerMascot !== false} onChange={(v) => { UI.showComposerMascot = v; saveUI(); applyMascots?.(); rerender(); }} />
        </SettingRow>
      </SecBlock>

      <SecBlock title="会话与操作" searchId="sec:会话与操作">
        <SettingRow label={tt('settings.general.sendKey', '发送快捷键')} searchId="row:发送快捷键">
          <Seg
            value={UI.sendKey || 'enter'}
            options={[
              { value: 'enter', label: tt('composer.sendEnter', 'Enter 发送') },
              { value: 'ctrl-enter', label: tt('composer.sendCtrlEnter', 'Ctrl+Enter 发送') },
            ]}
            onChange={(v) => { UI.sendKey = v; saveUI(); rerender(); }}
          />
        </SettingRow>
        <SettingRow label={tt('settings.general.pasteMention', '粘贴图片时自动提及')} searchId="row:粘贴图片时自动提及">
          <Switch checked={Boolean(UI.pasteImageAutoMention)} onChange={(v) => { UI.pasteImageAutoMention = v; saveUI(); rerender(); }} />
        </SettingRow>
        <SettingRow label={tt('settings.general.steerOnSend', '任务进行时发送立刻插入')} hint={tt('settings.general.steerHint', '关闭则自动排队等待当前任务完成')} searchId="row:任务进行时发送立刻插入">
          <Switch checked={Boolean(UI.steerOnSend)} onChange={(v) => { UI.steerOnSend = v; saveUI(); ctx.syncSendReady?.(); rerender(); }} />
        </SettingRow>
        <SettingRow label={tt('settings.general.autoTitle', '标题随内容变化')} searchId="row:标题随内容变化">
          <Switch
            checked={S.serverSettings?.autoSessionTitle !== false}
            onChange={(v) => {
              if (S.serverSettings) S.serverSettings.autoSessionTitle = v;
              rerender();
              saveServerSettings({ autoSessionTitle: v }).catch((err) => { toast(friendlySettingsError(err, '保存失败')); rerender(); });
            }}
          />
        </SettingRow>
      </SecBlock>

      <SecBlock title="通知与反馈" searchId="sec:通知与反馈">
        <SettingRow label="任务通知" hint={permDenied ? '系统通知已在浏览器设置中被阻止，当前仅保留提示音' : null} searchId="row:任务通知">
          <div className="row-inline">
            {permDenied && taskNotifyOn && <span className="badge warn">系统通知被阻止</span>}
            <Switch
              checked={taskNotifyOn}
              onChange={async (next) => {
                if (!next) {
                  UI.notify = false;
                  UI.notifySound = false;
                  saveUI();
                  rerender();
                  return;
                }
                UI.notifySound = true;
                let granted = false;
                if (hasNotifApi) {
                  if (Notification.permission === 'granted') {
                    granted = true;
                  } else if (Notification.permission !== 'denied') {
                    try { granted = (await Notification.requestPermission()) === 'granted'; } catch { /* ignore */ }
                  }
                }
                UI.notify = granted;
                saveUI();
                playNotifySound(true);
                if (granted) sendSystemNotify('Kim OS 通知已开启', '后续任务完成或待审批时会收到通知', true);
                rerender();
              }}
            />
          </div>
        </SettingRow>
        <SettingRow label="操作反馈" searchId="row:操作反馈">
          <Switch
            checked={actionFeedbackOn}
            onChange={(next) => {
              UI.uiSounds = next;
              UI.mobileHaptics = next;
              saveUI();
              if (next) {
                window.__agyPlayUiSound?.('switchOn');
                window.__agyHaptic?.('switchOn', { force: true });
              }
              rerender();
            }}
          />
        </SettingRow>
      </SecBlock>
    </>
  );
}

export function AccountTab({ ctx, state, saveServerSettings, rerender }) {
  const { S, toast, paintAccount, renderAvatarEl, compressAvatarImage } = ctx;
  const avaInputRef = useRef(null);
  const avaHostRef = useRef(null);

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authSubmitBusy, setAuthSubmitBusy] = useState(false);

  const srv = S.serverSettings || {};
  const acc = srv.account || {};
  const accName = acc.name || ctx.ACCOUNT_NAME;
  const accAvatar = acc.avatar || '';
  const qData = ctx.getQuotaData?.() || null;
  const accEmail = acc.email || acc.detectedEmail || qData?.googleQuota?.email || '';
  const agyInstalled = srv.agyInstalled !== false && qData?.googleQuota?.agyInstalled !== false;
  const loggedOut = Boolean(
    acc.loggedOut
    || qData?.googleQuota?.loggedOut
    || (agyInstalled !== false && /登录已过期|尚未检测到反重力|Authentication required|未完成登录|登录凭据已失效/i.test(String(S.agyError || qData?.googleQuota?.error || ''))),
  );
  const pendingLogin = ctx.getPendingCliLogin?.();
  if (!pendingLogin) state.pendingAuthCodeDraft = '';

  useEffect(() => {
    const el = avaHostRef.current;
    if (!el) return;
    el.innerHTML = '';
    if (renderAvatarEl) renderAvatarEl(el, accAvatar, accName);
    else el.textContent = String(accName || '').slice(0, 1);
  }, [accAvatar, accName, renderAvatarEl]);

  useEffect(() => {
    const qLoadState = typeof window.getQuotaLoadState === 'function' ? window.getQuotaLoadState() : { loading: false, error: '' };
    if (!qData && !qLoadState.loading && !qLoadState.error) ctx.refreshQuota?.(false);
  }, [qData, ctx]);
  const updateAccount = (patch) => {
    const previous = { ...(S.serverSettings?.account || {}) };
    if (!S.serverSettings) S.serverSettings = {};
    S.serverSettings.account = { ...previous, ...patch };
    paintAccount();
    rerender();
    return saveServerSettings({ account: patch }, true)
      .then(() => { paintAccount(); if (state.activeSection === 'account') rerender(); })
      .catch((e) => {
        if (S.serverSettings) S.serverSettings.account = previous;
        paintAccount();
        if (state.activeSection === 'account') rerender();
        toast(friendlySettingsError(e, '保存失败，请稍后重试'));
      });
  };

  const commitName = () => {
    setEditingName(false);
    const next = nameDraft.trim();
    if (next && next !== accName) updateAccount({ name: next });
  };

  const authErr = typeof window.getAgyAuthError === 'function' ? window.getAgyAuthError() : '';

  return (
    <>
      <section className="set-sec" data-search-id="sec:账户信息">
        <h3 className="set-sec-title">账户信息</h3>
        <div className="set-card" data-search-id="row:账户头像与昵称">
          <input
            ref={avaInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              try { updateAccount({ avatar: await compressAvatarImage(file) }); }
              catch (err) { toast(friendlySettingsError(err, '保存失败，请稍后重试')); }
            }}
          />
          <div className="acct-card-row">
            <button type="button" className="acct-ava-btn" title="点击更换头像" onClick={() => avaInputRef.current?.click()}>
              <div ref={avaHostRef} className="ava lg" />
              <span className="acct-ava-cam">📷</span>
            </button>
            <div className="acct-card-meta">
              <div className="acct-card-top">
                {editingName ? (
                  <input
                    type="text"
                    className="acct-name-inline-inp"
                    maxLength={40}
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onBlur={commitName}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); commitName(); }
                      else if (e.key === 'Escape') { e.preventDefault(); setEditingName(false); }
                    }}
                  />
                ) : (
                  <span className="acct-name-edit-wrap" title="点击编辑名称" onClick={() => { setNameDraft(accName); setEditingName(true); }}>
                    <span className="set-label">{accName}</span>
                    <button type="button" className="acct-name-pencil" title="编辑名称" aria-label="编辑名称">
                      <KimiIcon name="pencil" fallback="✎" />
                    </button>
                  </span>
                )}
              </div>
              {!loggedOut && accEmail && <div className="acct-card-email set-hint">{accEmail}</div>}
              {(loggedOut || agyInstalled === false || S.agyError) && (
                <div className="acct-card-sub">
                  {agyInstalled === false ? (
                    <>
                      <span className="badge warn">未安装 CLI</span>
                      <span className="set-hint">本机未检测到 Antigravity CLI，请先安装后再试</span>
                    </>
                  ) : loggedOut ? (
                    <span className="badge warn">未登录反重力 CLI</span>
                  ) : (
                    <>
                      <span className="badge warn">连接异常</span>
                      <span className="set-hint">{friendlyAgyStatusError(S.agyError)}</span>
                    </>
                  )}
                </div>
              )}
            </div>
            {loggedOut && (
              <button
                type="button"
                className="sval-sm primary"
                disabled={authBusy}
                onClick={async () => {
                  setAuthBusy(true);
                  try {
                    await ctx.triggerAgyCliLogin?.();
                    rerender();
                  } finally {
                    setAuthBusy(false);
                  }
                }}
              >
                {pendingLogin ? '重新打开授权页' : '登录反重力 CLI'}
              </button>
            )}
          </div>
        </div>
      </section>

      {(loggedOut || pendingLogin) && (
        <section className="set-sec" data-search-id="sec:Google 账号授权">
          <h3 className="set-sec-title">Google 账号授权</h3>
          <div className="set-card agy-auth-card">
            <SettingRow
              label="1. 在浏览器中授权"
              hint={pendingLogin ? '等待授权码；授权页关闭后可重新打开，刷新本页不会丢失。' : '完成 Google 登录后，复制页面显示的授权码。'}
              searchId="row:1. 在浏览器中授权"
            >
              <button
                type="button"
                className="sval-sm primary"
                disabled={authBusy}
                onClick={async () => {
                  setAuthBusy(true);
                  try {
                    await ctx.triggerAgyCliLogin?.();
                    rerender();
                  } finally {
                    setAuthBusy(false);
                  }
                }}
              >
                {pendingLogin ? '重新打开授权页' : '打开 Google 授权页'}
              </button>
            </SettingRow>
            {pendingLogin && (
              <SettingRow label="2. 粘贴授权码" hint="粘贴 4/ 开头的授权码；页面打不开时，粘贴地址栏完整链接。">
                <div className="agy-auth-code-controls">
                  <input
                    type="text"
                    className="set-input"
                    aria-label="Google 授权码"
                    autoComplete="off"
                    spellCheck={false}
                    defaultValue={state.pendingAuthCodeDraft}
                    onChange={(e) => { state.pendingAuthCodeDraft = e.target.value; }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.currentTarget.nextElementSibling?.click();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="sval-sm primary"
                    disabled={authSubmitBusy}
                    onClick={async () => {
                      const code = String(state.pendingAuthCodeDraft || '').trim();
                      if (!code) { window.setAgyAuthError?.('请先粘贴浏览器显示的授权码'); rerender(); return; }
                      setAuthSubmitBusy(true);
                      const ok = await ctx.submitAgyCliCode?.(code);
                      if (ok) state.pendingAuthCodeDraft = '';
                      setAuthSubmitBusy(false);
                    }}
                  >
                    {authSubmitBusy ? '正在登录…' : '完成登录'}
                  </button>
                </div>
              </SettingRow>
            )}
            {authErr && (
              <div className="agy-auth-err">
                <span className="badge warn">提示</span>
                <span className="set-hint">{authErr}</span>
                {pendingLogin?.authUrl && (
                  <a className="agy-auth-fallback-link" href={pendingLogin.authUrl} target="_blank" rel="noopener noreferrer">直接打开授权页</a>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      <section className="set-sec" data-search-id="sec:每日 Token 用量">
        <ExternalMount
          className="set-card is-bare token-dashboard"
          deps={[qData]}
          renderFn={(el) => ctx.renderDailyTokenDashboard?.(el, qData)}
        />
      </section>

      <section className="set-sec" data-search-id="sec:套餐额度">
        <div className="set-sec-head"><h3 className="set-sec-title">套餐额度</h3></div>
        <ExternalMount
          className="set-card is-bare"
          deps={[qData]}
          renderFn={(el) => ctx.renderQuotaContent?.(el, qData, { inSettings: true })}
        />
      </section>

      {!loggedOut && (
        <SecBlock title="账号与安全" searchId="sec:账号与安全">
          <SettingRow label="账号退出" searchId="row:账号退出">
            <button type="button" className="sval-sm danger" onClick={() => ctx.logoutGoogleAccount?.()}>退出 Antigravity CLI</button>
          </SettingRow>
        </SecBlock>
      )}
    </>
  );
}

export function AgentTab({ ctx, saveServerSettings, rerender }) {
  const { S, toast, openPicker } = ctx;
  const srv = S.serverSettings || {};

  const renderModelBtn = ({ group, effort, fallbackLabel, items, currentBase, onSelect, disabled }) => {
    const effText = group && effort ? ` · ${ctx.EFFORT_LABEL[effort] || effort}` : '';
    return (
      <PickerButton disabled={disabled} onOpen={(btn) => openPicker(btn, items, currentBase, onSelect)}>
        {group && <VendorIcon group={group} />}
        <span className="sval-lbl">{group ? `${group.name}${effText}` : fallbackLabel}</span>
        <span className="sval-caret">▾</span>
      </PickerButton>
    );
  };

  const makeServerModelBtn = (modelKey, thinkingKey, emptyOption, filterFn = null) => {
    const curId = String(srv[modelKey] || '');
    const curThought = String(srv[thinkingKey] || '');
    const curModel = S.models.find((m) => m.id === curId) || null;
    const pool = typeof filterFn === 'function' ? S.bases.filter(filterFn) : S.bases;
    const curGroup = curId ? (pool.find((b) => b.base === curId || b.efforts.some((e) => e.id === curId)) || null) : null;
    return renderModelBtn({
      group: curGroup,
      effort: curThought,
      fallbackLabel: (curGroup ? curModel?.name : '') || emptyOption.label,
      items: buildModelPickerItems(ctx, curGroup?.base, curThought, emptyOption, filterFn),
      currentBase: curGroup?.base || '',
      onSelect: (pickedBase, _item, subItem) => {
        if (!pickedBase) {
          if (S.serverSettings) { S.serverSettings[modelKey] = ''; S.serverSettings[thinkingKey] = ''; }
          rerender();
          saveServerSettings({ [modelKey]: '', [thinkingKey]: '' }, true).catch((e) => toast(e.message));
          return;
        }
        const ng = pool.find((x) => x.base === pickedBase);
        if (!ng) return;
        const validEffs = ng.efforts.map((e) => e.effort).filter(Boolean);
        let nextEff = subItem ? String(subItem.value || '') : String(srv[thinkingKey] || '');
        if (nextEff && !validEffs.includes(nextEff)) nextEff = '';
        if (!nextEff && ng.defaultEffort && validEffs.includes(ng.defaultEffort)) nextEff = ng.defaultEffort;
        const matchEff = (subItem && ng.efforts.find((e) => e.id === subItem.id)) || ng.efforts.find((e) => e.effort === nextEff) || ng.efforts[0];
        const saveId = ng.custom ? ng.base : (matchEff?.id || ng.base);
        if (S.serverSettings) { S.serverSettings[modelKey] = saveId; S.serverSettings[thinkingKey] = nextEff; }
        rerender();
        saveServerSettings({ [modelKey]: saveId, [thinkingKey]: nextEff }, true).catch((e) => toast(e.message));
      },
    });
  };

  const g = S.bases.find((x) => x.base === S.base);

  return (
    <>
      <SecBlock title="默认模型" searchId="sec:默认模型">
        <SettingRow label="默认模型" searchId="row:默认模型">
          {renderModelBtn({
            group: g,
            effort: S.effort,
            fallbackLabel: '未设置默认模型',
            items: buildModelPickerItems(ctx, S.base, S.effort),
            currentBase: S.base,
            disabled: !S.bases.length,
            onSelect: (v, _item, subItem) => {
              S.base = v;
              const ng = S.bases.find((x) => x.base === v);
              if (subItem) { S.effort = subItem.value; S.modelId = subItem.id; }
              else {
                if (ng && !ng.efforts.some((e) => e.effort === S.effort)) S.effort = (ng.efforts.find((e) => e.effort === 'medium') || ng.efforts[0])?.effort || '';
                const eff = ng && (ng.efforts.find((e) => e.effort === S.effort) || ng.efforts[0]);
                if (eff) S.modelId = eff.id;
              }
              if (S.serverSettings) { S.serverSettings.defaultModel = S.modelId; S.serverSettings.defaultThinking = S.effort; }
              rerender();
              ctx.applyModel();
              saveServerSettings({ defaultModel: S.modelId, defaultThinking: S.effort }, true).catch(() => {});
            },
          })}
        </SettingRow>
        <SettingRow label="子代理默认模型" searchId="row:子代理默认模型">
          {makeServerModelBtn('subagentModel', 'subagentThinking', { value: '', label: '跟随主会话模型', hint: '随当前对话切换' })}
        </SettingRow>
      </SecBlock>
    </>
  );
}
