/**
 * 零编译核心领域数据契约与轻量结构守卫（JSDoc 类型定义 + 不变量校验）。
 * 供后台核心模块共享数据结构约定与离线静态体检，不引入任何构建链或运行时负担。
 */

/**
 * @typedef {Object} RevertSnapshot
 * @property {string} sid 原生内核通过 session/fork 拍下的快照会话 ID
 * @property {'agy'|'kimi'} harness 生成快照时的执行内核标识
 * @property {number} ts 快照时间戳（毫秒）
 */

/**
 * @typedef {Object} CompactionRecord
 * @property {string} id 压缩记录唯一 ID
 * @property {number} ts 压缩时间（毫秒）
 * @property {'manual'|'auto'|'acp'|'turn'} [source] 触发来源
 * @property {'native'|'kernel'|'llm'|'heuristic'} method 压缩方式：native 为主动原生 /compact，kernel 为内核自发压缩，llm/heuristic 为旁路摘要交接
 * @property {boolean} [undoable] 是否可撤销（原生/内核压缩为 false）
 * @property {string} [nativeHarness] 执行原生压缩的内核标识
 * @property {string} [modelUsed] 执行压缩的模型 ID
 * @property {string} [summary] 压缩摘要文本
 * @property {number} [beforeTokens] 压缩前上下文 token
 * @property {number} [afterTokens] 压缩后上下文 token
 * @property {number} [compactedTurns] 被压缩的历史轮数
 * @property {number} [keptTurns] 保留的近期轮数
 */

/**
 * @typedef {Object} SessionEvent
 * @property {string} t 事件类型（user / chunk / thought / tool / usage / done / ask / step_meta / handover 等）
 * @property {number} [ts] 事件时间戳
 * @property {string} [id] 消息/事件唯一 ID
 * @property {string} [text] 文本正文
 * @property {RevertSnapshot} [revertSnapshot] 仅挂在 user 事件上：该轮发送前拍下的原生 fork 无损快照
 */

/**
 * @typedef {Object} SessionRecord
 * @property {string} [id] 工作台会话 UUID
 * @property {string|null} [sid] 绑定的底层 ACP 内核会话 ID
 * @property {string[]} [knownSids] 该会话曾绑定过的全部底层 ACP 会话 ID（防跨内核/压缩统计双倍计数）
 * @property {string} cwd 会话绑定工作区路径
 * @property {string} [title] 会话标题
 * @property {string|null} [model] 当前选中模型 ID
 * @property {string|null} [thought] 当前思考档位
 * @property {string} [mode] 权限/执行模式
 * @property {boolean} [archived] 是否已归档
 * @property {number} [lastCtxUsed] 最近一次有效上下文占用 token
 * @property {boolean} [_eventsLoaded] 完整事件流是否已加载进内存
 * @property {boolean} [_needsContextReplay] 下轮发送前是否需要文本重放上下文
 * @property {boolean} [_nativeCompacting] 是否正在执行内核原生 /compact
 * @property {boolean} [_acpStepHasNewLlmSignal] 当前步骤是否收到了新的 LLM 信号（防并行工具误算超短 TTFT）
 * @property {SessionEvent[]} events 会话事件数组
 * @property {CompactionRecord[]} [compactions] 历史压缩记录
 */

/**
 * @typedef {Object} CustomModelSpec
 * @property {string} [id] 模型 ID
 * @property {string} [model] 上游模型标识
 * @property {string} [displayName] 展示名称
 * @property {number} [maxContextSize] 上下文窗口上限
 * @property {number} [maxOutputTokens] 最大输出上限
 * @property {string[]} [supportEfforts] 可用思考档位列表
 * @property {string} [defaultEffort] 默认思考档位
 * @property {'auto'|'manual'} [effortsSource] 档位来源（manual 时自动同步不覆盖）
 * @property {boolean} [forcedThinking] 是否强制思考（禁止关闭思考）
 * @property {boolean} [supportsImageIn] 是否支持图片输入
 * @property {boolean} [supportsVideoIn] 是否支持视频输入
 */

/**
 * @typedef {Object} SettingsState
 * @property {string} cwd 默认工作区目录
 * @property {string[]} workspaces 已注册工作区列表
 * @property {string} defaultModel 默认对话模型
 * @property {string} defaultThinking 默认思考档位
 * @property {string} subagentModel 子代理默认模型
 * @property {string} subagentThinking 子代理默认思考档位
 */

/**
 * 后端服务管家（AppContext）的 6 个分域收纳盒键清单。
 * 每个域按职责收敛一组关联服务，避免各模块一开头平铺解构 50~70 个零散参数。
 */
export const APP_DOMAIN_KEYS = Object.freeze({
  config: Object.freeze([
    'BOOT_ID', 'ROOT_DIR', 'DATA_DIR', 'SESSIONS_DIR', 'UPLOADS_DIR', 'CFG',
    'DEFAULT_SETTINGS', 'VALID_EFFORTS',
    'log', 'validCwd', 'defaultAgyExe', 'detectAgyExeAvailable',
    'normalizeGoogleAccounts',
    'settings', 'saveSettings', 'publicSettings', 'isLoopbackReq',
    'listCustomModels', 'parseCustomModel', 'isCustomModel', 'sanitizeEfforts',
    'resolveModelMaxContext', 'formatAcpModes', 'formatAcpModels',
    'resolveAllowedWorkspaceCwd', 'fetchProviderModels',
    'bustModelCaches', 'resolveEffectiveAcpModels',
    'clearAgyLocalCredentials', 'syncAgyTokenStores', 'detectGoogleAiEmail',
    'triggerGracefulRestart',
  ]),
  sessions: Object.freeze([
    'panelSessions', 'store', 'ensureSessionLoaded', 'dirtySessionIds',
    'deletedSessionIds', 'scheduleSaveSessions', 'persistSessionsSync',
    'getSessionWaitingOn', 'sessionEventDigest', 'sessionTurnCount', 'visibleTurnCount',
    'emitTo', 'emitSession', 'createPanelSession', 'publicQueue',
    'getSessionPermIds', 'getSessionAwaitingKind', 'summary', 'sessionListSse',
    'notifySessionsListChanged', 'purgeAgyConversation', 'markSessionDeleted',
    'findSessionByRef', 'resolveInternalSession', 'readSessionContext',
    'searchAllSessions', 'evictSessionEventsIfIdle', 'saveSessionImages',
    'coalesceHistoryTurns', 'buildReferencedSessionsContext',
    'trimStoredToolText', 'compactStoredDiffs', 'trimToolText',
  ]),
  runtime: Object.freeze([
    'runtimeRegistry', 'runtime', 'agents', 'getAgent', 'restartAllAgents',
    'bustWarmSessions', 'ensureCaps', 'syncKimiRuntimeConfig',
    'isSessionTurnActive', 'prewarmUpstream', 'applySessionModel',
    'requestSessionNew', 'releaseAgentsForWorkspace', 'abortActiveTurn',
    'isSessionTaskBusy', 'steerSessionTurn', 'maybeDrainSessionQueue',
    'buildGoalStartPrompt', 'buildGoalContinuePrompt', 'buildNativeGoalPrompt', 'launchSessionTurn',
    'forkNativeSession',
    'addMetricStep', 'reportedGenerationTokens', 'buildDshTurnMeta', 'buildDshStepMeta',
    'resetTurnMetrics', 'finalizeSessionStepsOnCleanDone',
    'clearUnsolicitedBusy', 'scheduleUnsolicitedSettle',
    'handleUpdate', 'handlePermission', 'bindWarmSlot',
    'askOn', 'hasChromeDevtoolsMcp', 'hasExtraMcps', 'hasAnyEnabledMcp',
    'buildMcpServers', 'buildUserNotes', 'buildSessionSystemPromptNotes', 'buildTurnDynamicNotes', 'buildEnabledSkillsNote',
    'skillRoots', 'scanSkills', 'invalidateSkillsCache',
    'countRunningSubagents', 'publicSubagentSummary', 'publicSubagentList', 'notifySubWaiters',
    'emitSubEvent', 'stopSubagent', 'spawnSubagent', 'subagentPerms',
    'waitAllRunningSubagents', 'formatCompletedSubagentsForModel',
    'askUserBatchInSession', 'askUserInSession',
    'submitPlanApprovalInSession', 'resolvePlanApprovalInSession',
    'turnCheckpoint', 'gitWorktree',
    'evictAgents', 'restartAgentForCwd', 'isRecoverableStartError',
    'isTransientPromptError', 'createAgent', 'resolveSessionHarness',
    'bindAcpSession', 'maybeRecycleStaleKimiAgent',
  ]),
  compaction: Object.freeze([
    'compactionEngine', 'compactSessionNativeAsync',
    'inspectSessionContext',
  ]),
  ledger: Object.freeze([
    'tokenLedger', 'recordTokenUsage',
    'emptyUsageBucket', 'buildGatewayUsageStats', 'buildTokenUsageRange',
    'fetchKimiCodeQuota', 'fetchGoogleQuota', 'fetchCustomProvidersQuota',
    'pendingAgyCliLogins', 'rawHttpJson', 'openUpstreamStream', 'resolveEffectiveProxyUrl',
  ]),
  extensions: Object.freeze([
    'extensionRegistry', 'builtinMcp', 'noteBrowserToolActivity',
    'localTranslate', 'translateService',
    'flowBridge', 'geminiBridge', 'getBrowserCdpPort', 'ensureCdpBrowser',
    'stopAllScreencasts', 'btwService', 'hooksSidecarsService',
  ]),
});

/**
 * 校验并规范化会话撤回快照对象，防止非法/残缺快照触发错误 session/load。
 * @param {any} raw
 * @returns {RevertSnapshot|null}
 */
export function isSessionKernelCompacting(s, now = Date.now()) {
  if (!s) return false;
  const since = Number(s._kernelCompactingAt || 0);
  return since > 0 && now - since < 5 * 60 * 1000;
}

/**
 * 判断会话是否正处于上下文压缩执行期（手动原生压缩、网关旁路压缩或内核回合末自发压缩）。
 * 压缩期间必须物理隔离发消息/插话/排队新增与撤回，避免请求撞 `Invalid params` 或撤回关闭正在压缩的内核会话。
 */
export function isSessionCompactingState(s) {
  if (!s) return false;
  return Boolean(s._nativeCompacting || s._compactionInFlight || isSessionKernelCompacting(s));
}

export function normalizeRevertSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sid = String(raw.sid || '').trim();
  const harness = String(raw.harness || '').trim().toLowerCase();
  if (!sid || (harness !== 'agy' && harness !== 'kimi')) return null;
  const ts = Number(raw.ts || 0);
  return { sid, harness, ts: Number.isFinite(ts) && ts > 0 ? ts : 0 };
}

/**
 * 从会话事件流中提取需要清理的 Antigravity（agy）撤回快照会话 ID（去重并排除保留 ID）。
 * @param {SessionEvent[]} events
 * @param {{ excludeSids?: string[] }} [opts]
 * @returns {string[]}
 */
export function collectAgyRevertSnapshotSids(events, { excludeSids = [] } = {}) {
  if (!Array.isArray(events) || !events.length) return [];
  const excluded = new Set((excludeSids || []).map((x) => String(x || '').trim()).filter(Boolean));
  const out = [];
  const seen = new Set();
  for (const ev of events) {
    const snap = normalizeRevertSnapshot(ev?.revertSnapshot);
    if (!snap || snap.harness !== 'agy') continue;
    if (excluded.has(snap.sid) || seen.has(snap.sid)) continue;
    seen.add(snap.sid);
    out.push(snap.sid);
  }
  return out;
}

/**
 * 判断一次 usage_update 上报的 used 值是否为新建/重载会话时的初始 0 噪声包。
 * 当会话已有有效上下文水位（prev > 0）时，忽略初始 used === 0 以防进度环误归零。
 * @param {number} used
 * @param {number} prev
 * @returns {boolean}
 */
export function isInitialZeroUsageNoise(used, prev) {
  return Number(used) === 0 && Number(prev || 0) > 0;
}
