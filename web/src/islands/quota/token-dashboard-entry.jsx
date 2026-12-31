import { DailyTokenDashboard, setTokenWorkspaceFromPopover } from './token-dashboard.jsx';

if (typeof window !== 'undefined') {
  window.AgyTokenDashboard = {
    DailyTokenDashboard,
    setTokenWorkspaceFromPopover,
  };
  if (window.__agyPendingTokenWsId !== undefined) {
    const wsId = window.__agyPendingTokenWsId;
    delete window.__agyPendingTokenWsId;
    setTokenWorkspaceFromPopover(wsId);
  }
}
