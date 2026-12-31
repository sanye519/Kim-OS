import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHttpRouter } from './http-router.mjs';
import { json } from './proxy-http.mjs';
import { canonicalLocalPath, isInsideRootPath } from './routes-fs-attachments.mjs';
import { resolveRealPath } from './fs-attachment-utils.mjs';
import { collectAgyRevertSnapshotSids } from './contracts.mjs';

function normComparePath(rawPath, platform = process.platform) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathMod.resolve(s);
  const rootLen = platform === 'win32' ? 3 : 1;
  const trimmed = resolved.length > rootLen ? resolved.replace(/[\\/]+$/, '') : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSameOrSubPath(childPath, parentPath, platform = process.platform) {
  const c = normComparePath(childPath, platform);
  const p = normComparePath(parentPath, platform);
  if (!c || !p) return false;
  if (c === p) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

/**
 * Pure safety guard preventing permanent disk deletion of OS roots, home dirs,
 * critical user/system folders, or the running app / data directory.
 */
export function getProtectedWorkspaceDeleteReason(rawTarget, {
  rootDir = '',
  dataDir = '',
  homeDir = os.homedir(),
  tempDir = os.tmpdir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const raw = String(rawTarget || '').trim();
  if (!raw) return '无效的目录路径';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const target = pathMod.resolve(raw);
  if (pathMod.dirname(target) === target) {
    return '禁止删除磁盘根目录或系统根目录';
  }
  const targetNorm = normComparePath(target, platform);
  const expandIfCurrentPlatform = (p) => (p && platform === process.platform ? resolveRealPath(p) : '');
  const tempCandidates = [...new Set([tempDir, expandIfCurrentPlatform(tempDir)].filter(Boolean))];
  for (const td of tempCandidates) {
    if (targetNorm === normComparePath(td, platform)) {
      return '禁止删除系统临时目录';
    }
  }
  const isChildOfTemp = tempCandidates.some((td) => {
    const tdNorm = normComparePath(td, platform);
    return Boolean(tdNorm && targetNorm !== tdNorm && isSameOrSubPath(target, td, platform));
  });

  if (rootDir) {
    const rootCandidates = [...new Set([rootDir, expandIfCurrentPlatform(rootDir)].filter(Boolean))];
    if (rootCandidates.some((rd) => (
      normComparePath(rd, platform) === targetNorm
      || isSameOrSubPath(rd, target, platform)
      || (!isChildOfTemp && isSameOrSubPath(target, rd, platform))
    ))) {
      return '禁止删除当前反重力工作台运行目录或其内部子目录';
    }
  }
  if (dataDir) {
    const dataCandidates = [...new Set([dataDir, expandIfCurrentPlatform(dataDir)].filter(Boolean))];
    if (dataCandidates.some((dd) => (
      normComparePath(dd, platform) === targetNorm
      || isSameOrSubPath(dd, target, platform)
      || isSameOrSubPath(target, dd, platform)
    ))) {
      return '禁止删除工作台数据目录';
    }
  }

  if (homeDir) {
    const homeCandidates = [...new Set([homeDir, expandIfCurrentPlatform(homeDir)].filter(Boolean))];
    for (const hd of homeCandidates) {
      const homeNorm = normComparePath(hd, platform);
      if (targetNorm === homeNorm || isSameOrSubPath(hd, target, platform)) {
        return '禁止删除用户主目录或其上级系统目录';
      }
      const exactProtectedHomeChildren = [
        'Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music',
        'Favorites', 'Links', 'Contacts', 'Saved Games', 'Searches', 'OneDrive',
      ];
      for (const sub of exactProtectedHomeChildren) {
        if (targetNorm === normComparePath(pathMod.join(hd, sub), platform)) {
          return `禁止删除系统默认目录「${sub}」（可删除其中的具体项目子目录）`;
        }
      }
      const subtreeProtectedHomeChildren = [
        'AppData', 'Application Data', 'Library',
        '.gemini', '.ssh', '.gnupg', '.config', '.opencode', '.pi', '.claude', '.cursor',
      ];
      for (const sub of subtreeProtectedHomeChildren) {
        if (!isChildOfTemp && isSameOrSubPath(target, pathMod.join(hd, sub), platform)) {
          return '禁止删除系统配置或凭据相关目录';
        }
      }
    }
  }

  if (platform === 'win32') {
    const sysDrive = String(env?.SystemDrive || 'C:').replace(/[\\/]+$/, '') + '\\';
    const sysSubtrees = [
      env?.SystemRoot || pathMod.join(sysDrive, 'Windows'),
      env?.ProgramFiles || pathMod.join(sysDrive, 'Program Files'),
      env?.['ProgramFiles(x86)'] || pathMod.join(sysDrive, 'Program Files (x86)'),
      env?.ProgramData || pathMod.join(sysDrive, 'ProgramData'),
    ].filter(Boolean);
    for (const sysDir of sysSubtrees) {
      if (!isChildOfTemp && isSameOrSubPath(target, sysDir, platform)) {
        return '禁止删除 Windows 系统或程序目录';
      }
    }
    if (targetNorm === normComparePath(pathMod.join(sysDrive, 'Users'), platform)) {
      return '禁止删除系统用户根目录';
    }
  } else {
    const exactBlocked = ['/Users', '/home', '/root', '/Applications', '/opt', '/var', '/tmp'];
    for (const d of exactBlocked) {
      if (targetNorm === normComparePath(d, platform)) {
        return '禁止删除系统级根目录';
      }
    }
    const subtreeBlocked = ['/bin', '/sbin', '/usr', '/etc', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/run', '/System', '/Library'];
    for (const d of subtreeBlocked) {
      if (isSameOrSubPath(target, d, platform)) {
        return '禁止删除系统核心目录';
      }
    }
  }

  return '';
}

const WIN_RESERVED_DIR_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

/**
 * Validate a target directory basename before renaming a workspace folder on disk.
 * Returns { ok: true, name } or { ok: false, error }.
 */
export function validateWorkspaceFolderName(rawName, platform = process.platform) {
  const name = String(rawName || '').trim();
  if (!name) return { ok: false, error: '文件夹名称不能为空' };
  if (name.length > 120) return { ok: false, error: '文件夹名称过长（最多 120 个字符）' };
  if (name === '.' || name === '..') return { ok: false, error: '不能使用 . 或 .. 作为文件夹名称' };
  if (/[\\/\x00-\x1f]/.test(name)) return { ok: false, error: '文件夹名称不能包含路径分隔符或控制字符' };
  if (platform === 'win32') {
    if (/[<>:"|?*]/.test(name)) return { ok: false, error: '文件夹名称不能包含 < > : " | ? * 等非法字符' };
    if (/[. ]$/.test(name)) return { ok: false, error: 'Windows 文件夹名称不能以空格或点结尾' };
    if (WIN_RESERVED_DIR_NAME_RE.test(name)) return { ok: false, error: `「${name}」是 Windows 系统保留名称，请换一个名称` };
  }
  return { ok: true, name };
}

function rewriteWorkspacePathPrefix(rawPath, oldTarget, newTarget, platform = process.platform) {
  const s = String(rawPath || '').trim();
  if (!s) return s;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathMod.resolve(s);
  const oldNorm = normComparePath(oldTarget, platform);
  const resNorm = normComparePath(resolved, platform);
  if (resNorm === oldNorm) return newTarget;
  if (isSameOrSubPath(resolved, oldTarget, platform)) {
    const rel = pathMod.relative(oldTarget, resolved);
    if (rel && !rel.startsWith('..') && !pathMod.isAbsolute(rel)) {
      return pathMod.join(newTarget, rel);
    }
  }
  return s;
}

export function createWorkspaceRoutes(deps = {}) {
  const domains = deps?.domains || null;
  const cfg = domains?.config || deps;
  const sess = domains?.sessions || deps;
  const rt = domains?.runtime || deps;
  const led = domains?.ledger || deps;

  const {
    ROOT_DIR = '',
    DATA_DIR = '',
    SESSIONS_DIR,
    validCwd,
    log,
    settings,
    saveSettings,
    publicSettings = null,
  } = cfg;
  const {
    panelSessions,
    dirtySessionIds,
    deletedSessionIds,
    scheduleSaveSessions,
    notifySessionsListChanged,
    purgeAgyConversation,
  } = sess;
  const {
    releaseAgentsForWorkspace = () => 0,
    abortActiveTurn,
    isSessionTaskBusy,
    gitWorktree,
    stopSubagent,
    turnCheckpoint = null,
  } = rt;
  const { tokenLedger = null } = led;
  const assignTokenUsageWorkspace = deps?.assignTokenUsageWorkspace
    || ((sessionIds, cwd) => tokenLedger?.assignWorkspaceCwdToSessions?.(sessionIds, cwd) || 0);
  const renameTokenUsageWorkspace = deps?.renameTokenUsageWorkspace
    || ((oldCwd, newCwd) => tokenLedger?.renameWorkspaceCwd?.(oldCwd, newCwd) || 0);

  const isKnownWorkspaceTarget = (target) => {
    const tNorm = normComparePath(target);
    if (!tNorm) return false;
    const candidates = [settings.cwd, ...(settings.workspaces || [])];
    for (const s of panelSessions.values()) {
      if (s?.cwd) candidates.push(s.cwd);
      if (s?.worktree?.originCwd) candidates.push(s.worktree.originCwd);
    }
    return candidates.some((c) => c && normComparePath(c) === tNorm);
  };

  const collectWorkspaceSessions = (target) => {
    const matched = [];
    for (const s of panelSessions.values()) {
      const sCwd = s?.cwd ? path.resolve(String(s.cwd)) : '';
      const origCwd = s?.worktree?.originCwd ? path.resolve(String(s.worktree.originCwd)) : '';
      if ((sCwd && isInsideRootPath(sCwd, target)) || (origCwd && isInsideRootPath(origCwd, target))) {
        matched.push(s);
      }
    }
    return matched;
  };

  const collectExactWorkspaceSessions = (target) => {
    const tNorm = normComparePath(target);
    if (!tNorm) return [];
    const matched = [];
    for (const s of panelSessions.values()) {
      const origin = s?.worktree?.originCwd || s?.cwd || '';
      if (origin && normComparePath(origin) === tNorm) matched.push(s);
    }
    return matched;
  };

  const releaseWorkspaceHandles = async (target, matched, reason = 'workspace_deleted') => {
    let hadActiveHandles = false;
    for (const s of matched) {
      if (isSessionTaskBusy(s)) {
        hadActiveHandles = true;
        try { abortActiveTurn(s, reason); } catch { /* ignore */ }
      }
      for (const [, sub] of (s.subagents || [])) {
        if (sub.status === 'running') {
          hadActiveHandles = true;
          stopSubagent?.(s, sub.id, reason === 'workspace_renamed' ? '工作区已重命名' : '工作区已彻底删除');
          if (sub._promise) {
            await Promise.race([sub._promise.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
          }
        }
      }
      if (s.agent && s.sid) {
        hadActiveHandles = true;
        try { await s.agent.conn.agent.request('session/close', { sessionId: s.sid }, { timeout: 4000 }); } catch { /* ignore */ }
      }
    }
    const releasedAgents = Number(releaseAgentsForWorkspace(target) || 0);
    if (hadActiveHandles || releasedAgents > 0) {
      await new Promise((r) => setTimeout(r, 320));
    }
  };

  const router = createHttpRouter({ prefix: '/api/workspaces/' });

  router
    .post('/api/workspaces/rename', async ({ res, body: b }) => {
      const rawCwd = String(b.cwd || '').trim();
      if (!rawCwd) return json(res, 400, { error: '缺少工作区路径' });
      const checkName = validateWorkspaceFolderName(b.name);
      if (!checkName.ok) return json(res, 400, { error: checkName.error });
      const newName = checkName.name;

      const oldTarget = path.resolve(rawCwd);
      const realTarget = canonicalLocalPath(rawCwd);
      if (!realTarget) return json(res, 400, { error: '不支持的路径写法' });
      if (!isKnownWorkspaceTarget(oldTarget)) {
        return json(res, 403, { error: '只能重命名已添加到工作区的项目目录' });
      }
      const protectedReason = getProtectedWorkspaceDeleteReason(oldTarget, { rootDir: ROOT_DIR, dataDir: DATA_DIR })
        || getProtectedWorkspaceDeleteReason(realTarget, { rootDir: ROOT_DIR, dataDir: DATA_DIR });
      if (protectedReason) {
        const msg = protectedReason
          .replace(/删除/g, '重命名')
          .replace('当前反重力工作台运行目录', '当前 Kim OS 工作台运行目录');
        return json(res, 403, { error: `${msg}（其他普通项目文件夹可正常同步修改真实目录名）` });
      }

      try {
        const lst = fs.lstatSync(oldTarget);
        if (!lst.isDirectory()) return json(res, 400, { error: '目标路径不是本地文件夹' });
      } catch (e) {
        if (e?.code === 'ENOENT') return json(res, 404, { error: '原项目文件夹不存在，无法重命名' });
        return json(res, 500, { error: '无法检查项目文件夹：' + e.message });
      }

      const parentDir = path.dirname(oldTarget);
      const newTarget = path.join(parentDir, newName);
      const samePathExact = oldTarget === newTarget;
      const sameCaseInsensitive = normComparePath(oldTarget) === normComparePath(newTarget);

      if (samePathExact) {
        // 文件夹本身已是该名称，清除旧的显示别名即可
        const nextNames = { ...(settings.workspaceNames || {}) };
        let namesChanged = false;
        for (const key of Object.keys(nextNames)) {
          if (key && normComparePath(key) === normComparePath(oldTarget)) {
            delete nextNames[key];
            namesChanged = true;
          }
        }
        if (namesChanged) {
          settings.workspaceNames = nextNames;
          saveSettings();
          notifySessionsListChanged();
        }
        return json(res, 200, {
          ok: true,
          oldPath: oldTarget,
          newPath: newTarget,
          folderName: newName,
          renamedOnDisk: false,
          updatedSessions: [],
          settings: typeof publicSettings === 'function' ? publicSettings() : undefined,
        });
      }

      if (!sameCaseInsensitive && fs.existsSync(newTarget)) {
        return json(res, 409, { error: `同级目录下已存在「${newName}」，请换一个名称` });
      }

      const matched = collectWorkspaceSessions(oldTarget);
      if (matched.some((s) => isSessionTaskBusy(s))) {
        return json(res, 409, { error: '该项目有正在运行中的会话，请先停止后再重命名文件夹' });
      }

      await releaseWorkspaceHandles(oldTarget, matched, 'workspace_renamed');

      const renameWithRetry = async (src, dst) => {
        let lastErr = null;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try {
            fs.renameSync(src, dst);
            return;
          } catch (e) {
            lastErr = e;
            if (!/EBUSY|EPERM|EACCES/i.test(String(e?.code || ''))) break;
            await new Promise((r) => setTimeout(r, 140));
          }
        }
        throw lastErr;
      };

      try {
        if (sameCaseInsensitive && process.platform === 'win32') {
          const tmpTarget = path.join(parentDir, `.agy-rename-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
          await renameWithRetry(oldTarget, tmpTarget);
          try {
            await renameWithRetry(tmpTarget, newTarget);
          } catch (e2) {
            try { await renameWithRetry(tmpTarget, oldTarget); } catch { /* ignore */ }
            throw e2;
          }
        } else {
          await renameWithRetry(oldTarget, newTarget);
        }
      } catch (e) {
        log('[workspace:rename:err]', oldTarget, '->', newTarget, e?.message || e);
        const busyHint = /EBUSY|EPERM|EACCES/i.test(String(e?.code || e?.message || ''))
          ? '（可能正被终端、编辑器或其他程序占用，请先关闭后重试）'
          : '';
        return json(res, 409, { error: `重命名本地文件夹失败${busyHint}：${e?.message || e}` });
      }

      // 同步迁移所有会话与设置中的旧目录路径
      const rewrite = (p) => rewriteWorkspacePathPrefix(p, oldTarget, newTarget);
      const updatedSessionIds = [];
      for (const s of matched) {
        let touched = false;
        if (s.cwd) {
          const nextCwd = rewrite(s.cwd);
          if (nextCwd !== s.cwd) { s.cwd = nextCwd; touched = true; }
        }
        if (s.worktree?.originCwd) {
          const nextOrig = rewrite(s.worktree.originCwd);
          if (nextOrig !== s.worktree.originCwd) { s.worktree.originCwd = nextOrig; touched = true; }
        }
        if (Array.isArray(s.additionalDirs) && s.additionalDirs.length) {
          const nextDirs = s.additionalDirs.map(rewrite);
          if (nextDirs.some((d, i) => d !== s.additionalDirs[i])) {
            s.additionalDirs = nextDirs;
            touched = true;
          }
        }
        if (touched) {
          s.agent = null;
          s.sid = null;
          s._appliedModel = null;
          s._appliedWireModel = null;
          s._appliedThought = null;
          if (s.events?.length > 0 || Number(s._turnsCount || 0) > 0) {
            s._needsContextReplay = true;
          }
          s.updatedAt = Date.now();
          dirtySessionIds.add(s.id);
          updatedSessionIds.push(s.id);
        }
      }

      if (settings.cwd) settings.cwd = rewrite(settings.cwd);
      if (Array.isArray(settings.workspaces)) {
        const seen = new Set();
        const nextWs = [];
        for (const w of settings.workspaces) {
          const nw = rewrite(w);
          const k = normComparePath(nw);
          if (nw && k && !seen.has(k)) {
            seen.add(k);
            nextWs.push(nw);
          }
        }
        settings.workspaces = nextWs;
      }
      if (Array.isArray(settings.hiddenWorkspaces)) {
        const seen = new Set();
        settings.hiddenWorkspaces = settings.hiddenWorkspaces
          .map(rewrite)
          .filter((h) => {
            const k = normComparePath(h);
            if (!h || !k || seen.has(k)) return false;
            seen.add(k);
            return true;
          });
      }
      if (Array.isArray(settings.archivedWorkspaces)) {
        settings.archivedWorkspaces = settings.archivedWorkspaces.map((a) => {
          if (typeof a === 'string') return rewrite(a);
          if (a && typeof a === 'object' && a.cwd) return { ...a, cwd: rewrite(a.cwd) };
          return a;
        });
      }
      const nextNames = {};
      for (const [k, v] of Object.entries(settings.workspaceNames || {})) {
        if (!k || !v) continue;
        // 被重命名的根目录本身去掉旧显示别名，直接以真实新文件夹名展示；子路径别名同步改写
        if (normComparePath(k) === normComparePath(oldTarget) || normComparePath(k) === normComparePath(newTarget)) {
          continue;
        }
        nextNames[rewrite(k)] = v;
      }
      settings.workspaceNames = nextNames;
      if (settings.workspacePrefs && typeof settings.workspacePrefs === 'object') {
        const nextPrefs = {};
        for (const [k, pref] of Object.entries(settings.workspacePrefs)) {
          if (!k || !pref || typeof pref !== 'object') continue;
          const nk = rewrite(k);
          const nextAdd = Array.isArray(pref.additionalDirs)
            ? pref.additionalDirs.map(rewrite)
            : pref.additionalDirs;
          nextPrefs[nk] = { ...pref, ...(Array.isArray(nextAdd) ? { additionalDirs: nextAdd } : {}) };
        }
        settings.workspacePrefs = nextPrefs;
      }

      if (typeof renameTokenUsageWorkspace === 'function') {
        try { renameTokenUsageWorkspace(oldTarget, newTarget); } catch { /* ignore */ }
      }

      saveSettings();
      if (updatedSessionIds.length) scheduleSaveSessions();
      notifySessionsListChanged();
      log('[workspace:rename]', oldTarget, '->', newTarget, 'updatedSessions=', updatedSessionIds.length);
      return json(res, 200, {
        ok: true,
        oldPath: oldTarget,
        newPath: newTarget,
        folderName: newName,
        renamedOnDisk: true,
        updatedSessions: updatedSessionIds,
        settings: typeof publicSettings === 'function' ? publicSettings() : undefined,
      });
    }, { parseBody: true, silentBody: true })
    .post('/api/workspaces/archive', ({ res, body: b }) => {
      const rawCwd = String(b.cwd || '').trim();
      if (!rawCwd) return json(res, 400, { error: '缺少工作区路径' });
      const target = path.resolve(rawCwd);
      const normTarget = normComparePath(target);
      const archived = b.archived !== false;
      const nowIso = new Date().toISOString();
      const prevArch = Array.isArray(settings.archivedWorkspaces) ? settings.archivedWorkspaces : [];
      const entryKey = (item) => {
        const c = typeof item === 'string' ? item : item?.cwd;
        return c ? normComparePath(c) : '';
      };

      if (archived) {
        const existing = prevArch.find((a) => entryKey(a) === normTarget);
        const archivedAt = (typeof existing === 'object' && existing?.archivedAt) ? existing.archivedAt : nowIso;
        settings.archivedWorkspaces = [
          ...prevArch.filter((a) => entryKey(a) && entryKey(a) !== normTarget),
          { cwd: target, archivedAt },
        ];
        settings.hiddenWorkspaces = (settings.hiddenWorkspaces || []).filter((h) => !h || normComparePath(h) !== normTarget);

        const archivedSessionIds = [];
        if (b.archiveSessions === true) {
          for (const s of collectExactWorkspaceSessions(target)) {
            if (!s.archived) {
              s.archived = true;
              s.archivedAt = nowIso;
              s.updatedAt = Date.now();
              dirtySessionIds.add(s.id);
              archivedSessionIds.push(s.id);
            }
          }
        }
        if (settings.cwd && normComparePath(settings.cwd) === normTarget) {
          const archivedKeys = new Set(settings.archivedWorkspaces.map(entryKey));
          const hiddenKeys = new Set((settings.hiddenWorkspaces || []).map((h) => normComparePath(h)));
          const fallbackWs = (settings.workspaces || []).find((w) => {
            const wk = normComparePath(w);
            return wk && !archivedKeys.has(wk) && !hiddenKeys.has(wk) && validCwd(w);
          });
          if (fallbackWs) settings.cwd = fallbackWs;
        }
        saveSettings();
        if (archivedSessionIds.length) scheduleSaveSessions();
        notifySessionsListChanged();
        log('[workspace:archive]', target, 'archivedSessions=', archivedSessionIds.length);
        return json(res, 200, {
          ok: true,
          cwd: target,
          archived: true,
          archivedAt,
          archivedSessionIds,
          settings: typeof publicSettings === 'function' ? publicSettings() : undefined,
        });
      }

      settings.archivedWorkspaces = prevArch.filter((a) => entryKey(a) && entryKey(a) !== normTarget);
      settings.hiddenWorkspaces = (settings.hiddenWorkspaces || []).filter((h) => !h || normComparePath(h) !== normTarget);
      if (validCwd(target) && !(settings.workspaces || []).some((w) => normComparePath(w) === normTarget)) {
        settings.workspaces = [...(settings.workspaces || []), target];
      }
      const restoredSessionIds = [];
      if (b.restoreSessions === true) {
        for (const s of collectExactWorkspaceSessions(target)) {
          if (s.archived) {
            s.archived = false;
            s.archivedAt = null;
            s.updatedAt = Date.now();
            dirtySessionIds.add(s.id);
            restoredSessionIds.push(s.id);
          }
        }
      }
      saveSettings();
      if (restoredSessionIds.length) scheduleSaveSessions();
      notifySessionsListChanged();
      log('[workspace:unarchive]', target, 'restoredSessions=', restoredSessionIds.length);
      return json(res, 200, {
        ok: true,
        cwd: target,
        archived: false,
        restoredSessionIds,
        settings: typeof publicSettings === 'function' ? publicSettings() : undefined,
      });
    }, { parseBody: true, silentBody: true })
    .post('/api/workspaces/delete', async ({ res, body: b }) => {
      const rawCwd = String(b.cwd || '').trim();
      if (!rawCwd) return json(res, 400, { error: '缺少工作区路径' });
      if (b.confirm !== true) return json(res, 400, { error: '缺少彻底删除二次确认标记' });
      const target = path.resolve(rawCwd);
      const realTarget = canonicalLocalPath(rawCwd);
      if (!realTarget) return json(res, 400, { error: '不支持的路径写法' });
      if (!isKnownWorkspaceTarget(target)) {
        return json(res, 403, { error: '只能删除已添加到工作区的项目目录' });
      }
      const protectedReason = getProtectedWorkspaceDeleteReason(target, { rootDir: ROOT_DIR, dataDir: DATA_DIR })
        || getProtectedWorkspaceDeleteReason(realTarget, { rootDir: ROOT_DIR, dataDir: DATA_DIR });
      if (protectedReason) {
        return json(res, 403, { error: protectedReason });
      }

      let existsOnDisk = false;
      try {
        const lst = fs.lstatSync(target);
        existsOnDisk = true;
        if (!lst.isDirectory() && !lst.isSymbolicLink()) {
          return json(res, 400, { error: '目标路径不是文件夹' });
        }
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          return json(res, 500, { error: '无法检查目标目录：' + e.message });
        }
      }

      const matched = collectWorkspaceSessions(target);
      // 1) Stop running turns, subagents and ACP sessions inside this workspace first
      await releaseWorkspaceHandles(target, matched, 'workspace_deleted');

      // 2) Delete folder on disk BEFORE deleting session records so EBUSY failure doesn't half-wipe state
      if (existsOnDisk) {
        try {
          fs.rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
        } catch (e) {
          log('[workspace:delete:err]', target, e?.message || e);
          const busyHint = /EBUSY|EPERM|EACCES/i.test(String(e?.code || e?.message || ''))
            ? '（可能正被终端、编辑器或其他程序占用，请先关闭后重试）'
            : '';
          return json(res, 409, { error: `彻底删除本地文件夹失败${busyHint}：${e?.message || e}` });
        }
      }

      // 3) Purge associated sessions, media, worktrees & conversations
      // 删会话前先把未归属的用量记录固定到该工作区，避免删除后永久变成「未归属工作区」
      if (matched.length) {
        if (typeof assignTokenUsageWorkspace === 'function') {
          try { assignTokenUsageWorkspace(matched.map((s) => s.id), target); } catch { /* ignore */ }
        }
      }
      const removedSessionIds = [];
      for (const s of matched) {
        removedSessionIds.push(s.id);
        panelSessions.delete(s.id);
        deletedSessionIds.add(s.id);
        dirtySessionIds.delete(s.id);
        for (const [, done] of (s.asks || [])) {
          try { done(''); } catch { /* ignore */ }
        }
        s.asks?.clear?.();
        const mediaDir = path.join(SESSIONS_DIR, `${s.id}.media`);
        try { if (fs.existsSync(mediaDir)) fs.rmSync(mediaDir, { recursive: true, force: true }); } catch { /* ignore */ }
        if (s.sid) {
          try { purgeAgyConversation(s.sid); } catch { /* ignore */ }
        }
        for (const snapSid of collectAgyRevertSnapshotSids(s.events, { excludeSids: [s.sid] })) {
          try { purgeAgyConversation(snapSid); } catch { /* ignore */ }
        }
        if (s.worktree && gitWorktree) {
          await gitWorktree.removeSessionWorktree(s.worktree, { deleteBranch: true, force: true }).catch(() => {});
        }
        turnCheckpoint?.deleteSessionCheckpoints(s.id);
        for (const w of (s.sse || [])) {
          try { w({ t: 'closed' }); } catch { /* ignore */ }
        }
      }

      // 4) Remove workspace & aliases from settings
      settings.workspaces = (settings.workspaces || []).filter((w) => !w || !isInsideRootPath(path.resolve(String(w)), target));
      const nextNames = { ...(settings.workspaceNames || {}) };
      for (const key of Object.keys(nextNames)) {
        if (key && isInsideRootPath(path.resolve(String(key)), target)) {
          delete nextNames[key];
        }
      }
      settings.workspaceNames = nextNames;
      if (settings.workspacePrefs && typeof settings.workspacePrefs === 'object') {
        const nextPrefs = { ...settings.workspacePrefs };
        for (const key of Object.keys(nextPrefs)) {
          if (key && isInsideRootPath(path.resolve(String(key)), target)) {
            delete nextPrefs[key];
          }
        }
        settings.workspacePrefs = nextPrefs;
      }
      settings.hiddenWorkspaces = (settings.hiddenWorkspaces || []).filter((h) => !h || !isInsideRootPath(path.resolve(String(h)), target));
      settings.archivedWorkspaces = (settings.archivedWorkspaces || []).filter((a) => {
        const c = typeof a === 'string' ? a : a?.cwd;
        return c && !isInsideRootPath(path.resolve(String(c)), target);
      });
      if (settings.cwd && isInsideRootPath(path.resolve(String(settings.cwd)), target)) {
        const fallbackWs = (settings.workspaces || []).find((w) => w && validCwd(w));
        settings.cwd = fallbackWs || (ROOT_DIR && validCwd(ROOT_DIR) ? ROOT_DIR : os.homedir());
      }
      saveSettings();
      scheduleSaveSessions();
      notifySessionsListChanged();
      log('[workspace:delete]', target, 'removedSessions=', removedSessionIds.length, 'existedOnDisk=', existsOnDisk);
      return json(res, 200, {
        ok: true,
        deletedPath: target,
        existedOnDisk: existsOnDisk,
        removedSessions: removedSessionIds,
        settings: typeof publicSettings === 'function' ? publicSettings() : undefined,
      });
    }, { parseBody: true, silentBody: true });

  return { handleWorkspaceRoute: router.handle };
}
