import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isModuleEnabled, scanExternalPlugins } from './optional-modules.mjs';

const EXTENSION_OWNED_SKILLS = {
  'gitee-repo': 'gitee',
};

export function createSkillsService({ ROOT_DIR, DATA_DIR = '', settings, validCwd, log = () => {} }) {
  const SKILLS_CACHE_TTL_MS = 15000;
  const skillsCache = new Map();

  function invalidateSkillsCache() {
    skillsCache.clear();
  }

  function skillRoots(cwd) {
    const base = validCwd(cwd) ? path.resolve(cwd) : settings.cwd;
    const roots = [];
    const seenDirs = new Set();
    const add = (dir, opts = {}) => {
      const resolved = path.resolve(dir);
      const key = resolved.toLowerCase();
      if (seenDirs.has(key)) return;
      seenDirs.add(key);
      roots.push({ dir: resolved, ...opts });
    };

    // Match workspace discovery first so project skills override built-ins.
    // Annotate exact nativeHarnesses (auto-discovered by that harness) and ownerHarness
    // (private to one harness's ecosystem so switching harnesses never leaks unrelated skills).
    add(path.join(base, '.agents', 'skills'), {
      builtin: false, source: 'workspace', nativeCli: true, nativeHarnesses: ['agy', 'kimi'], ownerHarness: '',
    });
    for (const folder of ['.agent', '_agents', '_agent']) {
      add(path.join(base, folder, 'skills'), {
        builtin: false, source: 'workspace', nativeCli: true, nativeHarnesses: ['agy'], ownerHarness: '',
      });
    }
    add(path.join(base, '.kimi-code', 'skills'), {
      builtin: false, source: 'workspace', nativeCli: false, nativeHarnesses: ['kimi'], ownerHarness: 'kimi',
    });
    // Keep the original local layout readable for existing users.
    add(path.join(base, '.skills'), { builtin: false, source: 'workspace', nativeCli: false, nativeHarnesses: [], ownerHarness: '' });
    add(path.join(os.homedir(), '.workbuddy', 'skills'), { builtin: false, source: 'user', nativeCli: false, nativeHarnesses: [], ownerHarness: '' });
    add(path.join(os.homedir(), '.gemini', 'config', 'skills'), { builtin: false, source: 'user', nativeCli: true, nativeHarnesses: ['agy'], ownerHarness: 'agy' });
    add(path.join(os.homedir(), '.kimi-code', 'skills'), { builtin: false, source: 'kimi', nativeCli: false, nativeHarnesses: [], ownerHarness: 'kimi' });
    add(path.join(os.homedir(), '.agents', 'skills'), { builtin: false, source: 'agents', nativeCli: false, nativeHarnesses: [], ownerHarness: '' });

    const pluginBase = path.join(os.homedir(), '.gemini', 'config', 'plugins');
    try {
      if (validCwd(pluginBase)) {
        for (const pEnt of fs.readdirSync(pluginBase, { withFileTypes: true })) {
          if (!pEnt.isDirectory()) continue;
          const pluginDir = path.join(pluginBase, pEnt.name);
          let ver = '';
          for (const manifest of ['plugin.json', 'kimi.plugin.json', 'bundle.json']) {
            try {
              const parsed = JSON.parse(fs.readFileSync(path.join(pluginDir, manifest), 'utf8'));
              ver = parsed.version || parsed.metadata?.version || '';
              if (ver) break;
            } catch { /* try the next supported manifest */ }
          }
          add(path.join(pluginDir, 'skills'), {
            builtin: true, pluginName: pEnt.name, version: ver, nativeCli: true, nativeHarnesses: ['agy'], ownerHarness: 'agy',
          });
        }
      }
    } catch { /* ignore unavailable plugin directories */ }

    // User-created custom skills in DATA_DIR/skills & enabled external plugin skill packs in DATA_DIR/plugins/*/skills
    if (DATA_DIR) {
      add(path.join(DATA_DIR, 'skills'), {
        builtin: false, source: 'custom', nativeCli: false, nativeHarnesses: [], ownerHarness: '',
      });
      for (const extPlug of scanExternalPlugins(DATA_DIR)) {
        if (extPlug.skillsDir && isModuleEnabled(settings, extPlug.id)) {
          add(extPlug.skillsDir, {
            builtin: false,
            pluginName: extPlug.name,
            version: extPlug.version || '',
            source: 'external-plugin',
            nativeCli: false,
            nativeHarnesses: [],
            ownerHarness: '',
          });
        }
      }
    }

    add(path.join(ROOT_DIR, '.agents', 'skills'), { builtin: true, nativeCli: false, nativeHarnesses: [], ownerHarness: '' });
    add(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'builtin', 'skills'), {
      builtin: true, nativeCli: true, nativeHarnesses: ['agy'], ownerHarness: 'agy',
    });
    add(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'builtin', 'contrib', 'skills'), {
      builtin: true, nativeCli: true, nativeHarnesses: ['agy'], ownerHarness: 'agy',
    });
    return roots;
  }

  function parseSkillMetadata(raw) {
    const text = String(raw || '').replace(/^\uFEFF/, '');
    const fm = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    // 只解析闭合 YAML frontmatter 内的元数据，不越界扫描正文以免把正文里的 "name:" 误当成技能名
    if (!fm) return { name: '', description: '', read_before_reply: '' };
    const lines = fm[1].split(/\r?\n/);
    const result = { name: '', description: '', read_before_reply: '' };
    const unquote = (v) => String(v || '').trim().replace(/^["']|["']$/g, '');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(name|description|read_before_reply):\s*(.*)$/);
      if (!m) continue;
      const key = m[1];
      let value = m[2].trim();
      if (/^[>|][+-]?$/.test(value)) {
        const fold = value[0] === '>';
        const parts = [];
        while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) {
          i++;
          if (lines[i].trim()) parts.push(lines[i].trim());
        }
        value = parts.join(fold ? ' ' : '\n');
      }
      result[key] = unquote(value);
    }
    return result;
  }

  function scanSkills(cwd) {
    const base = validCwd(cwd) ? path.resolve(cwd) : settings.cwd;
    const hiddenList = settings.hiddenSkills || [];
    const disabledList = settings.disabledSkills || [];
    const mutedList = settings.mutedSkills || [];
    const disabledMods = Array.isArray(settings.disabledModules) ? settings.disabledModules : [];
    const cacheKey = `${String(base).toLowerCase()}|${hiddenList.join(',')}|${disabledList.join(',')}|${mutedList.join(',')}|${disabledMods.join(',')}`;
    const hit = skillsCache.get(cacheKey);
    if (hit && (Date.now() - hit.at) < SKILLS_CACHE_TTL_MS) {
      return hit.items;
    }
    const hidden = new Set(hiddenList);
    const disabled = new Set(disabledList);
    const blocked = new Set([...hiddenList, ...disabledList].map((x) => String(x || '').trim()).filter(Boolean));
    const muted = new Set(mutedList);
    const items = [];
    const seen = new Set();
    for (const { dir: root, builtin, pluginName, version, source, nativeCli, nativeHarnesses, ownerHarness } of skillRoots(cwd)) {
      if (!validCwd(root)) continue;
      let entries = [];
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const skillDir = path.join(root, ent.name);
        const mdPath = path.join(skillDir, 'SKILL.md');
        if (!fs.existsSync(mdPath)) continue;
        let name = ent.name;
        let desc = '';
        let readBeforeReply = false;
        try {
          const meta = parseSkillMetadata(fs.readFileSync(mdPath, 'utf8').slice(0, 12000));
          if (meta.name) name = meta.name;
          if (meta.description) desc = meta.description;
          readBeforeReply = /^(?:true|1|yes)$/i.test(String(meta.read_before_reply || '').trim());
        } catch { /* use the directory name when metadata is unreadable */ }
        if (blocked.has(name) || blocked.has(ent.name)) continue;
        if (seen.has(name) || hidden.has(name)) continue;
        const ownerExt = EXTENSION_OWNED_SKILLS[name];
        if (ownerExt && !isModuleEnabled(settings, ownerExt)) continue;
        seen.add(name);
        items.push({
          name,
          description: desc,
          readBeforeReply,
          path: mdPath,
          dir: skillDir,
          source: pluginName || source || (builtin ? 'builtin' : 'user'),
          version: version || undefined,
          builtin,
          nativeCli: Boolean(nativeCli),
          nativeHarnesses: Array.isArray(nativeHarnesses) ? nativeHarnesses : (nativeCli ? ['agy'] : []),
          ownerHarness: String(ownerHarness || ''),
          enabled: !disabled.has(name) && !muted.has(name),
        });
      }
    }
    skillsCache.set(cacheKey, { at: Date.now(), items });
    if (skillsCache.size > 16) {
      const oldest = skillsCache.keys().next().value;
      if (oldest) skillsCache.delete(oldest);
    }
    return items;
  }

  return {
    skillRoots,
    parseSkillMetadata,
    scanSkills,
    invalidateSkillsCache,
  };
}
