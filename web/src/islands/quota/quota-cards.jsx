import { useEffect, useRef } from 'react';
import { KimiIcon as SharedKimiIcon } from '../../shared/icons.jsx';
import {
  findWorkspaceUsageEntry,
  fmtExactDateTime,
  fmtQuotaDate,
  fmtQuotaUsd,
  getProviderIconName,
  normalizeKimiUsages,
  quotaErrorMessage,
} from './helpers.js';
import { TokenUsageSummary } from './token-dashboard.jsx';

const KimiIcon = ({ name, cls = 'vendor-ico-sm' }) => <SharedKimiIcon name={name} cls={cls} />;

function QuotaRing({ remainingPct }) {
  const pct = Math.max(0, Math.min(100, Number(remainingPct) || 0));
  const r = 9.5;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - pct / 100);
  const toneCls = pct <= 15 ? 'danger' : (pct <= 40 ? 'warn' : 'ok');
  return (
    <span className={`agy-q-ring ${toneCls}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="24" height="24">
        <circle className="agy-q-ring-track" cx="12" cy="12" r={r} fill="none" strokeWidth="2.6" />
        <circle
          className="agy-q-ring-fill"
          cx="12"
          cy="12"
          r={r}
          fill="none"
          strokeWidth="2.6"
          strokeLinecap="round"
          transform="rotate(-90 12 12)"
          strokeDasharray={c.toFixed(2)}
          strokeDashoffset={offset.toFixed(2)}
        />
      </svg>
    </span>
  );
}

function QuotaStatusBox({ title, detail, actions = [] }) {
  return (
    <div className="quota-offline-box">
      <div className="quota-offline-title"><span>{title}</span></div>
      {detail && <div className="quota-meta-line">{detail}</div>}
      {actions.length > 0 && (
        <div className="quota-offline-acts">
          {actions.map((a, i) => (
            <button
              key={i}
              type="button"
              className={`sval-sm${a.primary ? ' primary' : ''}`}
              disabled={a.disabled}
              onClick={(e) => { e.stopPropagation(); a.onClick?.(); }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function PinnableQuotaRow({ pinKey, sel, titleText, pinnedKey, onTogglePin, children }) {
  const fullSel = { ...sel, titleText };
  const isPinned = Boolean(pinnedKey && pinnedKey === pinKey);
  const tipLabel = `${fullSel.groupLabelText ? fullSel.groupLabelText + ' · ' : ''}${titleText}`;
  const toggle = (e) => {
    e.preventDefault();
    e.stopPropagation();
    onTogglePin?.({ key: pinKey, sel: fullSel });
  };
  return (
    <div
      className={`agy-q-row agy-q-row-pinnable${isPinned ? ' is-quota-pinned' : ''}`}
      data-quota-pin-key={pinKey}
      role="button"
      tabIndex={0}
      title={isPinned ? `已固定「${tipLabel}」到下方额度胶囊；再次点击取消固定` : `点击固定「${tipLabel}」到下方额度胶囊`}
      onClick={toggle}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') toggle(e); }}
    >
      {children}
      {isPinned && <span className="usage-fab-dot agy-q-pin-dot" data-state="ok" aria-hidden="true" />}
    </div>
  );
}

function GoogleQuotaCards({ gq, hasQuotaData, quotaLoading, quotaError, inSettings, pinnedKey, onTogglePin, onRetry, onLogin }) {
  const groups = Array.isArray(gq?.groups) ? gq.groups : [];
  if (!gq?.connected || !groups.length) {
    if (!hasQuotaData && quotaLoading) return <QuotaStatusBox title="正在获取额度…" />;
    if (!hasQuotaData && quotaError) return <QuotaStatusBox title="获取额度失败" detail={quotaError} actions={[{ label: '重试', primary: true, onClick: onRetry }]} />;
    if (gq?.error || gq?.note) {
      const actions = [];
      if (gq.loggedOut && !inSettings) actions.push({ label: '登录反重力 CLI', primary: true, onClick: onLogin });
      else if (!gq.loggedOut) actions.push({ label: '重试', primary: true, onClick: onRetry });
      return (
        <QuotaStatusBox
          title={gq.loggedOut ? '尚未登录反重力账号' : '未获取到反重力套餐实时额度'}
          detail={quotaErrorMessage(gq.error || gq.note, 'google')}
          actions={actions}
        />
      );
    }
    if (!gq?.connected) {
      return (
        <QuotaStatusBox
          title={gq?.loggedOut ? '尚未登录反重力账号' : '暂未获取到反重力套餐实时额度'}
          actions={gq?.loggedOut ? [] : [{ label: '重试', primary: true, onClick: onRetry }]}
        />
      );
    }
    return null;
  }

  return groups.map((group) => {
    const rawBuckets = (Array.isArray(group.buckets) && group.buckets.length > 0)
      ? group.buckets
      : [{ window: '', label: group.label, remainingPct: group.remainingPct, usedPct: group.usedPct, resetAt: group.resetAt }];
    const ord = (w) => (w === '5h' ? 0 : (w === 'weekly' ? 1 : 2));
    const rows = [...rawBuckets]
      .sort((a, b) => ord(a.window) - ord(b.window))
      .filter((b) => {
        const remRaw = b.remainingPct == null ? NaN : Number(b.remainingPct);
        const unavail = b.disabled === true || b.unavailable === true || !Number.isFinite(remRaw);
        return !(unavail && b.window !== 'weekly' && b.window !== '5h');
      });
    if (!rows.length) return null;
    return (
      <div key={group.label} className="agy-q-group">
        <div className="agy-q-group-hd"><span className="agy-q-group-name">{group.label}</span></div>
        <div className="agy-q-card">
          {rows.map((bucket) => {
            const isDisabled = bucket.disabled === true;
            const remRaw = bucket.remainingPct == null ? NaN : Number(bucket.remainingPct);
            const unavail = isDisabled || bucket.unavailable === true || !Number.isFinite(remRaw);
            const remInt = unavail ? null : Math.max(0, Math.min(100, Math.round(remRaw)));
            const titleText = bucket.window === 'weekly' ? '每周限额剩余' : (bucket.window === '5h' ? '5 小时限额剩余' : (bucket.label || '当前周期剩余'));
            const exactReset = fmtExactDateTime(bucket.resetAt);
            const winKey = bucket.window || bucket.label || '';
            return (
              <PinnableQuotaRow
                key={winKey}
                pinKey={`google:${group.label || ''}:${winKey}`}
                sel={{ kind: 'google', groupLabel: group.label || '', windowKey: winKey, groupLabelText: group.label || '' }}
                titleText={titleText}
                pinnedKey={pinnedKey}
                onTogglePin={onTogglePin}
              >
                <div className="agy-q-left">
                  <div className="agy-q-title">{titleText}</div>
                  {isDisabled ? <div className="agy-q-sub">当前账号未启用该配额桶</div> : (exactReset && <div className="agy-q-sub">重置时间 {exactReset}</div>)}
                </div>
                <div className="agy-q-right">
                  <span className="agy-q-pct">{unavail ? (isDisabled ? '未启用' : '--') : `${remInt}%`}</span>
                  <QuotaRing remainingPct={unavail ? 0 : remRaw} />
                </div>
              </PinnableQuotaRow>
            );
          })}
        </div>
      </div>
    );
  });
}

function OpenDesignAuthCard({ q, authState, onStart, onCancel }) {
  const st = authState;
  const title = st?.status === 'waiting'
    ? '等待网页授权确认…'
    : (st?.status === 'starting' ? '正在发起 Open Design 授权…' : (q.needsConsoleAuth ? '模型 API 已连接' : '连接 Open Design 账号'));
  const sub = st?.status === 'waiting'
    ? (st.userCode ? `已打开 Open Design 授权页，确认码 ${st.userCode}，完成后自动刷新额度` : '已打开 Open Design 授权页，确认后自动刷新额度')
    : (st?.status === 'starting' ? '' : (st?.status === 'error' ? st.error : '一键授权后即可查看 5 小时 / 每周限额与钱包余额'));
  return (
    <div className="agy-q-group">
      <div className="agy-q-card">
        <div className="agy-q-row">
          <div className="agy-q-left">
            <div className="agy-q-title">{title}</div>
            {sub && <div className="agy-q-sub">{sub}</div>}
          </div>
          <div className="agy-q-right">
            {st?.status === 'waiting' ? (
              <button type="button" className="sval-sm" onClick={(e) => { e.stopPropagation(); onCancel?.(); }}>取消</button>
            ) : (
              <button type="button" className="sval-sm primary" disabled={st?.status === 'starting'} onClick={(e) => { e.stopPropagation(); onStart?.(); }}>
                {st?.status === 'starting' ? '请稍候…' : '一键授权查看额度'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function OpenDesignQuotaCards({ prov, q, pinnedKey, onTogglePin, onSwitchAccount }) {
  const pName = prov?.name || prov?.id || 'Open Design';
  const plan = q.plan || {};
  const planParts = [];
  if (plan.label) planParts.push(plan.label);
  if (plan.intervalLabel) planParts.push(plan.intervalLabel);
  if (plan.status === 'active' || plan.billingState === 'active') planParts.push('生效中');
  const periodEnd = fmtQuotaDate(plan.currentPeriodEnd);
  const wins = Array.isArray(q.windows) ? q.windows : [];
  const wallet = q.wallet || {};
  const apiWallet = q.apiWallet && typeof q.apiWallet === 'object' ? q.apiWallet : null;
  const hasWallet = Number.isFinite(Number(wallet.balanceUsd)) || (apiWallet && Number.isFinite(Number(apiWallet.balanceUsd)));
  const breakdownText = (Array.isArray(wallet.breakdown) ? wallet.breakdown : [])
    .filter((b) => b && Number(b.amountUsd) > 0)
    .map((b) => `${b.label || b.kind} ${fmtQuotaUsd(b.amountUsd)}${fmtQuotaDate(b.expiresAt) ? `（${fmtQuotaDate(b.expiresAt)} 到期）` : ''}`)
    .join(' · ');
  const walletMeta = [breakdownText, periodEnd && `套餐至 ${periodEnd}`].filter(Boolean).join(' · ');

  return (
    <>
      {wins.length > 0 && (
        <div className="agy-q-group">
          <div className="agy-q-card">
            {wins.map((w) => {
              const remRaw = Math.max(0, Math.min(100, Number(w.remainingPct != null ? w.remainingPct : (100 - Number(w.usedRatio || 0) * 100))));
              const remDisplay = Number.isInteger(remRaw) ? `${remRaw}%` : `${remRaw.toFixed(1)}%`;
              const titleText = w.kind === '5h' ? '5 小时限额剩余' : (w.kind === '7d' ? '每周限额剩余' : `${w.label || '当前周期'}剩余`);
              const meta = [];
              if (Number(w.limitCredits) > 0 && w.remainingCredits != null) {
                meta.push(`剩余 ${Math.round(Number(w.remainingCredits)).toLocaleString('en-US')} / ${Math.round(Number(w.limitCredits)).toLocaleString('en-US')} credits`);
              }
              const exactReset = fmtExactDateTime(w.resetAt);
              if (exactReset) meta.push(`重置时间 ${exactReset}`);
              const wKey = String(w.kind || w.key || '');
              return (
                <PinnableQuotaRow
                  key={wKey}
                  pinKey={`prov:${prov?.id || ''}:od:${wKey}`}
                  sel={{ kind: 'provider', id: String(prov?.id || ''), windowKey: wKey, subKind: 'opendesign', groupLabelText: pName }}
                  titleText={titleText}
                  pinnedKey={pinnedKey}
                  onTogglePin={onTogglePin}
                >
                  <div className="agy-q-left">
                    <div className="agy-q-title">{titleText}</div>
                    {meta.length > 0 && <div className="agy-q-sub">{meta.join(' · ')}</div>}
                  </div>
                  <div className="agy-q-right">
                    <span className="agy-q-pct">{remDisplay}</span>
                    <QuotaRing remainingPct={remRaw} />
                  </div>
                </PinnableQuotaRow>
              );
            })}
          </div>
        </div>
      )}
      {hasWallet && (
        <div className="agy-q-group">
          <div className="agy-q-card">
            <div className="agy-q-row">
              <div className="agy-q-left">
                <div className="agy-q-title">套餐钱包余额</div>
                {walletMeta && <div className="agy-q-sub">{walletMeta}</div>}
              </div>
              <div className="agy-q-right"><span className="agy-q-pct">{fmtQuotaUsd(wallet.balanceUsd)}</span></div>
            </div>
            {apiWallet ? (
              <div className="agy-q-row">
                <div className="agy-q-left">
                  <div className="agy-q-title">API 钱包余额</div>
                  <div className="agy-q-sub">{[planParts.length ? planParts.join(' · ') : pName, apiWallet.enabled && '充值余额享全模型 API 折扣'].filter(Boolean).join(' · ')}</div>
                </div>
                <div className="agy-q-right"><span className="agy-q-pct">{fmtQuotaUsd(apiWallet.balanceUsd)}</span></div>
              </div>
            ) : (planParts.length > 0 || periodEnd) && (
              <div className="agy-q-row">
                <div className="agy-q-left">
                  <div className="agy-q-title">{`套餐 · ${planParts.join(' · ') || pName}`}</div>
                  {(periodEnd || q.account?.email) && (
                    <div className="agy-q-sub">{[periodEnd && `当前周期至 ${periodEnd}`, q.account?.email].filter(Boolean).join(' · ')}</div>
                  )}
                </div>
                {S.serverSettings?.openDesignAuth?.connected && (
                  <div className="agy-q-right">
                    <button type="button" className="sval-sm" title="重新授权或切换 Open Design 账号" onClick={(e) => { e.stopPropagation(); onSwitchAccount?.(); }}>
                      切换账号
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function ProviderQuotaCards({ prov, inSettings, authState, pinnedKey, onTogglePin, onStartOdAuth, onCancelOdAuth, onSwitchOdAccount, onRetry, onOpenProviders }) {
  const q = prov?.quota || {};
  const pName = prov?.name || prov?.id || '自定义供应商';
  const icoName = getProviderIconName(prov);
  const header = inSettings && (
    <div className="quota-sec-hd">
      <span className="quota-sec-title">
        {icoName && <KimiIcon name={icoName} />}
        {pName}
      </span>
      <span className="quota-sec-badges">
        {!q.configured ? <span className="quota-tag off">未填 Key</span>
          : q.needsConsoleAuth ? <span className="quota-tag">API 已连接</span>
            : (q.supported && !q.connected) ? <span className="quota-tag off">未获取额度</span> : null}
      </span>
    </div>
  );

  if (q.quotaKind === 'opendesign' && (q.needsConsoleAuth || q.needsLogin)) {
    return <>{header}<OpenDesignAuthCard q={q} authState={authState} onStart={onStartOdAuth} onCancel={onCancelOdAuth} /></>;
  }
  if (q.quotaKind === 'opendesign' && q.connected) {
    return <>{header}<OpenDesignQuotaCards prov={prov} q={q} pinnedKey={pinnedKey} onTogglePin={onTogglePin} onSwitchAccount={onSwitchOdAccount} /></>;
  }
  if ((q.quotaKind === 'kimi' || q.quotaKind === 'minimax') && q.connected) {
    const wins = normalizeKimiUsages(q.usages);
    const order = { limit5h: 0, limit7d: 1, monthTotal: 2 };
    const sortedWins = [...wins].sort((a, b) => (order[a.key] ?? 9) - (order[b.key] ?? 9));
    const modelRemains = Array.isArray(q.modelRemains) && q.modelRemains.length > 1 ? q.modelRemains : [];
    if (sortedWins.length || modelRemains.length) {
      return (
        <>
          {header}
          {sortedWins.length > 0 && (
            <div className="agy-q-group">
              <div className="agy-q-card">
                {sortedWins.map((w) => {
                  const remRaw = Math.max(0, Math.min(100, Math.round((100 - Number(w.pct || 0)) * 10) / 10));
                  const remDisplay = Number.isInteger(remRaw) ? `${remRaw}%` : `${remRaw.toFixed(1)}%`;
                  const titleText = w.key === 'limit5h' ? '5 小时限额剩余' : (w.key === 'limit7d' ? '每周限额剩余' : `${w.label}剩余`);
                  const meta = [
                    Number(w.limit) > 0 && w.remaining != null && `剩余 ${fmtCount(w.remaining)} / ${fmtCount(w.limit)}`,
                    fmtExactDateTime(w.resetAt) && `重置时间 ${fmtExactDateTime(w.resetAt)}`,
                  ].filter(Boolean);
                  return (
                    <PinnableQuotaRow
                      key={w.key}
                      pinKey={`prov:${prov?.id || ''}:win:${w.key}`}
                      sel={{ kind: 'provider', id: String(prov?.id || ''), windowKey: w.key, subKind: 'kimiWin', groupLabelText: pName }}
                      titleText={titleText}
                      pinnedKey={pinnedKey}
                      onTogglePin={onTogglePin}
                    >
                      <div className="agy-q-left">
                        <div className="agy-q-title">{titleText}</div>
                        {meta.length > 0 && <div className="agy-q-sub">{meta.join(' · ')}</div>}
                      </div>
                      <div className="agy-q-right">
                        <span className="agy-q-pct">{remDisplay}</span>
                        <QuotaRing remainingPct={remRaw} />
                      </div>
                    </PinnableQuotaRow>
                  );
                })}
              </div>
            </div>
          )}
          {modelRemains.length > 0 && (
            <div className="agy-q-group">
              <div className="agy-q-card">
                {modelRemains.map((mr) => {
                  const pct = mr.pct != null ? Number(mr.pct || 0) : Math.round(Math.max(0, Math.min(1, Number(mr.usedRatio || 0))) * 1000) / 10;
                  const remRaw = Math.max(0, Math.min(100, Math.round((100 - pct) * 10) / 10));
                  const remDisplay = Number.isInteger(remRaw) ? `${remRaw}%` : `${remRaw.toFixed(1)}%`;
                  const meta = [
                    Number(mr.limit) > 0 && mr.remaining != null && `5h 剩余 ${fmtCount(mr.remaining)} / ${fmtCount(mr.limit)}`,
                    fmtExactDateTime(mr.resetAt) && `重置时间 ${fmtExactDateTime(mr.resetAt)}`,
                  ].filter(Boolean);
                  const titleText = mr.model || pName;
                  return (
                    <PinnableQuotaRow
                      key={mr.model}
                      pinKey={`prov:${prov?.id || ''}:win:mr:${mr.model || ''}`}
                      sel={{ kind: 'provider', id: String(prov?.id || ''), windowKey: `mr:${mr.model || ''}`, subKind: 'modelRemains', groupLabelText: pName }}
                      titleText={titleText}
                      pinnedKey={pinnedKey}
                      onTogglePin={onTogglePin}
                    >
                      <div className="agy-q-left">
                        <div className="agy-q-title">{titleText}</div>
                        {meta.length > 0 && <div className="agy-q-sub">{meta.join(' · ')}</div>}
                      </div>
                      <div className="agy-q-right">
                        <span className="agy-q-pct">{remDisplay}</span>
                        <QuotaRing remainingPct={remRaw} />
                      </div>
                    </PinnableQuotaRow>
                  );
                })}
              </div>
            </div>
          )}
        </>
      );
    }
  }
  if (q.quotaKind === 'balance' && q.connected && Array.isArray(q.balances) && q.balances.length) {
    return (
      <>
        {header}
        <div className="agy-q-group">
          <div className="agy-q-card">
            {q.balances.map((b) => {
              const sym = b.currency === 'USD' ? '$' : (b.currency === 'CNY' ? '¥' : `${b.currency} `);
              return (
                <div key={b.currency} className="agy-q-row">
                  <div className="agy-q-left">
                    <div className="agy-q-title">{b.currency} 账户可用余额</div>
                    <div className="agy-q-sub">充值 {b.toppedUp} · 赠金 {b.granted}</div>
                  </div>
                  <div className="agy-q-right"><span className="agy-q-pct">{`${sym}${b.total}`}</span></div>
                </div>
              );
            })}
          </div>
        </div>
      </>
    );
  }
  if (q.quotaKind === 'credits' && q.connected) {
    const total = Number(q.totalCredits || 0);
    const rem = Number(q.remainingCredits || 0);
    const remRaw = total > 0 ? Math.max(0, Math.min(100, Math.round((rem / total) * 1000) / 10)) : 100;
    const remDisplay = Number.isInteger(remRaw) ? `${remRaw}%` : `${remRaw.toFixed(1)}%`;
    return (
      <>
        {header}
        <div className="agy-q-group">
          <div className="agy-q-card">
            <div className="agy-q-row">
              <div className="agy-q-left">
                <div className="agy-q-title">账户剩余额度</div>
                <div className="agy-q-sub">剩余 ${rem.toFixed(2)} / 总额 ${total.toFixed(2)}</div>
              </div>
              <div className="agy-q-right">
                <span className="agy-q-pct">{remDisplay}</span>
                <QuotaRing remainingPct={remRaw} />
              </div>
            </div>
          </div>
        </div>
      </>
    );
  }

  const rawErr = q.error || q.note;
  const msg = !q.configured
    ? '该供应商尚未填写 API Key'
    : (rawErr ? quotaErrorMessage(rawErr, prov?.vendor || 'provider') : (q.supported ? '暂未获取到供应商套餐额度' : '该供应商未开放额度查询接口，下方按本机真实调用实时统计'));
  const actions = [];
  if (!inSettings) {
    if (q.configured && q.quotaKind !== 'ledger') actions.push({ label: '重试', primary: true, onClick: onRetry });
    actions.push({ label: '配置供应商', primary: !q.configured, onClick: onOpenProviders });
  }
  return <>{header}<QuotaStatusBox title={msg} actions={actions} /></>;
}

export function QuotaContentView({
  inSettings,
  tabs,
  activeTab,
  swipeDir,
  scrollRef,
  hasQuotaData,
  quotaLoading,
  quotaError,
  gq,
  gw,
  provList,
  localGateway,
  curWsCwd,
  pinnedKey,
  authState,
  onSelectTab,
  onTogglePin,
  onRetry,
  onLogin,
  onStartOdAuth,
  onCancelOdAuth,
  onSwitchOdAccount,
  onOpenProviders,
  onOpenWorkspaceStats,
}) {
  const tabBarRef = useRef(null);
  useEffect(() => {
    if (inSettings) return;
    const onTab = tabBarRef.current?.querySelector('.quota-tab-pill.on');
    if (onTab && typeof onTab.scrollIntoView === 'function') {
      try { onTab.scrollIntoView({ behavior: swipeDir ? 'smooth' : 'auto', inline: 'center', block: 'nearest' }); } catch { /* ignore */ }
    }
  }, [activeTab, swipeDir, inSettings]);

  const matchedProvs = activeTab === 'all' ? provList : provList.filter((p) => `prov:${p.id}` === activeTab);
  const activeProv = activeTab.startsWith('prov:') ? provList.find((p) => `prov:${p.id}` === activeTab) : null;
  const curWsEntry = (!inSettings && curWsCwd) ? findWorkspaceUsageEntry(gw, curWsCwd) : null;
  const wsLabel = curWsEntry?.name || (typeof getWorkspaceDisplayName === 'function' ? getWorkspaceDisplayName(curWsCwd) : curWsCwd);

  const body = (!hasQuotaData && (quotaLoading || quotaError)) ? (
    quotaLoading
      ? <QuotaStatusBox title="正在获取额度…" />
      : <QuotaStatusBox title="获取额度失败" detail={quotaError} actions={[{ label: '重试', primary: true, onClick: onRetry }]} />
  ) : (
    <>
      {!inSettings && curWsCwd && (
        <button
          type="button"
          className="quota-ws-strip"
          title="点击在账户页查看各工作区详细消耗"
          onClick={(e) => { e.stopPropagation(); onOpenWorkspaceStats?.(curWsEntry ? (curWsEntry.cwd || curWsEntry.key) : 'all'); }}
        >
          <span className="quota-ws-strip-name">工作区 · {wsLabel}</span>
          <span className="quota-ws-strip-val">今日 {fmtCount(curWsEntry?.todayTokens || 0)} · 累计 {fmtCount(curWsEntry?.totalTokens || 0)}</span>
        </button>
      )}
      {(activeTab === 'all' || activeTab === 'gateway') && (
        <div className="quota-sec">
          {inSettings && (
            <div className="quota-sec-hd">
              <span className="quota-sec-title"><KimiIcon name="vendor-google" />Antigravity</span>
            </div>
          )}
          <GoogleQuotaCards
            gq={gq}
            hasQuotaData={hasQuotaData}
            quotaLoading={quotaLoading}
            quotaError={quotaError}
            inSettings={inSettings}
            pinnedKey={pinnedKey}
            onTogglePin={onTogglePin}
            onRetry={onRetry}
            onLogin={onLogin}
          />
        </div>
      )}
      {matchedProvs.map((prov) => (
        <div key={prov.id} className="quota-sec">
          <ProviderQuotaCards
            prov={prov}
            inSettings={inSettings}
            authState={authState}
            pinnedKey={pinnedKey}
            onTogglePin={onTogglePin}
            onStartOdAuth={onStartOdAuth}
            onCancelOdAuth={onCancelOdAuth}
            onSwitchOdAccount={onSwitchOdAccount}
            onRetry={onRetry}
            onOpenProviders={onOpenProviders}
          />
        </div>
      ))}
      {!inSettings && (
        <div className="quota-sec quota-usage-all">
          {activeProv ? (
            <TokenUsageSummary
              stats={localGateway?.byProvider?.[activeProv.id] || activeProv.tokenUsage || { turns: 0, todayTurns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, todayTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, todayInputTokens: 0, todayCachedReadTokens: 0, todayCachedWriteTokens: 0, byModel: [] }}
              title="本机 Token 消耗"
            />
          ) : (
            <TokenUsageSummary stats={gw} title="本机 Token 消耗（全部模型）" />
          )}
        </div>
      )}
    </>
  );

  if (inSettings) return <div className="quota-set-wrap">{body}</div>;

  return (
    <>
      <div className="quota-head">
        <div className="quota-tabs" ref={tabBarRef}>
          {tabs.map(([id, text, iconName]) => (
            <button
              key={id}
              type="button"
              data-tab-id={id}
              className={`quota-tab-pill${activeTab === id ? ' on' : ''}`}
              onClick={(e) => { e.stopPropagation(); onSelectTab?.(id); }}
            >
              {iconName && <KimiIcon name={iconName} />}
              {text}
            </button>
          ))}
        </div>
      </div>
      <div className="quota-scroll" ref={scrollRef}>{body}</div>
    </>
  );
}
