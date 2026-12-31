import { renderReactHost } from '../shared/hosts.js';

let worktreeModalBound = false;

function WorktreeDiffPre({ diffText }) {
  const lines = String(diffText || '').split(/\r?\n/);
  return (
    <pre className="wt-diff-pre">
      {lines.map((ln, idx) => {
        const cls = 'wt-diff-line'
          + (ln.startsWith('+') && !ln.startsWith('+++') ? ' add'
            : ln.startsWith('-') && !ln.startsWith('---') ? ' del'
            : ln.startsWith('@@') ? ' hunk' : '');
        return <span key={idx} className={cls}>{ln}</span>;
      })}
    </pre>
  );
}

function WorktreeBodyView({ state }) {
  if (state.loading) return <div className="docprev-loading">正在读取分支改动差异…</div>;
  if (state.error) return <div className="docprev-empty">{state.error}</div>;
  if (!state.active || !state.status) return <div className="docprev-empty">当前会话未处于分支隔离状态</div>;
  const st = state.status;
  if (!st.exists) return <div className="docprev-empty">隔离目录已不存在，可点击左下角清理状态</div>;
  if (st.clean) return <div className="docprev-empty">当前分支尚未产生任何代码改动</div>;
  return (
    <>
      {Array.isArray(st.changedFiles) && st.changedFiles.length > 0 && (
        <div className="wt-files-box">
          {st.changedFiles.map((f, idx) => (
            <span key={`${f.path}-${idx}`} className="wt-file-pill">
              <span className="wt-file-st">{f.status || 'M'}</span>
              <span>{f.path}</span>
            </span>
          ))}
        </div>
      )}
      {(st.diffText || st.diffStat) && <WorktreeDiffPre diffText={st.diffText || st.diffStat} />}
    </>
  );
}

export function updateWorktreeChip(wt) {
  const chip = $('worktreeChip');
  if (!chip) return;
  if (!wt || !wt.branch) {
    chip.hidden = true;
    chip.textContent = '';
    return;
  }
  chip.hidden = false;
  chip.textContent = `⎇ ${wt.branch}`;
  chip.title = `独立分支 ${wt.branch}（基线 ${wt.baseBranch || 'HEAD'}）· 点击查看改动与合并`;
  if (!chip.dataset.wtBound) {
    chip.dataset.wtBound = '1';
    chip.addEventListener('click', () => openWorktreeModal());
  }
}

export function closeWorktreeModal(opts = {}) {
  window.AgyOverlayHistory?.remove?.('worktreeModal', { fromPopState: Boolean(opts?.fromPopState) });
  const modal = $('worktreeModal');
  if (!modal) return;
  if (typeof animateOutAndHide === 'function') animateOutAndHide(modal, 150);
  else modal.hidden = true;
}

export async function openWorktreeModal() {
  const modal = $('worktreeModal');
  if (!modal || !S.sid || !S.currentWorktree) return;
  window.AgyOverlayHistory?.push?.('worktreeModal', (opts) => closeWorktreeModal(opts));
  if (!worktreeModalBound) {
    worktreeModalBound = true;
    modal.addEventListener('click', (e) => { if (e.target === modal) closeWorktreeModal(); });
    $('wtModalClose')?.addEventListener('click', closeWorktreeModal);
    $('wtRefreshBtn')?.addEventListener('click', () => openWorktreeModal());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.hidden) closeWorktreeModal();
    });
    $('wtMergeBtn')?.addEventListener('click', async () => {
      if (!S.sid) return;
      const btn = $('wtMergeBtn');
      const discardBtn = $('wtDiscardBtn');
      const msgInp = $('wtCommitMsg');
      btn.disabled = true;
      if (discardBtn) discardBtn.disabled = true;
      try {
        const r = await api(`/api/session/${S.sid}/worktree_merge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ commitMessage: msgInp?.value?.trim() || '', cleanup: true }),
        });
        if (!r.merged) {
          toast(r.message || '没有需要合并的新改动');
        } else {
          toast(`已合并到 ${r.baseBranch || '主分支'} 并清理临时分支`);
          S.currentWorktree = r.session?.worktree || null;
          updateWorktreeChip(S.currentWorktree);
          closeWorktreeModal();
          await refreshSessions();
        }
      } catch (err) {
        toast(err?.message || '合并失败', { tone: 'err', duration: 4200 });
      } finally {
        btn.disabled = false;
        if (discardBtn) discardBtn.disabled = false;
      }
    });
    $('wtDiscardBtn')?.addEventListener('click', async () => {
      if (!S.sid) return;
      const ok = await window.openConfirmDialog({
        title: '丢弃独立分支改动',
        message: '确定丢弃该独立分支上的所有未合并改动，并清理临时工作树吗？',
        confirmText: '确认丢弃',
        cancelText: '取消',
        danger: true,
      });
      if (!ok) return;
      const btn = $('wtDiscardBtn');
      const mergeBtn = $('wtMergeBtn');
      btn.disabled = true;
      if (mergeBtn) mergeBtn.disabled = true;
      try {
        const r = await api(`/api/session/${S.sid}/worktree_discard`, { method: 'POST' });
        S.currentWorktree = r.session?.worktree || null;
        updateWorktreeChip(S.currentWorktree);
        closeWorktreeModal();
        toast('已丢弃并清理独立分支，会话已切回主目录');
        await refreshSessions();
      } catch (err) {
        toast(err?.message || '清理失败', { tone: 'err', duration: 4200 });
      } finally {
        btn.disabled = false;
        if (mergeBtn) mergeBtn.disabled = false;
      }
    });
  }

  const branchEl = $('wtModalBranch');
  const metaEl = $('wtModalMeta');
  const bodyEl = $('wtModalBody');
  const mergeBtn = $('wtMergeBtn');
  if (branchEl) branchEl.textContent = S.currentWorktree.branch || 'worktree';
  if (metaEl) metaEl.textContent = `基线 ${S.currentWorktree.baseBranch || 'HEAD'}`;
  renderReactHost(bodyEl, <WorktreeBodyView state={{ loading: true }} />);
  if (typeof cancelAnimatedClose === 'function') cancelAnimatedClose(modal);
  modal.hidden = false;

  try {
    const r = await api(`/api/session/${S.sid}/worktree`);
    if (!r.active || !r.status) {
      renderReactHost(bodyEl, <WorktreeBodyView state={{ active: false }} />);
      return;
    }
    const st = r.status;
    if (metaEl) {
      const parts = [`基线 ${st.baseBranch || 'HEAD'}`];
      if (st.aheadCount) parts.push(`领先 ${st.aheadCount} 次提交`);
      parts.push(`${(st.changedFiles || []).length} 个改动文件`);
      metaEl.textContent = parts.join(' · ');
    }
    if (mergeBtn) mergeBtn.disabled = Boolean(st.clean);
    renderReactHost(bodyEl, <WorktreeBodyView state={{ active: true, status: st }} />);
  } catch (err) {
    renderReactHost(bodyEl, <WorktreeBodyView state={{ error: err?.message || '读取分支状态失败' }} />);
  }
}

if (typeof window !== 'undefined') {
  Object.assign(window, { updateWorktreeChip, closeWorktreeModal, openWorktreeModal });
}
