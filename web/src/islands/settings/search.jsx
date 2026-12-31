import { tt } from './primitives.jsx';

export const STATIC_SEARCH_GROUPS = [
  {
    tabId: 'general',
    tabKeywords: 'general 外观 主题 语言 多语言 布局 字体 通知 音效 吉祥物 输入框 标题 会话 操作 language i18n',
    sections: [
      { title: '外观与画布', keywords: '外观 主题 字体 字号', items: [
        { title: '明暗外观', desc: '切换全局浅色与深色主题', keywords: '主题 浅色 深色 暗黑 夜间 五彩斑斓的白 五彩斑斓的黑 theme light dark' },
        { title: '字体大小', desc: '全局界面与消息文字缩放', keywords: '小 标准 大 特大 字号 缩放 font scale' },
      ] },
      { title: '布局与界面', targetId: 'sec:布局与界面', keywords: '语言 多语言 侧边栏 输入框 悬浮 吉祥物 布局', items: [
        { title: '界面语言', desc: '支持简体中文与英文切换', targetId: 'row:界面语言', keywords: '语言 中文 英文 language english i18n' },
        { title: '侧边栏自动隐藏', desc: '开启后贴边呼出，关闭后常驻显示', keywords: '侧边栏 隐藏 常驻 展开 自动隐藏 sidebar' },
        { title: '输入框悬浮', desc: '开启后悬浮，关闭后固定在底部', keywords: '底部 悬浮' },
        { title: '左上角吉祥物', desc: '左侧栏顶部 DeepSeek 酱', keywords: 'DeepSeek 图标 隐藏' },
        { title: '输入框吉祥物', desc: '点击 Gemini 酱可收放输入框', keywords: 'Gemini 图标 隐藏' },
      ] },
      { title: '会话与操作', targetId: 'sec:会话与操作', keywords: '发送 快捷键 粘贴 图片 插入 插队 标题 会话', items: [
        { title: '发送快捷键', desc: '控制 Enter 是否直接发送消息', keywords: 'Enter Ctrl+Enter 换行' },
        { title: '粘贴图片时自动提及', desc: '粘贴后自动添加 @image 标记', keywords: '图片 @image 剪贴板' },
        { title: '任务进行时发送立刻插入', desc: '关闭则自动排队等待当前任务完成', keywords: '打断 插队 队列 steer' },
        { title: '标题随内容变化', desc: '左侧边栏会话标题是否随对话内容自动更新', keywords: 'autoSessionTitle 标题 自动命名' },
      ] },
      { title: '通知与反馈', keywords: '桌面通知 提示音 音效 震动 触觉 反馈', items: [
        { title: '任务通知', desc: '任务完成或等待你操作时发送系统通知并播放提示音', keywords: '桌面通知 系统通知 提示音 铃声 权限' },
        { title: '操作反馈', desc: '点击按钮、开关和发送消息时的音效与手机按键震动反馈', keywords: '点击 音效 声音 手机 震动 振动 触觉 haptic vibrate 按键' },
      ] },
    ],
  },
  {
    tabId: 'account',
    tabKeywords: 'account 头像 昵称 antigravity token 用量 额度 登录 退出 google 口令 密码 kimi',
    sections: [
      { title: '账户信息', targetId: 'sec:账户信息', keywords: '头像 昵称 名称 个人资料', items: [
        { title: '账户头像与昵称', desc: '点击更换自定义头像或编辑账户名称', targetId: 'row:账户头像与昵称', keywords: '头像 名字 昵称' },
      ] },
      { title: '每日 Token 用量', targetId: 'sec:每日 Token 用量', keywords: 'token 统计 日历 消耗', items: [] },
      { title: '套餐额度', targetId: 'sec:套餐额度', keywords: '额度 quota 套餐 kimi antigravity minimax', items: [] },
      { title: '账号与安全', targetId: 'sec:账号与安全', keywords: '账号 退出 安全 登录', items: [
        { title: '账号退出', desc: '退出当前 Antigravity CLI 登录状态', targetId: 'row:账号退出', keywords: '退出 登录 antigravity' },
      ] },
    ],
  },
  {
    tabId: 'agent',
    tabKeywords: 'agent 智能体 模型 子代理',
    sections: [
      { title: '默认模型', targetId: 'sec:默认模型', keywords: '默认值 模型 子代理', items: [
        { title: '默认模型', desc: '新会话默认使用的模型', keywords: 'model 模型' },
        { title: '子代理默认模型', desc: '子代理默认使用的模型', keywords: 'subagent 子代理 模型' },
      ] },
    ],
  },
  {
    tabId: 'providers',
    tabKeywords: 'provider 模型供应商 api key baseurl openai anthropic gemini deepseek kimi',
    sections: [
      { title: '托管供应商', targetId: 'sec:托管供应商', keywords: 'antigravity acp 内核', items: [
        { title: 'Antigravity CLI', desc: '管理内置模型和内核', targetId: 'provider:managed', keywords: '内置内核 星标 重启 模型' },
      ] },
      { title: '自定义供应商', targetId: 'sec:自定义供应商', keywords: '自定义 api key baseurl', items: [
        { title: '添加供应商', desc: '添加 OpenAI、Anthropic 或 Gemini 供应商', targetId: 'row:添加供应商', keywords: '新增 配置 preset 预设' },
      ] },
    ],
  },
  {
    tabId: 'plugins',
    tabKeywords: 'plugins 选配 选配中心 插件 mcp 技能 skill 扩展 工具 无界键鼠 gitee 翻译 混元 argos 内核 hooks sidecars 钩子 守护',
    sections: [
      { title: '插件选配', targetId: 'sec:选配中心', keywords: '插件选配 选配中心 全部 扩展 技能 MCP 内核 收藏夹 离线翻译 Gitee', resetPluginFilter: true, items: [
        { title: '离线思考翻译', desc: '自动翻译思考过程、切换混元 HY / Argos 引擎与目标语言（跟随界面或 9 种目标语言）', targetId: 'sec:翻译配置', pluginDetail: 'translate', keywords: '思考翻译 翻译模型 混元 HY Argos 离线翻译 多语言 中文 英语 日语 韩语 法语 西语 印地语 印尼语 阿拉伯语 目标语言 共用' },
        { title: 'Office 文档套件', desc: '管理 OnlyOffice 服务连接与一键安装，启用 Word / Excel / PPT 编辑', targetId: 'row:office:status', pluginDetail: 'office-suite', keywords: 'office onlyoffice word excel ppt 文档 表格 演示 安装 服务' },
        { title: 'Gitee 私人令牌与云同步', desc: '配置 Gitee 私人令牌与多设备静默同步', targetId: 'row:gitee:私人令牌', pluginDetail: 'gitee', keywords: 'gitee token 私人令牌 码云 仓库 同步 密钥' },
        { title: '局域网无界键鼠', desc: '主动扫描局域网设备，弹窗同意后加密共用键鼠与剪贴板', targetId: 'sec:无界键鼠', pluginDetail: 'lan-kvm', keywords: '无界鼠标 局域网 键鼠共享 剪贴板 扫描 跨屏 复制粘贴 kvm' },
        { title: '局域网设备扫描（无界键鼠）', desc: '主动扫描可连接设备，点击发起对方弹窗确认配对', targetId: 'sec:局域网设备', pluginDetail: 'lan-kvm', keywords: '扫描 设备 配对 弹窗 连接 无界鼠标 ip' },
      ] },
    ],
  },
  {
    tabId: 'shortcuts',
    tabKeywords: 'shortcuts 快捷键 热键 hotkey 提示词 模板 prompt',
    sections: [
      { title: '全局快捷键', targetId: 'sec:全局快捷键', keywords: '组合键 键盘 恢复默认', items: [] },
      { title: '快捷提示词模板', targetId: 'sec:快捷提示词模板', keywords: 'prompt 模板 新增 插入', items: [] },
    ],
  },
  {
    tabId: 'archived',
    tabKeywords: 'archived 已归档 已归档的工作区 已归档的会话 工作区 归档 恢复 删除 历史',
    sections: [
      { title: '已归档的会话', targetId: 'sec:已归档的会话', keywords: '已归档 会话 工作区 恢复 删除', items: [] },
    ],
  },
];

export function buildSearchEntries({ ctx, state, SECTIONS, protocolLabel }) {
  const entries = [];
  const srv = ctx.S.serverSettings || {};
  const labelOf = (s) => tt(s.labelKey || '', s.label || s.id);

  for (const secMeta of SECTIONS) {
    const tLabel = labelOf(secMeta);
    const groupDef = STATIC_SEARCH_GROUPS.find((g) => g.tabId === secMeta.id);
    entries.push({
      kind: 'tab', tabId: secMeta.id, tabTitle: tLabel, groupTitle: '',
      title: tLabel, desc: `前往「${tLabel}」设置分类`, keywords: groupDef?.tabKeywords || '',
      targetId: secMeta.id === 'archived' ? 'sec:已归档的会话' : null,
    });
    if (groupDef) {
      for (const sg of groupDef.sections) {
        entries.push({
          kind: 'section', tabId: secMeta.id, tabTitle: tLabel, groupTitle: sg.title,
          title: sg.title, desc: `${tLabel} · 设置分组`, keywords: sg.keywords || '',
          targetId: sg.targetId || `sec:${sg.title}`, resetPluginFilter: Boolean(sg.resetPluginFilter),
        });
        for (const it of sg.items) {
          entries.push({
            kind: 'item', tabId: secMeta.id, tabTitle: tLabel, groupTitle: sg.title,
            title: it.title, desc: it.desc || '', keywords: it.keywords || '',
            targetId: it.targetId || `row:${it.title}`, pluginDetail: it.pluginDetail || null,
            resetPluginFilter: Boolean(sg.resetPluginFilter),
          });
        }
      }
    }
  }

  const acc = srv.account || {};
  const loggedOut = Boolean(acc.loggedOut);
  const pendingLogin = ctx.getPendingCliLogin?.();
  const accTabTitle = labelOf(SECTIONS.find((s) => s.id === 'account'));
  if (loggedOut || pendingLogin) {
    entries.push({ kind: 'section', tabId: 'account', tabTitle: accTabTitle, groupTitle: 'Google 账号授权', title: 'Google 账号授权', desc: `${accTabTitle} · 设置分组`, keywords: 'google 登录 授权码', targetId: 'sec:Google 账号授权' });
    entries.push({ kind: 'item', tabId: 'account', tabTitle: accTabTitle, groupTitle: 'Google 账号授权', title: '1. 在浏览器中授权', desc: '点击后完成 Google 登录，获取授权码', keywords: 'google 授权 登录', targetId: 'row:1. 在浏览器中授权' });
  }
  if (loggedOut) {
    entries.push({
      kind: 'section', tabId: 'account', tabTitle: accTabTitle,
      groupTitle: '账号登录', title: '账号登录',
      desc: `${accTabTitle} · 设置分组`, keywords: '反重力账号 登录 切换账号',
      targetId: 'sec:Google 账号授权',
    });
  }
  entries.push({
    kind: 'item', tabId: 'account', tabTitle: accTabTitle,
    groupTitle: loggedOut ? '账号登录' : '账号与安全',
    title: loggedOut ? '登录反重力 CLI' : '退出 Antigravity CLI',
    desc: loggedOut ? '当前未登录反重力账号，点击登录' : '退出当前反重力 CLI 登录会话，清空当前激活账号',
    keywords: 'logout login 反重力账号 退出cli 账号退出',
    targetId: loggedOut ? 'row:账户头像与昵称' : 'row:账号退出',
  });

  const provTabTitle = labelOf(SECTIONS.find((s) => s.id === 'providers'));
  for (const p of (srv.customProviders || [])) {
    const modelNames = (p.models || []).map((m) => (typeof m === 'string' ? m : (m.displayName || m.model || m.id))).filter(Boolean);
    entries.push({
      kind: 'item', tabId: 'providers', tabTitle: provTabTitle, groupTitle: '自定义供应商',
      title: p.name || p.id,
      desc: modelNames.length ? `${protocolLabel(p.type || 'openai')} · ${modelNames.slice(0, 3).join('、')}` : protocolLabel(p.type || 'openai'),
      keywords: `${p.id} ${p.baseUrl || ''} ${modelNames.join(' ')}`, targetId: `provider:${p.id}`,
    });
  }

  const plugTabTitle = labelOf(SECTIONS.find((s) => s.id === 'plugins'));
  for (const m of (srv.mcpServers || [])) {
    entries.push({
      kind: 'item', tabId: 'plugins', tabTitle: plugTabTitle, groupTitle: 'MCP 服务',
      title: m.name, desc: `${m.command} ${(m.args || []).join(' ')}`.trim(),
      keywords: 'mcp 插件 服务', targetId: `plugin:mcp:${m.id}`, resetPluginFilter: true,
    });
  }
  for (const sk of ((state.skillsCache?.skills) || [])) {
    entries.push({
      kind: 'item', tabId: 'plugins', tabTitle: plugTabTitle, groupTitle: '技能',
      title: sk.name, desc: sk.description || sk.path || '',
      keywords: 'skill 技能 插件', targetId: `plugin:skill:${sk.name}`, resetPluginFilter: true,
    });
  }

  const scTabTitle = labelOf(SECTIONS.find((s) => s.id === 'shortcuts'));
  const scMap = ctx.shortcutsRef();
  for (const meta of ctx.SHORTCUT_META) {
    const combo = scMap[meta.id] || '';
    entries.push({
      kind: 'item', tabId: 'shortcuts', tabTitle: scTabTitle, groupTitle: '全局快捷键',
      title: meta.label, desc: `${meta.desc}${combo ? `（${combo}）` : ''}`,
      keywords: `${combo} ${meta.def || ''} 快捷键`, targetId: `shortcut:${meta.id}`,
    });
  }
  entries.push(
    { kind: 'item', tabId: 'shortcuts', tabTitle: scTabTitle, groupTitle: '全局快捷键', title: '回落到信息主面板底部', desc: '非输入时连按两次 Enter，对话滚动到最新消息底部并聚焦输入框末尾', keywords: '双击 Enter 回车 连按 信息主面板 输入面板 底部 回到底部 最新消息 聚焦 快捷键', targetId: 'shortcut:doubleEnterBottom' },
    { kind: 'item', tabId: 'shortcuts', tabTitle: scTabTitle, groupTitle: '全局快捷键', title: '定位上方最近的用户消息', desc: '连按两次方向键 ↑（输入框内外均可），定位并高亮上面最近一条自己发的消息', keywords: '双击 方向键 上 ArrowUp 连按 上一条 用户消息 定位 跳转 高亮 快捷键', targetId: 'shortcut:doubleArrowUpUser' },
    { kind: 'item', tabId: 'shortcuts', tabTitle: scTabTitle, groupTitle: '全局快捷键', title: '定位下方最近的用户消息', desc: '连按两次方向键 ↓（输入框内外均可），定位并高亮下面最近一条自己发的消息', keywords: '双击 方向键 下 ArrowDown 连按 下一条 用户消息 定位 跳转 高亮 快捷键', targetId: 'shortcut:doubleArrowDownUser' },
  );
  ctx.pmItemsRef().forEach((it, idx) => {
    const bodyText = String(it?.body || '').replace(/\s+/g, ' ').trim();
    entries.push({
      kind: 'item', tabId: 'shortcuts', tabTitle: scTabTitle, groupTitle: '快捷提示词模板',
      title: bodyText.slice(0, 48) || `模板 ${idx + 1}`, desc: it?.hk ? `快捷键 ${it.hk}` : '',
      keywords: `${it?.hk || ''} ${bodyText} 提示词 prompt 模板`, targetId: `prompt:${idx}`,
    });
  });
  return entries;
}

export function matchSearchEntries(rawQuery, deps) {
  const clean = String(rawQuery || '').trim().toLowerCase();
  if (!clean) return { terms: [], results: [] };
  const terms = clean.split(/\s+/).filter(Boolean);
  const scored = [];
  buildSearchEntries(deps).forEach((entry, order) => {
    const titleLow = String(entry.title || '').toLowerCase();
    const descLow = String(entry.desc || '').toLowerCase();
    const tabLow = String(entry.tabTitle || '').toLowerCase();
    const groupLow = String(entry.groupTitle || '').toLowerCase();
    const hay = `${titleLow}\n${descLow}\n${tabLow}\n${groupLow}\n${String(entry.keywords || '').toLowerCase()}`;
    if (terms.some((t) => !hay.includes(t))) return;
    let score = 0;
    for (const t of terms) {
      if (titleLow === t) score += 120;
      else if (titleLow.startsWith(t)) score += 65;
      else if (titleLow.includes(t)) score += 42;
      else if (descLow.includes(t)) score += 18;
      else if (groupLow.includes(t) || tabLow.includes(t)) score += 12;
      else score += 6;
    }
    if (entry.kind === 'tab' && terms.some((t) => titleLow.includes(t))) score += 8;
    else if (entry.kind === 'section' && terms.some((t) => titleLow.includes(t))) score += 4;
    scored.push({ entry, score, order });
  });
  scored.sort((a, b) => (b.score - a.score) || (a.order - b.order));
  return { terms, results: scored.map((x) => x.entry) };
}

export function HighlightText({ text, terms }) {
  const str = String(text || '');
  if (!str || !terms.length) return str;
  const escaped = [...new Set(terms)].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!escaped.length) return str;
  const re = new RegExp(`(${escaped.join('|')})`, 'ig');
  const parts = str.split(re);
  return parts.map((part, idx) => (idx % 2 === 1 ? <mark key={idx} className="set-search-mark">{part}</mark> : part));
}
