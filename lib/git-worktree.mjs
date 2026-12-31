import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execGitRaw } from './util.mjs';

async function runGit(cwd, args, timeoutMs = 20000) {
  const { err, stdout, stderr } = await execGitRaw(cwd, args, { timeout: timeoutMs, quotePath: true });
  if (err) {
    const msg = String(stderr || stdout || err.message || 'git 命令执行失败').trim();
    const e = new Error(msg);
    e.code = err.code;
    e.stdout = String(stdout || '');
    e.stderr = String(stderr || '');
    throw e;
  }
  return { stdout: String(stdout || ''), stderr: String(stderr || '') };
}

function sanitizeBranchSegment(raw, fallback) {
  let s = String(raw || '').trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._/-]/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-/.]+|[-/.]+$/g, '');
  if (!s) s = fallback;
  return s.slice(0, 64);
}

export function createGitWorktreeService({ DATA_DIR, log }) {
  const WORKTREES_DIR = path.join(DATA_DIR, 'worktrees');

  async function inspectGitRepo(cwd) {
    const target = path.resolve(String(cwd || ''));
    if (!target || !fs.existsSync(target)) {
      return { isGit: false, repoRoot: '', branch: '', dirty: false };
    }
    try {
      const top = await runGit(target, ['rev-parse', '--show-toplevel'], 8000);
      const repoRoot = path.resolve(top.stdout.trim());
      let branch = '';
      try {
        const br = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 6000);
        branch = br.stdout.trim();
      } catch { /* detached or empty */ }
      let dirty = false;
      try {
        const st = await runGit(repoRoot, ['status', '--porcelain'], 8000);
        dirty = st.stdout.trim().length > 0;
      } catch { /* ignore */ }
      return { isGit: true, repoRoot, branch: branch || 'HEAD', dirty };
    } catch {
      return { isGit: false, repoRoot: '', branch: '', dirty: false };
    }
  }

  async function createSessionWorktree({ repoCwd, branchName = '', baseRef = '' }) {
    const info = await inspectGitRepo(repoCwd);
    if (!info.isGit || !info.repoRoot) {
      const err = new Error('当前工作区不是 Git 仓库，无法创建独立分支工作树');
      err.statusCode = 400;
      throw err;
    }
    // Check that HEAD exists (at least one commit)
    try {
      await runGit(info.repoRoot, ['rev-parse', '--verify', 'HEAD'], 6000);
    } catch {
      const err = new Error('当前 Git 仓库尚无任何提交记录，请先完成首次 commit 再开启分支隔离');
      err.statusCode = 400;
      throw err;
    }

    fs.mkdirSync(WORKTREES_DIR, { recursive: true });
    let shortId = crypto.randomBytes(3).toString('hex');
    const repoSlug = path.basename(info.repoRoot).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 28) || 'repo';
    let wtPath = path.join(WORKTREES_DIR, `${repoSlug}-${shortId}`);
    for (let attempt = 0; attempt < 5 && fs.existsSync(wtPath); attempt++) {
      shortId = crypto.randomBytes(3).toString('hex');
      wtPath = path.join(WORKTREES_DIR, `${repoSlug}-${shortId}`);
    }
    const branch = branchName
      ? sanitizeBranchSegment(branchName, `agy/wt-${shortId}`)
      : `agy/wt-${shortId}`;
    const base = baseRef ? sanitizeBranchSegment(baseRef, 'HEAD') : (info.branch && info.branch !== 'HEAD' ? info.branch : 'HEAD');
    let baseSha = '';
    try {
      const shaRes = await runGit(info.repoRoot, ['rev-parse', '--verify', `${base}^{commit}`], 8000);
      baseSha = shaRes.stdout.trim();
    } catch { /* ignore */ }

    const args = ['worktree', 'add', '-b', branch, wtPath, base];
    try {
      await runGit(info.repoRoot, args, 30000);
    } catch (e) {
      // If branch already exists, retry with unique suffix
      if (/already exists/i.test(e.message)) {
        const retryBranch = `${branch}-${crypto.randomBytes(2).toString('hex')}`;
        await runGit(info.repoRoot, ['worktree', 'add', '-b', retryBranch, wtPath, base], 30000);
        return {
          originCwd: path.resolve(repoCwd),
          repoRoot: info.repoRoot,
          branch: retryBranch,
          branchCreated: true,
          baseBranch: info.branch || 'HEAD',
          baseSha,
          path: wtPath,
          createdAt: Date.now(),
        };
      }
      throw e;
    }

    log?.('[worktree:create]', branch, '->', wtPath);
    return {
      originCwd: path.resolve(repoCwd),
      repoRoot: info.repoRoot,
      branch,
      branchCreated: true,
      baseBranch: info.branch || 'HEAD',
      baseSha,
      path: wtPath,
      createdAt: Date.now(),
    };
  }

  async function getWorktreeStatus(wt) {
    if (!wt || !wt.path || !wt.repoRoot) {
      return { exists: false, clean: true, aheadCount: 0, changedFiles: [], diffStat: '', diffText: '' };
    }
    const exists = fs.existsSync(wt.path);
    if (!exists) {
      return {
        exists: false,
        branch: wt.branch,
        baseBranch: wt.baseBranch,
        originCwd: wt.originCwd,
        clean: true,
        aheadCount: 0,
        changedFiles: [],
        diffStat: '',
        diffText: '',
      };
    }

    const baseCompareRef = (wt.baseBranch && wt.baseBranch !== 'HEAD') ? wt.baseBranch : (wt.baseSha || 'HEAD');
    let mergeBase = baseCompareRef;
    if (baseCompareRef) {
      try {
        const mb = await runGit(wt.path, ['merge-base', baseCompareRef, 'HEAD'], 8000);
        if (mb.stdout.trim()) mergeBase = mb.stdout.trim();
      } catch { /* fallback to baseCompareRef */ }
    }

    let aheadCount = 0;
    try {
      const rev = await runGit(wt.path, ['rev-list', '--count', `${mergeBase}..HEAD`], 8000);
      aheadCount = Number(rev.stdout.trim()) || 0;
    } catch { /* ignore */ }

    const stRes = await runGit(wt.path, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], 10000);
    const changedFiles = [];
    const stParts = String(stRes.stdout || '').split('\0');
    for (let i = 0; i < stParts.length; i += 1) {
      const item = stParts[i];
      if (!item || item.length < 4) continue;
      const xy = item.slice(0, 2);
      const code = xy.trim() || 'M';
      const file = item.slice(3);
      if (file) changedFiles.push({ status: code, path: file });
      if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
        i += 1;
      }
    }

    // Also include committed-but-unmerged files if aheadCount > 0
    let committedFiles = [];
    if (aheadCount > 0) {
      try {
        const cf = await runGit(wt.path, ['-c', 'core.quotepath=false', 'diff', '--name-status', `${mergeBase}...HEAD`], 10000);
        for (const line of cf.stdout.split(/\r?\n/)) {
          const m = line.match(/^([A-Z0-9?]+)\s+(.+)$/);
          if (m) committedFiles.push({ status: m[1], path: m[2].trim(), committed: true });
        }
      } catch { /* ignore */ }
    }

    // Combined diff against exact fork point (merge-base) so new commits on baseBranch never pollute worktree diff
    let diffStat = '';
    let diffText = '';
    try {
      const ds = await runGit(wt.path, ['-c', 'core.quotepath=false', 'diff', '--stat', mergeBase], 10000);
      diffStat = ds.stdout.trim();
    } catch { /* ignore */ }
    try {
      const df = await runGit(wt.path, ['-c', 'core.quotepath=false', 'diff', mergeBase], 15000);
      diffText = df.stdout;
    } catch { /* ignore */ }

    // Append untracked files summary so user never misses newly created files
    const untracked = changedFiles.filter((f) => f.status === '??');
    if (untracked.length) {
      const extra = untracked.map((f) => `+++ 新增未追踪文件: ${f.path}`).join('\n');
      diffText = diffText ? `${diffText}\n\n${extra}` : extra;
    }

    const maxDiffChars = 120000;
    const truncated = diffText.length > maxDiffChars;
    if (truncated) diffText = diffText.slice(0, maxDiffChars) + '\n\n... [Diff 较长，已截断显示]';

    const mergedMap = new Map();
    for (const cf of committedFiles) mergedMap.set(cf.path, cf);
    for (const wf of changedFiles) mergedMap.set(wf.path, { ...wf, committed: false });

    return {
      exists: true,
      branch: wt.branch,
      baseBranch: wt.baseBranch,
      originCwd: wt.originCwd,
      path: wt.path,
      aheadCount,
      changedFiles: [...mergedMap.values()],
      uncommittedCount: changedFiles.length,
      clean: changedFiles.length === 0 && aheadCount === 0,
      diffStat,
      diffText,
      truncated,
    };
  }

  async function removeSessionWorktree(wt, { deleteBranch = true, force = false } = {}) {
    if (!wt || !wt.path || !wt.repoRoot) return { ok: true, removed: false };
    try {
      if (!force && fs.existsSync(wt.path)) {
        const st = await getWorktreeStatus(wt).catch(() => null);
        if (st?.exists && !st.clean) {
          return {
            ok: false,
            dirty: true,
            uncommittedCount: st.uncommittedCount,
            aheadCount: st.aheadCount,
            error: '隔离分支存在未提交或未合并的改动，已拒绝强制删除',
          };
        }
      }
      if (fs.existsSync(wt.repoRoot)) {
        const rmArgs = ['worktree', 'remove'];
        if (force) rmArgs.push('--force');
        rmArgs.push(wt.path);
        try {
          await runGit(wt.repoRoot, rmArgs, 20000);
        } catch (rmErr) {
          if (!force) {
            return { ok: false, dirty: true, error: rmErr?.message || '隔离分支存在未清理改动，无法删除' };
          }
          if (fs.existsSync(wt.path)) {
            fs.rmSync(wt.path, { recursive: true, force: true });
          }
          try { await runGit(wt.repoRoot, ['worktree', 'prune'], 10000); } catch { /* ignore */ }
        }
        if (deleteBranch && wt.branch && (wt.branchCreated || /^agy\//.test(wt.branch))) {
          try {
            await runGit(wt.repoRoot, ['branch', force ? '-D' : '-d', wt.branch], 10000);
          } catch { /* ignore */ }
        }
      } else if (fs.existsSync(wt.path)) {
        fs.rmSync(wt.path, { recursive: true, force: true });
      }
      log?.('[worktree:remove]', wt.branch || wt.path);
      return { ok: true, removed: true };
    } catch (e) {
      log?.('[worktree:remove-err]', e.message);
      return { ok: false, error: e.message };
    }
  }

  async function mergeWorktreeBack(wt, { commitMessage = '', cleanup = true } = {}) {
    if (!wt || !wt.path || !wt.repoRoot || !fs.existsSync(wt.path)) {
      const err = new Error('隔离分支工作树不存在或已清理');
      err.statusCode = 404;
      throw err;
    }

    // 1. Check whether there is any uncommitted work or ahead commits inside the worktree (read-only first)
    const wtSt = await runGit(wt.path, ['status', '--porcelain=v1'], 10000);
    const hasUncommitted = Boolean(wtSt.stdout.trim());
    const baseCompareRef = (wt.baseBranch && wt.baseBranch !== 'HEAD') ? wt.baseBranch : (wt.baseSha || 'HEAD');
    let aheadCount = 0;
    try {
      const rev = await runGit(wt.path, ['rev-list', '--count', `${baseCompareRef}..HEAD`], 8000);
      aheadCount = Number(rev.stdout.trim()) || 0;
    } catch { /* ignore */ }
    if (aheadCount === 0 && !hasUncommitted) {
      return { ok: true, merged: false, message: '隔离分支相对于主分支没有新改动' };
    }

    // 2. Verify main repository current branch matches expected target and working tree is clean BEFORE committing
    const mainBranchRes = await runGit(wt.repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 8000);
    const currentMainBranch = mainBranchRes.stdout.trim();
    if (!currentMainBranch || currentMainBranch === 'HEAD') {
      const err = new Error('主仓库当前处于游离 HEAD 状态，请先在主仓库切换到目标分支后再合并');
      err.statusCode = 409;
      throw err;
    }
    if (wt.baseBranch && wt.baseBranch !== 'HEAD' && currentMainBranch !== wt.baseBranch) {
      const err = new Error(`主仓库当前位于分支「${currentMainBranch}」，与隔离工作树创建时的原分支「${wt.baseBranch}」不一致，请先切回原分支后再合并`);
      err.statusCode = 409;
      throw err;
    }
    const mainSt = await runGit(wt.repoRoot, ['status', '--porcelain=v1'], 10000);
    if (mainSt.stdout.trim()) {
      const err = new Error('主仓库当前有未提交的本地改动，请先在主仓库提交或暂存后再合并，避免覆盖冲突');
      err.statusCode = 409;
      throw err;
    }

    // 3. Auto-stage and commit any uncommitted work inside the worktree now that main repo preconditions passed
    if (hasUncommitted) {
      await runGit(wt.path, ['add', '-A'], 15000);
      const msg = String(commitMessage || `Merge worktree ${wt.branch}`).trim().slice(0, 200);
      try {
        await runGit(wt.path, ['commit', '-m', msg], 15000);
      } catch (ce) {
        if (/user\.name|user\.email|author identity/i.test(ce?.message || '')) {
          await runGit(wt.path, ['-c', 'user.name=Antigravity', '-c', 'user.email=agy@local', 'commit', '-m', msg], 15000);
        } else {
          throw ce;
        }
      }
    }

    // 4. Perform merge in main repository; abort cleanly if any conflict occurs
    try {
      const mergeMsg = String(commitMessage || `Merge branch '${wt.branch}'`).trim().slice(0, 200);
      await runGit(wt.repoRoot, ['merge', '--no-ff', wt.branch, '-m', mergeMsg], 20000);
    } catch (e) {
      let conflictFiles = [];
      try {
        const cf = await runGit(wt.repoRoot, ['diff', '--name-only', '--diff-filter=U'], 8000);
        conflictFiles = cf.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      } catch { /* ignore */ }
      try { await runGit(wt.repoRoot, ['merge', '--abort'], 10000); } catch { /* ignore */ }
      const err = new Error(
        conflictFiles.length
          ? `合并发生冲突，已自动回滚保持主分支干净。冲突文件：${conflictFiles.slice(0, 8).join(', ')}`
          : `合并失败并已自动回滚：${e.message}`,
      );
      err.statusCode = 409;
      err.conflictFiles = conflictFiles;
      throw err;
    }

    if (cleanup) {
      await removeSessionWorktree(wt, { deleteBranch: true, force: true });
    }
    log?.('[worktree:merge]', wt.branch, '->', wt.baseBranch);
    return { ok: true, merged: true, cleaned: Boolean(cleanup), branch: wt.branch, baseBranch: wt.baseBranch };
  }

  return {
    inspectGitRepo,
    createSessionWorktree,
    getWorktreeStatus,
    mergeWorktreeBack,
    removeSessionWorktree,
  };
}
