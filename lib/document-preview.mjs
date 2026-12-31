import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { colLettersToIndex as colLettersToIdx } from './util.mjs';

export function createDocumentPreviewService({ IMAGE_EXT_RE, guessMimeFromName, peekZipEntriesFromFile }) {
  function decodeXmlEntities(str) {
    return String(str || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
        try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ''; }
      })
      .replace(/&amp;/g, '&');
  }

  const inflateRawAsync = promisify(zlib.inflateRaw);
  const MAX_TOTAL_INFLATE_BYTES = 64 * 1024 * 1024;
  const MAX_ENTRY_INFLATE_BYTES = 16 * 1024 * 1024;

  async function readZipEntryBuffers(filePath, wantPredicate) {
    const st = await fs.promises.stat(filePath);
    if (st.size < 22) return new Map();
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const tailLen = Math.min(st.size, 65557);
      const tail = Buffer.allocUnsafe(tailLen);
      await handle.read(tail, 0, tailLen, st.size - tailLen);
      let eocdPos = -1;
      for (let i = tailLen - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x06054b50) { eocdPos = i; break; }
      }
      if (eocdPos < 0) return new Map();
      const cdSize = tail.readUInt32LE(eocdPos + 12);
      const cdOffset = tail.readUInt32LE(eocdPos + 16);
      if (!cdSize || cdOffset + cdSize > st.size || cdSize > 16 * 1024 * 1024) return new Map();
      const cd = Buffer.allocUnsafe(cdSize);
      await handle.read(cd, 0, cdSize, cdOffset);
      const out = new Map();
      let off = 0;
      const cdEnd = cd.length;
      let guard = 0;
      let totalInflated = 0;
      while (off + 46 <= cdEnd && guard++ < 4000) {
        if (cd.readUInt32LE(off) !== 0x02014b50) break;
        const method = cd.readUInt16LE(off + 10);
        const compSize = cd.readUInt32LE(off + 20);
        const uncompressedSize = cd.readUInt32LE(off + 24);
        const nameLen = cd.readUInt16LE(off + 28);
        const extraLen = cd.readUInt16LE(off + 30);
        const commentLen = cd.readUInt16LE(off + 32);
        const localOff = cd.readUInt32LE(off + 42);
        const name = cd.subarray(off + 46, off + 46 + nameLen).toString('utf8');
        off += 46 + nameLen + extraLen + commentLen;
        if (!wantPredicate(name)) continue;
        if (localOff + 30 > st.size) continue;
        const lh = Buffer.allocUnsafe(30);
        await handle.read(lh, 0, 30, localOff);
        if (lh.readUInt32LE(0) !== 0x04034b50) continue;
        const lhNameLen = lh.readUInt16LE(26);
        const lhExtraLen = lh.readUInt16LE(28);
        const dataStart = localOff + 30 + lhNameLen + lhExtraLen;
        const dataEnd = Math.min(st.size, dataStart + compSize);
        if (dataEnd < dataStart || dataEnd - dataStart !== compSize) continue;
        const declaredSize = uncompressedSize || 0;
        if (declaredSize > MAX_ENTRY_INFLATE_BYTES || totalInflated + declaredSize > MAX_TOTAL_INFLATE_BYTES) continue;
        const slice = Buffer.allocUnsafe(compSize);
        if (compSize > 0) await handle.read(slice, 0, compSize, dataStart);
        try {
          if (method === 0) {
            if (slice.length > MAX_ENTRY_INFLATE_BYTES || totalInflated + slice.length > MAX_TOTAL_INFLATE_BYTES) continue;
            out.set(name, slice);
            totalInflated += slice.length;
          } else if (method === 8) {
            const remainingBudget = Math.min(MAX_ENTRY_INFLATE_BYTES, MAX_TOTAL_INFLATE_BYTES - totalInflated);
            if (remainingBudget <= 0) continue;
            const inflated = await inflateRawAsync(slice, { maxOutputLength: remainingBudget });
            out.set(name, inflated);
            totalInflated += inflated.length;
          }
        } catch { /* ignore corrupt or oversized entry */ }
      }
      return out;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async function parseDocxPreview(filePath) {
    const entries = await readZipEntryBuffers(filePath, (n) => n === 'word/document.xml');
    const xmlBuf = entries.get('word/document.xml');
    if (!xmlBuf) return { ok: false, error: '无法解析 DOCX 内容' };
    const xml = xmlBuf.toString('utf8');
    const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
    const bodyXml = bodyMatch ? bodyMatch[1] : xml;

    const extractPara = (pXml) => {
      const styleM = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
      const style = styleM ? styleM[1] : '';
      const isBold = /<w:b(?:\s|\/|>)/.test(pXml) && !/<w:b\s+w:val="0"/.test(pXml);
      const isList = /<w:numPr\b/.test(pXml);
      const cleaned = pXml
        .replace(/<w:tab\b[^>]*\/>/g, '\t')
        .replace(/<w:br\b[^>]*\/>/g, '\n');
      const texts = [];
      const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
      let m;
      while ((m = tRe.exec(cleaned)) !== null) texts.push(decodeXmlEntities(m[1]));
      const text = texts.join('').trimEnd();
      let heading = 0;
      const hm = /^(?:Heading|标题)(\d)/i.exec(style);
      if (hm) heading = Math.min(3, Math.max(1, Number(hm[1])));
      else if (/^Title$/i.test(style)) heading = 1;
      return { text, heading, isBold, isList };
    };

    // Walk top-level <w:p> and <w:tbl> in order
    const blocks = [];
    const tokenRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
    let m;
    while ((m = tokenRe.exec(bodyXml)) !== null && blocks.length < 800) {
      const seg = m[0];
      if (seg.startsWith('<w:tbl')) {
        const rows = [];
        const trRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
        let trM;
        while ((trM = trRe.exec(seg)) !== null && rows.length < 200) {
          const cells = [];
          const tcRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
          let tcM;
          while ((tcM = tcRe.exec(trM[0])) !== null && cells.length < 40) {
            const cellParas = [];
            const cpRe = /<w:p\b[\s\S]*?<\/w:p>/g;
            let cpM;
            while ((cpM = cpRe.exec(tcM[0])) !== null) {
              const p = extractPara(cpM[0]);
              if (p.text) cellParas.push(p.text);
            }
            cells.push(cellParas.join('\n'));
          }
          if (cells.length) rows.push(cells);
        }
        if (rows.length) blocks.push({ type: 'table', rows });
      } else {
        const p = extractPara(seg);
        if (p.text) blocks.push({ type: 'p', ...p });
      }
    }
    return { ok: true, kind: 'docx', blocks };
  }

  const colLettersToIndex = (letters) => colLettersToIdx(letters, { zeroBased: true });

  async function parseXlsxPreview(filePath) {
    const entries = await readZipEntryBuffers(
      filePath,
      (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i.test(n),
    );
    const getEntry = (key) => {
      const low = key.toLowerCase();
      for (const [k, v] of entries) {
        if (k.toLowerCase() === low) return v.toString('utf8');
      }
      return '';
    };

    // 1. Parse sharedStrings.xml (strip <rPh> phonetic runs from Excel/WPS CJK workbooks)
    const sharedStrings = [];
    const ssXml = getEntry('xl/sharedStrings.xml');
    if (ssXml) {
      const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
      let siM;
      while ((siM = siRe.exec(ssXml)) !== null) {
        const cleanSi = siM[1].replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tM;
        let s = '';
        while ((tM = tRe.exec(cleanSi)) !== null) s += decodeXmlEntities(tM[1]);
        sharedStrings.push(s);
      }
    }

    // 2. Parse workbook rels -> rId -> target path
    const relMap = new Map();
    const relsXml = getEntry('xl/_rels/workbook.xml.rels');
    if (relsXml) {
      const relRe = /<Relationship\b[^>]*\/>/g;
      let rm;
      while ((rm = relRe.exec(relsXml)) !== null) {
        const idM = /Id="([^"]+)"/.exec(rm[0]);
        const tgtM = /Target="([^"]+)"/.exec(rm[0]);
        if (idM && tgtM) {
          let tgt = tgtM[1].replace(/\\/g, '/').replace(/^\/+/, '');
          tgt = tgt.replace(/^\.\.\//, '');
          if (!tgt.toLowerCase().startsWith('xl/')) tgt = 'xl/' + tgt;
          relMap.set(idM[1], tgt);
        }
      }
    }

    // 3. Parse workbook sheet list
    const sheetDefs = [];
    const wbXml = getEntry('xl/workbook.xml');
    if (wbXml) {
      const shRe = /<sheet\b[^>]*\/>/g;
      let sm;
      while ((sm = shRe.exec(wbXml)) !== null) {
        const nameM = /name="([^"]+)"/.exec(sm[0]);
        const ridM = /r:id="([^"]+)"/.exec(sm[0]);
        const name = nameM ? decodeXmlEntities(nameM[1]) : `Sheet ${sheetDefs.length + 1}`;
        const target = (ridM && relMap.get(ridM[1])) || `xl/worksheets/sheet${sheetDefs.length + 1}.xml`;
        sheetDefs.push({ name, target });
      }
    }
    if (!sheetDefs.length) {
      for (const [k] of entries) {
        if (/^xl\/worksheets\/[^/]+\.xml$/i.test(k)) {
          sheetDefs.push({ name: path.basename(k, '.xml'), target: k });
        }
      }
    }

    const MAX_ROWS = 2000;
    const MAX_COLS = 100;
    const MAX_SHEETS = 50;
    const sheets = [];
    for (const def of sheetDefs.slice(0, MAX_SHEETS)) {
      const shXml = getEntry(def.target);
      if (!shXml) continue;
      const rows = [];
      const rowRefs = [];
      let maxCol = 0;
      let totalCols = 0;
      let totalRows = 0;
      const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
      let rowM;
      while ((rowM = rowRe.exec(shXml)) !== null) {
        totalRows++;
        if (rows.length >= MAX_ROWS) continue;
        const sourceRow = Number(/\br="(\d+)"/i.exec(rowM[1] || '')?.[1] || totalRows);
        rowRefs.push(sourceRow);
        const rowCells = [];
        let autoCol = 0;
        const cRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
        let cM;
        while ((cM = cRe.exec(rowM[2])) !== null) {
          const attrs = cM[1] || '';
          const inner = cM[2] || '';
          const refM = /\br="([A-Z]+)\d+"/i.exec(attrs);
          const typeM = /\bt="([^"]+)"/i.exec(attrs);
          const colIdx = refM ? colLettersToIndex(refM[1].toUpperCase()) : autoCol;
          autoCol = colIdx + 1;
          if (colIdx + 1 > totalCols) totalCols = colIdx + 1;
          if (colIdx >= MAX_COLS) continue;
          const cType = typeM ? typeM[1] : '';
          let val = '';
          if (cType === 'inlineStr') {
            const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
            let tm;
            while ((tm = tRe.exec(inner)) !== null) val += decodeXmlEntities(tm[1]);
          } else {
            const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
            const rawV = vM ? decodeXmlEntities(vM[1]) : '';
            if (cType === 's') {
              const si = Number(rawV);
              val = Number.isInteger(si) && sharedStrings[si] != null ? sharedStrings[si] : rawV;
            } else if (cType === 'b') {
              val = rawV === '1' ? 'TRUE' : 'FALSE';
            } else {
              val = rawV;
            }
          }
          while (rowCells.length <= colIdx) rowCells.push('');
          rowCells[colIdx] = val;
          if (colIdx + 1 > maxCol) maxCol = colIdx + 1;
        }
        rows.push(rowCells);
      }
      const cols = Math.max(1, maxCol);
      for (const r of rows) {
        while (r.length < cols) r.push('');
      }
      const rowsTruncated = totalRows > MAX_ROWS;
      const colsTruncated = totalCols > MAX_COLS;
      sheets.push({
        name: def.name,
        cols,
        totalCols: Math.max(cols, totalCols),
        rows,
        rowRefs,
        totalRows,
        rowsTruncated,
        colsTruncated,
        truncated: rowsTruncated || colsTruncated,
      });
    }
    return {
      ok: true,
      kind: 'xlsx',
      sheets,
      totalSheets: sheetDefs.length,
      sheetsTruncated: sheetDefs.length > MAX_SHEETS,
    };
  }

  async function parseDelimitedTablePreview(filePath, sep = ',') {
    const raw = (await fs.promises.readFile(filePath, 'utf8')).replace(/^\uFEFF/, '');
    const MAX_ROWS = 2000;
    const MAX_COLS = 100;
    const rows = [];
    const rowRefs = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    let totalRows = 0;
    let totalCols = 0;
    let rawLine = 0;
    const pushRow = () => {
      totalRows++;
      if (row.length > totalCols) totalCols = row.length;
      if (rows.length < MAX_ROWS) {
        rows.push(row.slice(0, MAX_COLS));
        rowRefs.push(rawLine);
      }
      row = [];
    };
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inQuotes) {
        if (ch === '"') {
          if (raw[i + 1] === '"') { cell += '"'; i++; }
          else inQuotes = false;
        } else {
          cell += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === sep) {
        row.push(cell);
        cell = '';
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && raw[i + 1] === '\n') i++;
        row.push(cell);
        cell = '';
        rawLine++;
        if (row.some((x) => x !== '')) pushRow();
        else row = [];
      } else {
        cell += ch;
      }
    }
    if (cell !== '' || row.length) {
      row.push(cell);
      rawLine++;
      pushRow();
    }
    const cols = Math.max(1, ...rows.map((r) => r.length));
    for (const r of rows) while (r.length < cols) r.push('');
    const rowsTruncated = totalRows > MAX_ROWS;
    const colsTruncated = totalCols > MAX_COLS;
    return {
      ok: true,
      kind: 'xlsx',
      sheets: [{
        name: path.basename(filePath),
        cols,
        totalCols: Math.max(cols, totalCols),
        rows,
        rowRefs,
        totalRows,
        rowsTruncated,
        colsTruncated,
        truncated: rowsTruncated || colsTruncated,
      }],
    };
  }

  const attachmentWriteQueues = new Map();

  function updateAttachmentContent(attId, targetPath, baseName, body) {
    const previous = attachmentWriteQueues.get(attId) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => writeAttachmentContent(targetPath, baseName, body));
    attachmentWriteQueues.set(attId, task);
    return task.finally(() => {
      if (attachmentWriteQueues.get(attId) === task) attachmentWriteQueues.delete(attId);
    });
  }

  async function writeAttachmentContent(targetPath, baseName, body) {
    const kind = String(body?.kind || '');
    const ext = path.extname(baseName).toLowerCase();
    const tmpPath = targetPath + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try {
      if (kind === 'text') {
        if (ext === '.csv' || ext === '.tsv' || ext === '.xlsx' || ext === '.xlsm' || ext === '.docx') {
          throw new Error('文件类型与保存内容不匹配');
        }
        const text = String(body?.text ?? '');
        if (text.length > 4 * 1024 * 1024) throw new Error('在线编辑最多支持 4MB 文本');
        await fs.promises.writeFile(tmpPath, text, 'utf8');
      } else if (kind === 'xlsx') {
        const row = Math.round(Number(body?.row));
        const col = Math.round(Number(body?.col));
        const sheetIndex = Math.max(0, Math.round(Number(body?.sheetIndex || 0)));
        const sheetName = typeof body?.sheetName === 'string' ? body.sheetName : '';
        if (!Number.isInteger(row) || !Number.isInteger(col) || row < 1 || col < 1 || row > 1000000 || col > 1000) {
          throw new Error('单元格位置无效');
        }
        if (ext === '.csv' || ext === '.tsv') {
          const sep = ext === '.tsv' ? '\t' : ',';
          const raw = await fs.promises.readFile(targetPath, 'utf8');
          const rows = parseDelimitedRowsForEdit(raw.replace(/^\uFEFF/, ''), sep);
          while (rows.length < row) rows.push([]);
          const targetRow = rows[row - 1];
          while (targetRow.length < col) targetRow.push('');
          targetRow[col - 1] = String(body?.value ?? '');
          const output = rows.map((cells) => cells.map((cell) => {
            const value = String(cell ?? '');
            return (value.includes(sep) || /["\r\n]/.test(value)) ? '"' + value.replace(/"/g, '""') + '"' : value;
          }).join(sep)).join('\r\n');
          await fs.promises.writeFile(tmpPath, output, 'utf8');
        } else if (ext === '.xlsx' || ext === '.xlsm') {
          const workbook = new ExcelJS.Workbook();
          await workbook.xlsx.readFile(targetPath);
          const sheet = (sheetName ? workbook.getWorksheet(sheetName) : null) || workbook.worksheets[sheetIndex];
          if (!sheet) throw new Error('工作表不存在');
          const rawCell = sheet.getCell(row, col);
          const cell = rawCell.isMerged && rawCell.master ? rawCell.master : rawCell;
          const strVal = String(body?.value ?? '');
          if (strVal === '') {
            cell.value = null;
          } else {
            const trimmed = strVal.trim();
            const safeNumeric = /^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/.test(trimmed) && trimmed.length <= 15;
            if (safeNumeric && Number.isFinite(Number(trimmed))) {
              cell.value = Number(trimmed);
            } else {
              cell.value = strVal;
            }
          }
          await workbook.xlsx.writeFile(tmpPath);
        } else {
          throw new Error('此文件不是可编辑表格');
        }
      } else if (kind === 'docx') {
        if (ext !== '.docx') throw new Error('此文件不是 DOCX 文档');
        const zip = await JSZip.loadAsync(await fs.promises.readFile(targetPath));
        const entry = zip.file('word/document.xml');
        if (!entry) throw new Error('DOCX 主文档内容缺失');
        // 声明解压体积过大时直接拒绝，避免编辑保存路径被压缩包炸弹拖垮内存
        const declaredSize = Number(entry?._data?.uncompressedSize || 0);
        if (Number.isFinite(declaredSize) && declaredSize > 8 * 1024 * 1024) {
          const err = new Error('DOCX 正文过大（超过 8MB），不支持在线编辑');
          err.statusCode = 413;
          throw err;
        }
        const sourceXml = await entry.async('string');
        const updatedXml = updateDocxXmlBlock(sourceXml, body);
        zip.file('word/document.xml', updatedXml);
        const output = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
        await fs.promises.writeFile(tmpPath, output);
      } else {
        throw new Error('不支持的在线编辑类型');
      }
      await replaceFileAtomicWithRetry(tmpPath, targetPath);
    } finally {
      try { await fs.promises.rm(tmpPath, { force: true }); } catch { /* ignore */ }
    }
  }

  async function replaceFileAtomicWithRetry(tmpPath, targetPath) {
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.promises.rename(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        const code = err?.code || '';
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw err;
        await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
      }
    }
    const locked = new Error('文件正被 Excel / WPS 或其他程序占用，请关闭后再保存');
    locked.statusCode = 423;
    throw locked;
  }

  function parseDelimitedRowsForEdit(raw, sep) {
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    const pushRow = () => {
      rows.push(row);
      row = [];
    };
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inQuotes) {
        if (ch === '"') {
          if (raw[i + 1] === '"') { cell += '"'; i++; }
          else inQuotes = false;
        } else cell += ch;
      } else if (ch === '"') inQuotes = true;
      else if (ch === sep) { row.push(cell); cell = ''; }
      else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && raw[i + 1] === '\n') i++;
        row.push(cell);
        cell = '';
        pushRow();
      } else cell += ch;
    }
    if (cell !== '' || row.length) { row.push(cell); pushRow(); }
    return rows;
  }

  function escapeWordXmlText(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function replaceWordXmlText(fragment, value) {
    const text = String(value ?? '');
    const parts = text.split(/\r?\n/);
    const replacement = parts.map((part) => '<w:t xml:space="preserve">' + escapeWordXmlText(part) + '</w:t>').join('<w:br/>');
    let found = false;
    const updated = fragment.replace(/<w:t\b[^>]*>[\s\S]*?<\/w:t>/gi, () => {
      if (found) return '';
      found = true;
      return replacement;
    });
    if (found) return updated;
    if (/<\/w:tc>/i.test(updated)) {
      return updated.replace(/<\/w:tc>/i, () => '<w:p><w:r>' + replacement + '</w:r></w:p></w:tc>');
    }
    return updated;
  }

  function wordXmlPlainText(fragment) {
    let out = '';
    const re = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi;
    let match;
    while ((match = re.exec(fragment)) !== null) out += decodeXmlEntities(match[1]);
    return out.trimEnd();
  }

  function updateDocxXmlBlock(xml, body) {
    const blockIndex = Math.max(0, Math.round(Number(body?.blockIndex || 0)));
    const bodyMatch = xml.match(/<w:body\b[^>]*>[\s\S]*?<\/w:body>/i);
    if (!bodyMatch) throw new Error('DOCX 正文结构无效');
    const bodyXml = bodyMatch[0];
    const tokenRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
    let match;
    let currentBlock = -1;
    let changed = false;
    while ((match = tokenRe.exec(bodyXml)) !== null) {
      const segment = match[0];
      if (segment.startsWith('<w:tbl')) {
        const trRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
        let trMatch;
        let visibleRow = -1;
        let tableReplacement = segment;
        let rowOffset = 0;
        while ((trMatch = trRe.exec(segment)) !== null) {
          const rowXml = trMatch[0];
          const cells = rowXml.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
          if (!cells.length) continue;
          visibleRow++;
          if (currentBlock + 1 === blockIndex && visibleRow === Math.max(0, Math.round(Number(body?.rowIndex || 0)))) {
            const wantedCol = Math.max(0, Math.round(Number(body?.colIndex || 0)));
            const tcRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
            let tcMatch;
            let colCursor = 0;
            let targetMatch = null;
            while ((tcMatch = tcRe.exec(rowXml)) !== null) {
              if (colCursor === wantedCol) {
                targetMatch = tcMatch;
                break;
              }
              colCursor += 1;
            }
            if (!targetMatch) throw new Error('文档表格单元格不存在');
            const newCell = replaceWordXmlText(targetMatch[0], body?.value);
            const cellStart = targetMatch.index;
            const newRow = rowXml.slice(0, cellStart) + newCell + rowXml.slice(cellStart + targetMatch[0].length);
            tableReplacement = tableReplacement.slice(0, trMatch.index + rowOffset) + newRow + tableReplacement.slice(trMatch.index + rowOffset + rowXml.length);
            rowOffset += newRow.length - rowXml.length;
            changed = true;
            break;
          }
        }
        if (visibleRow >= 0) currentBlock++;
        if (changed) {
          const startInXml = bodyXml.indexOf(segment, match.index);
          const newBody = bodyXml.slice(0, startInXml) + tableReplacement + bodyXml.slice(startInXml + segment.length);
          return xml.replace(bodyXml, () => newBody);
        }
      } else {
        if (!wordXmlPlainText(segment)) continue;
        currentBlock++;
        if (currentBlock === blockIndex) {
          const newParagraph = replaceWordXmlText(segment, body?.value);
          const newBody = bodyXml.slice(0, match.index) + newParagraph + bodyXml.slice(match.index + segment.length);
          return xml.replace(bodyXml, () => newBody);
        }
      }
    }
    throw new Error('文档段落不存在，可能已被其他程序修改');
  }

  function normalizeZipEntryPath(rawEntry) {
    let s = String(rawEntry || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!s || s.includes('\0')) return '';
    const parts = s.split('/').filter((seg) => seg !== '' && seg !== '.');
    if (!parts.length || parts.some((seg) => seg === '..')) return '';
    return parts.join('/');
  }

  function listZipEntriesFast(filePath, fileSize, maxEntries = 1500) {
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const tailLen = Math.min(fileSize, 65557);
        if (tailLen < 22) return null;
        const tail = Buffer.allocUnsafe(tailLen);
        fs.readSync(fd, tail, 0, tailLen, fileSize - tailLen);
        let eocdPos = -1;
        for (let i = tailLen - 22; i >= 0; i--) {
          if (tail.readUInt32LE(i) === 0x06054b50) { eocdPos = i; break; }
        }
        if (eocdPos < 0) return null;
        const cdSize = tail.readUInt32LE(eocdPos + 12);
        const cdOffset = tail.readUInt32LE(eocdPos + 16);
        if (!cdSize || cdOffset + cdSize > fileSize || cdSize > 16 * 1024 * 1024) return null;
        const cd = Buffer.allocUnsafe(cdSize);
        fs.readSync(fd, cd, 0, cdSize, cdOffset);
        const items = [];
        let off = 0;
        let total = 0;
        while (off + 46 <= cd.length) {
          if (cd.readUInt32LE(off) !== 0x02014b50) break;
          const compressedSize = cd.readUInt32LE(off + 20);
          const size = cd.readUInt32LE(off + 24);
          const nameLen = cd.readUInt16LE(off + 28);
          const extraLen = cd.readUInt16LE(off + 30);
          const commentLen = cd.readUInt16LE(off + 32);
          const rawName = cd.subarray(off + 46, off + 46 + nameLen).toString('utf8');
          off += 46 + nameLen + extraLen + commentLen;
          if (!rawName || /^__MACOSX\//.test(rawName) || /(?:^|\/)\.DS_Store$/.test(rawName)) continue;
          const isDir = rawName.endsWith('/');
          const clean = normalizeZipEntryPath(rawName);
          if (!clean) continue;
          total++;
          if (items.length < maxEntries) {
            items.push({
              path: clean,
              name: clean.split('/').pop() || clean,
              dir: isDir,
              size: isDir ? 0 : size,
              compressedSize: isDir ? 0 : compressedSize,
            });
          }
        }
        return {
          items,
          entries: items.slice(0, 200).map((x) => (x.dir ? `${x.path}/` : x.path)),
          total,
          truncated: total > items.length,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  async function readZipEntryBuffer(zipFilePath, rawEntryPath, maxUncompressedBytes = 24 * 1024 * 1024) {
    const cleanPath = normalizeZipEntryPath(rawEntryPath);
    if (!cleanPath) {
      const err = new Error('无效的压缩包内文件路径');
      err.statusCode = 400;
      throw err;
    }
    const st = fs.statSync(zipFilePath);
    if (st.size > 200 * 1024 * 1024) {
      const err = new Error('压缩包超过 200MB 上限，暂不支持在线解压');
      err.statusCode = 413;
      throw err;
    }
    const zip = await JSZip.loadAsync(await fs.promises.readFile(zipFilePath));
    let targetObj = zip.file(cleanPath);
    if (!targetObj) {
      const lowered = cleanPath.toLowerCase();
      for (const [k, v] of Object.entries(zip.files)) {
        if (!v.dir && normalizeZipEntryPath(k).toLowerCase() === lowered) {
          targetObj = v;
          break;
        }
      }
    }
    if (!targetObj || targetObj.dir) {
      const err = new Error('压缩包内未找到该文件');
      err.statusCode = 404;
      throw err;
    }
    const declaredSize = Number(targetObj._data?.uncompressedSize || 0);
    if (declaredSize > maxUncompressedBytes) {
      const err = new Error(`包内文件过大（超过 ${Math.round(maxUncompressedBytes / 1024 / 1024)}MB），请下载原压缩包后本地查看`);
      err.statusCode = 413;
      throw err;
    }
    const buf = await targetObj.async('nodebuffer');
    if (buf.length > maxUncompressedBytes) {
      const err = new Error(`包内文件过大（超过 ${Math.round(maxUncompressedBytes / 1024 / 1024)}MB），请下载原压缩包后本地查看`);
      err.statusCode = 413;
      throw err;
    }
    const baseName = path.basename(cleanPath) || 'file';
    return {
      path: cleanPath,
      name: baseName,
      size: buf.length,
      mimeType: guessMimeFromName(baseName),
      buffer: buf,
    };
  }

  async function previewZipEntry(zipFilePath, rawEntryPath, rawUrl) {
    const entry = await readZipEntryBuffer(zipFilePath, rawEntryPath);
    const ext = path.extname(entry.name).toLowerCase();
    const baseMeta = {
      ok: true,
      name: entry.name,
      entryPath: entry.path,
      size: entry.size,
      url: rawUrl,
      ext,
      readOnly: true,
    };
    if (IMAGE_EXT_RE.test(entry.name)) {
      return { ...baseMeta, kind: 'image' };
    }
    if (ext === '.pdf') {
      return { ...baseMeta, kind: 'pdf' };
    }
    if (ext === '.docx' || ext === '.xlsx' || ext === '.xlsm' || ext === '.csv' || ext === '.tsv') {
      const tmpPath = path.join(os.tmpdir(), `agy-zip-prev-${process.pid}-${crypto.randomBytes(6).toString('hex')}${ext}`);
      try {
        await fs.promises.writeFile(tmpPath, entry.buffer);
        if (ext === '.docx') return { ...baseMeta, ...await parseDocxPreview(tmpPath) };
        if (ext === '.xlsx' || ext === '.xlsm') return { ...baseMeta, ...await parseXlsxPreview(tmpPath) };
        return { ...baseMeta, ...await parseDelimitedTablePreview(tmpPath, ext === '.tsv' ? '\t' : ',') };
      } finally {
        try { await fs.promises.rm(tmpPath, { force: true }); } catch { /* ignore */ }
      }
    }
    if (entry.size <= 2 * 1024 * 1024) {
      const probeLen = Math.min(entry.buffer.length, 8192);
      let isBin = false;
      for (let i = 0; i < probeLen; i++) {
        if (entry.buffer[i] === 0) { isBin = true; break; }
      }
      if (!isBin) {
        const txt = entry.buffer.toString('utf8');
        const truncated = txt.length > 150000;
        return {
          ...baseMeta,
          kind: 'text',
          text: truncated ? txt.slice(0, 150000) : txt,
          truncated,
          isMarkdown: ext === '.md' || ext === '.markdown',
        };
      }
    }
    return { ...baseMeta, kind: 'binary', mimeType: entry.mimeType };
  }

  async function buildAttachmentPreviewData(targetPath, baseName, urlPath, extra = {}) {
    const st = await fs.promises.stat(targetPath);
    const ext = path.extname(baseName).toLowerCase();
    const baseMeta = { name: baseName, size: st.size, mtimeMs: st.mtimeMs, url: urlPath, ext };
    if ((ext === '.docx' || ext === '.xlsx' || ext === '.xlsm' || ext === '.csv' || ext === '.tsv') && st.size > 32 * 1024 * 1024) {
      return {
        ok: true,
        kind: 'binary',
        mimeType: guessMimeFromName(baseName),
        previewSkippedReason: '文件超过 32MB，为保持流畅暂不在线展开预览，模型仍可直接读取或由您下载查看',
        ...baseMeta,
      };
    }
    if (ext === '.docx') {
      return { ...baseMeta, ...await parseDocxPreview(targetPath) };
    }
    if (ext === '.xlsx' || ext === '.xlsm') {
      return { ...baseMeta, ...await parseXlsxPreview(targetPath) };
    }
    if (ext === '.csv' || ext === '.tsv') {
      return { ...baseMeta, ...await parseDelimitedTablePreview(targetPath, ext === '.tsv' ? '\t' : ',') };
    }
    if (ext === '.pdf') {
      return { ok: true, kind: 'pdf', ...baseMeta };
    }
    if (ext === '.zip') {
      const detailed = listZipEntriesFast(targetPath, st.size, 1500);
      const fallback = detailed ? null : peekZipEntriesFromFile(targetPath, st.size, 200);
      return {
        ok: true,
        kind: 'archive',
        entries: detailed?.entries || fallback?.entries || [],
        archiveItems: detailed?.items || (fallback?.entries || []).map((e) => {
          const isDir = String(e).endsWith('/');
          const clean = normalizeZipEntryPath(e);
          return { path: clean, name: clean.split('/').pop() || clean, dir: isDir, size: 0, compressedSize: 0 };
        }).filter((x) => x.path),
        total: detailed?.total ?? fallback?.total ?? 0,
        truncated: Boolean(detailed?.truncated),
        zipEntryApiUrl: extra?.zipEntryApiUrl || '',
        zipRawApiUrl: extra?.zipRawApiUrl || '',
        ...baseMeta,
      };
    }
    if (IMAGE_EXT_RE.test(baseName)) {
      return { ok: true, kind: 'image', ...baseMeta };
    }
    if (/\.(mp4|webm|mov|m4v|ogv|mkv|avi|wmv)$/i.test(baseName)) {
      return { ok: true, kind: 'video', mimeType: guessMimeFromName(baseName), ...baseMeta };
    }
    if (/\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i.test(baseName)) {
      return { ok: true, kind: 'audio', mimeType: guessMimeFromName(baseName), ...baseMeta };
    }
    if (st.size <= 1024 * 1024) {
      const buf = await fs.promises.readFile(targetPath);
      const probeLen = Math.min(buf.length, 8192);
      let isBin = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) { isBin = true; break; }
      }
      if (!isBin) {
        const txt = buf.toString('utf8');
        const truncated = txt.length > 150000;
        return {
          ok: true,
          kind: 'text',
          text: truncated ? txt.slice(0, 150000) : txt,
          truncated,
          isMarkdown: ext === '.md' || ext === '.markdown',
          ...baseMeta,
        };
      }
    }
    return { ok: true, kind: 'binary', mimeType: guessMimeFromName(baseName), ...baseMeta };
  }

  return {
    buildAttachmentPreviewData,
    updateAttachmentContent,
    readZipEntryBuffer,
    previewZipEntry,
  };
}
