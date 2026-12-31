import { useEffect, useMemo, useRef, useState } from 'react';
import { VendorIcon } from '../../shared/icons.jsx';
import { SelectPicker } from '../../shared/select-picker.jsx';
import {
  TOKEN_HEATMAP_DAYS,
  TOKEN_WS_MIN_DISPLAY_TOKENS,
  calcCacheHitRate,
  emptyTokenDay,
  filterVisibleTokenWorkspaces,
  findWorkspaceUsageEntry,
  fmtCacheHitRate,
  fmtShortDate,
  fmtTokenExact,
  fmtTokenM,
  friendlyErrorText,
  getTokenModelCatalogRank,
  resolveTokenPresetBounds,
  shiftLocalDateKey,
  sortTokenModelRows,
  tokenCalendarDateKey,
  tokenHeatmapDayText,
  tokenHeatmapLevel,
  tokenHeatmapThresholds,
  workspaceMatchId,
} from './helpers.js';

const ts = {
  days: 7,
  workspace: 'all',
  start: '',
  end: '',
  customData: null,
  requestSeq: 0,
  calendarMonth: '',
  calendarPendingStart: '',
  calendarOpen: false,
  dataSig: '',
  heatmapData: null,
  heatmapLoading: false,
  heatmapError: '',
  heatmapSeq: 0,
  heatmapSelected: '',
  heatmapWorkspace: 'all',
  otherWsExpanded: false,
  modelSortMode: '',
  presetFailedKey: '',
  presetLoadingKey: '',
  customLoadingKey: '',
  version: 0,
};

const rangeCache = new Map();
const heatmapCache = new Map();
const listeners = new Set();

function notify() {
  ts.version += 1;
  for (const fn of listeners) fn(ts.version);
}

function useTokenStoreVersion() {
  const [v, setV] = useState(ts.version);
  useEffect(() => {
    listeners.add(setV);
    return () => { listeners.delete(setV); };
  }, []);
  return v;
}

export function tokenCalendarToday() {
  const serverToday = S.quotaData?.gateway?.todayDate;
  if (serverToday) return serverToday;
  const d = new Date();
  return tokenCalendarDateKey(d.getFullYear(), d.getMonth(), d.getDate());
}

function tokenUsageQueryUrl(start, end, ws = ts.workspace) {
  let u = `/api/token-usage?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
  if (ws && ws !== 'all') u += `&workspace=${encodeURIComponent(ws)}`;
  return u;
}

export function setTokenWorkspaceFromPopover(nextWs) {
  ts.workspace = nextWs || 'all';
  if (heatmapCache.has(ts.workspace)) {
    ts.heatmapData = heatmapCache.get(ts.workspace);
    ts.heatmapWorkspace = ts.workspace;
  } else {
    ts.heatmapData = null;
  }
  notify();
}

async function fetchHeatmapForWorkspace(ws) {
  const targetWs = ws || 'all';
  if (heatmapCache.has(targetWs)) return heatmapCache.get(targetWs);
  const today = tokenCalendarToday();
  const start = shiftLocalDateKey(today, -(TOKEN_HEATMAP_DAYS - 1));
  const result = await api(tokenUsageQueryUrl(start, today, targetWs));
  const days = Array.isArray(result?.daily) ? result.daily : [];
  heatmapCache.set(targetWs, days);
  return days;
}

async function ensureHeatmapData() {
  const ws = ts.workspace || 'all';
  if (heatmapCache.has(ws)) {
    const cached = heatmapCache.get(ws);
    const changed = ts.heatmapData !== cached || ts.heatmapWorkspace !== ws || ts.heatmapLoading || ts.heatmapError;
    ts.heatmapData = cached;
    ts.heatmapWorkspace = ws;
    ts.heatmapLoading = false;
    ts.heatmapError = '';
    if (changed) notify();
    return;
  }
  if ((ts.heatmapData || ts.heatmapLoading) && ts.heatmapWorkspace === ws) return;
  ts.heatmapLoading = true;
  ts.heatmapWorkspace = ws;
  ts.heatmapError = '';
  const seq = ++ts.heatmapSeq;
  notify();
  try {
    const days = await fetchHeatmapForWorkspace(ws);
    if (seq !== ts.heatmapSeq) return;
    ts.heatmapData = days;
  } catch (e) {
    if (seq === ts.heatmapSeq) ts.heatmapError = friendlyErrorText(e, '读取热力图失败');
  } finally {
    if (seq === ts.heatmapSeq) {
      ts.heatmapLoading = false;
      notify();
    }
  }
}

async function selectHeatmapDay(key) {
  const today = tokenCalendarToday();
  if (!key || key > today) return;
  const ws = ts.workspace || 'all';
  const cacheKey = `${ws}:${key}:${key}`;
  const cached = rangeCache.get(cacheKey);
  if (cached) {
    ts.heatmapSelected = key;
    ts.days = 'custom';
    ts.calendarOpen = false;
    ts.calendarPendingStart = '';
    ts.start = key;
    ts.end = key;
    ts.customData = cached;
    ts.requestSeq += 1;
    notify();
    return;
  }
  ts.heatmapSelected = key;
  notify();
  const seq = ++ts.requestSeq;
  try {
    const result = await api(tokenUsageQueryUrl(key, key, ws));
    if (seq !== ts.requestSeq) return;
    ts.heatmapSelected = key;
    ts.days = 'custom';
    ts.calendarOpen = false;
    ts.calendarPendingStart = '';
    ts.start = key;
    ts.end = key;
    ts.customData = result;
    rangeCache.set(cacheKey, result);
    notify();
  } catch (e) {
    if (seq === ts.requestSeq) toast(friendlyErrorText(e, '读取所选日期失败'));
  }
}

async function selectPresetRange(preset) {
  const today = tokenCalendarToday();
  const bounds = resolveTokenPresetBounds(preset, today);
  if (!bounds) return;
  const { start, end } = bounds;
  const ws = ts.workspace || 'all';
  const cacheKey = `${ws}:${start}:${end}`;
  const seq = ++ts.requestSeq;
  ts.days = preset;
  ts.calendarPendingStart = '';
  ts.calendarOpen = false;
  const cached = rangeCache.get(cacheKey);
  if (cached) {
    ts.start = start;
    ts.end = end;
    ts.customData = cached;
    notify();
  } else {
    notify();
  }
  try {
    const result = await api(tokenUsageQueryUrl(start, end, ws));
    if (seq !== ts.requestSeq) return;
    rangeCache.set(cacheKey, result);
    ts.days = preset;
    ts.start = start;
    ts.end = end;
    ts.customData = result;
    ts.calendarPendingStart = '';
    ts.calendarOpen = false;
    notify();
  } catch (e) {
    if (seq === ts.requestSeq) {
      ts.presetFailedKey = `${cacheKey}:${Date.now()}`;
      notify();
      toast(friendlyErrorText(e, '读取所选日期失败'));
    }
  }
}

async function selectWorkspace(nextWs) {
  const clean = String(nextWs || 'all').trim() || 'all';
  if (clean === ts.workspace) return;
  const today = tokenCalendarToday();
  const presetBounds = resolveTokenPresetBounds(ts.days, today);
  const wantStart = presetBounds ? presetBounds.start : (ts.days === 'custom' ? ts.start : '');
  const wantEnd = presetBounds ? presetBounds.end : (ts.days === 'custom' ? ts.end : '');
  const rangeKey = wantStart && wantEnd ? `${clean}:${wantStart}:${wantEnd}` : '';
  const cachedHeat = heatmapCache.get(clean) || null;
  const cachedRange = rangeKey ? (rangeCache.get(rangeKey) || null) : null;
  const seq = ++ts.requestSeq;
  const heatSeq = ++ts.heatmapSeq;

  if (cachedHeat && (!rangeKey || cachedRange)) {
    ts.workspace = clean;
    ts.heatmapWorkspace = clean;
    ts.heatmapData = cachedHeat;
    ts.heatmapLoading = false;
    ts.heatmapError = '';
    ts.heatmapSelected = '';
    ts.customData = cachedRange;
    if (presetBounds) {
      ts.start = presetBounds.start;
      ts.end = presetBounds.end;
    }
    notify();
    return;
  }

  ts.workspace = clean;
  notify();
  try {
    const [heatDays, rangeRes] = await Promise.all([
      cachedHeat ? Promise.resolve(cachedHeat) : fetchHeatmapForWorkspace(clean),
      rangeKey
        ? (cachedRange
          ? Promise.resolve(cachedRange)
          : api(tokenUsageQueryUrl(wantStart, wantEnd, clean)).then((res) => {
            rangeCache.set(rangeKey, res);
            return res;
          }))
        : Promise.resolve(null),
    ]);
    if (seq !== ts.requestSeq || heatSeq !== ts.heatmapSeq) return;
    ts.workspace = clean;
    ts.heatmapWorkspace = clean;
    ts.heatmapData = heatDays;
    ts.heatmapLoading = false;
    ts.heatmapError = '';
    ts.heatmapSelected = '';
    ts.customData = rangeRes;
    if (presetBounds) {
      ts.start = presetBounds.start;
      ts.end = presetBounds.end;
    }
    notify();
  } catch (e) {
    if (seq !== ts.requestSeq) return;
    ts.workspace = clean;
    ts.heatmapWorkspace = clean;
    ts.heatmapData = heatmapCache.get(clean) || null;
    ts.heatmapLoading = false;
    ts.heatmapError = friendlyErrorText(e, '读取工作区用量失败');
    ts.heatmapSelected = '';
    ts.customData = null;
    if (presetBounds) ts.presetFailedKey = `${clean}:${presetBounds.start}:${presetBounds.end}:${Date.now()}`;
    notify();
  }
}

async function selectCalendarDate(key) {
  const today = tokenCalendarToday();
  if (today && key > today) return;
  const end = ts.calendarPendingStart || ts.end;
  const inRange = Boolean(ts.start && end && key >= ts.start && key <= end);
  if (!ts.calendarPendingStart && inRange) {
    ts.start = '';
    ts.end = '';
    ts.calendarPendingStart = '';
    ts.customData = null;
    ts.requestSeq += 1;
    notify();
    return;
  }
  if (!ts.calendarPendingStart) {
    ts.calendarPendingStart = key;
    ts.start = key;
    ts.end = '';
    ts.customData = null;
    notify();
    return;
  }
  let start = ts.calendarPendingStart;
  let pickedEnd = key;
  if (pickedEnd < start) [start, pickedEnd] = [pickedEnd, start];
  ts.calendarPendingStart = '';
  const seq = ++ts.requestSeq;
  try {
    const result = await api(tokenUsageQueryUrl(start, pickedEnd));
    if (seq !== ts.requestSeq) return;
    ts.start = start;
    ts.end = pickedEnd;
    ts.customData = result;
    ts.calendarOpen = false;
    notify();
  } catch (e) {
    toast(friendlyErrorText(e, '读取所选日期失败'));
  }
}

function moveCalendarMonth(delta) {
  const base = ts.calendarMonth || ts.end || tokenCalendarToday();
  const [y, m] = base.split('-').map(Number);
  const d = new Date(y || new Date().getFullYear(), (m || 1) - 1 + delta, 1);
  ts.calendarMonth = tokenCalendarDateKey(d.getFullYear(), d.getMonth(), 1);
  notify();
}

function setCalendarYear(value) {
  const base = ts.calendarMonth || ts.end || tokenCalendarToday();
  const [, m] = base.split('-').map(Number);
  ts.calendarMonth = tokenCalendarDateKey(Number(value), (m || 1) - 1, 1);
  notify();
}

export function TokenModelRows({ models, range = false }) {
  useTokenStoreVersion();
  const rawList = useMemo(
    () => (Array.isArray(models) ? models.filter((m) => Number(range ? m.rangeTokens : m.totalTokens) > 0) : []),
    [models, range],
  );
  if (!rawList.length) return <div className="token-empty">暂无有记录的 Token 消耗</div>;

  const activeMode = ts.modelSortMode || (range ? 'usage' : 'total');
  const sorted = sortTokenModelRows(rawList, activeMode, range, getTokenModelCatalogRank());

  const onSortClick = (key) => {
    const cur = ts.modelSortMode || (range ? 'usage' : 'total');
    if (key === 'default') ts.modelSortMode = cur === 'default' ? (range ? 'usage' : 'total') : 'default';
    else ts.modelSortMode = cur === key ? 'default' : key;
    notify();
  };

  const cols = [
    ['cache', '缓存命中'],
    ['usage', range ? '范围' : '今日'],
    ['total', '历史'],
  ];

  return (
    <div className="quota-models token-model-list">
      <div className="token-model-head">
        <button
          type="button"
          className={`token-model-sort is-name${activeMode === 'default' ? ' is-on' : ''}`}
          data-sort="default"
          aria-pressed={activeMode === 'default' ? 'true' : 'false'}
          title="按默认模型顺序排列（置顶与供应商配置顺序）"
          onClick={() => onSortClick('default')}
        >
          模型
        </button>
        <span className="token-model-head-vals">
          {cols.map(([key, text]) => {
            const on = activeMode === key;
            return (
              <button
                key={key}
                type="button"
                className={`token-model-sort${on ? ' is-on' : ''}`}
                data-sort={key}
                aria-pressed={on ? 'true' : 'false'}
                title={`点击按${text}从高到低排序，再次点击恢复默认顺序`}
                onClick={() => onSortClick(key)}
              >
                {on ? `${text} ↓` : text}
              </button>
            );
          })}
        </span>
      </div>
      <div className="token-model-body">
        {sorted.map((m, i) => {
          const firstValue = range ? m.rangeTokens : m.todayTokens;
          const firstLabel = range ? '范围' : '今日';
          const cacheIn = range ? (m.rangeInputTokens ?? m.inputTokens) : m.todayInputTokens;
          const cacheRead = range ? (m.rangeCachedReadTokens ?? m.cachedReadTokens) : m.todayCachedReadTokens;
          const cacheWrite = range ? (m.rangeCachedWriteTokens ?? m.cachedWriteTokens) : m.todayCachedWriteTokens;
          const totalCacheIn = Math.max(0, Number(cacheIn || 0)) + Math.max(0, Number(cacheRead || 0)) + Math.max(0, Number(cacheWrite || 0));
          const hitPct = calcCacheHitRate(cacheIn, cacheRead, cacheWrite);
          const histIn = range ? (m.historyInputTokens ?? m.inputTokens) : m.inputTokens;
          const histRead = range ? (m.historyCachedReadTokens ?? m.cachedReadTokens) : m.cachedReadTokens;
          const histWrite = range ? (m.historyCachedWriteTokens ?? m.cachedWriteTokens) : m.cachedWriteTokens;
          const histHitPct = calcCacheHitRate(histIn, histRead, histWrite);
          const label = m.displayName || m.rawModel || formatSubModelLabel(m.model);
          return (
            <div
              key={`${m.model || m.rawId || label}-${i}`}
              className="quota-model-row token-model-row"
              title={`${m.displayName || m.rawModel || m.model} · ${firstLabel}缓存命中 ${fmtCacheHitRate(hitPct)} · ${firstLabel} ${fmtTokenExact(firstValue)} · 历史 ${fmtTokenExact(m.totalTokens)}`}
            >
              <span className="quota-model-name">
                <VendorIcon item={{ id: m.rawId || m.model, name: m.displayName || m.rawModel, providerName: m.providerName }} cls="vendor-ico-sm" />
                <span className="token-model-names">
                  <span className="token-model-title">{label}</span>
                </span>
              </span>
              <span className="token-model-values">
                <span
                  className={`token-model-cache${hitPct == null ? ' is-empty' : ''}`}
                  title={`${firstLabel}命中 ${fmtCacheHitRate(hitPct)}（${fmtTokenExact(cacheRead)} / ${fmtTokenExact(totalCacheIn)}）· 历史命中 ${fmtCacheHitRate(histHitPct)}`}
                >
                  {fmtCacheHitRate(hitPct)}
                </span>
                <span className="token-model-today" title={`${firstLabel} ${fmtTokenExact(firstValue)}`}>
                  {fmtTokenM(firstValue || 0)}
                </span>
                <span className="token-model-total" title={`历史 ${fmtTokenExact(m.totalTokens)}`}>
                  {fmtTokenM(m.totalTokens || 0)}
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function TokenUsageSummary({ stats, title = '本机 Token 消耗', range = false }) {
  const usage = stats || {};
  const todayInputPlain = Number(usage.todayInputTokens || 0);
  const todayCachedRead = Number(usage.todayCachedReadTokens || 0);
  const todayCachedWrite = Number(usage.todayCachedWriteTokens || 0);
  const todayOutput = Number(usage.todayOutputTokens || 0);
  const todayTotalInput = todayInputPlain + todayCachedRead + todayCachedWrite;
  const todayHitPct = calcCacheHitRate(todayInputPlain, todayCachedRead, todayCachedWrite);
  const totalInputPlain = Number(usage.inputTokens || 0);
  const totalCachedRead = Number(usage.cachedReadTokens || 0);
  const totalCachedWrite = Number(usage.cachedWriteTokens || 0);
  const totalOutput = Number(usage.outputTokens || 0);
  const totalInputAll = totalInputPlain + totalCachedRead + totalCachedWrite;
  const historyHitPct = calcCacheHitRate(totalInputPlain, totalCachedRead, totalCachedWrite);
  const fmtBreakdown = (inp, cr, out) => {
    if (inp + cr + out <= 0) return '';
    return `新输入 ${fmtTokenM(inp)} · 缓存 ${fmtTokenM(cr)} · 输出 ${fmtTokenM(out)}`;
  };
  const tiles = [
    [
      '今日消耗',
      fmtTokenM(usage.todayTokens || 0),
      `${fmtTokenExact(usage.todayTokens)}（${usage.todayTurns || 0} 轮；新输入 ${fmtTokenExact(todayInputPlain)}，缓存命中 ${fmtTokenExact(todayCachedRead)}，输出 ${fmtTokenExact(todayOutput)}）`,
      fmtBreakdown(todayInputPlain, todayCachedRead, todayOutput),
    ],
    [
      '历史累计',
      fmtTokenM(usage.totalTokens || 0),
      `${fmtTokenExact(usage.totalTokens)}（${usage.turns || 0} 轮；新输入 ${fmtTokenExact(totalInputPlain)}，缓存命中 ${fmtTokenExact(totalCachedRead)}，输出 ${fmtTokenExact(totalOutput)}）`,
      fmtBreakdown(totalInputPlain, totalCachedRead, totalOutput),
    ],
    [
      '今日命中率',
      fmtCacheHitRate(todayHitPct),
      `今日缓存命中 ${fmtTokenExact(todayCachedRead)} / 今日总输入 ${fmtTokenExact(todayTotalInput)}`,
      todayTotalInput > 0 ? `${fmtTokenM(todayCachedRead)} / ${fmtTokenM(todayTotalInput)}` : '',
    ],
    [
      '历史命中率',
      fmtCacheHitRate(historyHitPct),
      `历史缓存命中 ${fmtTokenExact(totalCachedRead)} / 历史总输入 ${fmtTokenExact(totalInputAll)}`,
      totalInputAll > 0 ? `${fmtTokenM(totalCachedRead)} / ${fmtTokenM(totalInputAll)}` : '',
    ],
  ];
  return (
    <div className="token-usage-summary">
      <div className="quota-sec-hd">
        <span className="quota-sec-title">{title}</span>
      </div>
      <div className="quota-grid token-summary-grid">
        {tiles.map(([label, displayVal, tip, sub]) => (
          <div key={label} className="quota-stat token-summary-stat" title={tip}>
            <span className="quota-stat-k">{label}</span>
            <span className="quota-stat-v">{displayVal}</span>
            {sub && <span className="quota-stat-sub">{sub}</span>}
          </div>
        ))}
      </div>
      <TokenModelRows models={usage.byModel} range={range} />
    </div>
  );
}

function TokenRangeCalendar({ todayKey }) {
  const base = ts.calendarMonth || ts.end || ts.start || todayKey;
  const [year, month] = base.split('-').map(Number);
  if (!year || !month) return null;
  const currentYear = Number((todayKey || `${year}`).slice(0, 4));
  const years = [];
  for (let y = currentYear - 5; y <= currentYear + 1; y += 1) years.push(y);

  const first = new Date(year, month - 1, 1);
  const leading = (first.getDay() + 6) % 7;
  const cells = [];
  const endBound = ts.calendarPendingStart || ts.end;
  for (let cell = 0; cell < 42; cell += 1) {
    const d = new Date(year, month - 1, cell - leading + 1);
    const key = tokenCalendarDateKey(d.getFullYear(), d.getMonth(), d.getDate());
    const outside = d.getMonth() !== month - 1;
    const future = Boolean(todayKey && key > todayKey);
    const inRange = Boolean(ts.start && endBound && key >= ts.start && key <= endBound);
    const isStart = key === ts.start;
    const isEnd = key === endBound;
    cells.push({ key, day: d.getDate(), outside, future, inRange, isStart, isEnd, isToday: key === todayKey });
  }
  const rangeText = ts.start && ts.end
    ? `${ts.start} 至 ${ts.end}`
    : (ts.calendarPendingStart ? `开始：${ts.calendarPendingStart}` : '');

  return (
    <div className="token-calendar-card">
      <div className="token-calendar-head">
        <button type="button" className="token-cal-nav" title="上个月" aria-label="上个月" onClick={() => moveCalendarMonth(-1)}>‹</button>
        <div className="token-cal-title">
          <SelectPicker
            className="token-cal-year agy-select-btn"
            ariaLabel="选择年份"
            value={String(year)}
            options={years.map((y) => ({ value: String(y), label: `${y} 年` }))}
            onChange={(v) => setCalendarYear(v)}
          />
          <strong>{month} 月</strong>
        </div>
        <button type="button" className="token-cal-nav" title="下个月" aria-label="下个月" onClick={() => moveCalendarMonth(1)}>›</button>
      </div>
      <div className="token-calendar-grid">
        {['一', '二', '三', '四', '五', '六', '日'].map((lbl) => <span key={lbl} className="token-cal-weekday">{lbl}</span>)}
        {cells.map((c) => {
          const cls = ['token-cal-day', c.outside && 'outside', c.future && 'future', c.inRange && 'in-range', c.isStart && 'range-start', c.isEnd && 'range-end', c.isToday && 'today'].filter(Boolean).join(' ');
          return (
            <button
              key={c.key}
              type="button"
              className={cls}
              disabled={c.future}
              data-date={c.key}
              aria-label={`${c.key}${c.isStart ? '，开始日期' : ''}${c.isEnd && !c.isStart ? '，结束日期' : ''}`}
              aria-pressed={c.inRange ? 'true' : 'false'}
              onClick={() => selectCalendarDate(c.key)}
            >
              {c.day}
            </button>
          );
        })}
      </div>
      <div className="token-cal-foot">
        <span className="token-cal-hint">{rangeText}</span>
        <button
          type="button"
          className="token-cal-clear"
          onClick={() => {
            ts.start = '';
            ts.end = '';
            ts.calendarPendingStart = '';
            ts.customData = null;
            ts.requestSeq += 1;
            notify();
          }}
        >
          清除选择
        </button>
      </div>
    </div>
  );
}

function TokenHeatmapLegend() {
  return (
    <div className="token-heat-legend">
      <span>少</span>
      {[0, 1, 2, 3, 4].map((i) => <i key={i} className={`token-heat-swatch l${i}`} />)}
      <span>多</span>
    </div>
  );
}

function TokenHeatmapBody({ todayKey }) {
  const hasData = Array.isArray(ts.heatmapData) && ts.heatmapData.length > 0;
  useEffect(() => {
    if (!hasData && !ts.heatmapLoading && !ts.heatmapError) ensureHeatmapData();
  }, [ts.workspace, ts.dataSig, hasData, ts.heatmapLoading, ts.heatmapError]);

  const days = Array.isArray(ts.heatmapData) ? ts.heatmapData : [];
  if (!days.length) {
    return (
      <div className="token-heat-body">
        <div className="token-empty">{ts.heatmapLoading ? '正在加载近一年用量…' : (ts.heatmapError || '暂无记录')}</div>
      </div>
    );
  }

  const byDate = new Map(days.map((d) => [d.date, d]));
  const thresholds = tokenHeatmapThresholds(days);
  const first = days[0].date;
  const last = days[days.length - 1].date;
  const [fy, fm, fd] = first.split('-').map(Number);
  const firstDow = (new Date(fy, (fm || 1) - 1, fd || 1, 12).getDay() + 6) % 7;
  const cells = [];
  for (let key = shiftLocalDateKey(first, -firstDow); key <= last; key = shiftLocalDateKey(key, 1)) cells.push(key);
  while (cells.length % 7) cells.push(shiftLocalDateKey(cells[cells.length - 1], 1));
  const weekCount = cells.length / 7;

  const months = [];
  let prevMonth = '';
  for (let w = 0; w < weekCount; w += 1) {
    const weekStart = cells[w * 7];
    const monthKey = weekStart.slice(0, 7);
    const show = monthKey !== prevMonth;
    prevMonth = monthKey;
    months.push({ w, text: show ? `${Number(weekStart.slice(5, 7))}月` : '' });
  }
  // 首列与紧随其后的次月间隔不足 3 列时隐藏首列孤立月份，防止「12月1月」文字重叠
  const nextMonthCol = months.findIndex((m, idx) => idx > 0 && m.text);
  if (months[0]?.text && nextMonthCol > 0 && nextMonthCol < 3) {
    months[0].text = '';
  }

  return (
    <div className="token-heat-body">
      <div className="token-heat-months" style={{ '--heat-weeks': String(weekCount) }}>
        {months.map((m) => <span key={m.w} className="token-heat-month">{m.text}</span>)}
      </div>
      <div className="token-heat-grid" style={{ '--heat-weeks': String(weekCount) }}>
        {cells.map((key) => {
          const day = byDate.get(key);
          const inRange = key >= first && key <= last;
          const level = tokenHeatmapLevel(day?.totalTokens, thresholds);
          const cls = `token-heat-cell l${level}${inRange ? '' : ' outside'}${key === todayKey ? ' today' : ''}${key === ts.heatmapSelected ? ' on' : ''}`;
          return (
            <button
              key={key}
              type="button"
              className={cls}
              data-date={key}
              disabled={!inRange}
              title={tokenHeatmapDayText(day)}
              aria-label={`${key} ${day ? fmtTokenExact(day.totalTokens) : '无记录'}`}
              onClick={() => selectHeatmapDay(key)}
            />
          );
        })}
      </div>
    </div>
  );
}

function WorkspaceUsageBars({ workspaces, activeWs, onPick }) {
  const list = (Array.isArray(workspaces) ? workspaces : []).filter((w) => w && Number(w.totalTokens || 0) > 0);
  if (!list.length) return null;
  const maxVal = Math.max(1, ...list.map((w) => Number(w.totalTokens || 0)));
  const totalAll = Math.max(1, list.reduce((sum, w) => sum + Number(w.totalTokens || 0), 0));
  return (
    <div className="token-ws-breakdown">
      <div className="token-ws-bd-head">
        <span className="token-ws-bd-title">各工作区消耗分布</span>
        <span className="token-ws-bd-sub">{list.length} 个工作区 · 点击筛选</span>
      </div>
      {list.map((ws) => {
        const wsId = ws.cwd || ws.key || '__unassigned__';
        const pct = Math.max(2, Math.round((Number(ws.totalTokens || 0) / maxVal) * 100));
        const share = Math.round((Number(ws.totalTokens || 0) / totalAll) * 100);
        return (
          <button
            key={wsId}
            type="button"
            className={`token-ws-row${activeWs === wsId ? ' on' : ''}`}
            title={`${ws.cwd || ws.name}\n累计 ${fmtTokenExact(ws.totalTokens)} · 今日 ${fmtTokenExact(ws.todayTokens)} · ${ws.turns || 0} 轮`}
            onClick={() => onPick(wsId)}
          >
            <div className="token-ws-row-top">
              <span className="token-ws-name">
                <span className="token-ws-name-txt">{ws.name || ws.cwd || '未归属工作区'}</span>
                <span className="token-ws-share">{share}%</span>
              </span>
              <span className="token-ws-nums">
                <span className="token-ws-today">今日 {fmtTokenM(ws.todayTokens || 0)}</span>
                <span className="token-ws-sep">/</span>
                <strong className="token-ws-total">{fmtTokenM(ws.totalTokens || 0)}</strong>
              </span>
            </div>
            <div className="token-ws-bar">
              <i className="token-ws-bar-fill" style={{ width: `${pct}%` }} />
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function DailyTokenDashboard({ data }) {
  useTokenStoreVersion();
  const gw = data?.gateway || {};
  const nextSig = `${Number(gw.turns || 0)}:${Number(gw.totalTokens || 0)}:${String(gw.todayDate || '')}`;
  if (ts.dataSig && nextSig !== ts.dataSig) {
    rangeCache.clear();
    heatmapCache.clear();
    ts.heatmapData = null;
    ts.heatmapLoading = false;
    ts.heatmapError = '';
    ts.heatmapSeq += 1;
    ts.customData = null;
  }
  ts.dataSig = nextSig;

  const allWorkspaces = Array.isArray(gw.byWorkspace) ? gw.byWorkspace : [];
  const visibleWorkspaces = filterVisibleTokenWorkspaces(allWorkspaces);
  const visibleWsKeySet = new Set(visibleWorkspaces.map((w) => workspaceMatchId(w)).filter(Boolean));
  let activeWsEntry = ts.workspace !== 'all' ? findWorkspaceUsageEntry(gw, ts.workspace) : null;
  if (ts.workspace !== 'all' && allWorkspaces.length && !activeWsEntry) {
    ts.workspace = 'all';
    ts.heatmapData = null;
    ts.customData = null;
    activeWsEntry = null;
  }
  const activeWs = ts.workspace;
  if (heatmapCache.has(activeWs) && (ts.heatmapWorkspace !== activeWs || !ts.heatmapData)) {
    ts.heatmapData = heatmapCache.get(activeWs);
    ts.heatmapWorkspace = activeWs;
  }

  const scopedDaily = activeWs === 'all'
    ? (Array.isArray(gw.daily) ? gw.daily : [])
    : (Array.isArray(ts.heatmapData) && ts.heatmapWorkspace === activeWs ? ts.heatmapData : []);
  const todayKey = gw.todayDate || tokenCalendarToday();
  const today = scopedDaily.find((d) => d.date === todayKey) || emptyTokenDay(todayKey);
  const isCustom = ts.days === 'custom';
  const presetBounds = resolveTokenPresetBounds(ts.days, todayKey);
  const isDateRange = isCustom || Boolean(presetBounds);

  useEffect(() => {
    if (presetBounds) {
      const cacheKey = `${activeWs}:${presetBounds.start}:${presetBounds.end}`;
      if (!ts.customData || ts.start !== presetBounds.start || ts.end !== presetBounds.end) {
        const cachedRange = rangeCache.get(cacheKey);
        if (cachedRange) {
          ts.start = presetBounds.start;
          ts.end = presetBounds.end;
          ts.customData = cachedRange;
          notify();
        } else if (ts.presetLoadingKey !== cacheKey) {
          const failedAt = ts.presetFailedKey.startsWith(cacheKey + ':') ? Number(ts.presetFailedKey.slice(cacheKey.length + 1)) : 0;
          if (!failedAt || (Date.now() - failedAt) >= 30000) {
            ts.presetLoadingKey = cacheKey;
            selectPresetRange(ts.days).finally(() => {
              if (ts.presetLoadingKey === cacheKey) ts.presetLoadingKey = '';
            });
          }
        }
      }
    } else if (isCustom && ts.start && ts.end && !ts.customData) {
      const cacheKey = `${activeWs}:${ts.start}:${ts.end}`;
      const cachedRange = rangeCache.get(cacheKey);
      if (cachedRange) {
        ts.customData = cachedRange;
        notify();
      } else if (ts.customLoadingKey !== cacheKey) {
        ts.customLoadingKey = cacheKey;
        const seq = ++ts.requestSeq;
        api(tokenUsageQueryUrl(ts.start, ts.end, activeWs))
          .then((res) => {
            if (ts.customLoadingKey === cacheKey) ts.customLoadingKey = '';
            if (seq !== ts.requestSeq) return;
            ts.customData = res;
            rangeCache.set(cacheKey, res);
            notify();
          })
          .catch(() => {
            if (ts.customLoadingKey === cacheKey) ts.customLoadingKey = '';
          });
      }
    }
  }, [activeWs, ts.days, ts.start, ts.end, ts.dataSig, Boolean(ts.customData)]);

  const custom = ts.customData;
  const [todayYear, todayMonth, todayDay] = todayKey.split('-').map(Number);
  const weekDay = new Date(todayYear, (todayMonth || 1) - 1, todayDay || 1, 12).getDay();
  const weekStart = shiftLocalDateKey(todayKey, -((weekDay + 6) % 7));
  const monthPrefix = todayKey.slice(0, 7);
  const sumDaily = (predicate) => scopedDaily.reduce((sum, d) => sum + (predicate(d) ? Number(d.totalTokens || 0) : 0), 0);

  const totalTokensVal = activeWsEntry ? Number(activeWsEntry.totalTokens || 0) : Number(gw.totalTokens || 0);
  const monthTokens = activeWsEntry
    ? Number(activeWsEntry.monthTokens || 0)
    : (Number.isFinite(Number(gw.monthTokens))
      ? Number(gw.monthTokens)
      : sumDaily((d) => d.date >= monthPrefix + '-01' && d.date <= todayKey));
  const weekTokens = activeWsEntry && Number.isFinite(Number(activeWsEntry.weekTokens))
    ? Number(activeWsEntry.weekTokens)
    : (!activeWsEntry && Number.isFinite(Number(gw.weekTokens))
      ? Number(gw.weekTokens)
      : (scopedDaily.length ? sumDaily((d) => d.date >= weekStart && d.date <= todayKey) : null));
  const todayTokensVal = activeWsEntry ? Number(activeWsEntry.todayTokens || 0) : Number(today.totalTokens || 0);

  const isTempTestWorkspace = (w) => {
    const c = String(w?.cwd || '').replace(/\\/g, '/').toLowerCase();
    return /(?:^|\/)(?:temp|tmp)\/agy-(?:smoke|test)-[^/]+/.test(c);
  };
  const otherWorkspaces = allWorkspaces.filter(
    (w) => w && Number(w.totalTokens || 0) > 0 && Number(w.totalTokens || 0) < TOKEN_WS_MIN_DISPLAY_TOKENS && !isTempTestWorkspace(w),
  );
  const wsNameCounts = new Map();
  for (const w of [...visibleWorkspaces, ...otherWorkspaces]) {
    const nm = String(w?.name || w?.cwd || '未归属').trim().toLowerCase();
    wsNameCounts.set(nm, (wsNameCounts.get(nm) || 0) + 1);
  }
  const formatWsPillLabel = (w) => {
    const base = String(w?.name || w?.cwd || '未归属').trim();
    if ((wsNameCounts.get(base.toLowerCase()) || 0) <= 1 || !w?.cwd) return base;
    const segs = String(w.cwd).replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
    return segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : base;
  };

  let selectedRangeLabel = '今日消耗';
  let selectedRangeVal = todayTokensVal;
  if (ts.days === 'today') {
    selectedRangeLabel = '今日消耗';
    selectedRangeVal = (custom && custom.start === todayKey && custom.end === todayKey) ? Number(custom.totalTokens || 0) : todayTokensVal;
  } else if (ts.days === 'yesterday') {
    const yKey = shiftLocalDateKey(todayKey, -1);
    selectedRangeLabel = '昨日消耗';
    selectedRangeVal = (custom && custom.start === yKey && custom.end === yKey) ? Number(custom.totalTokens || 0) : sumDaily((d) => d.date === yKey);
  } else if (Number(ts.days) === 7 || Number(ts.days) === 30) {
    const nDays = Number(ts.days);
    const bounds = presetBounds || resolveTokenPresetBounds(nDays, todayKey);
    selectedRangeLabel = `近 ${nDays} 天消耗`;
    selectedRangeVal = (custom && bounds && custom.start === bounds.start && custom.end === bounds.end)
      ? Number(custom.totalTokens || 0)
      : (bounds ? sumDaily((d) => d.date >= bounds.start && d.date <= bounds.end) : todayTokensVal);
  } else if (isCustom && ts.start && ts.end) {
    const yKey = shiftLocalDateKey(todayKey, -1);
    if (ts.start === ts.end) {
      selectedRangeLabel = ts.start === todayKey ? '今日消耗' : (ts.start === yKey ? '昨日消耗' : `${fmtShortDate(ts.start)} 消耗`);
    } else {
      selectedRangeLabel = `${fmtShortDate(ts.start)}–${fmtShortDate(ts.end)}`;
    }
    selectedRangeVal = (custom && custom.start === ts.start && custom.end === ts.end)
      ? Number(custom.totalTokens || 0)
      : sumDaily((d) => d.date >= ts.start && d.date <= ts.end);
  }

  const baseModelList = activeWsEntry ? (activeWsEntry.byModel || []) : (gw.byModel || []);
  let modelRows = null;
  if (isDateRange && custom) {
    const historyByModel = new Map(baseModelList.map((m) => [m.model, m]));
    const models = (custom.byModel || []).map((m) => {
      const hm = historyByModel.get(m.model);
      return {
        ...m,
        rangeTokens: m.totalTokens,
        rangeInputTokens: m.inputTokens,
        rangeCachedReadTokens: m.cachedReadTokens,
        rangeCachedWriteTokens: m.cachedWriteTokens,
        totalTokens: hm?.totalTokens || m.totalTokens,
        historyInputTokens: hm?.inputTokens ?? m.inputTokens,
        historyCachedReadTokens: hm?.cachedReadTokens ?? m.cachedReadTokens,
        historyCachedWriteTokens: hm?.cachedWriteTokens ?? m.cachedWriteTokens,
      };
    });
    modelRows = <TokenModelRows models={models} range />;
  } else if (!isCustom && !presetBounds && baseModelList.length) {
    modelRows = <TokenModelRows models={baseModelList} range={false} />;
  } else if (isDateRange && !custom && baseModelList.length) {
    modelRows = <div className="token-empty">正在加载该时间范围的用量统计…</div>;
  }

  const wsSource = (activeWs === 'all' && visibleWorkspaces.length > 0)
    ? ((isDateRange && Array.isArray(custom?.byWorkspace)) ? custom.byWorkspace : visibleWorkspaces)
      .filter((w) => w && visibleWsKeySet.has(workspaceMatchId(w)))
    : [];

  return (
    <div className="token-dash-detail token-dash-block">
      <div className="token-chart-head">
        <span className="token-chart-title">{activeWsEntry ? `消耗详情 · ${activeWsEntry.name}` : '消耗详情'}</span>
        <span className="token-heat-legend-slot">
          <TokenHeatmapLegend />
        </span>
      </div>

      {(visibleWorkspaces.length > 0 || otherWorkspaces.length > 0) && (
        <div className="token-ws-filter">
          <button type="button" className={`token-ws-pill${activeWs === 'all' ? ' on' : ''}`} data-ws="all" onClick={() => selectWorkspace('all')}>
            全部工作区
          </button>
          {visibleWorkspaces.map((ws) => {
            const wsId = ws.cwd || ws.key || '__unassigned__';
            return (
              <button
                key={wsId}
                type="button"
                className={`token-ws-pill${activeWs === wsId ? ' on' : ''}`}
                data-ws={wsId}
                title={`${ws.cwd || ws.name} · 累计 ${fmtTokenM(ws.totalTokens || 0)}`}
                onClick={() => selectWorkspace(wsId)}
              >
                {formatWsPillLabel(ws)}
              </button>
            );
          })}
          {otherWorkspaces.length > 0 && (
            <>
              <button
                type="button"
                className={`token-ws-pill token-ws-more-btn${ts.otherWsExpanded ? ' open' : ''}`}
                data-other-ws-toggle="1"
                aria-expanded={ts.otherWsExpanded ? 'true' : 'false'}
                onClick={() => { ts.otherWsExpanded = !ts.otherWsExpanded; notify(); }}
              >
                {ts.otherWsExpanded ? '其他项目 ▴' : '其他项目 ▾'}
              </button>
              {otherWorkspaces.map((ws) => {
                const wsId = ws.cwd || ws.key || '__unassigned__';
                return (
                  <button
                    key={`other-${wsId}`}
                    type="button"
                    hidden={!ts.otherWsExpanded}
                    className={`token-ws-pill token-ws-sub-pill${activeWs === wsId ? ' on' : ''}`}
                    data-ws={wsId}
                    title={`${ws.cwd || ws.name} · 累计 ${fmtTokenM(ws.totalTokens || 0)}`}
                    onClick={() => selectWorkspace(wsId)}
                  >
                    {formatWsPillLabel(ws)}
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}

      <div className="token-dash-cards">
        {[
          ['历史总消耗', totalTokensVal, ''],
          ['本月消耗', monthTokens, ''],
          ['本周消耗', weekTokens, ''],
          [selectedRangeLabel, selectedRangeVal, 'primary'],
        ].map(([label, value, cls]) => {
          const missing = value == null;
          return (
            <div key={label} className={`token-dash-stat ${cls}`.trim()} title={missing ? '暂无数据' : fmtTokenExact(value)}>
              <span className="token-dash-stat-label">{label}</span>
              <strong className="token-dash-stat-value">{missing ? '暂无' : fmtTokenM(value || 0)}</strong>
            </div>
          );
        })}
      </div>

      <TokenHeatmapBody todayKey={todayKey} />

      {wsSource.length > 0 && (
        <WorkspaceUsageBars workspaces={wsSource} activeWs={activeWs} onPick={(wsId) => selectWorkspace(wsId)} />
      )}

      <div className="token-dash-controls">
        <div className="token-range-switch">
          {['today', 'yesterday', 7, 30, 'custom'].map((days) => {
            const label = days === 'today' ? '今天' : days === 'yesterday' ? '昨天' : days === 'custom' ? '自定义' : `近 ${days} 天`;
            const active = days === 'custom' ? isCustom && ts.calendarOpen : ts.days === days;
            const tip = days === 'custom' && custom && ts.start && ts.end ? `已选择 ${ts.start} 至 ${ts.end}，点击重新选择` : undefined;
            return (
              <button
                key={String(days)}
                type="button"
                className={active ? 'on' : ''}
                data-range={String(days)}
                aria-pressed={active ? 'true' : 'false'}
                title={tip}
                onClick={() => {
                  if (days !== 'custom') {
                    selectPresetRange(days);
                    return;
                  }
                  ts.days = 'custom';
                  ts.calendarOpen = true;
                  ts.calendarPendingStart = '';
                  ts.requestSeq += 1;
                  ts.calendarMonth = (ts.end || todayKey).slice(0, 7) + '-01';
                  ts.start = '';
                  ts.end = '';
                  ts.customData = null;
                  notify();
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {isCustom && ts.calendarOpen && <TokenRangeCalendar todayKey={todayKey} />}
      {modelRows}
    </div>
  );
}
