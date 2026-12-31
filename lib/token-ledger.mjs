import fs from 'node:fs';
import path from 'node:path';
import { fromKimiModelAlias } from './kimi-config.mjs';
import { createChangeNotifier, finiteNonNeg, isForeignAbsolutePath, localUsageDateKey, pathBaseAny } from './util.mjs';

/**
 * Deduplicate generation output tokens against totalTokens:
 * - Some providers include thoughtTokens inside outputTokens (input + cached + output === totalTokens).
 * - Others report thoughtTokens separately (input + cached + output + thought === totalTokens).
 */
export function reportedGenerationTokens(usage) {
  const out = finiteNonNeg(usage?.outputTokens);
  const thought = finiteNonNeg(usage?.thoughtTokens);
  if (!thought) return out;
  const inp = finiteNonNeg(usage?.inputTokens);
  const cacheR = finiteNonNeg(usage?.cachedReadTokens);
  const cacheW = finiteNonNeg(usage?.cachedWriteTokens);
  const total = finiteNonNeg(usage?.totalTokens);
  if (total > 0) {
    const sumWithoutThought = inp + cacheR + cacheW + out;
    const sumWithThought = sumWithoutThought + thought;
    if (Math.abs(total - sumWithoutThought) <= Math.abs(total - sumWithThought)) {
      return out;
    }
  }
  return out + thought;
}

/** Total prompt input tokens including cached read & cache write tokens. */
export function reportedInputTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return finiteNonNeg(usage.inputTokens)
    + finiteNonNeg(usage.cachedReadTokens)
    + finiteNonNeg(usage.cachedWriteTokens);
}

/**
 * 已用上下文（双内核共用同一口径）：
 * 输入（含缓存读/写）+ 去重后的生成输出（思考若被上游单独计费则计入，已包含在输出里则不重复加）。
 * Antigravity 与 Kimi Code 均走这里，切换内核时圆环百分比可以直接横向比较。
 */
export function resolveContextUsed(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const sum = reportedInputTokens(usage) + reportedGenerationTokens(usage);
  if (sum > 0) return sum;
  return finiteNonNeg(usage.totalTokens);
}

/** Total billed/context tokens for a turn (input + cache + deduplicated generation output, or fallback totalTokens). */
export function reportedTotalTokens(usage) {
  return resolveContextUsed(usage);
}

/** Merge two usage objects across multi-segment turns (e.g. background wait or subagent resume). */
export function mergeTurnUsage(a, b) {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  // 非数字 / 负数 / Infinity 一律按 0 计，避免账本出现 NaN（序列化后变 null）
  const num = finiteNonNeg;
  const sum = (k) => num(a[k]) + num(b[k]);
  const merged = {
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
  };
  const cr = sum('cachedReadTokens');
  const cw = sum('cachedWriteTokens');
  const th = sum('thoughtTokens');
  const tot = sum('totalTokens');
  if (cr || a.cachedReadTokens != null || b.cachedReadTokens != null) merged.cachedReadTokens = cr;
  if (cw || a.cachedWriteTokens != null || b.cachedWriteTokens != null) merged.cachedWriteTokens = cw;
  if (th || a.thoughtTokens != null || b.thoughtTokens != null) merged.thoughtTokens = th;
  if (tot || a.totalTokens != null || b.totalTokens != null) merged.totalTokens = tot;
  return merged;
}

export function createTokenLedger({
  TOKEN_USAGE_FILE,
  panelSessions,
  ensureSessionLoaded,
  parseCustomModel,
  settings,
  writeFileAtomicSync,
  log,
}) {
  const TOKEN_USAGE_VERSION = 1;
  let tokenUsageState = { version: TOKEN_USAGE_VERSION, records: [], migratedSessions: [] };
  let tokenUsageIds = new Set();
  let tokenUsageMigrated = new Set();
  let ledgerReadOnly = false;
  let ledgerSaveTimer = null;
  let ledgerWriteInFlight = false;
  let ledgerWritePending = false;
  const notifier = createChangeNotifier('record');
  const addTokenChangeListener = (fn) => notifier.add(fn);
  const notifyTokenChanged = (reason = 'record') => notifier.notify(reason);

  function loadTokenUsageLedger() {
    if (fs.existsSync(TOKEN_USAGE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(TOKEN_USAGE_FILE, 'utf8'));
        if (!parsed || !Array.isArray(parsed.records)) {
          throw new Error('token-usage.json 结构无效');
        }
        tokenUsageState = {
          version: TOKEN_USAGE_VERSION,
          records: parsed.records.filter((r) => r && r.id && Number(r.ts) > 0),
          migratedSessions: Array.isArray(parsed.migratedSessions) ? parsed.migratedSessions.map(String) : [],
        };
      } catch (e) {
        ledgerReadOnly = true;
        try { fs.copyFileSync(TOKEN_USAGE_FILE, `${TOKEN_USAGE_FILE}.corrupt-${Date.now()}`); } catch { /* ignore */ }
        log('[token-usage:load-corrupt] 已备份损坏账本并进入只读保护模式:', e?.message || e);
      }
    }
    tokenUsageIds = new Set(tokenUsageState.records.map((r) => r.id));
    tokenUsageMigrated = new Set(tokenUsageState.migratedSessions);
    dedupeSubagentDuplicateRecords();
    dedupeMainDuplicateRecords();
    normalizeAliasedModelRecords();
  }

  function normalizeLedgerModelId(modelId) {
    const raw = String(modelId || '默认模型').trim() || '默认模型';
    return fromKimiModelAlias(raw, settings?.customProviders || []) || raw;
  }

  // 把 Kimi 内核 wire 日志里落账的内部模型别名（p_<providerSlug>_<hash>/<model>）还原成标准 custom:<providerId>:<model>
  function normalizeAliasedModelRecords() {
    if (!Array.isArray(tokenUsageState.records) || !tokenUsageState.records.length) return 0;
    let updated = 0;
    for (const r of tokenUsageState.records) {
      if (!r || !r.model) continue;
      const normalized = normalizeLedgerModelId(r.model);
      if (normalized && normalized !== r.model) {
        r.model = normalized;
        updated += 1;
      }
    }
    if (!updated) return 0;
    log('[token-usage:normalize-alias]', `${updated} aliased model record(s) normalized`);
    persistTokenUsageLedger();
    return updated;
  }

  // 清理历史版本里子代理异常/中断落账带 `:tN:` 前缀与历史导入无 `:tN:` 前缀导致的同笔用量双记
  function dedupeSubagentDuplicateRecords() {
    if (!Array.isArray(tokenUsageState.records) || tokenUsageState.records.length < 2) return 0;
    const seen = new Map();
    const dropIds = new Set();
    for (const r of tokenUsageState.records) {
      if (!r || r.source !== 'subagent' || !r.sourceId) continue;
      const sig = `${r.sessionId || ''}|${r.sourceId}|${r.model || ''}|${finiteNonNeg(r.inputTokens)}|${finiteNonNeg(r.cachedReadTokens)}|${finiteNonNeg(r.cachedWriteTokens)}|${finiteNonNeg(r.outputTokens)}`;
      const prev = seen.get(sig);
      if (!prev) {
        seen.set(sig, r);
        continue;
      }
      // 同一子代理相同用量重复出现（通常间隔 < 5 分钟或同时间戳，一条带 `:tN:` 一条不带）
      if (Math.abs(Number(r.ts || 0) - Number(prev.ts || 0)) <= 5 * 60 * 1000) {
        const prevIsLegacyTurnId = /:t\d+:\d+$/.test(String(prev.id || ''));
        const curIsLegacyTurnId = /:t\d+:\d+$/.test(String(r.id || ''));
        if (prevIsLegacyTurnId && !curIsLegacyTurnId) {
          dropIds.add(prev.id);
          seen.set(sig, r);
        } else if (!prevIsLegacyTurnId && curIsLegacyTurnId) {
          dropIds.add(r.id);
        }
      }
    }
    if (!dropIds.size) return 0;
    tokenUsageState.records = tokenUsageState.records.filter((r) => !dropIds.has(r.id));
    for (const id of dropIds) tokenUsageIds.delete(id);
    log('[token-usage:dedupe-subagent]', `${dropIds.size} duplicated subagent record(s) removed`);
    persistTokenUsageLedger();
    return dropIds.size;
  }

  // 清理历史版本里实时落账（main:<sid>:<msgId> 或 kimi-step）与重启历史迁移（main:<sid>:<ts>）产生的同笔用量双记
  function dedupeMainDuplicateRecords() {
    if (!Array.isArray(tokenUsageState.records) || tokenUsageState.records.length < 2) return 0;
    const MIGRATED_TS_ID_RE = /^main:[^:]+:\d{10,}$/;
    const seen = new Map();
    const dropIds = new Set();
    for (const r of tokenUsageState.records) {
      if (!r || r.source !== 'main' || !r.sessionId) continue;
      const sig = `${r.sessionId}|${r.model || ''}|${finiteNonNeg(r.inputTokens)}|${finiteNonNeg(r.cachedReadTokens)}|${finiteNonNeg(r.cachedWriteTokens)}|${finiteNonNeg(r.outputTokens)}`;
      const prev = seen.get(sig);
      if (!prev) {
        seen.set(sig, r);
        continue;
      }
      const prevIsMigTs = MIGRATED_TS_ID_RE.test(String(prev.id || '')) && !prev.turnId;
      const curIsMigTs = MIGRATED_TS_ID_RE.test(String(r.id || '')) && !r.turnId;
      if (prevIsMigTs !== curIsMigTs && Math.abs(Number(r.ts || 0) - Number(prev.ts || 0)) <= 15 * 60 * 1000) {
        if (prevIsMigTs) {
          dropIds.add(prev.id);
          seen.set(sig, r);
        } else {
          dropIds.add(r.id);
        }
      }
    }
    if (!dropIds.size) return 0;
    tokenUsageState.records = tokenUsageState.records.filter((r) => !dropIds.has(r.id));
    for (const id of dropIds) tokenUsageIds.delete(id);
    log('[token-usage:dedupe-main]', `${dropIds.size} duplicated main record(s) removed`);
    persistTokenUsageLedger();
    return dropIds.size;
  }

  function persistTokenUsageLedger() {
    if (ledgerSaveTimer) {
      clearTimeout(ledgerSaveTimer);
      ledgerSaveTimer = null;
    }
    if (ledgerReadOnly) {
      log('[token-usage:save] 跳过写入：token-usage.json 已损坏并处于只读保护模式');
      return;
    }
    try {
      tokenUsageState.migratedSessions = [...tokenUsageMigrated];
      writeFileAtomicSync(TOKEN_USAGE_FILE, JSON.stringify(tokenUsageState));
    } catch (e) { log('[token-usage:save]', e.message); }
  }

  async function flushTokenUsageLedgerAsync() {
    if (ledgerReadOnly) return;
    if (ledgerWriteInFlight) {
      ledgerWritePending = true;
      return;
    }
    ledgerWriteInFlight = true;
    try {
      do {
        ledgerWritePending = false;
        tokenUsageState.migratedSessions = [...tokenUsageMigrated];
        const payload = JSON.stringify(tokenUsageState);
        const dir = path.dirname(TOKEN_USAGE_FILE);
        const tmp = `${TOKEN_USAGE_FILE}.${process.pid}.${Date.now()}.tmp`;
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(tmp, payload, 'utf8');
        try {
          await fs.promises.rename(tmp, TOKEN_USAGE_FILE);
        } catch (renErr) {
          try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
          if (renErr?.code === 'EPERM' || renErr?.code === 'EBUSY' || renErr?.code === 'EACCES') {
            await fs.promises.writeFile(TOKEN_USAGE_FILE, payload, 'utf8');
          } else {
            throw renErr;
          }
        }
      } while (ledgerWritePending && !ledgerReadOnly);
    } catch (e) {
      log('[token-usage:save-async]', e?.message || e);
    } finally {
      ledgerWriteInFlight = false;
    }
  }

  function schedulePersistTokenUsageLedger(delayMs = 50) {
    if (ledgerReadOnly || ledgerSaveTimer) return;
    ledgerSaveTimer = setTimeout(() => {
      ledgerSaveTimer = null;
      flushTokenUsageLedgerAsync();
    }, delayMs);
    ledgerSaveTimer.unref?.();
  }

  const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i;
  const DISPLAY_EFFORT_SUFFIX_RE = /(?:\s*\((?:off|minimal|low|medium|high|xhigh|max|关闭)\)|\s+-\s*(?:off|minimal|low|medium|high|xhigh|max))$/i;

  function stripEffortSuffix(id) {
    return String(id || '').trim().replace(EFFORT_SUFFIX_RE, '');
  }

  function stripDisplayEffortSuffix(name) {
    return String(name || '').trim().replace(DISPLAY_EFFORT_SUFFIX_RE, '').trim();
  }

  function usageModelMeta(modelId, rec = null) {
    const rawId = normalizeLedgerModelId(modelId);
    if (rawId.startsWith('custom:')) {
      const strippedCustomId = EFFORT_SUFFIX_RE.test(rawId) ? stripEffortSuffix(rawId) : rawId;
      const custom = parseCustomModel(rawId) || (strippedCustomId !== rawId ? parseCustomModel(strippedCustomId) : null);
      const parsedRawModel = custom?.model || rawId.split(':').slice(2).join(':') || rawId;
      const baseModel = stripEffortSuffix(parsedRawModel) || parsedRawModel;
      const provider = custom?.provider || null;
      const providerId = provider?.id || rawId.split(':')[1] || '';
      const storedProvName = String(rec?.providerName || '').trim();
      const providerName = provider?.name || storedProvName || '自定义模型';
      const haystack = `${providerName} ${provider?.baseUrl || ''} ${baseModel}`;
      const storedCat = String(rec?.modelCategory || '').trim();
      const category = (storedCat === 'kimi' || storedCat === 'other' || storedCat === 'antigravity')
        ? storedCat
        : (/(?:kimi|moonshot|\bk3(?:\.\d+)?\b)/i.test(haystack) ? 'kimi' : 'other');
      const modelMeta = custom?.modelMeta;
      const rawDisplay = (modelMeta && typeof modelMeta === 'object' && (modelMeta.displayName || modelMeta.name))
        || String(rec?.modelDisplayName || '').trim()
        || baseModel;
      const displayName = stripDisplayEffortSuffix(rawDisplay) || baseModel;
      const provScope = (providerId || provider?.name || '自定义模型').trim().toLowerCase();
      // 统一空格与下划线为连字符，防止同一模型因名称写成 "k3.2 flash" 与 "k3.2-flash" 被拆成多行
      const modelScope = (displayName || baseModel).trim().toLowerCase().replace(/[\s_]+/g, '-');
      const canonicalId = `custom:${category}:${provScope}:${modelScope}`;
      return {
        rawId: provider?.id ? `custom:${provider.id}:${baseModel}` : strippedCustomId,
        rawModel: baseModel,
        displayName,
        category,
        providerId,
        providerName,
        canonicalId,
        hasActiveProvider: Boolean(provider),
      };
    }
    const baseModel = stripEffortSuffix(rawId) || rawId;
    const displayName = stripDisplayEffortSuffix(baseModel) || baseModel;
    // Antigravity 内核原生承载 Gemini / Orchestrator / Claude / GPT-OSS 等无斜杠前缀官方模型
    const isAntigravity = !baseModel.includes('/') && /gemini|orchestrator|helium|hydrogen|neon|argon|carbon|claude|gpt-oss/i.test(baseModel);
    const isBareKimi = !isAntigravity && /(?:^|[/:-])(?:kimi|moonshot|k3(?:\.\d+)?)\b/i.test(baseModel);
    const category = isAntigravity ? 'antigravity' : (isBareKimi ? 'kimi' : 'other');
    return {
      rawId: baseModel,
      rawModel: baseModel,
      displayName,
      category,
      providerId: isAntigravity ? 'antigravity' : (isBareKimi ? 'kimi' : 'other'),
      providerName: isAntigravity ? 'Antigravity' : (isBareKimi ? 'Kimi' : '其他模型'),
      canonicalId: `${category}:${baseModel.toLowerCase()}`,
      hasActiveProvider: true,
    };
  }

  function emptyUsageBucket() {
    return {
      sessions: 0, turns: 0,
      inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, totalTokens: 0,
      todayTurns: 0, todayInputTokens: 0, todayCachedReadTokens: 0, todayCachedWriteTokens: 0,
      todayOutputTokens: 0, todayTokens: 0,
      weekTurns: 0, weekInputTokens: 0, weekCachedReadTokens: 0, weekCachedWriteTokens: 0,
      weekOutputTokens: 0, weekTokens: 0,
      monthTurns: 0, monthInputTokens: 0, monthCachedReadTokens: 0, monthCachedWriteTokens: 0,
      monthOutputTokens: 0, monthTokens: 0,
    };
  }

  function usageRecordTotal(rec) {
    const parts = finiteNonNeg(rec?.inputTokens)
      + finiteNonNeg(rec?.cachedReadTokens)
      + finiteNonNeg(rec?.cachedWriteTokens)
      + finiteNonNeg(rec?.outputTokens);
    if (parts > 0) return parts;
    return finiteNonNeg(rec?.totalTokens);
  }

  function normalizeWorkspaceCwd(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (isForeignAbsolutePath(s)) {
      return s.replace(/[\\/]+$/, '') || s;
    }
    try {
      const resolved = path.resolve(s);
      return resolved.replace(/[\\/]+$/, '') || resolved;
    } catch {
      return s.replace(/[\\/]+$/, '') || s;
    }
  }

  function workspaceKey(cwd) {
    const norm = normalizeWorkspaceCwd(cwd);
    if (!norm) return '';
    return (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(norm)) ? norm.toLowerCase() : norm;
  }

  function resolveSessionWorkspaceCwd(sessionId) {
    if (!sessionId || !panelSessions) return '';
    const s = panelSessions.get(sessionId);
    if (!s) return '';
    return normalizeWorkspaceCwd(s.worktree?.originCwd || s.cwd || '');
  }

  function resolveRecordWorkspaceCwd(rec) {
    return normalizeWorkspaceCwd(rec?.cwd || resolveSessionWorkspaceCwd(rec?.sessionId));
  }

  // 旧版账本没存工作区路径：只要对应会话还能查到，就把归属固化写回记录，
  // 避免以后会话被删除后这段用量永久掉进「未归属工作区」。
  function backfillMissingRecordCwds() {
    let filled = 0;
    for (const rec of tokenUsageState.records) {
      if (rec.cwd) continue;
      const cwd = resolveSessionWorkspaceCwd(rec?.sessionId);
      if (!cwd) continue;
      rec.cwd = cwd;
      filled += 1;
    }
    if (filled) persistTokenUsageLedger();
    return filled;
  }

  // 删除会话或工作区前调用：把这些会话名下还没归属的用量记录固定到目标工作区。
  function assignWorkspaceCwdToSessions(sessionIds, cwd) {
    const norm = normalizeWorkspaceCwd(cwd);
    if (!norm) return 0;
    const rawList = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
    const ids = new Set(rawList.map((x) => String(x || '').trim()).filter(Boolean));
    if (!ids.size) return 0;
    let filled = 0;
    for (const rec of tokenUsageState.records) {
      if (rec.cwd) continue;
      if (!ids.has(String(rec.sessionId || ''))) continue;
      rec.cwd = norm;
      filled += 1;
    }
    if (filled) persistTokenUsageLedger();
    return filled;
  }

  // 工作区文件夹真实重命名时同步迁移账本里的 cwd 归属。
  function renameWorkspaceCwd(oldCwd, newCwd) {
    const oldNorm = normalizeWorkspaceCwd(oldCwd);
    const newNorm = normalizeWorkspaceCwd(newCwd);
    if (!oldNorm || !newNorm || workspaceKey(oldNorm) === workspaceKey(newNorm)) return 0;
    const oldKey = workspaceKey(oldNorm);
    const sep = process.platform === 'win32' ? '\\' : '/';
    const oldPrefix = oldKey.endsWith(sep) ? oldKey : oldKey + sep;
    let updated = 0;
    for (const rec of tokenUsageState.records) {
      if (!rec?.cwd) continue;
      const rk = workspaceKey(rec.cwd);
      if (rk === oldKey) {
        rec.cwd = newNorm;
        updated += 1;
      } else if (rk.startsWith(oldPrefix)) {
        const rel = path.relative(oldNorm, rec.cwd);
        if (rel && !rel.startsWith('..')) {
          rec.cwd = normalizeWorkspaceCwd(path.join(newNorm, rel));
          updated += 1;
        }
      }
    }
    if (updated) {
      persistTokenUsageLedger();
      notifyTokenChanged('rename');
    }
    return updated;
  }

  function resolveWorkspaceDisplayName(cwd, fallbackName = '') {
    const cleanFallback = String(fallbackName || '').trim();
    const norm = normalizeWorkspaceCwd(cwd);
    if (!norm) return cleanFallback || '未归属工作区';
    const names = settings?.workspaceNames && typeof settings.workspaceNames === 'object' ? settings.workspaceNames : {};
    if (names[norm]) return String(names[norm]).trim();
    const targetKey = workspaceKey(norm);
    for (const [k, v] of Object.entries(names)) {
      if (v && workspaceKey(k) === targetKey) return String(v).trim();
    }
    if (cleanFallback) return cleanFallback;
    const base = pathBaseAny(norm);
    return base || norm;
  }

  function resolveLocalWorkspaceCwdByName(workspaceName) {
    const target = String(workspaceName || '').trim().toLowerCase();
    if (!target || target === '未归属工作区') return '';
    const candidates = [];
    const seen = new Set();
    const push = (w) => {
      const n = normalizeWorkspaceCwd(w);
      if (!n || isForeignAbsolutePath(n)) return;
      const k = workspaceKey(n);
      if (!k || seen.has(k)) return;
      seen.add(k);
      candidates.push(n);
    };
    if (settings?.cwd) push(settings.cwd);
    for (const w of Array.isArray(settings?.workspaces) ? settings.workspaces : []) push(w);
    const names = settings?.workspaceNames && typeof settings.workspaceNames === 'object' ? settings.workspaceNames : {};
    for (const [k, v] of Object.entries(names)) {
      if (String(v || '').trim().toLowerCase() === target) {
        const match = candidates.find((c) => workspaceKey(c) === workspaceKey(k));
        if (match) return match;
        const normK = normalizeWorkspaceCwd(k);
        if (normK && !isForeignAbsolutePath(normK)) return normK;
      }
    }
    for (const c of candidates) {
      if (resolveWorkspaceDisplayName(c).toLowerCase() === target) return c;
      if (pathBaseAny(c).toLowerCase() === target) return c;
    }
    return '';
  }

  function recordTokenUsage({ id, turnId = '', sessionId = '', cwd = '', workspaceName = '', deviceId = '', source = 'main', sourceId = '', model, ts = Date.now(), usage, upsert = false }, persist = true) {
    const inputTokens = finiteNonNeg(usage?.inputTokens);
    const cachedReadTokens = finiteNonNeg(usage?.cachedReadTokens);
    const cachedWriteTokens = finiteNonNeg(usage?.cachedWriteTokens);
    const outputTokens = reportedGenerationTokens(usage);
    const partsSum = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens;
    const fallbackTotal = partsSum > 0 ? 0 : finiteNonNeg(usage?.totalTokens);
    if (!id || (!partsSum && !fallbackTotal)) return false;
    let recId = String(id);
    if (tokenUsageIds.has(recId)) {
      if (upsert) {
        const idx = tokenUsageState.records.findIndex((r) => r.id === recId);
        if (idx >= 0) {
          const prevRec = tokenUsageState.records[idx];
          const at0 = Number(ts);
          const resolvedCwd0 = normalizeWorkspaceCwd(cwd || resolveSessionWorkspaceCwd(sessionId));
          const resolvedWsName0 = String(workspaceName || (resolvedCwd0 ? resolveWorkspaceDisplayName(resolvedCwd0) : '')).trim();
          const nextRec = {
            ...prevRec,
            ...(resolvedCwd0 ? { cwd: resolvedCwd0 } : {}),
            ...(resolvedWsName0 ? { workspaceName: resolvedWsName0 } : {}),
            model: normalizeLedgerModelId(model || prevRec.model || '默认模型'),
            ts: Number.isFinite(at0) && at0 > 0 ? at0 : prevRec.ts,
            inputTokens, cachedReadTokens, cachedWriteTokens, outputTokens,
            ...(fallbackTotal > 0 ? { totalTokens: fallbackTotal } : {}),
          };
          if (!(fallbackTotal > 0)) delete nextRec.totalTokens;
          tokenUsageState.records[idx] = nextRec;
          if (persist) {
            schedulePersistTokenUsageLedger();
            notifyTokenChanged('record');
          }
          return true;
        }
      }
      // 主键形如 main:<sid>:<ts>：同一会话同一毫秒内的第二条记录若直接按 id 去重会被静默丢弃。
      // 用量完全相同视为同步/重放的重复导入，保持幂等；用量不同则是另一件事，追加序号另存。
      // 仅对实时落账（persist）做去碰撞，历史导入仍按原 id 严格去重。
      const prev = tokenUsageState.records.find((r) => r.id === recId);
      const sameUsage = Boolean(prev)
        && Number(prev.inputTokens) === inputTokens
        && Number(prev.cachedReadTokens) === cachedReadTokens
        && Number(prev.cachedWriteTokens) === cachedWriteTokens
        && Number(prev.outputTokens) === outputTokens
        && Number(prev.totalTokens || 0) === fallbackTotal;
      if (sameUsage || !persist) return false;
      let n = 1;
      while (tokenUsageIds.has(`${recId}#${n}`)) n += 1;
      recId = `${recId}#${n}`;
    }
    const at = Number(ts);
    const resolvedCwd = normalizeWorkspaceCwd(cwd || resolveSessionWorkspaceCwd(sessionId));
    const resolvedWsName = String(workspaceName || (resolvedCwd ? resolveWorkspaceDisplayName(resolvedCwd) : '')).trim();
    const cleanDeviceId = String(deviceId || '').trim();
    const cleanTurnId = String(turnId || '').trim();
    const normModel = normalizeLedgerModelId(model || '默认模型');
    const writeMeta = usageModelMeta(normModel);
    const rec = {
      id: recId, sessionId: String(sessionId || ''),
      ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      ...(resolvedWsName ? { workspaceName: resolvedWsName } : {}),
      ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
      source, sourceId: String(sourceId || ''),
      model: normModel, ts: Number.isFinite(at) && at > 0 ? at : Date.now(),
      ...(writeMeta.category ? { modelCategory: writeMeta.category } : {}),
      ...(writeMeta.hasActiveProvider && writeMeta.providerName ? { providerName: writeMeta.providerName } : {}),
      ...(writeMeta.displayName && writeMeta.displayName !== normModel ? { modelDisplayName: writeMeta.displayName } : {}),
      inputTokens, cachedReadTokens, cachedWriteTokens, outputTokens,
      ...(fallbackTotal > 0 ? { totalTokens: fallbackTotal } : {}),
    };
    tokenUsageState.records.push(rec);
    tokenUsageIds.add(rec.id);
    // 实时落账的新会话立刻纳入已迁移名单，避免下次重启时 importHistoricalTokenUsage 用时间戳主键整轮再记一遍
    if (persist && source === 'main' && rec.sessionId) {
      tokenUsageMigrated.add(rec.sessionId);
    }
    if (persist) {
      schedulePersistTokenUsageLedger();
      notifyTokenChanged('record');
    }
    return true;
  }

  function exportTokenUsageForSync(localDeviceId = '') {
    const myId = String(localDeviceId || '').trim();
    const out = [];
    for (const rec of tokenUsageState.records) {
      if (!rec || !rec.id || !(Number(rec.ts) > 0)) continue;
      if (rec.deviceId && myId && rec.deviceId !== myId) continue;
      const cwd = resolveRecordWorkspaceCwd(rec);
      const workspaceName = String(rec.workspaceName || (cwd ? resolveWorkspaceDisplayName(cwd) : '')).trim();
      const inputTokens = finiteNonNeg(rec.inputTokens);
      const cachedReadTokens = finiteNonNeg(rec.cachedReadTokens);
      const cachedWriteTokens = finiteNonNeg(rec.cachedWriteTokens);
      const outputTokens = finiteNonNeg(rec.outputTokens);
      const fallbackTotal = (inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens) > 0
        ? 0
        : finiteNonNeg(rec.totalTokens);
      out.push({
        id: String(rec.id),
        ...(rec.turnId ? { turnId: String(rec.turnId) } : {}),
        sessionId: String(rec.sessionId || ''),
        ...(cwd ? { cwd } : {}),
        ...(workspaceName ? { workspaceName } : {}),
        ...(myId ? { deviceId: myId } : (rec.deviceId ? { deviceId: rec.deviceId } : {})),
        source: String(rec.source || 'main'),
        sourceId: String(rec.sourceId || ''),
        model: String(rec.model || '默认模型'),
        ts: Number(rec.ts),
        inputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        outputTokens,
        ...(fallbackTotal > 0 ? { totalTokens: fallbackTotal } : {}),
      });
    }
    return out;
  }

  function isRegisteredLocalWorkspace(rawCwd) {
    const k = workspaceKey(rawCwd);
    if (!k) return false;
    if (settings?.cwd && workspaceKey(settings.cwd) === k) return true;
    for (const w of Array.isArray(settings?.workspaces) ? settings.workspaces : []) {
      if (workspaceKey(w) === k) return true;
    }
    return false;
  }

  function mergeExternalTokenRecords(records, { localDeviceId = '' } = {}) {
    const myId = String(localDeviceId || '').trim();
    let added = 0;
    for (const raw of Array.isArray(records) ? records : []) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || '').trim();
      const ts = Number(raw.ts);
      if (!id || !Number.isFinite(ts) || ts <= 0 || tokenUsageIds.has(id)) continue;
      // 过滤对端自动化冒烟测试产生的固定假会话记录与临时目录，避免污染本机看板
      const rawSessionId = String(raw.sessionId || '').trim();
      const rawCwdProbe = String(raw.cwd || '').trim();
      if (rawSessionId === '11111111-2222-4333-8444-555555555555' || /[\\/]agy-smoke-/i.test(rawCwdProbe)) continue;
      const inputTokens = finiteNonNeg(raw.inputTokens);
      const cachedReadTokens = finiteNonNeg(raw.cachedReadTokens);
      const cachedWriteTokens = finiteNonNeg(raw.cachedWriteTokens);
      const outputTokens = finiteNonNeg(raw.outputTokens);
      const fallbackTotal = (inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens) > 0
        ? 0
        : finiteNonNeg(raw.totalTokens);
      if (!inputTokens && !cachedReadTokens && !cachedWriteTokens && !outputTokens && !fallbackTotal) continue;
      // 远端传来的相对路径会被 path.resolve 成本机路径，凭空造出并不存在的工作区，直接丢弃
      const rawCwd = String(raw.cwd || '').trim();
      let cwd = normalizeWorkspaceCwd(path.isAbsolute(rawCwd) ? rawCwd : '');
      const rawWsName = String(raw.workspaceName || '').trim();
      const isLocalRegistered = cwd && !isForeignAbsolutePath(cwd) && isRegisteredLocalWorkspace(cwd);
      if (!isLocalRegistered && rawWsName) {
        const mapped = resolveLocalWorkspaceCwdByName(rawWsName);
        if (mapped) cwd = mapped;
      }
      const wsName = rawWsName || (cwd ? resolveWorkspaceDisplayName(cwd) : '');
      const recDeviceId = String(raw.deviceId || '').trim();
      const rawTurnId = String(raw.turnId || '').trim();
      const rec = {
        id,
        ...(rawTurnId ? { turnId: rawTurnId } : {}),
        sessionId: String(raw.sessionId || ''),
        ...(cwd ? { cwd } : {}),
        ...(wsName ? { workspaceName: wsName } : {}),
        ...(recDeviceId && recDeviceId !== myId ? { deviceId: recDeviceId } : (myId && recDeviceId === myId ? { deviceId: myId } : {})),
        source: String(raw.source || 'main'),
        sourceId: String(raw.sourceId || ''),
        model: normalizeLedgerModelId(raw.model || '默认模型'),
        ts,
        inputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        outputTokens,
        ...(fallbackTotal > 0 ? { totalTokens: fallbackTotal } : {}),
      };
      tokenUsageState.records.push(rec);
      tokenUsageIds.add(id);
      added += 1;
    }
    if (added > 0) {
      tokenUsageState.records.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
      persistTokenUsageLedger();
    }
    return { added, total: tokenUsageState.records.length };
  }

  function restoreTokenUsageCacheFields(s) {
    const byId = new Map(tokenUsageState.records.map((r) => [r.id, r]));
    const restore = (id, usage) => {
      const rec = byId.get(id);
      if (!rec || !usage) return;
      // Older ledgers only kept ordinary input/output. Restore the two cache fields
      // from the original interface response without creating or estimating usage.
      if (usage.cachedReadTokens != null) rec.cachedReadTokens = finiteNonNeg(usage.cachedReadTokens);
      if (usage.cachedWriteTokens != null) rec.cachedWriteTokens = finiteNonNeg(usage.cachedWriteTokens);
    };
    for (const ev of s.events || []) {
      if (ev?.t === 'done' && ev.usage) restore(`main:${s.id}:${Number(ev.ts || 0)}`, ev.usage);
      const sub = ev?.t === 'subagent' ? ev.subagent : null;
      if (!sub) continue;
      for (const sev of sub.events || []) {
        if (sev?.t === 'done' && sev.usage) {
          restore(`subagent:${s.id}:${sub.id}:${Number(sev.ts || sub.endedAt || 0)}`, sev.usage);
        }
      }
      if (sub.usage) restore(`subagent:${s.id}:${sub.id}:${Number(sub.endedAt || 0)}`, sub.usage);
    }
    for (const sub of s.subagents?.values() || []) {
      if (sub.usage) restore(`subagent:${s.id}:${sub.id}:${Number(sub.endedAt || 0)}`, sub.usage);
    }
  }

  function reconcileLegacyTokenUsageResiduals(s) {
    const records = tokenUsageState.records;
    const mainRecords = records.filter((r) => r.sessionId === s.id && r.source === 'main');
    const mainInput = mainRecords.reduce((n, r) => n + reportedInputTokens(r), 0);
    const mainOutput = mainRecords.reduce((n, r) => n + finiteNonNeg(r.outputTokens), 0);
    if (mainInput < finiteNonNeg(s.usageTotals?.inputTokens)
      || mainOutput < finiteNonNeg(s.usageTotals?.outputTokens)) return;
    const duplicatedIds = [];
    for (const legacy of records.filter((r) => r.sessionId === s.id && r.source === 'legacy')) {
      const legacyInput = reportedInputTokens(legacy);
      const legacyOutput = finiteNonNeg(legacy.outputTokens);
      const candidates = mainRecords
        .filter((r) => r.model === legacy.model)
        .sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
      let inputFull = 0;
      let inputPlain = 0;
      let cacheOnly = 0;
      let output = 0;
      for (const rec of candidates) {
        const plain = finiteNonNeg(rec.inputTokens);
        const cache = finiteNonNeg(rec.cachedReadTokens) + finiteNonNeg(rec.cachedWriteTokens);
        inputFull += plain + cache;
        inputPlain += plain;
        cacheOnly += cache;
        output += finiteNonNeg(rec.outputTokens);
        const matchesPlainOrFull = (inputFull === legacyInput || inputPlain === legacyInput) && output === legacyOutput;
        const matchesCacheLeak = legacyOutput === 0 && legacyInput > 0 && cacheOnly === legacyInput;
        if (matchesPlainOrFull || matchesCacheLeak) {
          duplicatedIds.push(legacy.id);
          break;
        }
        if (inputPlain > legacyInput && cacheOnly > legacyInput) break;
      }
    }
    if (!duplicatedIds.length) return;
    const duplicated = new Set(duplicatedIds);
    tokenUsageState.records = tokenUsageState.records.filter((r) => !duplicated.has(r.id));
    for (const id of duplicated) tokenUsageIds.delete(id);
    log('[token-usage:dedupe]', s.id, `${duplicated.size} duplicated legacy record(s) removed`);
  }

  function importHistoricalTokenUsage() {
    loadTokenUsageLedger();
    let imported = 0;
    for (const s of panelSessions.values()) {
      ensureSessionLoaded(s);
      restoreTokenUsageCacheFields(s);
      reconcileLegacyTokenUsageResiduals(s);
      if (tokenUsageMigrated.has(s.id)) continue;
      const known = new Map();
      const add = (rawOpts) => {
        // 迁移历史事件时就把会话所在工作区一并写进记录，不再只靠查询时临时反推
        const opts = { cwd: s.worktree?.originCwd || s.cwd || '', ...rawOpts };
        const tsNum = Number(opts.ts || 0);
        if (!Number.isFinite(tsNum) || tsNum <= 0) return;
        const before = tokenUsageState.records.length;
        if (recordTokenUsage(opts, false)) imported += 1;
        if (tokenUsageState.records.length > before) {
          const r = tokenUsageState.records[tokenUsageState.records.length - 1];
          known.set(r.id, r);
        } else {
          // Existing ledger rows also count toward the session total. Excluding them
          // would create a legacy residual that duplicates the surviving details.
          const existing = tokenUsageState.records.find((r) => r.id === opts.id);
          if (existing) known.set(existing.id, existing);
        }
      };
      for (const ev of s.events || []) {
        if (ev?.t === 'done' && ev.usage) {
          const evTs = Number(ev.ts || 0);
          const evInput = finiteNonNeg(ev.usage.inputTokens);
          const evCr = finiteNonNeg(ev.usage.cachedReadTokens);
          const evCw = finiteNonNeg(ev.usage.cachedWriteTokens);
          const evOut = reportedGenerationTokens(ev.usage);
          const alreadyHasLiveMain = tokenUsageState.records.some((r) => (
            r && r.sessionId === s.id && r.source === 'main'
            && finiteNonNeg(r.inputTokens) === evInput
            && finiteNonNeg(r.cachedReadTokens) === evCr
            && finiteNonNeg(r.cachedWriteTokens) === evCw
            && finiteNonNeg(r.outputTokens) === evOut
            && Math.abs(Number(r.ts || 0) - evTs) <= 15 * 60 * 1000
          ));
          if (!alreadyHasLiveMain) {
            const migId = `main:${s.id}:${evTs}`;
            add({ id: migId, turnId: migId, sessionId: s.id, model: ev.model || s.model, ts: ev.ts, usage: ev.usage });
          }
        }
        const sub = ev?.t === 'subagent' ? ev.subagent : null;
        if (!sub) continue;
        let hasDetailedUsage = false;
        for (const sev of sub.events || []) {
          if (sev?.t !== 'done' || !sev.usage) continue;
          hasDetailedUsage = true;
          add({
            id: `subagent:${s.id}:${sub.id}:${Number(sev.ts || sub.endedAt || 0)}`,
            sessionId: s.id, source: 'subagent', sourceId: sub.id, model: sub.model,
            ts: sev.ts || sub.endedAt, usage: sev.usage,
          });
        }
        if (!hasDetailedUsage && sub.usage) {
          add({
            id: `subagent:${s.id}:${sub.id}:${Number(sub.endedAt || 0)}`,
            sessionId: s.id, source: 'subagent', sourceId: sub.id, model: sub.model,
            ts: sub.endedAt, usage: sub.usage,
          });
        }
      }
      // 已有账本记录（包含实时写入的子代理与主对话）均计入 known，避免残差对账重复计算已落账的子代理用量。
      for (const existingRec of tokenUsageState.records) {
        if (existingRec && existingRec.sessionId === s.id && existingRec.source !== 'legacy') {
          known.set(existingRec.id, existingRec);
        }
      }
      for (const sub of s.subagents?.values() || []) {
        const alreadySub = [...known.values()].some((r) => r.source === 'subagent' && r.sourceId === sub.id);
        if (!alreadySub && sub.usage) {
          add({
            id: `subagent:${s.id}:${sub.id}:${Number(sub.endedAt || 0)}`,
            sessionId: s.id, source: 'subagent', sourceId: sub.id, model: sub.model,
            ts: sub.endedAt, usage: sub.usage,
          });
        }
      }
      // 老版事件只保留最近 3000 条；把已被裁剪的差额作为历史结余保留，不能丢量。
      let knownInput = 0;
      let knownOutput = 0;
      for (const r of known.values()) {
        knownInput += reportedInputTokens(r);
        knownOutput += finiteNonNeg(r.outputTokens);
      }
      const residual = {
        inputTokens: Math.max(0, finiteNonNeg(s.usageTotals?.inputTokens) - knownInput),
        outputTokens: Math.max(0, finiteNonNeg(s.usageTotals?.outputTokens) - knownOutput),
      };
      if (residual.inputTokens || residual.outputTokens) {
        add({
          id: `legacy:${s.id}`, sessionId: s.id, source: 'legacy', model: s.model,
          ts: s.createdAt || s.updatedAt, usage: residual,
        });
      }
      tokenUsageMigrated.add(s.id);
    }
    backfillMissingRecordCwds();
    tokenUsageState.records.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    persistTokenUsageLedger();
    log('[token-usage:migrated]', `${imported} record(s)`, `${tokenUsageState.records.length} total`);
  }

  function localWeekStartKey(todayKey) {
    const m = String(todayKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return '';
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
    const offset = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - offset);
    return localUsageDateKey(d.getTime());
  }

  function resolveRecordTurnKey(rec) {
    const turnId = String(rec?.turnId || '').trim();
    if (turnId) return turnId;
    const id = String(rec?.id || '').trim();
    if (id.endsWith(':residual')) return id.slice(0, -':residual'.length);
    return id || `${rec?.sessionId || ''}:${rec?.ts || 0}`;
  }

  function countDistinctTurnKey(bucket, setProp, countProp, turnKey) {
    if (!bucket[setProp]) bucket[setProp] = new Set();
    if (!bucket[setProp].has(turnKey)) {
      bucket[setProp].add(turnKey);
      bucket[countProp] += 1;
    }
  }

  function addRecordToUsageBucket(bucket, rec, todayKey, weekStartKey = '') {
    // 明细列与合计列走同一套 finiteNonNeg：脏字段（NaN / 负数 / 非数字）一律按 0 计，
    // 否则单条坏记录会把整张统计表变成 NaN（JSON 序列化后是 null）。
    const recTotal = usageRecordTotal(rec);
    const inp = finiteNonNeg(rec?.inputTokens);
    const cacheR = finiteNonNeg(rec?.cachedReadTokens);
    const cacheW = finiteNonNeg(rec?.cachedWriteTokens);
    const out = finiteNonNeg(rec?.outputTokens);
    const turnKey = resolveRecordTurnKey(rec);
    countDistinctTurnKey(bucket, '_turnKeys', 'turns', turnKey);
    bucket.inputTokens += inp;
    bucket.cachedReadTokens += cacheR;
    bucket.cachedWriteTokens += cacheW;
    bucket.outputTokens += out;
    bucket.totalTokens += recTotal;
    const recDateKey = localUsageDateKey(rec.ts);
    if (recDateKey === todayKey) {
      countDistinctTurnKey(bucket, '_todayTurnKeys', 'todayTurns', turnKey);
      bucket.todayInputTokens += inp;
      bucket.todayCachedReadTokens += cacheR;
      bucket.todayCachedWriteTokens += cacheW;
      bucket.todayOutputTokens += out;
      bucket.todayTokens += recTotal;
    }
    const wkStart = weekStartKey || localWeekStartKey(todayKey);
    if (wkStart && todayKey && recDateKey >= wkStart && recDateKey <= todayKey) {
      countDistinctTurnKey(bucket, '_weekTurnKeys', 'weekTurns', turnKey);
      bucket.weekInputTokens += inp;
      bucket.weekCachedReadTokens += cacheR;
      bucket.weekCachedWriteTokens += cacheW;
      bucket.weekOutputTokens += out;
      bucket.weekTokens += recTotal;
    }
    const monthPrefix = String(todayKey || '').slice(0, 7);
    if (monthPrefix && todayKey && recDateKey.startsWith(monthPrefix) && recDateKey <= todayKey) {
      countDistinctTurnKey(bucket, '_monthTurnKeys', 'monthTurns', turnKey);
      bucket.monthInputTokens += inp;
      bucket.monthCachedReadTokens += cacheR;
      bucket.monthCachedWriteTokens += cacheW;
      bucket.monthOutputTokens += out;
      bucket.monthTokens += recTotal;
    }
  }

  function finalizeUsageBucket(bucket, sessionIds = null) {
    delete bucket._turnKeys;
    delete bucket._todayTurnKeys;
    delete bucket._weekTurnKeys;
    delete bucket._monthTurnKeys;
    bucket.sessions = sessionIds ? sessionIds.size : 0;
    for (const key of Object.keys(bucket)) {
      if (typeof bucket[key] === 'number' || key.endsWith('Tokens') || key.endsWith('Turns')) {
        bucket[key] = finiteNonNeg(bucket[key]);
      }
    }
    const sumTotal = usageRecordTotal(bucket);
    bucket.totalTokens = Math.max(finiteNonNeg(bucket.totalTokens), sumTotal);
    const sumToday = bucket.todayInputTokens + bucket.todayCachedReadTokens
      + bucket.todayCachedWriteTokens + bucket.todayOutputTokens;
    bucket.todayTokens = Math.max(finiteNonNeg(bucket.todayTokens), sumToday);
    const sumWeek = bucket.weekInputTokens + bucket.weekCachedReadTokens
      + bucket.weekCachedWriteTokens + bucket.weekOutputTokens;
    bucket.weekTokens = Math.max(finiteNonNeg(bucket.weekTokens), sumWeek);
    const sumMonth = bucket.monthInputTokens + bucket.monthCachedReadTokens
      + bucket.monthCachedWriteTokens + bucket.monthOutputTokens;
    bucket.monthTokens = Math.max(finiteNonNeg(bucket.monthTokens), sumMonth);
    return bucket;
  }

  function accumulateModelRecord(modelMap, modelSessions, rec, meta, todayKey) {
    const key = meta.canonicalId || rec.model;
    let bucket = modelMap.get(key);
    if (!bucket) {
      bucket = {
        ...emptyUsageBucket(),
        ...meta,
        model: key,
        _providerIds: new Set(meta.providerId ? [meta.providerId] : []),
      };
      modelMap.set(key, bucket);
    } else {
      if (meta.providerId) bucket._providerIds.add(meta.providerId);
      if (meta.hasActiveProvider && !bucket.hasActiveProvider) {
        bucket.rawId = meta.rawId;
        bucket.rawModel = meta.rawModel;
        bucket.displayName = meta.displayName;
        bucket.providerId = meta.providerId;
        bucket.providerName = meta.providerName;
        bucket.hasActiveProvider = true;
      }
    }
    addRecordToUsageBucket(bucket, rec, todayKey);
    if (!modelSessions.has(key)) modelSessions.set(key, new Set());
    if (rec.sessionId) modelSessions.get(key).add(rec.sessionId);
  }

  function finalizeModelRow(bucket, sessionIds) {
    const { _providerIds, hasActiveProvider, canonicalId, ...rest } = bucket;
    const out = finalizeUsageBucket(rest, sessionIds);
    out.providerIds = _providerIds ? [..._providerIds] : (out.providerId ? [out.providerId] : []);
    return out;
  }

  function resolveRecordWorkspaceKey(rec) {
    const cwd = resolveRecordWorkspaceCwd(rec);
    return workspaceKey(cwd) || (rec?.workspaceName ? `name:${String(rec.workspaceName).trim().toLowerCase()}` : '__unassigned__');
  }

  function accumulateWorkspaceRecord(wsMap, wsSessions, wsModelMaps, rec, meta, todayKey) {
    const cwd = resolveRecordWorkspaceCwd(rec);
    const key = resolveRecordWorkspaceKey(rec);
    let bucket = wsMap.get(key);
    if (!bucket) {
      bucket = {
        ...emptyUsageBucket(),
        cwd,
        key,
        name: resolveWorkspaceDisplayName(cwd, rec?.workspaceName),
      };
      wsMap.set(key, bucket);
      wsSessions.set(key, new Set());
      wsModelMaps.set(key, { map: new Map(), sessions: new Map() });
    } else if (!bucket.cwd && cwd) {
      bucket.cwd = cwd;
      bucket.name = resolveWorkspaceDisplayName(cwd, rec?.workspaceName);
    }
    addRecordToUsageBucket(bucket, rec, todayKey);
    if (rec.sessionId) wsSessions.get(key).add(rec.sessionId);
    const mm = wsModelMaps.get(key);
    accumulateModelRecord(mm.map, mm.sessions, rec, meta, todayKey);
  }

  function finalizeWorkspaceRows(wsMap, wsSessions, wsModelMaps) {
    return [...wsMap.values()]
      .map((ws) => {
        const mm = wsModelMaps.get(ws.key);
        const byModel = mm
          ? [...mm.map.values()]
            .map((m) => finalizeModelRow(m, mm.sessions.get(m.model)))
            .sort((a, b) => b.totalTokens - a.totalTokens || b.todayTokens - a.todayTokens)
          : [];
        return {
          ...finalizeUsageBucket(ws, wsSessions.get(ws.key)),
          byModel,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || b.todayTokens - a.todayTokens);
  }

  function buildGatewayUsageStats() {
    const now = new Date();
    const todayKey = localUsageDateKey(now.getTime());
    const total = emptyUsageBucket();
    const totalSessions = new Set();
    const modelMap = new Map();
    const modelSessions = new Map();
    const wsMap = new Map();
    const wsSessions = new Map();
    const wsModelMaps = new Map();
    const dailyMap = new Map();
    const dailyTurnKeys = new Map();

    for (const rec of tokenUsageState.records) {
      addRecordToUsageBucket(total, rec, todayKey);
      if (rec.sessionId) totalSessions.add(rec.sessionId);
      const meta = usageModelMeta(rec.model, rec);
      accumulateModelRecord(modelMap, modelSessions, rec, meta, todayKey);
      accumulateWorkspaceRecord(wsMap, wsSessions, wsModelMaps, rec, meta, todayKey);
      const dayKey = localUsageDateKey(rec.ts);
      const day = dailyMap.get(dayKey) || {
        date: dayKey, turns: 0, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0,
        outputTokens: 0, totalTokens: 0, antigravityTokens: 0, kimiTokens: 0, otherTokens: 0,
      };
      let dKeys = dailyTurnKeys.get(dayKey);
      if (!dKeys) { dKeys = new Set(); dailyTurnKeys.set(dayKey, dKeys); }
      const tKey = resolveRecordTurnKey(rec);
      if (!dKeys.has(tKey)) { dKeys.add(tKey); day.turns += 1; }
      day.inputTokens += finiteNonNeg(rec.inputTokens);
      day.cachedReadTokens += finiteNonNeg(rec.cachedReadTokens);
      day.cachedWriteTokens += finiteNonNeg(rec.cachedWriteTokens);
      day.outputTokens += finiteNonNeg(rec.outputTokens);
      day.totalTokens += usageRecordTotal(rec);
      const dayField = `${meta.category}Tokens`;
      day[dayField] = finiteNonNeg(day[dayField]) + usageRecordTotal(rec);
      dailyMap.set(dayKey, day);
    }
    finalizeUsageBucket(total, totalSessions);
    const byModel = [...modelMap.values()]
      .map((m) => finalizeModelRow(m, modelSessions.get(m.model)))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.todayTokens - a.todayTokens);
    const byWorkspace = finalizeWorkspaceRows(wsMap, wsSessions, wsModelMaps);

    const daily = [];
    for (let i = 29; i >= 0; i -= 1) {
      const d = new Date(now);
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - i);
      const key = localUsageDateKey(d.getTime());
      daily.push(dailyMap.get(key) || {
        date: key, turns: 0, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0,
        outputTokens: 0, totalTokens: 0, antigravityTokens: 0, kimiTokens: 0, otherTokens: 0,
      });
    }

    const aggregateModels = (rows) => {
      const bucket = emptyUsageBucket();
      const sessionIds = new Set();
      for (const m of rows) {
        for (const key of [
          'turns', 'inputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'outputTokens', 'totalTokens',
          'todayTurns', 'todayInputTokens', 'todayCachedReadTokens', 'todayCachedWriteTokens', 'todayOutputTokens', 'todayTokens',
          'weekTurns', 'weekInputTokens', 'weekCachedReadTokens', 'weekCachedWriteTokens', 'weekOutputTokens', 'weekTokens',
          'monthTurns', 'monthInputTokens', 'monthCachedReadTokens', 'monthCachedWriteTokens', 'monthOutputTokens', 'monthTokens',
        ]) {
          bucket[key] += finiteNonNeg(m[key]);
        }
        const mSess = modelSessions.get(m.model);
        if (mSess) {
          for (const sid of mSess) sessionIds.add(sid);
        }
      }
      return { ...finalizeUsageBucket(bucket, sessionIds), byModel: rows };
    };
    const antigravity = aggregateModels(byModel.filter((m) => m.category === 'antigravity'));
    const kimi = aggregateModels(byModel.filter((m) => m.category === 'kimi'));
    const other = aggregateModels(byModel.filter((m) => m.category === 'other'));

    const byProvider = {};
    for (const prov of (settings.customProviders || [])) {
      if (!prov?.id) continue;
      const provNameLow = String(prov.name || '').trim().toLowerCase();
      const rows = byModel.filter((m) => (
        m.providerId === prov.id
        || (Array.isArray(m.providerIds) && m.providerIds.includes(prov.id))
        || (!m.providerId && (!Array.isArray(m.providerIds) || m.providerIds.length === 0)
          && provNameLow && String(m.providerName || '').trim().toLowerCase() === provNameLow)
      ));
      byProvider[prov.id] = aggregateModels(rows);
    }

    return {
      ...total,
      todayDate: todayKey,
      byModel,
      byWorkspace,
      daily,
      antigravity,
      kimi,
      other,
      byProvider,
    };
  }

  function buildTokenUsageRange(startKey, endKey, opts = {}) {
    const validKey = (key) => {
      const m = String(key || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) return null;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
      return localUsageDateKey(d.getTime()) === key ? d : null;
    };
    const startDate = validKey(startKey);
    const endDate = validKey(endKey);
    if (!startDate || !endDate || startKey > endKey) return null;
    const startTs = startDate.getTime();
    const nextAfterEnd = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() + 1, 0, 0, 0, 0);
    const endTs = nextAfterEnd.getTime();
    if (endTs - startTs > 3660 * 86400000) return null;
    const rawWs = String(opts?.workspace || '').trim();
    const filterWsKey = rawWs && rawWs !== 'all'
      ? ((rawWs === '__unassigned__' || rawWs.toLowerCase().startsWith('name:')) ? rawWs.toLowerCase() : workspaceKey(rawWs))
      : '';
    const total = emptyUsageBucket();
    const sessions = new Set();
    const dailyMap = new Map();
    const dailyTurnKeys = new Map();
    const modelMap = new Map();
    const modelSessions = new Map();
    const wsMap = new Map();
    const wsSessions = new Map();
    const wsModelMaps = new Map();
    // 面板"今日消耗"卡片读的是 today* 字段：必须传真实今日日期，传空串会恒为 0
    const rangeTodayKey = localUsageDateKey(Date.now());
    for (const rec of tokenUsageState.records) {
      if (rec.ts < startTs || rec.ts >= endTs) continue;
      const meta = usageModelMeta(rec.model, rec);
      // byWorkspace 保留时间范围内全部工作区（供界面工作区下拉切换器使用），不受 filterWsKey 过滤
      accumulateWorkspaceRecord(wsMap, wsSessions, wsModelMaps, rec, meta, rangeTodayKey);
      if (filterWsKey) {
        const recWsKey = resolveRecordWorkspaceKey(rec);
        if (recWsKey !== filterWsKey) continue;
      }
      addRecordToUsageBucket(total, rec, rangeTodayKey);
      if (rec.sessionId) sessions.add(rec.sessionId);
      accumulateModelRecord(modelMap, modelSessions, rec, meta, rangeTodayKey);
      const key = localUsageDateKey(rec.ts);
      const day = dailyMap.get(key) || {
        date: key, turns: 0, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0,
        outputTokens: 0, totalTokens: 0, antigravityTokens: 0, kimiTokens: 0, otherTokens: 0,
      };
      let dKeys = dailyTurnKeys.get(key);
      if (!dKeys) { dKeys = new Set(); dailyTurnKeys.set(key, dKeys); }
      const tKey = resolveRecordTurnKey(rec);
      if (!dKeys.has(tKey)) { dKeys.add(tKey); day.turns += 1; }
      day.inputTokens += finiteNonNeg(rec.inputTokens);
      day.cachedReadTokens += finiteNonNeg(rec.cachedReadTokens);
      day.cachedWriteTokens += finiteNonNeg(rec.cachedWriteTokens);
      day.outputTokens += finiteNonNeg(rec.outputTokens);
      day.totalTokens += usageRecordTotal(rec);
      const dayField = `${meta.category}Tokens`;
      day[dayField] = finiteNonNeg(day[dayField]) + usageRecordTotal(rec);
      dailyMap.set(key, day);
    }
    finalizeUsageBucket(total, sessions);
    const daily = [];
    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate(), 12, 0, 0, 0);
    const endNoon = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate(), 12, 0, 0, 0).getTime();
    while (cursor.getTime() <= endNoon) {
      const key = localUsageDateKey(cursor.getTime());
      daily.push(dailyMap.get(key) || {
        date: key, turns: 0, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0,
        outputTokens: 0, totalTokens: 0, antigravityTokens: 0, kimiTokens: 0, otherTokens: 0,
      });
      cursor.setDate(cursor.getDate() + 1);
    }
    const byModel = [...modelMap.values()]
      .map((m) => finalizeModelRow(m, modelSessions.get(m.model)))
      .sort((a, b) => b.totalTokens - a.totalTokens);
    const byWorkspace = finalizeWorkspaceRows(wsMap, wsSessions, wsModelMaps);
    return { start: startKey, end: endKey, workspace: rawWs || '', ...total, daily, byModel, byWorkspace };
  }


  return {
    loadTokenUsageLedger,
    persistTokenUsageLedger,
    usageModelMeta,
    emptyUsageBucket,
    usageRecordTotal,
    recordTokenUsage,
    backfillMissingRecordCwds,
    assignWorkspaceCwdToSessions,
    renameWorkspaceCwd,
    importHistoricalTokenUsage,
    buildGatewayUsageStats,
    buildTokenUsageRange,
    exportTokenUsageForSync,
    mergeExternalTokenRecords,
    addTokenChangeListener,
  };
}
