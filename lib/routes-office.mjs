/**
 * Office 套件 HTTP 路由（/api/office/*）：
 * - 配置 / 状态探测 / 本机一键安装
 * - 新建文档 / 最近文档 / 签发 OnlyOffice 编辑器会话 / 强制保存
 * - AI 批量修改方案生成（复用旁路模型通道）与确认应用
 * - 供 OnlyOffice 服务拉取文件与回写保存的 HMAC 签名接口（免登录 Cookie，严格校验签名与来源）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createHttpRouter } from './http-router.mjs';
import { sendJson, sendError } from './util.mjs';
import { OFFICE_DOC_KINDS } from './apps/office/office-suite.mjs';

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型未返回有效的 JSON 修改方案，请重试');
  return JSON.parse(candidate.slice(start, end + 1));
}

function summarizeDocumentForAi(preview) {
  if (!preview?.ok) return '';
  if (preview.kind === 'xlsx') {
    return (preview.sheets || []).map((sh) => {
      const rows = (sh.rows || []).slice(0, 25).map((r, i) => `R${sh.rowRefs?.[i] || i + 1}: ${r.slice(0, 12).join(' | ')}`).join('\n');
      return `工作表「${sh.name}」（共 ${sh.totalRows} 行 × ${sh.cols} 列）：\n${rows}`;
    }).join('\n\n').slice(0, 6000);
  }
  if (preview.kind === 'docx') {
    return (preview.blocks || []).slice(0, 60).map((b, i) => {
      if (b.type === 'table') return `[表 ${i}] ${b.rows.slice(0, 5).map((r) => r.join(' | ')).join(' / ')}`;
      return `[段 ${i}${b.heading ? ' H' + b.heading : ''}] ${b.text}`;
    }).join('\n').slice(0, 6000);
  }
  return '';
}

export function createOfficeRoutes({
  officeSuite,
  settings,
  documentPreview = null,
  btwService = null,
  parseCustomModel = null,
  serverPort = 7791,
} = {}) {
  function resolveGatewayOrigin(req) {
    const cfg = officeSuite.getConfig();
    try {
      const host = new URL(cfg.serverUrl).hostname.toLowerCase();
      if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') {
        const actualPort = Number(req.socket?.localPort) || Number(serverPort) || 7791;
        // Windows 本机安装运行在宿主机，直连 127.0.0.1；macOS / Linux 本地多走 Docker 容器，容器内需经 host.docker.internal 回连宿主机网关
        const loopbackHost = process.platform === 'win32'
          ? '127.0.0.1'
          : (String(process.env.AGY_OFFICE_GATEWAY_HOST || '').trim() || 'host.docker.internal');
        return `http://${loopbackHost}:${actualPort}`;
      }
    } catch { /* ignore */ }
    const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = fwd === 'https' || fwd === 'http' ? fwd : (req.socket?.encrypted ? 'https' : 'http');
    return `${proto}://${req.headers.host || `127.0.0.1:${serverPort}`}`;
  }

  async function buildAiPlan({ filePath, instruction, model = '', cwd = '' } = {}) {
    const cleanInstruction = String(instruction || '').trim();
    if (!cleanInstruction) throw Object.assign(new Error('请输入修改要求'), { statusCode: 400 });
    const abs = path.resolve(String(filePath || ''));
    const ext = path.extname(abs).toLowerCase().replace(/^\./, '');
    if (!OFFICE_DOC_KINDS[ext] || !fs.existsSync(abs)) {
      throw Object.assign(new Error('文档不存在或类型不受支持'), { statusCode: 404 });
    }
    const previewData = (ext !== 'pptx' && typeof documentPreview?.buildAttachmentPreviewData === 'function')
      ? await documentPreview.buildAttachmentPreviewData(abs, path.basename(abs), '').catch(() => null)
      : null;
    const snapshot = previewData ? summarizeDocumentForAi(previewData) : '';
    const firstSheetName = previewData?.sheets?.[0]?.name || 'Sheet1';
    const schemaHint = ext === 'xlsx'
      ? `可用操作（op 字段，sheet 省略时默认操作第一个工作表）：：
- {"op":"set_cell","sheet":"${firstSheetName}","ref":"B2","value":123} 或 {"op":"set_cell","ref":"B2","formula":"=SUM(B2:B10)"}
- {"op":"set_range","sheet":"${firstSheetName}","startRef":"A1","values":[["列1","列2"],["值1","值2"]]}
- {"op":"append_rows","sheet":"${firstSheetName}","rows":[["新行值1","新行值2"]]}
- {"op":"add_sheet","name":"新工作表名"}
- {"op":"set_style","sheet":"${firstSheetName}","range":"A1:C1","bold":true,"bgColor":"#F5F5F5","align":"center","numFmt":"0.00"}
- {"op":"auto_width","sheet":"${firstSheetName}"}`
      : ext === 'docx'
        ? `可用操作（op 字段）：
- {"op":"replace_text","search":"原文","replace":"新文"}（全文查找替换，支持跨 run）
- {"op":"append_paragraph","text":"段落内容","style":"Heading1"}（style 可选 Heading1/Heading2/Heading3/Title，可加 "bold":true）
- {"op":"append_table","rows":[["表头1","表头2"],["内容1","内容2"]]}`
        : `可用操作（op 字段）：
- {"op":"replace_text","search":"原文","replace":"新文"}（替换所有幻灯片中的文字）
- {"op":"add_slide","title":"幻灯片标题","bullets":["要点一","要点二","要点三"]}（新增一页幻灯片）`;

    const prompt = [
      '你是 Office 文档批量修改助手。请根据用户的修改要求，生成严格的 JSON 修改计划，不要输出任何多余解释或 Markdown 以外的文字。',
      `文档类型：.${ext}，文件名：${path.basename(abs)}`,
      snapshot ? `当前文档内容摘要：\n${snapshot}` : '',
      schemaHint,
      '输出格式（仅输出一个 JSON 对象）：{"summary":"用一句中文概括将执行的修改","operations":[ ... ]}',
      `用户的修改要求：${cleanInstruction}`,
    ].filter(Boolean).join('\n\n');

    const targetModel = String(model || settings.subagentModel || settings.defaultModel || '').trim();
    const custom = targetModel ? parseCustomModel?.(targetModel) : null;
    const officeRunId = `office_${crypto.randomUUID().slice(0, 8)}`;
    const runOpts = { cwd: cwd || settings.cwd, timeoutMs: 90000, btwId: officeRunId, source: 'office' };
    const text = custom
      ? await btwService.runCustomModelBtw(custom, prompt, { ...runOpts, model: targetModel })
      : await btwService.runAcpBtw(cwd || settings.cwd, targetModel, prompt, runOpts);
    const parsed = extractJsonObject(text);
    const operations = Array.isArray(parsed?.operations) ? parsed.operations.slice(0, 200) : [];
    if (!operations.length) throw new Error('模型未给出可执行的修改操作');
    return {
      ok: true,
      filePath: abs,
      model: targetModel,
      summary: String(parsed?.summary || `共 ${operations.length} 项修改`),
      operations,
    };
  }

  const publicCfg = (cfg) => ({
    serverUrl: cfg.serverUrl,
    jwtSecretSet: Boolean(cfg.jwtSecret),
    defaultSaveDir: cfg.defaultSaveDir,
  });

  const router = createHttpRouter({
    prefix: '/api/office/',
    onError: (res, err, code) => sendError(res, err, code),
  });

  router
    // Signed file download for OnlyOffice Document Server (no session cookie required)
    .on(['GET', 'HEAD'], /^\/api\/office\/file\/(.+)$/, ({ req, res, match }) => {
      const hit = officeSuite.verifyFileToken(decodeURIComponent(match[1]));
      if (!hit) return sendJson(res, 403, { error: 'invalid or expired file token' });
      const st = fs.statSync(hit.filePath);
      res.writeHead(200, { 'content-type': hit.kind.mime, 'content-length': st.size, 'cache-control': 'no-store' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(hit.filePath).pipe(res);
      return true;
    })
    // Save callback from OnlyOffice Document Server (verified via HMAC token + outbox JWT + origin check)
    .post(/^\/api\/office\/callback\/(.+)$/, async ({ req, res, match, body }) => {
      const result = await officeSuite.handleSaveCallback({
        token: decodeURIComponent(match[1]),
        body,
        authorization: String(req.headers.authorization || ''),
      });
      return sendJson(res, result.statusCode || 200, { error: result.error, ...(result.saved ? { saved: true } : {}) });
    }, { parseBody: true, maxBytes: 4 * 1024 * 1024, silentBody: true })
    .jsonGet('/api/office/status', async () => ({
      ok: true,
      config: publicCfg(officeSuite.getConfig()),
      resolvedSaveDir: officeSuite.resolveSaveDir(''),
      probe: await officeSuite.probeServer(),
      install: officeSuite.getInstallProgress(),
    }))
    .jsonPost('/api/office/config', ({ body }) => ({
      ok: true,
      config: publicCfg(officeSuite.updateConfig(body || {})),
      resolvedSaveDir: officeSuite.resolveSaveDir(''),
    }))
    .jsonPost('/api/office/install/local', async () => ({ ok: true, install: await officeSuite.startLocalInstall() }), { parseBody: false })
    .jsonGet('/api/office/install/progress', () => ({ ok: true, install: officeSuite.getInstallProgress() }))
    .jsonPost('/api/office/create', ({ body }) => officeSuite.createDocument(body || {}))
    .jsonGet('/api/office/list', ({ url }) => officeSuite.listDocuments({ dir: url.searchParams.get('dir') || '' }))
    .jsonPost('/api/office/save-as', ({ body }) => officeSuite.saveAsDocument(body || {}))
    .jsonPost('/api/office/mkdir', ({ body }) => officeSuite.createFolder(body || {}))
    .jsonPost('/api/office/session', ({ req, body }) => officeSuite.buildEditorConfig({
      filePath: body.filePath,
      gatewayOrigin: resolveGatewayOrigin(req),
      userName: settings.account?.name || '用户',
      theme: body.theme === 'dark' ? 'dark' : 'light',
    }))
    .jsonPost('/api/office/forcesave', ({ body }) => officeSuite.forceSave(body.filePath))
    .jsonPost('/api/office/ai-plan', async ({ body }) => {
      if (!btwService) throw new Error('模型通道未就绪');
      return buildAiPlan(body || {});
    })
    .jsonPost('/api/office/batch-apply', ({ body }) => officeSuite.applyBatchOperations(body.filePath, body.operations));

  return { handleOfficeRoute: router.handle, buildAiPlan };
}
