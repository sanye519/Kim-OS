(() => {
  'use strict';

  /* ── Shared exact Myers + Patience anchoring line-diff engine ──
   * Single source of truth for both browser (<script src="/shared/30-line-diff.js">)
   * and Node backend (lib/line-diff.mjs). */
  const MAX_MYERS_STATS_D = 12000;
  const MAX_MYERS_OPS_D = 2000;

  function splitTextLines(text) {
    if (text == null) return [];
    const str = String(text);
    if (!str.length) return [];
    const lines = str.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  function internLines(lines, idMap, state) {
    const ids = new Int32Array(lines.length);
    for (let i = 0; i < lines.length; i += 1) {
      let id = idMap.get(lines[i]);
      if (id === undefined) {
        id = state.nextId++;
        idMap.set(lines[i], id);
      }
      ids[i] = id;
    }
    return ids;
  }

  function trimCommonEdges(aIds, aStart, aLen, bIds, bStart, bLen) {
    let p = 0;
    const minLen = Math.min(aLen, bLen);
    while (p < minLen && aIds[aStart + p] === bIds[bStart + p]) p += 1;
    let aEnd = aLen;
    let bEnd = bLen;
    while (aEnd > p && bEnd > p && aIds[aStart + aEnd - 1] === bIds[bStart + bEnd - 1]) {
      aEnd -= 1;
      bEnd -= 1;
    }
    return { p, aEnd, bEnd, n: aEnd - p, m: bEnd - p };
  }

  function myersEditDistanceIds(aIds, aStart, aLen, bIds, bStart, bLen, maxD = MAX_MYERS_STATS_D) {
    if (aLen === 0) return bLen;
    if (bLen === 0) return aLen;
    const limit = Math.min(aLen + bLen, maxD);
    const offset = limit + 1;
    const v = new Int32Array(2 * limit + 3);
    v.fill(-1);
    let x0 = 0;
    while (x0 < aLen && x0 < bLen && aIds[aStart + x0] === bIds[bStart + x0]) x0 += 1;
    if (x0 === aLen && x0 === bLen) return 0;
    v[offset] = x0;
    for (let d = 1; d <= limit; d += 1) {
      for (let k = -d; k <= d; k += 2) {
        const downPrev = k !== d ? v[offset + k + 1] : -1;
        const rightPrev = k !== -d ? v[offset + k - 1] : -1;
        const canDown = downPrev >= 0 && (downPrev - k) <= bLen;
        const canRight = rightPrev >= 0 && (rightPrev + 1) <= aLen;
        if (!canDown && !canRight) { v[offset + k] = -1; continue; }
        let x = (!canRight || (canDown && rightPrev + 1 <= downPrev)) ? downPrev : rightPrev + 1;
        let y = x - k;
        while (x < aLen && y < bLen && aIds[aStart + x] === bIds[bStart + y]) { x += 1; y += 1; }
        v[offset + k] = x;
        if (x === aLen && y === bLen) return d;
      }
    }
    return -1;
  }

  function findUniqueAnchors(aIds, aStart, aLen, bIds, bStart, bLen) {
    const aPos = new Map();
    for (let i = 0; i < aLen; i += 1) {
      const id = aIds[aStart + i];
      aPos.set(id, aPos.has(id) ? -1 : i);
    }
    const bPos = new Map();
    for (let j = 0; j < bLen; j += 1) {
      const id = bIds[bStart + j];
      const ai = aPos.get(id);
      if (ai == null || ai < 0) continue;
      bPos.set(id, bPos.has(id) ? -1 : j);
    }
    const pairs = [];
    for (let i = 0; i < aLen; i += 1) {
      const id = aIds[aStart + i];
      if (aPos.get(id) !== i) continue;
      const j = bPos.get(id);
      if (j != null && j >= 0) pairs.push([i, j]);
    }
    if (!pairs.length) return [];
    const tails = [];
    const prev = new Int32Array(pairs.length);
    prev.fill(-1);
    for (let i = 0; i < pairs.length; i += 1) {
      const bj = pairs[i][1];
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pairs[tails[mid]][1] < bj) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prev[i] = tails[lo - 1];
      tails[lo] = i;
    }
    const anchors = [];
    for (let cur = tails.length ? tails[tails.length - 1] : -1; cur >= 0; cur = prev[cur]) anchors.push(pairs[cur]);
    anchors.reverse();
    return anchors;
  }

  function countDiffIdsSlice(aIds, aStart, aLen, bIds, bStart, bLen, depth = 0) {
    const { p, n, m } = trimCommonEdges(aIds, aStart, aLen, bIds, bStart, bLen);
    if (n === 0) return { added: m, removed: 0 };
    if (m === 0) return { added: 0, removed: n };
    const d = myersEditDistanceIds(aIds, aStart + p, n, bIds, bStart + p, m, MAX_MYERS_STATS_D);
    if (d >= 0) return { added: (d + m - n) >> 1, removed: (d + n - m) >> 1 };
    if (depth < 6) {
      const anchors = findUniqueAnchors(aIds, aStart + p, n, bIds, bStart + p, m);
      if (anchors.length) {
        let added = 0, removed = 0, approximate = false, prevA = 0, prevB = 0;
        for (const [ai, bi] of anchors) {
          if (ai > prevA || bi > prevB) {
            const sub = countDiffIdsSlice(aIds, aStart + p + prevA, ai - prevA, bIds, bStart + p + prevB, bi - prevB, depth + 1);
            added += sub.added; removed += sub.removed;
            if (sub.approximate) approximate = true;
          }
          prevA = ai + 1; prevB = bi + 1;
        }
        if (n > prevA || m > prevB) {
          const tail = countDiffIdsSlice(aIds, aStart + p + prevA, n - prevA, bIds, bStart + p + prevB, m - prevB, depth + 1);
          added += tail.added; removed += tail.removed;
          if (tail.approximate) approximate = true;
        }
        return approximate ? { added, removed, approximate: true } : { added, removed };
      }
    }
    const freq = new Map();
    for (let i = 0; i < n; i += 1) {
      const id = aIds[aStart + p + i];
      freq.set(id, (freq.get(id) || 0) + 1);
    }
    let overlap = 0;
    for (let j = 0; j < m; j += 1) {
      const id = bIds[bStart + p + j];
      const c = freq.get(id) || 0;
      if (c > 0) { freq.set(id, c - 1); overlap += 1; }
    }
    return { added: m - overlap, removed: n - overlap, approximate: true };
  }

  function diffLineStats(oldText, newText) {
    const aLines = Array.isArray(oldText) ? oldText : splitTextLines(oldText);
    const bLines = Array.isArray(newText) ? newText : splitTextLines(newText);
    let p = 0;
    const minLen = Math.min(aLines.length, bLines.length);
    while (p < minLen && aLines[p] === bLines[p]) p += 1;
    let aEnd = aLines.length, bEnd = bLines.length;
    while (aEnd > p && bEnd > p && aLines[aEnd - 1] === bLines[bEnd - 1]) { aEnd -= 1; bEnd -= 1; }
    const n = aEnd - p, m = bEnd - p;
    if (n === 0 && m === 0) return { added: 0, removed: 0 };
    if (n === 0) return { added: m, removed: 0 };
    if (m === 0) return { added: 0, removed: n };
    const idMap = new Map();
    const aRaw = internLines(aLines.slice(p, aEnd), idMap, { nextId: 1 });
    const inB = new Uint8Array(idMap.size + 1);
    const bFiltArr = [];
    let extraAdded = 0;
    for (let j = 0; j < m; j += 1) {
      const id = idMap.get(bLines[p + j]);
      if (id !== undefined) { inB[id] = 1; bFiltArr.push(id); } else extraAdded += 1;
    }
    const aFiltArr = [];
    let extraRemoved = 0;
    for (let i = 0; i < n; i += 1) {
      if (inB[aRaw[i]]) aFiltArr.push(aRaw[i]); else extraRemoved += 1;
    }
    if (!aFiltArr.length || !bFiltArr.length) {
      return { added: extraAdded + bFiltArr.length, removed: extraRemoved + aFiltArr.length };
    }
    const sub = countDiffIdsSlice(Int32Array.from(aFiltArr), 0, aFiltArr.length, Int32Array.from(bFiltArr), 0, bFiltArr.length, 0);
    return {
      added: extraAdded + sub.added,
      removed: extraRemoved + sub.removed,
      ...(sub.approximate ? { approximate: true } : {}),
    };
  }

  function myersDiffOpsSlice(aLines, aIds, aStart, aLen, bLines, bIds, bStart, bLen, maxD = MAX_MYERS_OPS_D) {
    if (aLen === 0) return Array.from({ length: bLen }, (_, j) => ({ type: 'add', text: bLines[bStart + j] }));
    if (bLen === 0) return Array.from({ length: aLen }, (_, i) => ({ type: 'del', text: aLines[aStart + i] }));
    const limit = Math.min(aLen + bLen, maxD);
    const offset = limit + 1;
    const v = new Int32Array(2 * limit + 3);
    v.fill(-1);
    const trace = [];
    let x0 = 0;
    while (x0 < aLen && x0 < bLen && aIds[aStart + x0] === bIds[bStart + x0]) x0 += 1;
    v[offset] = x0;
    trace.push(Int32Array.from([x0]));
    if (x0 === aLen && x0 === bLen) return Array.from({ length: aLen }, (_, i) => ({ type: 'ctx', text: aLines[aStart + i] }));
    let foundD = -1;
    for (let d = 1; d <= limit; d += 1) {
      const snap = new Int32Array(d + 1);
      snap.fill(-1);
      let idx = 0;
      for (let k = -d; k <= d; k += 2, idx += 1) {
        const downPrev = k !== d ? v[offset + k + 1] : -1;
        const rightPrev = k !== -d ? v[offset + k - 1] : -1;
        const canDown = downPrev >= 0 && (downPrev - k) <= bLen;
        const canRight = rightPrev >= 0 && (rightPrev + 1) <= aLen;
        if (!canDown && !canRight) { v[offset + k] = -1; continue; }
        let x = (!canRight || (canDown && rightPrev + 1 <= downPrev)) ? downPrev : rightPrev + 1;
        let y = x - k;
        while (x < aLen && y < bLen && aIds[aStart + x] === bIds[bStart + y]) { x += 1; y += 1; }
        v[offset + k] = x;
        snap[idx] = x;
        if (x === aLen && y === bLen) { foundD = d; break; }
      }
      trace.push(snap);
      if (foundD >= 0) break;
    }
    if (foundD < 0) return null;
    const revOps = [];
    let x = aLen, y = bLen;
    for (let d = foundD; d > 0; d -= 1) {
      const prevSnap = trace[d - 1];
      const k = x - y;
      const downIdx = (k + 1 + (d - 1)) >> 1;
      const rightIdx = (k - 1 + (d - 1)) >> 1;
      const downPrev = (k !== d && downIdx >= 0 && downIdx < prevSnap.length) ? prevSnap[downIdx] : -1;
      const rightPrev = (k !== -d && rightIdx >= 0 && rightIdx < prevSnap.length) ? prevSnap[rightIdx] : -1;
      const canDown = downPrev >= 0 && (downPrev - k) <= bLen;
      const canRight = rightPrev >= 0 && (rightPrev + 1) <= aLen;
      const pickDown = !canRight || (canDown && rightPrev + 1 <= downPrev);
      const prevK = pickDown ? k + 1 : k - 1;
      const prevX = pickDown ? downPrev : rightPrev;
      const prevY = prevX - prevK;
      const startX = pickDown ? prevX : prevX + 1;
      const startY = pickDown ? prevY + 1 : prevY;
      while (x > startX && y > startY) { x -= 1; y -= 1; revOps.push({ type: 'ctx', text: aLines[aStart + x] }); }
      if (pickDown) { y -= 1; revOps.push({ type: 'add', text: bLines[bStart + y] }); }
      else { x -= 1; revOps.push({ type: 'del', text: aLines[aStart + x] }); }
    }
    while (x > 0 && y > 0) { x -= 1; y -= 1; revOps.push({ type: 'ctx', text: aLines[aStart + x] }); }
    revOps.reverse();
    return revOps;
  }

  function diffOpsRecursive(aLines, aIds, aStart, aLen, bLines, bIds, bStart, bLen, depth = 0) {
    const { p, aEnd, bEnd, n: midA, m: midB } = trimCommonEdges(aIds, aStart, aLen, bIds, bStart, bLen);
    const out = [];
    for (let i = 0; i < p; i += 1) out.push({ type: 'ctx', text: aLines[aStart + i] });
    if (midA > 0 || midB > 0) {
      const direct = myersDiffOpsSlice(aLines, aIds, aStart + p, midA, bLines, bIds, bStart + p, midB, MAX_MYERS_OPS_D);
      if (direct) out.push(...direct);
      else {
        const anchors = depth < 6 ? findUniqueAnchors(aIds, aStart + p, midA, bIds, bStart + p, midB) : [];
        if (anchors.length) {
          let prevA = 0, prevB = 0;
          for (const [ai, bi] of anchors) {
            if (ai > prevA || bi > prevB) out.push(...diffOpsRecursive(aLines, aIds, aStart + p + prevA, ai - prevA, bLines, bIds, bStart + p + prevB, bi - prevB, depth + 1));
            out.push({ type: 'ctx', text: aLines[aStart + p + ai] });
            prevA = ai + 1; prevB = bi + 1;
          }
          if (midA > prevA || midB > prevB) out.push(...diffOpsRecursive(aLines, aIds, aStart + p + prevA, midA - prevA, bLines, bIds, bStart + p + prevB, midB - prevB, depth + 1));
        } else {
          for (let i = 0; i < midA; i += 1) out.push({ type: 'del', text: aLines[aStart + p + i] });
          for (let j = 0; j < midB; j += 1) out.push({ type: 'add', text: bLines[bStart + p + j] });
        }
      }
    }
    for (let i = aEnd; i < aLen; i += 1) out.push({ type: 'ctx', text: aLines[aStart + i] });
    return out;
  }

  function diffLineOps(oldText, newText) {
    const aLines = Array.isArray(oldText) ? oldText : splitTextLines(oldText);
    const bLines = Array.isArray(newText) ? newText : splitTextLines(newText);
    if (!aLines.length && !bLines.length) return [];
    if (!aLines.length) return bLines.map((text) => ({ type: 'add', text }));
    if (!bLines.length) return aLines.map((text) => ({ type: 'del', text }));
    const idMap = new Map();
    const state = { nextId: 1 };
    const aIds = internLines(aLines, idMap, state);
    const bIds = internLines(bLines, idMap, state);
    return diffOpsRecursive(aLines, aIds, 0, aLines.length, bLines, bIds, 0, bLines.length, 0);
  }

  function collectHunkRanges(ops, context = 3) {
    const ctx = Math.max(0, Number(context) || 0);
    const ranges = [];
    let curOld = 1, curNew = 1;
    const indexed = ops.map((op) => {
      const rec = { ...op, oldLine: curOld, newLine: curNew };
      if (op.type === 'ctx') { curOld += 1; curNew += 1; }
      else if (op.type === 'del') curOld += 1;
      else if (op.type === 'add') curNew += 1;
      return rec;
    });
    for (let i = 0; i < indexed.length; i += 1) {
      if (indexed[i].type === 'ctx') continue;
      const start = Math.max(0, i - ctx);
      const end = Math.min(indexed.length - 1, i + ctx);
      if (ranges.length && start <= ranges[ranges.length - 1][1] + 1) ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
      else ranges.push([start, end]);
    }
    return { indexed, ranges };
  }

  function buildHunkHeader(slice) {
    let oldCount = 0, newCount = 0;
    for (const op of slice) {
      if (op.type === 'ctx') { oldCount += 1; newCount += 1; }
      else if (op.type === 'del') oldCount += 1;
      else if (op.type === 'add') newCount += 1;
    }
    const oldStart = oldCount > 0 ? slice[0].oldLine : Math.max(0, slice[0].oldLine - 1);
    const newStart = newCount > 0 ? slice[0].newLine : Math.max(0, slice[0].newLine - 1);
    return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
  }

  function collapseDiffOpsToHunks(ops, context = 3) {
    if (!Array.isArray(ops) || ops.length <= 60) return ops;
    const { indexed, ranges } = collectHunkRanges(ops, context);
    if (!ranges.length) return ops.slice(0, 20);
    const out = [];
    for (const [start, end] of ranges) {
      const slice = indexed.slice(start, end + 1);
      out.push({ type: 'hunk', text: buildHunkHeader(slice) });
      out.push(...slice);
    }
    return out;
  }

  function formatUnifiedDiffHunks(ops, context = 3) {
    if (!Array.isArray(ops) || !ops.length) return '';
    const { indexed, ranges } = collectHunkRanges(ops, context);
    if (!ranges.length) return '';
    const outLines = [];
    for (const [start, end] of ranges) {
      const slice = indexed.slice(start, end + 1);
      outLines.push(buildHunkHeader(slice));
      for (const op of slice) outLines.push((op.type === 'add' ? '+ ' : (op.type === 'del' ? '- ' : '  ')) + op.text);
    }
    return outLines.join('\n');
  }

  const api = Object.freeze({ diffLineStats, diffLineOps, collapseDiffOpsToHunks, formatUnifiedDiffHunks });
  if (typeof window !== 'undefined') window.AgyLineDiff = api;
  if (typeof globalThis !== 'undefined') globalThis.AgyLineDiff = api;
})();
