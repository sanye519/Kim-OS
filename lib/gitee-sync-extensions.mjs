import fs from 'node:fs';
import path from 'node:path';

export const VALID_EXT_SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_EXT_FILE_RE = /\.(?:md|json|txt|js|mjs|cjs|css|svg|yaml|yml)$/i;
const MAX_SYNC_EXT_FILE_BYTES = 256 * 1024;
const MAX_SYNC_EXT_BUNDLE_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_EXT_FILES_PER_PKG = 60;

export function createGiteeSyncExtensions({
  DATA_DIR,
  getRuntimeState,
  sanitizeTombstoneMap,
  saveRuntimeState,
  invalidateSkillsCache,
  scheduleDebouncedSync,
} = {}) {
  function collectSafePackageFiles(baseDir, budget) {
    const files = [];
    let maxMtime = 0;
    const resolvedBase = path.resolve(baseDir);
    const walk = (dir, relPrefix) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (files.length >= MAX_SYNC_EXT_FILES_PER_PKG || budget.remaining <= 0) return;
        const name = String(ent.name || '');
        if (!name || name.startsWith('.') || name === 'node_modules' || ent.isSymbolicLink?.()) continue;
        const abs = path.join(dir, name);
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        if (ent.isDirectory()) {
          walk(abs, rel);
        } else if (ent.isFile() && SAFE_EXT_FILE_RE.test(name)) {
          try {
            const st = fs.statSync(abs);
            if (st.size > MAX_SYNC_EXT_FILE_BYTES || st.size > budget.remaining) continue;
            const content = fs.readFileSync(abs, 'utf8');
            if (content.includes('\u0000')) continue;
            budget.remaining -= Buffer.byteLength(content, 'utf8');
            const mtime = Math.floor(st.mtimeMs || 0);
            if (mtime > maxMtime) maxMtime = mtime;
            files.push({ path: rel, content });
          } catch { /* ignore */ }
        }
      }
    };
    if (fs.existsSync(resolvedBase)) walk(resolvedBase, '');
    return { files, updatedAt: maxMtime };
  }

  function exportLocalExtensionsSnapshot() {
    const budget = { remaining: MAX_SYNC_EXT_BUNDLE_BYTES };
    const skills = [];
    const plugins = [];

    const skillsRoot = path.join(DATA_DIR, 'skills');
    if (fs.existsSync(skillsRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(skillsRoot, { withFileTypes: true }); } catch { ents = []; }
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (!ent.isDirectory() || ent.isSymbolicLink?.()) continue;
        const slug = String(ent.name || '').trim();
        if (!VALID_EXT_SLUG_RE.test(slug) || slug.startsWith('.')) continue;
        const dir = path.join(skillsRoot, slug);
        if (!fs.existsSync(path.join(dir, 'SKILL.md'))) continue;
        const { files, updatedAt } = collectSafePackageFiles(dir, budget);
        if (files.length) skills.push({ slug, updatedAt, files });
      }
    }

    const pluginsRoot = path.join(DATA_DIR, 'plugins');
    if (fs.existsSync(pluginsRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(pluginsRoot, { withFileTypes: true }); } catch { ents = []; }
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (!ent.isDirectory() || ent.isSymbolicLink?.()) continue;
        const slug = String(ent.name || '').trim();
        if (!VALID_EXT_SLUG_RE.test(slug) || slug.startsWith('.')) continue;
        const dir = path.join(pluginsRoot, slug);
        if (!fs.existsSync(path.join(dir, 'plugin.json'))) continue;
        const { files, updatedAt } = collectSafePackageFiles(dir, budget);
        if (files.length) plugins.push({ slug, updatedAt, files });
      }
    }

    const skillTombstones = Object.fromEntries(
      Object.entries(sanitizeTombstoneMap(getRuntimeState().customSkillTombstones))
        .sort(([a], [b]) => a.localeCompare(b)),
    );
    const pluginTombstones = Object.fromEntries(
      Object.entries(sanitizeTombstoneMap(getRuntimeState().externalPluginTombstones))
        .sort(([a], [b]) => a.localeCompare(b)),
    );
    getRuntimeState().knownExternalPlugins = listLocalExternalPluginSlugs();
    return { version: 1, skills, plugins, skillTombstones, pluginTombstones };
  }

  function listLocalExternalPluginSlugs() {
    const pluginsRoot = path.join(DATA_DIR, 'plugins');
    let ents = [];
    try { ents = fs.readdirSync(pluginsRoot, { withFileTypes: true }); } catch { return []; }
    return ents
      .filter((ent) => ent.isDirectory() && !ent.isSymbolicLink?.())
      .map((ent) => String(ent.name || '').trim())
      .filter((slug) => VALID_EXT_SLUG_RE.test(slug) && !slug.startsWith('.') && fs.existsSync(path.join(pluginsRoot, slug, 'plugin.json')))
      .sort();
  }

  // A plugin folder that existed at the last export but is gone now was deleted on this device:
  // record a tombstone so other devices remove it too instead of syncing it back here.
  // A plugin present locally that is newer than its tombstone was re-added: drop the tombstone.
  function detectLocalPluginDeletions() {
    const tombs = sanitizeTombstoneMap(getRuntimeState().externalPluginTombstones);
    // Whole plugins folder missing looks like a data reset, not a deliberate delete: never mass-tombstone.
    if (!fs.existsSync(path.join(DATA_DIR, 'plugins'))) {
      getRuntimeState().externalPluginTombstones = tombs;
      return false;
    }
    const present = new Set(listLocalExternalPluginSlugs());
    const now = Date.now();
    let changed = false;
    for (const slug of Array.isArray(getRuntimeState().knownExternalPlugins) ? getRuntimeState().knownExternalPlugins : []) {
      if (!present.has(slug) && !tombs[slug]) {
        tombs[slug] = now;
        changed = true;
      }
    }
    for (const slug of present) {
      if (tombs[slug] && localDirMaxMtime(path.join(DATA_DIR, 'plugins', slug)) > tombs[slug]) {
        delete tombs[slug];
        changed = true;
      }
    }
    getRuntimeState().externalPluginTombstones = tombs;
    return changed;
  }

  function localDirMaxMtime(dirPath) {
    if (!fs.existsSync(dirPath)) return 0;
    let maxTs = 0;
    const walk = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        if (!ent.name || ent.name.startsWith('.') || ent.name === 'node_modules' || ent.isSymbolicLink?.()) continue;
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile()) {
          try {
            const m = Math.floor(fs.statSync(p).mtimeMs || 0);
            if (m > maxTs) maxTs = m;
          } catch { /* ignore */ }
        }
      }
    };
    walk(dirPath);
    return maxTs;
  }

  function writeSyncedPackageFiles(rootDir, slug, files, updatedAt) {
    if (!VALID_EXT_SLUG_RE.test(slug) || slug === '.' || slug === '..') return false;
    if (!Array.isArray(files) || !files.length) return false;
    const safeFiles = [];
    for (const f of files.slice(0, MAX_SYNC_EXT_FILES_PER_PKG)) {
      const rel = String(f?.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel || rel.includes('..') || rel.split('/').some((seg) => !seg || seg.startsWith('.') || seg === 'node_modules')) continue;
      if (!SAFE_EXT_FILE_RE.test(rel)) continue;
      if (typeof f?.content !== 'string' || Buffer.byteLength(f.content, 'utf8') > MAX_SYNC_EXT_FILE_BYTES) continue;
      safeFiles.push({ rel, content: f.content });
    }
    if (!safeFiles.length) return false;
    const pkgDir = path.resolve(rootDir, slug);
    const resolvedRoot = path.resolve(rootDir);
    if (!pkgDir.startsWith(resolvedRoot + path.sep)) return false;
    fs.mkdirSync(pkgDir, { recursive: true });
    let mutated = false;
    const targetDate = updatedAt > 0 ? new Date(updatedAt) : null;
    for (const sf of safeFiles) {
      const dest = path.resolve(pkgDir, sf.rel);
      if (!dest.startsWith(pkgDir + path.sep)) continue;
      let same = false;
      try {
        if (fs.existsSync(dest) && fs.readFileSync(dest, 'utf8') === sf.content) same = true;
      } catch { /* ignore */ }
      if (!same) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, sf.content, 'utf8');
        mutated = true;
      }
      if (targetDate) {
        try { fs.utimesSync(dest, targetDate, targetDate); } catch { /* ignore */ }
      }
    }
    return mutated;
  }

  function mergeRemoteExtensionsFromDevices(devices) {
    detectLocalPluginDeletions();
    const mergedTombstones = sanitizeTombstoneMap(getRuntimeState().customSkillTombstones);
    const mergedPluginTombstones = sanitizeTombstoneMap(getRuntimeState().externalPluginTombstones);
    const bestSkills = new Map();
    const bestPlugins = new Map();

    for (const dev of devices) {
      const extPath = path.join(dev.dir, 'extensions.json');
      if (!fs.existsSync(extPath)) continue;
      let parsed = null;
      try { parsed = JSON.parse(fs.readFileSync(extPath, 'utf8')); } catch { continue; }
      if (!parsed || typeof parsed !== 'object') continue;
      for (const [slug, ts] of Object.entries(sanitizeTombstoneMap(parsed.skillTombstones))) {
        if (ts > (mergedTombstones[slug] || 0)) mergedTombstones[slug] = ts;
      }
      for (const [slug, ts] of Object.entries(sanitizeTombstoneMap(parsed.pluginTombstones))) {
        if (ts > (mergedPluginTombstones[slug] || 0)) mergedPluginTombstones[slug] = ts;
      }
      for (const sk of Array.isArray(parsed.skills) ? parsed.skills : []) {
        const slug = String(sk?.slug || '').trim();
        const ts = Number(sk?.updatedAt || 0) || 0;
        if (!VALID_EXT_SLUG_RE.test(slug) || !Array.isArray(sk?.files) || !sk.files.length) continue;
        const prev = bestSkills.get(slug);
        if (!prev || ts > prev.updatedAt) bestSkills.set(slug, { slug, updatedAt: ts, files: sk.files });
      }
      for (const pl of Array.isArray(parsed.plugins) ? parsed.plugins : []) {
        const slug = String(pl?.slug || '').trim();
        const ts = Number(pl?.updatedAt || 0) || 0;
        if (!VALID_EXT_SLUG_RE.test(slug) || !Array.isArray(pl?.files) || !pl.files.length) continue;
        const prev = bestPlugins.get(slug);
        if (!prev || ts > prev.updatedAt) bestPlugins.set(slug, { slug, updatedAt: ts, files: pl.files });
      }
    }

    let syncedCustomSkills = 0;
    let removedCustomSkills = 0;
    let syncedExternalPlugins = 0;
    let removedExternalPlugins = 0;
    const skillsRoot = path.join(DATA_DIR, 'skills');
    const pluginsRoot = path.join(DATA_DIR, 'plugins');

    for (const [slug, delTs] of Object.entries(mergedTombstones)) {
      const localDir = path.join(skillsRoot, slug);
      if (fs.existsSync(localDir)) {
        const localMtime = localDirMaxMtime(localDir);
        if (delTs > localMtime) {
          try {
            fs.rmSync(localDir, { recursive: true, force: true });
            removedCustomSkills += 1;
          } catch { /* ignore */ }
        }
      }
    }

    for (const sk of bestSkills.values()) {
      const tombTs = mergedTombstones[sk.slug] || 0;
      if (tombTs > sk.updatedAt) continue;
      const localDir = path.join(skillsRoot, sk.slug);
      const localMtime = localDirMaxMtime(localDir);
      if (!fs.existsSync(localDir) || sk.updatedAt > localMtime) {
        if (writeSyncedPackageFiles(skillsRoot, sk.slug, sk.files, sk.updatedAt)) {
          syncedCustomSkills += 1;
        }
      }
    }

    for (const [slug, delTs] of Object.entries(mergedPluginTombstones)) {
      const localDir = path.resolve(pluginsRoot, slug);
      if (!localDir.startsWith(path.resolve(pluginsRoot) + path.sep)) continue;
      if (fs.existsSync(localDir) && delTs > localDirMaxMtime(localDir)) {
        try {
          fs.rmSync(localDir, { recursive: true, force: true });
          removedExternalPlugins += 1;
        } catch { /* ignore */ }
      }
    }

    for (const pl of bestPlugins.values()) {
      if ((mergedPluginTombstones[pl.slug] || 0) > pl.updatedAt) continue;
      const localDir = path.join(pluginsRoot, pl.slug);
      const localMtime = localDirMaxMtime(localDir);
      if (!fs.existsSync(localDir) || pl.updatedAt > localMtime) {
        if (writeSyncedPackageFiles(pluginsRoot, pl.slug, pl.files, pl.updatedAt)) {
          syncedExternalPlugins += 1;
        }
      }
    }

    getRuntimeState().customSkillTombstones = mergedTombstones;
    getRuntimeState().externalPluginTombstones = mergedPluginTombstones;
    if (syncedCustomSkills || removedCustomSkills || syncedExternalPlugins || removedExternalPlugins) {
      try { invalidateSkillsCache(); } catch { /* ignore */ }
    }
    return { syncedCustomSkills, removedCustomSkills, syncedExternalPlugins, removedExternalPlugins };
  }

  function noteCustomSkillSaved(slug) {
    const clean = String(slug || '').trim();
    if (!VALID_EXT_SLUG_RE.test(clean)) return;
    if (getRuntimeState().customSkillTombstones && getRuntimeState().customSkillTombstones[clean]) {
      delete getRuntimeState().customSkillTombstones[clean];
      saveRuntimeState();
    }
    scheduleDebouncedSync('custom-skill-saved');
  }

  function noteCustomSkillDeleted(slug) {
    const clean = String(slug || '').trim();
    if (!VALID_EXT_SLUG_RE.test(clean)) return;
    if (!getRuntimeState().customSkillTombstones || typeof getRuntimeState().customSkillTombstones !== 'object') {
      getRuntimeState().customSkillTombstones = {};
    }
    getRuntimeState().customSkillTombstones[clean] = Date.now();
    saveRuntimeState();
    scheduleDebouncedSync('custom-skill-deleted');
  }

  return {
    exportLocalExtensionsSnapshot,
    detectLocalPluginDeletions,
    mergeRemoteExtensionsFromDevices,
    noteCustomSkillSaved,
    noteCustomSkillDeleted,
  };
}
