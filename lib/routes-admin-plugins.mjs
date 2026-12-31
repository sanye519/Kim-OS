import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { json } from './proxy-http.mjs';
import { canonicalLocalPath, isInsideRootPath } from './routes-fs-attachments.mjs';
import { writeFileAtomicSync } from './session-store.mjs';
import {
  getOptionalModuleDef,
  normalizeDisabledModules,
  normalizeExternalPluginSlug,
  syncExternalPluginHooks,
} from './optional-modules.mjs';

export function registerAdminPluginRoutes(router, {
  DATA_DIR,
  settings,
  saveSettings,
  log,
  get,
  extensionRegistry,
  resolveAllowedWorkspaceCwd,
  scanSkills,
  skillRoots,
  invalidateSkillsCache,
  buildModulesPayload,
  buildPublicSettingsWithShare,
} = {}) {
  const resolveEditableSkillFile = (skillName, cwdInput) => {
    const skillCwd = resolveAllowedWorkspaceCwd(cwdInput) || settings.cwd;
    const found = scanSkills(skillCwd).find((x) => x.name === skillName);
    if (!found?.dir || !found?.path) return { error: '找不到这个技能', status: 404, skillCwd };
    const roots = skillRoots(skillCwd).map((r) => canonicalLocalPath(r.dir));
    const targetDir = canonicalLocalPath(found.dir);
    const targetFile = canonicalLocalPath(found.path);
    const inRoot = roots.some((rootDir) => isInsideRootPath(targetDir, rootDir));
    if (!inRoot || !isInsideRootPath(targetFile, targetDir) || path.basename(targetFile).toLowerCase() !== 'skill.md') {
      return { error: '技能目录不在允许管理的范围内', status: 400, skillCwd };
    }
    return { found, skillCwd, targetDir, targetFile };
  };

  router
    .jsonGet('/api/modules', async ({ res }) => {
      return json(res, 200, {
        ok: true,
        modules: buildModulesPayload(),
        disabledModules: normalizeDisabledModules(settings.disabledModules),
        pluginsDir: DATA_DIR ? path.join(DATA_DIR, 'plugins') : '',
      });
    })
    .jsonPost('/api/modules/toggle', async ({ res, body }) => {
      const id = String(body?.id || '').trim();
      const def = getOptionalModuleDef(id, DATA_DIR);
      if (!def) return json(res, 400, { ok: false, error: '未知的选配模块: ' + id });
      const enabled = Boolean(body?.enabled);

      if (id === 'lan-kvm') {
        const lanKvmSvc = get?.('lanKvm') || extensionRegistry?.getInstance?.('lan-kvm') || null;
        if (!lanKvmSvc) return json(res, 503, { ok: false, error: '无界键鼠服务未就绪' });
        await lanKvmSvc.updateConfig({ enabled });
        try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
        try { get?.('giteeSync')?.scheduleDebouncedSync?.('optional-modules'); } catch { /* ignore */ }
      } else if (id === 'screenshot') {
        const screenshotSvc = get?.('screenshot') || extensionRegistry?.getInstance?.('screenshot') || null;
        if (!screenshotSvc) return json(res, 503, { ok: false, error: '截屏助手服务未就绪' });
        await screenshotSvc.updateConfig({ enabled });
        try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
        try { get?.('giteeSync')?.scheduleDebouncedSync?.('optional-modules'); } catch { /* ignore */ }
      } else {
        const cur = new Set(normalizeDisabledModules(settings.disabledModules));
        if (enabled) cur.delete(id);
        else cur.add(id);
        settings.disabledModules = [...cur];
        saveSettings();
        invalidateSkillsCache();
        if (process.env.AGY_ACP_ISOLATED !== '1' && def.external) {
          try { syncExternalPluginHooks({ DATA_DIR, settings, writeFileAtomicSync, log }); } catch { /* ignore */ }
        }
        if (extensionRegistry?.syncModuleEnabled) {
          await extensionRegistry.syncModuleEnabled(id, enabled);
        }
        try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
        if (id !== 'gitee' || enabled) {
          try { get?.('giteeSync')?.scheduleDebouncedSync?.('optional-modules'); } catch { /* ignore */ }
        }
      }

      return json(res, 200, {
        ok: true,
        id,
        enabled,
        restartedAgents: false,
        modules: buildModulesPayload(),
        settings: buildPublicSettingsWithShare(),
      });
    }, { silentBody: true })
    .jsonPost('/api/modules/delete', async ({ res, body }) => {
      const id = String(body?.id || '').trim();
      const def = getOptionalModuleDef(id, DATA_DIR);
      if (!def) return json(res, 404, { ok: false, error: '未找到该选配项: ' + id });
      if (!def.external) {
        return json(res, 400, { ok: false, error: '内置扩展与外挂内核是程序自带的，不能删除，只能关闭' });
      }
      // 目录必须严格落在 DATA_DIR/plugins 之内，绝不允许越界删除
      const pluginsRoot = DATA_DIR ? path.resolve(DATA_DIR, 'plugins') : '';
      const targetDir = path.resolve(String(def.dir || ''));
      if (!pluginsRoot || !targetDir.startsWith(pluginsRoot + path.sep)) {
        return json(res, 400, { ok: false, error: '插件目录路径异常，已拒绝删除' });
      }
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch (e) {
        return json(res, 500, { ok: false, error: e?.message || '删除插件目录失败（可能被占用）' });
      }
      // 清理禁用名单里对该插件的记录，避免残留无效 id
      settings.disabledModules = normalizeDisabledModules(settings.disabledModules).filter((x) => x !== id);
      saveSettings();
      invalidateSkillsCache();
      if (process.env.AGY_ACP_ISOLATED !== '1') {
        try { syncExternalPluginHooks({ DATA_DIR, settings, writeFileAtomicSync, log }); } catch { /* ignore */ }
      }
      try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
      try { get?.('giteeSync')?.scheduleDebouncedSync?.('optional-modules'); } catch { /* ignore */ }
      log('[plugin:delete]', id, path.basename(targetDir));
      return json(res, 200, {
        ok: true,
        id,
        modules: buildModulesPayload(),
        settings: buildPublicSettingsWithShare(),
      });
    }, { silentBody: true })
    .jsonPost('/api/plugins/import', async ({ res, body }) => {
      if (!DATA_DIR) return json(res, 503, { ok: false, error: '数据目录未就绪，暂不支持导入' });
      const rawFileName = path.basename(String(body?.fileName || '').trim());
      const rawB64 = String(body?.dataBase64 || '').trim();
      const skillCwd = resolveAllowedWorkspaceCwd(body?.cwd) || settings.cwd;
      if (!rawFileName || !rawB64) {
        return json(res, 400, { ok: false, error: '请选择有效的 Skill (.md) 或插件/技能压缩包 (.zip)' });
      }
      const ext = path.extname(rawFileName).toLowerCase();
      if (ext !== '.md' && ext !== '.zip') {
        return json(res, 400, { ok: false, error: '仅支持导入 .md 技能文件或 .zip 技能/插件压缩包' });
      }
      const b64Clean = rawB64.includes(',') ? rawB64.slice(rawB64.indexOf(',') + 1) : rawB64;
      const buf = Buffer.from(b64Clean, 'base64');
      if (!buf.length) return json(res, 400, { ok: false, error: '文件内容为空' });
      if (buf.length > 24 * 1024 * 1024) {
        return json(res, 400, { ok: false, error: '导入文件不能超过 24MB' });
      }

      const sanitizeSlug = (val) => String(val || '')
        .trim()
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, '')
        .slice(0, 64);

      const extractMdSkillName = (mdText) => {
        const m = String(mdText || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
        if (!m) return '';
        const nm = m[1].match(/^\s*name\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m);
        return nm ? String(nm[1] || '').trim() : '';
      };

      const enableSkillNames = (names) => {
        if (!names.length) return;
        const nameSet = new Set(names.map((x) => String(x || '').trim()).filter(Boolean));
        const dis = Array.isArray(settings.disabledSkills) ? settings.disabledSkills : [];
        const muted = Array.isArray(settings.mutedSkills) ? settings.mutedSkills : [];
        const nextDis = dis.filter((x) => !nameSet.has(String(x || '').trim()));
        const nextMuted = muted.filter((x) => !nameSet.has(String(x || '').trim()));
        if (nextDis.length !== dis.length || nextMuted.length !== muted.length) {
          settings.disabledSkills = nextDis;
          settings.mutedSkills = nextMuted;
          saveSettings();
        }
      };

      const safeWriteTree = (targetRoot, filesToWrite) => {
        const resolvedRoot = path.resolve(targetRoot);
        fs.mkdirSync(resolvedRoot, { recursive: true });
        for (const item of filesToWrite) {
          const relParts = String(item.relPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
          if (!relParts.length || relParts.some((seg) => seg === '.' || seg === '..' || seg.includes(':'))) {
            throw new Error(`压缩包包含不安全路径: ${item.relPath}`);
          }
          const dest = path.resolve(resolvedRoot, ...relParts);
          if (!dest.startsWith(resolvedRoot + path.sep)) {
            throw new Error(`压缩包包含越界路径: ${item.relPath}`);
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, item.buf);
        }
      };

      if (ext === '.md') {
        const mdText = buf.toString('utf8');
        const frontName = extractMdSkillName(mdText);
        const baseNoExt = rawFileName.replace(/\.md$/i, '');
        const rawName = frontName || (/^skill$/i.test(baseNoExt) ? '' : baseNoExt);
        const slug = sanitizeSlug(rawName);
        if (!slug) {
          return json(res, 400, { ok: false, error: '无法识别技能名称：请在 SKILL.md 顶部补充 name 字段，或使用技能名作为文件名' });
        }
        const skillsRoot = path.resolve(DATA_DIR, 'skills');
        const targetDir = path.resolve(skillsRoot, slug);
        if (!targetDir.startsWith(skillsRoot + path.sep)) {
          return json(res, 400, { ok: false, error: '技能名称不合法' });
        }
        fs.mkdirSync(targetDir, { recursive: true });
        writeFileAtomicSync(path.join(targetDir, 'SKILL.md'), mdText);
        enableSkillNames([frontName || slug, slug]);
        invalidateSkillsCache();
        try { get?.('giteeSync')?.noteCustomSkillSaved?.(slug); } catch { /* ignore */ }
        try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
        log('[plugin:import-skill-md]', slug);
        return json(res, 200, {
          ok: true,
          kind: 'skill',
          imported: [frontName || slug],
          skills: scanSkills(skillCwd),
          disabledSkills: settings.disabledSkills || [],
          modules: buildModulesPayload(),
          settings: buildPublicSettingsWithShare(),
        });
      }

      // .zip 压缩包导入：自动识别外部插件包 (plugin.json) 或 Skill 技能包 (SKILL.md)
      let zip;
      try {
        zip = await JSZip.loadAsync(buf);
      } catch {
        return json(res, 400, { ok: false, error: '压缩包已损坏或不是有效的 ZIP 文件' });
      }
      const rawEntries = [];
      let totalBytes = 0;
      const MAX_FILES = 250;
      const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
      for (const [entryName, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        const norm = String(entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!norm || norm.startsWith('__MACOSX/') || /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/i.test(norm)) continue;
        const parts = norm.split('/').filter(Boolean);
        if (!parts.length || parts.some((seg) => seg === '.' || seg === '..' || seg.includes(':'))) {
          return json(res, 400, { ok: false, error: `压缩包包含不安全路径: ${norm}` });
        }
        rawEntries.push({ norm, parts, entry });
        if (rawEntries.length > MAX_FILES) {
          return json(res, 400, { ok: false, error: `压缩包内文件过多（最多支持 ${MAX_FILES} 个文件）` });
        }
      }
      if (!rawEntries.length) {
        return json(res, 400, { ok: false, error: '压缩包内没有可导入的有效文件' });
      }
      const extracted = [];
      for (const item of rawEntries) {
        const fileBuf = await item.entry.async('nodebuffer');
        totalBytes += fileBuf.length;
        if (totalBytes > MAX_TOTAL_BYTES) {
          return json(res, 400, { ok: false, error: '压缩包解压后体积超过 32MB 上限' });
        }
        extracted.push({ norm: item.norm, parts: item.parts, buf: fileBuf });
      }

      // 若所有文件位于同一个顶层目录内，自动剥离公共前缀并保留该目录名作为默认名称
      const firstSegs = new Set(extracted.map((x) => x.parts[0]));
      let commonRoot = '';
      const files = (firstSegs.size === 1 && extracted.every((x) => x.parts.length >= 2))
        ? (() => {
          commonRoot = [...firstSegs][0];
          return extracted.map((x) => ({ relPath: x.parts.slice(1).join('/'), parts: x.parts.slice(1), buf: x.buf }));
        })()
        : extracted.map((x) => ({ relPath: x.norm, parts: x.parts, buf: x.buf }));

      const baseZipSlug = sanitizeSlug(commonRoot || rawFileName.replace(/\.zip$/i, ''));

      // 1) 外部插件包：顶层含 plugin.json
      const pluginManifestEntry = files.find((f) => f.parts.length === 1 && f.parts[0].toLowerCase() === 'plugin.json');
      if (pluginManifestEntry) {
        let parsed = null;
        try { parsed = JSON.parse(pluginManifestEntry.buf.toString('utf8')); } catch { parsed = null; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return json(res, 400, { ok: false, error: 'plugin.json 格式无效，无法作为插件包导入' });
        }
        const slug = normalizeExternalPluginSlug(parsed.id, baseZipSlug);
        if (!slug) return json(res, 400, { ok: false, error: 'plugin.json 缺少有效的插件 id' });
        const pluginsRoot = path.resolve(DATA_DIR, 'plugins');
        const targetDir = path.resolve(pluginsRoot, slug);
        if (!targetDir.startsWith(pluginsRoot + path.sep)) {
          return json(res, 400, { ok: false, error: '插件标识不合法' });
        }
        if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
        safeWriteTree(targetDir, files);
        const modId = `plugin:${slug}`;
        const nextDis = normalizeDisabledModules(settings.disabledModules).filter((x) => x !== modId);
        if (nextDis.length !== (settings.disabledModules || []).length) {
          settings.disabledModules = nextDis;
          saveSettings();
        }
        invalidateSkillsCache();
        if (process.env.AGY_ACP_ISOLATED !== '1') {
          try { syncExternalPluginHooks({ DATA_DIR, settings, writeFileAtomicSync, log }); } catch { /* ignore */ }
        }
        try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
        try { get?.('giteeSync')?.scheduleDebouncedSync?.('optional-modules'); } catch { /* ignore */ }
        log('[plugin:import-zip-plugin]', modId, parsed.name || slug);
        return json(res, 200, {
          ok: true,
          kind: 'plugin',
          id: modId,
          name: String(parsed.name || slug).trim(),
          imported: [String(parsed.name || slug).trim()],
          skills: scanSkills(skillCwd),
          disabledSkills: settings.disabledSkills || [],
          modules: buildModulesPayload(),
          settings: buildPublicSettingsWithShare(),
        });
      }

      // 2) Skill 技能包：顶层直接含 SKILL.md，或顶层各子目录分别含 SKILL.md
      const rootSkillMd = files.find((f) => f.parts.length === 1 && f.parts[0].toLowerCase() === 'skill.md');
      const skillsRoot = path.resolve(DATA_DIR, 'skills');
      const importedNames = [];
      const importedSlugs = [];

      if (rootSkillMd) {
        const frontName = extractMdSkillName(rootSkillMd.buf.toString('utf8'));
        const slug = sanitizeSlug(frontName || baseZipSlug);
        if (!slug) return json(res, 400, { ok: false, error: '无法识别技能名称，请检查 SKILL.md 或压缩包文件名' });
        const targetDir = path.resolve(skillsRoot, slug);
        if (!targetDir.startsWith(skillsRoot + path.sep)) {
          return json(res, 400, { ok: false, error: '技能名称不合法' });
        }
        if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
        safeWriteTree(targetDir, files);
        importedNames.push(frontName || slug);
        importedSlugs.push(slug);
      } else {
        const bySubDir = new Map();
        for (const f of files) {
          if (f.parts.length < 2) continue;
          const dir = f.parts[0];
          if (!bySubDir.has(dir)) bySubDir.set(dir, []);
          bySubDir.get(dir).push({ relPath: f.parts.slice(1).join('/'), parts: f.parts.slice(1), buf: f.buf });
        }
        for (const [dirName, subFiles] of bySubDir.entries()) {
          const skMd = subFiles.find((f) => f.parts.length === 1 && f.parts[0].toLowerCase() === 'skill.md');
          if (!skMd) continue;
          const frontName = extractMdSkillName(skMd.buf.toString('utf8'));
          const slug = sanitizeSlug(frontName || dirName);
          if (!slug) continue;
          const targetDir = path.resolve(skillsRoot, slug);
          if (!targetDir.startsWith(skillsRoot + path.sep)) continue;
          if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
          safeWriteTree(targetDir, subFiles);
          importedNames.push(frontName || slug);
          importedSlugs.push(slug);
        }
      }

      if (!importedSlugs.length) {
        return json(res, 400, { ok: false, error: '压缩包内未找到 plugin.json 或 SKILL.md，请确认导入的是有效的 Skill 或插件包' });
      }
      enableSkillNames([...importedNames, ...importedSlugs]);
      invalidateSkillsCache();
      for (const sl of importedSlugs) {
        try { get?.('giteeSync')?.noteCustomSkillSaved?.(sl); } catch { /* ignore */ }
      }
      try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
      log('[plugin:import-zip-skills]', importedSlugs.join(','));
      return json(res, 200, {
        ok: true,
        kind: 'skill',
        imported: importedNames,
        skills: scanSkills(skillCwd),
        disabledSkills: settings.disabledSkills || [],
        modules: buildModulesPayload(),
        settings: buildPublicSettingsWithShare(),
      });
    }, { silentBody: true, maxBytes: 34 * 1024 * 1024 })
    .jsonGet('/api/skills', async ({ res, url }) => {
      return json(res, 200, {
        skills: scanSkills(resolveAllowedWorkspaceCwd(url.searchParams.get('cwd')) || settings.cwd),
        disabledSkills: settings.disabledSkills || [],
      });
    })
    .jsonGet('/api/skills/content', async ({ res, url }) => {
      const name = String(url.searchParams.get('name') || '').trim();
      if (!name) return json(res, 400, { ok: false, error: '缺少技能名称' });
      const resolved = resolveEditableSkillFile(name, url.searchParams.get('cwd'));
      if (resolved.error) return json(res, resolved.status, { ok: false, error: resolved.error });
      try {
        const content = fs.readFileSync(resolved.targetFile, 'utf8');
        return json(res, 200, {
          ok: true,
          name: resolved.found.name,
          description: resolved.found.description || '',
          path: resolved.found.path,
          source: resolved.found.source || '',
          builtin: Boolean(resolved.found.builtin),
          enabled: resolved.found.enabled !== false,
          content,
        });
      } catch (e) {
        return json(res, 500, { ok: false, error: `读取技能内容失败: ${e?.message || e}` });
      }
    })
    .jsonPost('/api/skills/content', async ({ res, body: b }) => {
      const name = String(b?.name || '').trim();
      if (!name) return json(res, 400, { ok: false, error: '缺少技能名称' });
      if (typeof b?.content !== 'string') return json(res, 400, { ok: false, error: '缺少技能正文内容' });
      const nextContent = b.content;
      if (Buffer.byteLength(nextContent, 'utf8') > 256 * 1024) {
        return json(res, 400, { ok: false, error: '技能文件内容过大（上限 256KB）' });
      }
      const resolved = resolveEditableSkillFile(name, b?.cwd);
      if (resolved.error) return json(res, resolved.status, { ok: false, error: resolved.error });
      try {
        writeFileAtomicSync(resolved.targetFile, nextContent);
        invalidateSkillsCache();
        const isCustomDataSkill = Boolean(
          DATA_DIR && isInsideRootPath(resolved.targetDir, canonicalLocalPath(path.join(DATA_DIR, 'skills'))),
        );
        if (isCustomDataSkill) {
          try { get?.('giteeSync')?.noteCustomSkillSaved?.(path.basename(resolved.targetDir)); } catch { /* ignore */ }
        }
        const skills = scanSkills(resolved.skillCwd);
        const updated = skills.find((x) => canonicalLocalPath(x.path) === resolved.targetFile)
          || skills.find((x) => x.name === name)
          || null;
        return json(res, 200, {
          ok: true,
          name: updated?.name || name,
          description: updated?.description || '',
          path: resolved.found.path,
          content: nextContent,
          skills,
          disabledSkills: settings.disabledSkills || [],
        });
      } catch (e) {
        return json(res, 500, { ok: false, error: `保存技能内容失败: ${e?.message || e}` });
      }
    }, { silentBody: true })
    .jsonPost('/api/skills/delete', async ({ res, body: b }) => {
      const name = String(b.name || '').trim();
      if (!name) return json(res, 400, { error: '缺少技能名称' });
      const skillCwd = resolveAllowedWorkspaceCwd(b.cwd) || settings.cwd;
      const found = scanSkills(skillCwd).find((x) => x.name === name);
      if (!found?.dir) return json(res, 404, { error: '找不到这个技能' });
      const roots = skillRoots(skillCwd).map((r) => path.resolve(r.dir));
      const targetDir = path.resolve(found.dir);
      const isSafe = roots.some((rootDir) => targetDir.startsWith(rootDir + path.sep));
      if (!isSafe) return json(res, 400, { error: '技能目录不在允许管理的范围内' });
      const isCustomDataSkill = Boolean(DATA_DIR && targetDir.startsWith(path.resolve(DATA_DIR, 'skills') + path.sep));
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: false });
      // 记录到禁用清单，并立即扫清所有同名残留目录（如 swarm 的多变体目录），防止官方 CLI 升级后再次写回
      const dis = new Set(settings.disabledSkills || []);
      dis.add(name);
      settings.disabledSkills = [...dis];
      saveSettings();
      try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
      if (isCustomDataSkill) {
        try { get?.('giteeSync')?.noteCustomSkillDeleted?.(name); } catch { /* ignore */ }
      }
      invalidateSkillsCache();
      return json(res, 200, {
        ok: true,
        deleted: true,
        skills: scanSkills(skillCwd),
        disabledSkills: settings.disabledSkills,
      });
    })
    .jsonPost('/api/skills/toggle', async ({ res, body: b }) => {
      const name = String(b?.name || '').trim();
      if (!name) return json(res, 400, { error: '缺少技能名称' });
      const enabled = Boolean(b?.enabled);
      const skillCwd = resolveAllowedWorkspaceCwd(b?.cwd) || settings.cwd;
      const muted = new Set(Array.isArray(settings.mutedSkills) ? settings.mutedSkills.map((x) => String(x || '').trim()).filter(Boolean) : []);
      if (enabled) muted.delete(name);
      else muted.add(name);
      settings.mutedSkills = [...muted];
      saveSettings();
      invalidateSkillsCache();
      try { get?.('profileSync')?.noteServerSettingsChanged?.(); } catch { /* ignore */ }
      return json(res, 200, {
        ok: true,
        name,
        enabled,
        skills: scanSkills(skillCwd),
        disabledSkills: settings.disabledSkills || [],
        mutedSkills: settings.mutedSkills || [],
      });
    }, { silentBody: true });
}
