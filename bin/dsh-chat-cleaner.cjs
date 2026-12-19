#!/usr/bin/env node
'use strict';

/*
 * DSH workspace chat cleaner
 *
 * Scope: DSH Desktop for Windows, workspace registry v2 / session log v4.
 * It never reads or writes the project directories named by workspaces.
 * All destructive operations need a plan token and are preceded by a backup.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const TOOL_VERSION = '1.0.0';
const LOG_BASENAME = 'session.v4.jsonl.zstd';

class UserError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'UserError';
    this.exitCode = exitCode;
  }
}

function defaultHome() {
  return path.join(os.homedir(), '.dsh');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function stripSha(value) {
  return String(value || '').replace(/^sha256:/i, '').toLowerCase();
}

function stripBom(raw) {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

function shortSessionId(id) {
  return String(id).replace(/^session-/, '').slice(0, 8);
}

function shortWorkspaceId(id) {
  return String(id).slice(0, 8);
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
  return (n / (1024 * 1024)).toFixed(2) + ' MiB';
}

function formatCount(n) {
  return Number(n).toLocaleString('en-US');
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readText(file, label) {
  if (!fs.existsSync(file)) throw new UserError(`找不到${label}：${file}`);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new UserError(`读取${label}失败：${file}\n${e.message}`);
  }
}

function readJson(file, label) {
  const raw = readText(file, label);
  let data;
  try {
    data = JSON.parse(stripBom(raw));
  } catch (e) {
    throw new UserError(`${label}不是合法 JSON，已停止：${file}\n${e.message}`);
  }
  return { raw, data };
}

function writeTextAtomic(file, text) {
  const tmp = file + '.tmp-chat-cleaner-' + process.pid;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function serializedLike(data, raw) {
  const ending = /\r?\n$/.test(raw) ? '\n' : '';
  return JSON.stringify(data, null, 2) + ending;
}

function dirStats(absDir) {
  let bytes = 0;
  let fileCount = 0;
  for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
    const p = path.join(absDir, e.name);
    if (e.isDirectory()) {
      const sub = dirStats(p);
      bytes += sub.bytes;
      fileCount += sub.fileCount;
    } else if (e.isFile()) {
      bytes += fs.statSync(p).size;
      fileCount += 1;
    }
  }
  return { bytes, fileCount };
}

function walkFiles(absDir) {
  const out = [];
  if (!fs.existsSync(absDir)) return out;
  const visit = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isFile()) out.push(p);
    }
  };
  visit(absDir);
  return out;
}

function loadRegistry(home) {
  const file = path.join(home, 'storages', 'workspace.json');
  const { raw, data } = readJson(file, '工作区登记表 workspace.json');
  if (!data || !data.unit || data.unit.name !== 'workspace' || data.unit.version !== 2 ||
      !data.global || !Array.isArray(data.global.workspaceIds) || !data.tables ||
      !data.tables.workspaces || typeof data.tables.workspaces !== 'object') {
    throw new UserError('这个 workspace.json 不是受支持的 workspace v2 格式。本工具只支持已验证的 DSH 0.3.0-rc.4 数据布局，不会猜测删除。');
  }
  const seenSessions = new Map();
  const workspaces = [];
  for (const id of data.global.workspaceIds) {
    const w = data.tables.workspaces[id];
    if (!w || !Array.isArray(w.sessionIds)) {
      throw new UserError(`workspace.json 的登记不一致（工作区 ${id} 缺少记录或 sessionIds），已停止。`);
    }
    for (const sid of w.sessionIds) {
      if (seenSessions.has(sid) && seenSessions.get(sid) !== id) {
        throw new UserError(`同一个对话同时登记在两个工作区（${sid}），数据形状异常，已停止。`);
      }
      seenSessions.set(sid, id);
    }
    workspaces.push({
      id,
      title: typeof w.title === 'string' && w.title.trim() ? w.title : path.basename(String(w.path || '')),
      path: String(w.path || ''),
      sessionIds: w.sessionIds.slice(),
    });
  }
  return { file, raw, data, workspaces };
}

function getSessionTitle(home, id, cache) {
  if (cache && cache.has(id)) return cache.get(id);
  let title = null;
  const file = path.join(home, 'storages', 'session_projcache', 'sessions', id + '.json');
  if (fs.existsSync(file)) {
    try {
      const j = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
      const rows = (j && j.record && j.record.rows) || {};
      const candidates = [
        rows.title && rows.title.val,
        rows.titleSnapshot && rows.titleSnapshot.val && rows.titleSnapshot.val.title,
        rows.sessionListMetadata && rows.sessionListMetadata.val && rows.sessionListMetadata.val.title,
      ];
      for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) { title = c.trim(); break; }
      }
    } catch (_) {
      title = null;
    }
  }
  if (cache) cache.set(id, title);
  return title;
}

function listSessionLogDirs(home) {
  const root = path.join(home, 'sessions');
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const g of fs.readdirSync(root, { withFileTypes: true })) {
    if (!g.isDirectory()) continue;
    const groupDir = path.join(root, g.name);
    for (const e of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith('session-')) continue;
      const abs = path.join(groupDir, e.name);
      out.push({ id: e.name, rel: `sessions/${g.name}/${e.name}`, abs });
    }
  }
  return out;
}

function loadAttachmentObjects(home) {
  const root = path.join(home, 'attachments', 'v1', 'objects');
  const map = new Map();
  if (!fs.existsSync(root)) return map;
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile() || !/^[a-f0-9]{64}$/.test(f.name)) continue;
      const abs = path.join(dir, f.name);
      map.set(f.name, {
        rel: toPosix(path.relative(home, abs)),
        size: fs.statSync(abs).size,
      });
    }
  }
  return map;
}

// DSH writes one independent Zstandard frame per durable append batch.
// Some Node 24.x builds' zstdDecompressSync stops after the first frame
// (observed with 24.16.0), which would silently miss attachments in later
// frames. Parse the standard frame boundaries and decode every frame
// explicitly so the result does not depend on that runtime difference.
function splitZstdFrames(buf) {
  const ZSTD_MAGIC = 0xfd2fb528;
  const out = [];
  let off = 0;
  while (off < buf.length) {
    if (off + 4 > buf.length) throw new Error('truncated zstd magic at byte ' + off);
    const magic = buf.readUInt32LE(off);
    if (((magic & 0xfffffff0) >>> 0) === 0x184d2a50) {
      if (off + 8 > buf.length) throw new Error('truncated skippable zstd frame');
      const size = buf.readUInt32LE(off + 4);
      off += 8 + size;
      if (off > buf.length) throw new Error('skippable zstd frame beyond end of file');
      continue;
    }
    if (magic !== ZSTD_MAGIC) throw new Error('unexpected zstd magic at byte ' + off);
    const start = off;
    off += 4;
    if (off >= buf.length) throw new Error('truncated zstd frame header');
    const fhd = buf[off++];
    const fcsFlag = fhd >>> 6;
    const singleSegment = (fhd >>> 5) & 1;
    const checksum = (fhd >>> 2) & 1;
    const dictFlag = fhd & 3;
    if (!singleSegment) off += 1; // Window_Descriptor
    off += [0, 1, 2, 4][dictFlag]; // Dictionary_ID
    off += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag]; // Frame_Content_Size
    if (off > buf.length) throw new Error('truncated zstd frame header fields');
    let last = false;
    while (!last) {
      if (off + 3 > buf.length) throw new Error('truncated zstd block header');
      const bh = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
      off += 3;
      last = (bh & 1) === 1;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;
      if (blockType === 0) off += blockSize; // Raw_Block
      else if (blockType === 1) off += 1; // RLE_Block stores one byte
      else if (blockType === 2) off += blockSize; // Compressed_Block
      else throw new Error('reserved zstd block type');
      if (off > buf.length) throw new Error('zstd block runs past end of file');
    }
    if (checksum) off += 4;
    if (off > buf.length) throw new Error('truncated zstd content checksum');
    out.push(buf.subarray(start, off));
  }
  return out;
}

function decompressZstdLog(buf) {
  const frames = splitZstdFrames(buf);
  const parts = [];
  for (const frame of frames) parts.push(zlib.zstdDecompressSync(frame));
  return Buffer.concat(parts).toString('utf8');
}

function decodeSessionLog(dirEntry, attachmentObjects) {
  const names = fs.readdirSync(dirEntry.abs);
  if (!names.includes(LOG_BASENAME)) {
    throw new UserError(`不支持的会话日志格式：${dirEntry.rel} 里没有 ${LOG_BASENAME}。本工具只支持已验证的 DSH 0.3.0-rc.4 格式，不会猜测删除。`);
  }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new UserError('当前 Node.js 运行时没有 zstd 解压能力。请用技能包里的 run.ps1 / dsh-chat-cleaner.cmd 启动（它会使用 DSH 自带的运行时）。');
  }
  let text;
  try {
    text = decompressZstdLog(fs.readFileSync(path.join(dirEntry.abs, LOG_BASENAME)));
  } catch (e) {
    throw new UserError(`解压会话日志失败：${dirEntry.rel}\n${e.message}`);
  }
  let header;
  try {
    header = JSON.parse(text.slice(0, text.indexOf('\n')));
  } catch (e) {
    throw new UserError(`会话日志头部不是合法 JSON：${dirEntry.rel}`);
  }
  if (!header || header.type !== 'session' || header.version !== 4 || header.id !== dirEntry.id) {
    throw new UserError(`会话日志头部不符合预期（需要 type=session, version=4, id=${dirEntry.id}）：${dirEntry.rel}`);
  }
  const hashes = new Set();
  for (const m of text.matchAll(/sha256:([a-f0-9]{64})/g)) {
    if (attachmentObjects.has(m[1])) hashes.add(m[1]);
  }
  return { header, hashes };
}

function findWorkspace(registry, selector) {
  if (!selector || !String(selector).trim()) throw new UserError('缺少 --workspace "工作区标题或工作区ID"。');
  const s = String(selector).trim();
  const byId = registry.workspaces.filter((w) => w.id === s);
  if (byId.length === 1) return byId[0];
  const exact = registry.workspaces.filter((w) => w.title === s);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new UserError(`有两个同名工作区 "${s}"，请改用工作区ID：` + exact.map((w) => w.id).join(', '));
  }
  const lower = registry.workspaces.filter((w) => w.title.toLowerCase() === s.toLowerCase());
  if (lower.length === 1) return lower[0];
  throw new UserError(`找不到工作区 "${s}"。现有工作区：` + registry.workspaces.map((w) => `${w.title} (${shortWorkspaceId(w.id)})`).join('、'));
}

function findSessionInWorkspace(home, ws, selector) {
  if (!selector || !String(selector).trim()) throw new UserError('缺少 --session "对话ID或对话标题"。');
  const s = String(selector).trim();
  if (ws.sessionIds.includes(s)) return s;
  const titleMatches = [];
  const titleCache = new Map();
  for (const id of ws.sessionIds) {
    const title = getSessionTitle(home, id, titleCache);
    if (title !== null && title === s) titleMatches.push(id);
  }
  if (titleMatches.length === 1) return titleMatches[0];
  if (titleMatches.length > 1) {
    throw new UserError(`工作区 "${ws.title}" 下有多个同名对话 "${s}"，请改用对话ID：` + titleMatches.join(', '));
  }
  const idPrefix = s.replace(/^session-/, '');
  const prefixMatches = ws.sessionIds.filter((id) => id.replace(/^session-/, '').startsWith(idPrefix));
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    throw new UserError(`对话ID开头 "${s}" 不唯一，请多写几位：` + prefixMatches.join(', '));
  }
  throw new UserError(`在工作区 "${ws.title}" 里找不到对话 "${s}"。请先用 list 查看对话ID和标题。`);
}

function buildList(home) {
  const registry = loadRegistry(home);
  const logs = listSessionLogDirs(home);
  const byId = new Map();
  for (const l of logs) {
    if (!byId.has(l.id)) byId.set(l.id, []);
    byId.get(l.id).push(l);
  }
  const titleCache = new Map();
  const workspaces = registry.workspaces.map((w) => {
    let totalBytes = 0;
    let hasLogCount = 0;
    const sessions = w.sessionIds.map((id) => {
      const dirs = byId.get(id) || [];
      let bytes = 0;
      for (const d of dirs) bytes += dirStats(d.abs).bytes;
      totalBytes += bytes;
      if (dirs.length) hasLogCount += 1;
      return {
        id,
        shortId: shortSessionId(id),
        title: getSessionTitle(home, id, titleCache),
        logBytes: bytes,
        hasLog: dirs.length > 0,
      };
    });
    return {
      id: w.id,
      shortId: shortWorkspaceId(w.id),
      title: w.title,
      path: w.path,
      sessionCount: sessions.length,
      sessionsWithLogCount: hasLogCount,
      totalLogBytes: totalBytes,
      sessions,
    };
  });
  return { ok: true, toolVersion: TOOL_VERSION, home, workspaces };
}

function printList(result) {
  console.log(`DSH 数据目录：${result.home}`);
  console.log(`工作区数量：${result.workspaces.length}`);
  for (const w of result.workspaces) {
    console.log('');
    console.log(`■ ${w.title}  [${w.shortId}]`);
    console.log(`  项目路径：${w.path}`);
    console.log(`  对话数：${w.sessionCount}（找到日志 ${w.sessionsWithLogCount} 条；日志合计 ${formatBytes(w.totalLogBytes)}）`);
    if (w.sessions.length === 0) {
      console.log('  （这个工作区下面没有登记对话）');
    }
    for (const s of w.sessions) {
      const t = s.title === null ? '（无标题/标题未缓存）' : `「${s.title}」`;
      console.log(`  - ${t}  对话ID: ${s.id}  （可简写 ${s.shortId}）  ${s.hasLog ? '日志 ' + formatBytes(s.logBytes) : '无日志文件（可能是空对话）'}`);
    }
  }
  console.log('');
  console.log('以上只是只读清点，没有修改任何文件。');
}

function planToken(plan) {
  const payload = {
    v: 1,
    action: plan.action,
    home: path.resolve(plan.home).toLowerCase(),
    workspaceId: plan.workspace.id,
    targetSessionIds: plan.targetSessionIds.slice().sort(),
  };
  const hex = sha256Buffer(Buffer.from(JSON.stringify(payload), 'utf8')).slice(0, 12).toUpperCase();
  return hex.match(/.{4}/g).join('-');
}

function buildPlan(opts) {
  const home = path.resolve(opts.home || defaultHome());
  const registry = loadRegistry(home);
  const ws = findWorkspace(registry, opts.workspace);
  let action;
  let targetIds;
  if (opts.session !== undefined) {
    action = 'session';
    targetIds = [findSessionInWorkspace(home, ws, opts.session)];
  } else {
    action = 'workspace';
    targetIds = ws.sessionIds.slice();
  }
  if (new Set(targetIds).size !== targetIds.length) throw new UserError('目标对话列表里有重复ID，已停止。');
  const targetSet = new Set(targetIds);
  const logs = listSessionLogDirs(home);
  const byId = new Map();
  for (const l of logs) {
    if (!byId.has(l.id)) byId.set(l.id, []);
    byId.get(l.id).push(l);
  }
  const attachments = loadAttachmentObjects(home);
  const titleCache = new Map();
  const targetHashes = new Set();
  const movedDirs = [];
  const targets = [];
  for (const id of targetIds) {
    const dirs = byId.get(id) || [];
    let logBytes = 0;
    for (const d of dirs) {
      const st = dirStats(d.abs);
      logBytes += st.bytes;
      movedDirs.push({
        rel: d.rel,
        size: st.bytes,
        fileCount: st.fileCount,
        reason: 'session-log',
        sessionId: id,
      });
      const decoded = decodeSessionLog(d, attachments);
      for (const h of decoded.hashes) targetHashes.add(h);
    }
    targets.push({
      id,
      shortId: shortSessionId(id),
      title: getSessionTitle(home, id, titleCache),
      logDirs: dirs.map((d) => d.rel),
      logBytes,
    });
  }
  // Any other session log on disk (even an ungrouped one) protects the
  // attachments it references from this cleanup.
  const otherHashes = new Set();
  for (const [id, dirs] of byId) {
    if (targetSet.has(id)) continue;
    for (const d of dirs) {
      const decoded = decodeSessionLog(d, attachments);
      for (const h of decoded.hashes) otherHashes.add(h);
    }
  }
  const uniqueHashes = [...targetHashes].filter((h) => !otherHashes.has(h));
  const sharedHashes = [...targetHashes].filter((h) => otherHashes.has(h));
  const uniqueSet = new Set(uniqueHashes);

  const movedFiles = [];
  let attachmentBytes = 0;
  let attachmentFiles = 0;
  for (const h of uniqueHashes) {
    const o = attachments.get(h);
    movedFiles.push({ rel: o.rel, size: o.size, reason: 'attachment' });
    attachmentBytes += o.size;
    attachmentFiles += 1;
  }
  let sharedBytes = 0;
  for (const h of sharedHashes) sharedBytes += attachments.get(h).size;

  // Read files-v3.json before looking at the request-image cache: its
  // variantId records establish that a cached derivative belongs to a
  // target attachment even when its bytes differ from the original.
  const filesV3Path = path.join(home, 'llm-deepseek', 'files-v3.json');
  let filesV3 = null;
  const variantMap = new Map();
  let filesV3Removed = 0;
  if (fs.existsSync(filesV3Path)) {
    const r = readJson(filesV3Path, 'DeepSeek 上传缓存 files-v3.json');
    if (!r.data || r.data.formatVersion !== 3 || !Array.isArray(r.data.records)) {
      throw new UserError('files-v3.json 不是受支持的 formatVersion 3 结构。已停止，不会猜测清理。');
    }
    filesV3 = r;
    for (const rec of r.data.records) {
      if (rec && typeof rec.variantId === 'string') variantMap.set(stripSha(rec.variantId), rec);
    }
    filesV3Removed = r.data.records.filter((rec) => rec && uniqueSet.has(stripSha(rec.attachmentId))).length;
  }

  let requestCacheFiles = 0;
  let requestCacheBytes = 0;
  const cacheRoot = path.join(home, 'cache', 'attachments', 'request-images');
  for (const abs of walkFiles(cacheRoot)) {
    const contentHash = sha256File(abs);
    const base = path.basename(abs).replace(/^sha256:/i, '');
    const rec = variantMap.get(base);
    const byVariant = !!(rec && uniqueSet.has(stripSha(rec.attachmentId)));
    const byContent = uniqueSet.has(contentHash);
    if (byVariant || byContent) {
      const st = fs.statSync(abs);
      movedFiles.push({ rel: toPosix(path.relative(home, abs)), size: st.size, reason: 'request-image-cache' });
      requestCacheFiles += 1;
      requestCacheBytes += st.size;
    }
  }

  let projectionFiles = 0;
  let projectionBytes = 0;
  for (const id of targetIds) {
    const abs = path.join(home, 'storages', 'session_projcache', 'sessions', id + '.json');
    if (!fs.existsSync(abs)) continue;
    const st = fs.statSync(abs);
    movedFiles.push({ rel: toPosix(path.relative(home, abs)), size: st.size, reason: 'projection-cache' });
    projectionFiles += 1;
    projectionBytes += st.size;
  }

  // Optional minor stores. Unrecognised optional files are left alone with
  // a warning; fatal failures only concern the registry and session logs.
  const warnings = [];
  const permissionEdits = [];
  const storagesDir = path.join(home, 'storages');
  for (const name of fs.readdirSync(storagesDir)) {
    if (!/^cua_permissions_.*\.json$/i.test(name)) continue;
    const abs = path.join(storagesDir, name);
    try {
      const r = readJson(abs, '电脑操作授权记录 ' + name);
      const apps = r.data && r.data.global && r.data.global.applications;
      if (!apps || typeof apps !== 'object') { warnings.push(`${name} 结构不认识，已跳过，没有改它。`); continue; }
      let count = 0;
      for (const app of Object.values(apps)) {
        if (!app || !app.sessions || typeof app.sessions !== 'object') continue;
        for (const id of targetIds) if (Object.prototype.hasOwnProperty.call(app.sessions, id)) count += 1;
      }
      if (count > 0) permissionEdits.push({ rel: `storages/${name}`, removedEntries: count, raw: r.raw, data: r.data });
    } catch (e) {
      warnings.push(`${name} 无法解析，已跳过：${e.message}`);
    }
  }

  let suggestions = null;
  const suggestionsPath = path.join(home, 'memories', 'SUGGESTIONS.jsonl');
  if (fs.existsSync(suggestionsPath)) {
    try {
      const raw = fs.readFileSync(suggestionsPath, 'utf8');
      const nl = raw.includes('\r\n') ? '\r\n' : '\n';
      const trailing = /\r?\n$/.test(raw);
      const parts = raw.split(/\r?\n/);
      while (parts.length && parts[parts.length - 1] === '') parts.pop();
      const keep = [];
      let removed = 0;
      for (const line of parts) {
        if (!line.trim()) continue;
        const j = JSON.parse(line);
        if (j && typeof j.sessionId === 'string' && targetSet.has(j.sessionId)) removed += 1;
        else keep.push(line);
      }
      if (removed > 0) suggestions = { rel: 'memories/SUGGESTIONS.jsonl', removed, keep, nl, trailing };
    } catch (e) {
      warnings.push(`SUGGESTIONS.jsonl 无法解析，已跳过：${e.message}`);
    }
  }

  const movedBytes = movedDirs.reduce((s, x) => s + x.size, 0) + movedFiles.reduce((s, x) => s + x.size, 0);
  const movedFileCount = movedDirs.reduce((s, x) => s + x.fileCount, 0) + movedFiles.length;
  const countsByReason = {};
  for (const f of movedFiles) {
    if (!countsByReason[f.reason]) countsByReason[f.reason] = { files: 0, bytes: 0 };
    countsByReason[f.reason].files += 1;
    countsByReason[f.reason].bytes += f.size;
  }
  countsByReason['session-log'] = {
    files: movedDirs.reduce((s, x) => s + x.fileCount, 0),
    bytes: movedDirs.reduce((s, x) => s + x.size, 0),
  };
  const plan = {
    ok: true,
    toolVersion: TOOL_VERSION,
    home,
    action,
    workspace: { id: ws.id, shortId: shortWorkspaceId(ws.id), title: ws.title, path: ws.path, sessionCount: ws.sessionIds.length },
    targetSessionIds: targetIds,
    targets,
    movedDirs,
    movedFiles,
    counts: {
      sessionLogDirs: movedDirs.length,
      sessionLogFiles: movedDirs.reduce((s, x) => s + x.fileCount, 0),
      attachments: countsByReason.attachment ? countsByReason.attachment.files : 0,
      requestImageCache: countsByReason['request-image-cache'] ? countsByReason['request-image-cache'].files : 0,
      projectionCache: countsByReason['projection-cache'] ? countsByReason['projection-cache'].files : 0,
    },
    totals: { files: movedFileCount, bytes: movedBytes },
    skipped: { sharedAttachments: { count: sharedHashes.length, bytes: sharedBytes } },
    edits: {
      workspaceRegistry: action === 'workspace' ? 'remove-workspace-registration' : 'remove-session-from-workspace',
      filesV3RecordsRemoved: filesV3Removed,
      cuaPermissionEntriesRemoved: permissionEdits.reduce((s, x) => s + x.removedEntries, 0),
      suggestionLinesRemoved: suggestions ? suggestions.removed : 0,
    },
    warnings,
  };
  plan.token = planToken(plan);
  return {
    plan,
    side: {
      registry,
      workspace: ws,
      targetIds,
      filesV3,
      permissions: permissionEdits,
      suggestions,
      uniqueHashes,
    },
  };
}

function printPlan(plan) {
  console.log('清理清单（只读预览，尚未修改任何文件）');
  console.log(`DSH 数据目录：${plan.home}`);
  console.log('');
  if (plan.action === 'workspace') {
    console.log(`动作：删除整个工作区「${plan.workspace.title}」的 DSH 登记，并清理它名下全部 ${plan.targetSessionIds.length} 条对话。`);
  } else {
    console.log(`动作：只删除工作区「${plan.workspace.title}」里选中的对话；工作区本身保留。`);
  }
  console.log(`工作区项目路径（只显示，不会动）：${plan.workspace.path}`);
  console.log('目标对话：');
  if (plan.targets.length === 0) console.log('  （这个工作区没有登记任何对话）');
  for (const t of plan.targets) {
    const title = t.title === null ? '（无标题/标题未缓存）' : `「${t.title}」`;
    console.log(`  - ${title}  对话ID：${t.id}  ${t.logDirs.length ? `日志 ${formatBytes(t.logBytes)}` : '无日志文件（空对话）'}`);
  }
  console.log('');
  console.log('将移入备份的 DSH 数据：');
  console.log(`  会话日志目录：${plan.counts.sessionLogDirs} 个目录 / ${plan.counts.sessionLogFiles} 个文件，${formatBytes(countsOf(plan, 'session-log').bytes)}`);
  console.log(`  专属附件副本：${plan.counts.attachments} 个文件，${formatBytes(countsOf(plan, 'attachment').bytes)}`);
  console.log(`  请求图片缓存：${plan.counts.requestImageCache} 个文件，${formatBytes(countsOf(plan, 'request-image-cache').bytes)}`);
  console.log(`  会话预览缓存：${plan.counts.projectionCache} 个文件，${formatBytes(countsOf(plan, 'projection-cache').bytes)}`);
  console.log(`  合计：${formatCount(plan.totals.files)} 个文件，${formatCount(plan.totals.bytes)} 字节（${formatBytes(plan.totals.bytes)}）`);
  console.log('');
  console.log('会同步修正的 DSH 小记录：');
  console.log(`  workspace.json：${plan.action === 'workspace' ? '移除这个工作区的登记' : '从工作区的对话清单里移除目标对话'}`);
  if (plan.edits.filesV3RecordsRemoved) console.log(`  DeepSeek 上传缓存 files-v3.json：移除 ${plan.edits.filesV3RecordsRemoved} 条记录`);
  if (plan.edits.cuaPermissionEntriesRemoved) console.log(`  电脑操作授权记录：移除 ${plan.edits.cuaPermissionEntriesRemoved} 条属于目标对话的条目`);
  if (plan.edits.suggestionLinesRemoved) console.log(`  待确认记忆建议 SUGGESTIONS.jsonl：移除 ${plan.edits.suggestionLinesRemoved} 条`);
  console.log('');
  console.log('不会动的：');
  console.log('  - 工作区指向的项目文件夹及其中的任何文件；');
  console.log('  - 其它工作区、未被选中的对话；');
  console.log('  - 已确认的长期记忆、用户档案、每日日志。');
  if (plan.skipped.sharedAttachments.count) {
    console.log(`  - 与其它对话共用的附件 ${plan.skipped.sharedAttachments.count} 个（${formatBytes(plan.skipped.sharedAttachments.bytes)}）保留不删。`);
  }
  for (const w of plan.warnings) console.log(`  注意：${w}`);
  console.log('');
  console.log(`确认码（token）：${plan.token}`);
  console.log('这个确认码只对应上面这份目标清单。请先把清单交给用户确认；用户确认后，执行 apply 并带上这个确认码。');
  console.log(`示例：run.ps1 apply${plan.action === 'workspace' ? ` --workspace "${plan.workspace.title}"` : ` --workspace "${plan.workspace.title}" --session "${plan.targetSessionIds[0]}"`} --token ${plan.token}`);
}

function countsOf(plan, reason) {
  if (reason === 'session-log') {
    return { files: plan.counts.sessionLogFiles, bytes: plan.movedDirs.reduce((s, x) => s + x.size, 0) };
  }
  let files = 0;
  let bytes = 0;
  for (const f of plan.movedFiles) if (f.reason === reason) { files += 1; bytes += f.size; }
  return { files, bytes };
}

function runningDshProcesses() {
  if (process.platform !== 'win32') return [];
  let out;
  try {
    out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  } catch (_) {
    return [];
  }
  const found = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/);
    if (!m) continue;
    const name = m[1];
    const pid = Number(m[2]);
    if (pid === process.pid) continue; // ourselves when running via DSH's Electron-as-Node
    if (/deepseek.*harness/i.test(name)) found.push({ name, pid });
  }
  return found;
}

function assertCanApply(home) {
  const def = path.resolve(defaultHome()).toLowerCase();
  const target = path.resolve(home).toLowerCase();
  if (target !== def) return; // isolated --home (used by tests or portable profiles)
  const running = runningDshProcesses();
  if (running.length) {
    throw new UserError('检测到 DeepSeek Harness 还在运行。请先把 DSH 完全退出，再从独立的 PowerShell 窗口运行 apply；不要在 DSH 的对话里直接执行 apply。');
  }
}

function ensureBackupPath(home, explicit) {
  const root = explicit ? path.resolve(explicit) : path.join(home, 'backups', 'chat-cleanup-' + stampNow());
  if (fs.existsSync(root)) throw new UserError(`备份目录已经存在，拒绝覆盖：${root}`);
  return root;
}

function movePath(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.cpSync(src, dst, { recursive: true, errorOnExist: true, force: false });
    fs.rmSync(src, { recursive: true, force: false });
  }
}

function copyFileExclusive(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  if (sha256File(src) !== sha256File(dst)) throw new Error(`备份校验失败：${src}`);
}

function applyPlan(opts) {
  const analysis = buildPlan(opts);
  const plan = analysis.plan;
  if (!opts.token) throw new UserError('apply 必须带 --token 确认码。请先运行 plan 并把清单给用户确认。');
  const given = String(opts.token).trim().toUpperCase();
  if (given !== plan.token) {
    throw new UserError(`确认码不匹配（可能是目标清单已经变化）。请重新运行 plan，向用户展示新的清单后再确认。`);
  }
  assertCanApply(plan.home);
  const backupRoot = ensureBackupPath(plan.home, opts.backup);
  fs.mkdirSync(backupRoot, { recursive: true });
  const manifest = {
    toolVersion: TOOL_VERSION,
    createdAt: new Date().toISOString(),
    home: plan.home,
    backupRoot,
    action: plan.action,
    workspaceId: plan.workspace.id,
    workspaceTitle: plan.workspace.title,
    targetSessionIds: plan.targetSessionIds,
    token: plan.token,
    plannedTotals: plan.totals,
    status: 'in-progress',
    originalFiles: [],
    movedDirs: [],
    movedFiles: [],
    edits: {},
  };
  const manifestPath = path.join(backupRoot, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  try {
    const originalRels = ['storages/workspace.json'];
    if (plan.edits.filesV3RecordsRemoved > 0) originalRels.push('llm-deepseek/files-v3.json');
    for (const p of analysis.side.permissions) originalRels.push(p.rel);
    if (analysis.side.suggestions) originalRels.push(analysis.side.suggestions.rel);
    for (const rel of originalRels) {
      const src = path.join(plan.home, rel);
      const dst = path.join(backupRoot, 'originals', rel);
      copyFileExclusive(src, dst);
      manifest.originalFiles.push({ rel, backup: toPosix(path.relative(backupRoot, dst)), sha256: sha256File(dst) });
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    for (const d of plan.movedDirs) {
      const src = path.join(plan.home, d.rel);
      const dst = path.join(backupRoot, 'files', d.rel);
      movePath(src, dst);
      manifest.movedDirs.push({ ...d, backup: toPosix(path.relative(backupRoot, dst)) });
    }
    for (const f of plan.movedFiles) {
      const src = path.join(plan.home, f.rel);
      const dst = path.join(backupRoot, 'files', f.rel);
      movePath(src, dst);
      manifest.movedFiles.push({ ...f, backup: toPosix(path.relative(backupRoot, dst)) });
    }
    manifest.status = 'files-moved';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // 1) workspace registry
    const reg = analysis.side.registry.data;
    const ws = analysis.side.workspace;
    const targetSet = new Set(plan.targetSessionIds);
    if (plan.action === 'workspace') {
      delete reg.tables.workspaces[ws.id];
      reg.global.workspaceIds = reg.global.workspaceIds.filter((x) => x !== ws.id);
    } else {
      const w = reg.tables.workspaces[ws.id];
      w.sessionIds = w.sessionIds.filter((x) => !targetSet.has(x));
      if (typeof w.updatedAt === 'string') w.updatedAt = new Date().toISOString();
    }
    if (Array.isArray(reg.global.archivedSessionIds)) reg.global.archivedSessionIds = reg.global.archivedSessionIds.filter((x) => !targetSet.has(x));
    if (Array.isArray(reg.global.pinnedSessionIds)) reg.global.pinnedSessionIds = reg.global.pinnedSessionIds.filter((x) => !targetSet.has(x));
    writeTextAtomic(analysis.side.registry.file, serializedLike(reg, analysis.side.registry.raw));

    // 2) provider upload-file cache
    if (plan.edits.filesV3RecordsRemoved > 0) {
      const uniqueSet = new Set(analysis.side.uniqueHashes);
      const f3 = analysis.side.filesV3;
      const before = f3.data.records.length;
      f3.data.records = f3.data.records.filter((rec) => !(rec && uniqueSet.has(stripSha(rec.attachmentId))));
      if (before - f3.data.records.length !== plan.edits.filesV3RecordsRemoved) throw new Error('files-v3 记录数量在预览后发生变化');
      writeTextAtomic(path.join(plan.home, 'llm-deepseek', 'files-v3.json'), serializedLike(f3.data, f3.raw));
    }

    // 3) CUA permission records (only target session entries)
    for (const p of analysis.side.permissions) {
      for (const app of Object.values(p.data.global.applications)) {
        if (!app || !app.sessions || typeof app.sessions !== 'object') continue;
        for (const id of plan.targetSessionIds) delete app.sessions[id];
      }
      writeTextAtomic(path.join(plan.home, p.rel), serializedLike(p.data, p.raw));
    }

    // 4) pending memory suggestions (only lines tied to target sessions)
    if (analysis.side.suggestions) {
      const s = analysis.side.suggestions;
      const text = s.keep.join(s.nl) + (s.trailing ? s.nl : '');
      writeTextAtomic(path.join(plan.home, s.rel), text);
    }

    manifest.edits = plan.edits;
    manifest.status = 'completed';
    manifest.completedAt = new Date().toISOString();
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  } catch (err) {
    let rolledBack = false;
    try {
      for (const f of manifest.movedFiles.slice().reverse()) {
        const src = path.join(backupRoot, f.backup);
        const dst = path.join(plan.home, f.rel);
        if (fs.existsSync(src) && !fs.existsSync(dst)) movePath(src, dst);
      }
      for (const d of manifest.movedDirs.slice().reverse()) {
        const src = path.join(backupRoot, d.backup);
        const dst = path.join(plan.home, d.rel);
        if (fs.existsSync(src) && !fs.existsSync(dst)) movePath(src, dst);
      }
      for (const o of manifest.originalFiles) {
        const src = path.join(backupRoot, o.backup);
        if (fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(path.join(plan.home, o.rel)), { recursive: true });
          fs.copyFileSync(src, path.join(plan.home, o.rel));
        }
      }
      rolledBack = true;
      manifest.status = 'rolled-back-after-error';
      manifest.error = String(err && err.message || err);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    } catch (rollbackErr) {
      manifest.status = 'error-rollback-incomplete';
      manifest.error = String(err && err.message || err);
      manifest.rollbackError = String(rollbackErr && rollbackErr.message || rollbackErr);
      try { fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8'); } catch (_) {}
    }
    throw new UserError(`执行中途出错：${err.message}\n${rolledBack ? '已自动把文件和原始记录恢复原状。' : '自动回滚没有完全成功，备份在：' + backupRoot + '（请保留，不要重启后继续删除）'}`, 1);
  }

  // Independent post-check from disk.
  const afterReg = loadRegistry(plan.home);
  if (plan.action === 'workspace') {
    if (afterReg.workspaces.some((w) => w.id === plan.workspace.id)) throw new UserError('校验失败：工作区登记还在。请保留备份并报告。', 1);
  } else {
    const w = afterReg.workspaces.find((x) => x.id === plan.workspace.id);
    if (!w) throw new UserError('校验失败：工作区本身不应被删除。', 1);
    if (w.sessionIds.some((id) => plan.targetSessionIds.includes(id))) throw new UserError('校验失败：目标对话还在工作区清单里。', 1);
  }
  for (const d of plan.movedDirs) if (fs.existsSync(path.join(plan.home, d.rel))) throw new UserError(`校验失败：原位置仍存在 ${d.rel}`, 1);
  for (const f of plan.movedFiles) if (fs.existsSync(path.join(plan.home, f.rel))) throw new UserError(`校验失败：原位置仍存在 ${f.rel}`, 1);

  if (!opts.json) {
    console.log('清理完成（DSH 数据已移入备份，登记和缓存记录已更新）。');
    console.log(`备份目录：${backupRoot}`);
    console.log(`移入备份：${formatCount(plan.totals.files)} 个文件，${formatCount(plan.totals.bytes)} 字节（${formatBytes(plan.totals.bytes)}）`);
    console.log(`  会话日志目录：${plan.counts.sessionLogDirs} 个`);
    console.log(`  专属附件：${plan.counts.attachments} 个`);
    console.log(`  请求图片缓存：${plan.counts.requestImageCache} 个`);
    console.log(`  会话预览缓存：${plan.counts.projectionCache} 个`);
    console.log(`登记修正：工作区登记已${plan.action === 'workspace' ? '移除' : '更新（工作区保留）'}；files-v3 删 ${plan.edits.filesV3RecordsRemoved} 条；授权记录删 ${plan.edits.cuaPermissionEntriesRemoved} 条；待确认建议删 ${plan.edits.suggestionLinesRemoved} 条。`);
    console.log('项目文件夹没有被读取、移动、修改或删除。');
    console.log('现在请重新打开 DSH。确认一切正常之前不要删除上面的备份目录；备份是恢复用的唯一原件。');
  }
  return {
    ok: true,
    applied: true,
    backupRoot,
    token: plan.token,
    counts: plan.counts,
    totals: plan.totals,
    edits: plan.edits,
    needRestart: true,
  };
}

function restoreBackup(opts) {
  if (!opts.backup) throw new UserError('restore 需要 --backup "备份目录路径"。');
  const backupRoot = path.resolve(opts.backup);
  const manifestPath = path.join(backupRoot, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new UserError(`备份目录里没有 manifest.json：${backupRoot}`);
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!m || m.toolVersion !== TOOL_VERSION || !m.home || !Array.isArray(m.movedFiles) || !Array.isArray(m.movedDirs)) {
    throw new UserError('manifest.json 不是这个工具生成的，或已被修改。已停止。');
  }
  if (m.status !== 'completed') throw new UserError(`这份备份的状态是 ${m.status}，不是 completed；为了安全不自动还原。`);
  const home = path.resolve(opts.home || m.home);
  if (home.toLowerCase() !== path.resolve(m.home).toLowerCase()) throw new UserError('这份备份属于另一个 DSH 数据目录，拒绝还原到不同位置。');
  assertCanApply(home);
  const targets = new Set();
  for (const f of m.movedFiles) { const dst = path.join(home, f.rel); if (fs.existsSync(dst)) throw new UserError(`还原目标已存在，不覆盖：${dst}`); targets.add(dst); }
  for (const d of m.movedDirs) { const dst = path.join(home, d.rel); if (fs.existsSync(dst)) throw new UserError(`还原目标已存在，不覆盖：${dst}`); targets.add(dst); }
  m.status = 'restoring';
  m.restoreStartedAt = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), 'utf8');
  for (const f of m.movedFiles) movePath(path.join(backupRoot, f.backup), path.join(home, f.rel));
  for (const d of m.movedDirs) movePath(path.join(backupRoot, d.backup), path.join(home, d.rel));
  // The edited JSON files still exist at their destinations; restoring
  // an original is an intentional overwrite of our own modified copy.
  for (const o of m.originalFiles) {
    const src = path.join(backupRoot, o.backup);
    const dst = path.join(home, o.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (sha256File(src) !== sha256File(dst)) throw new Error(`恢复后的原始记录校验失败：${o.rel}`);
  }
  m.status = 'restored';
  m.restoredAt = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), 'utf8');
  if (!opts.json) {
    console.log('已从备份恢复原来的 DSH 对话数据和工作区登记。请重新打开 DSH 查看。');
    console.log('备份目录里留的是清单和原始记录副本；可在确认恢复成功后手动删除。');
  }
  return { ok: true, restored: true, home, backupRoot };
}

function printHelp() {
  console.log(`DSH 工作区对话清理器 v${TOOL_VERSION}
用途：按对话或按工作区，清理 DSH 保存在本机的对话记录及关联缓存；绝不动项目文件夹。

命令：
  run.ps1 list [--home <DSH数据目录>] [--json]
      只读列出工作区、对话标题、对话ID、日志大小。

  run.ps1 plan --workspace <标题或工作区ID> [--session <对话ID/ID开头/标题>] [--home <目录>] [--json]
      只读生成清理清单和确认码。
      不带 --session：删除整个工作区登记及其名下全部对话。
      带 --session：只删除该工作区下的这一条对话，工作区保留。

  run.ps1 apply --workspace <...> [--session <...>] --token <确认码> [--home <目录>] [--backup <目录>] [--json]
      请先完全退出 DSH，再从独立 PowerShell 运行。重新计算清单、核对确认码、
      备份到 DSH数据目录\\backups\\chat-cleanup-<时间>，然后移动数据和修正登记。
      完成后重新打开 DSH，确认正常之前不要删除备份。

  run.ps1 restore --backup <备份目录> [--home <目录>]
      把一份状态为 completed 的备份搬回原位（也要求 DSH 完全退出）。

选项：
  --home     DSH 数据目录；默认是 %USERPROFILE%\\.dsh
  --json     输出机器可读 JSON（不混入中文提示）
  --help     显示本帮助
  --version  显示版本
`);
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function main(argv) {
  if (!argv.length) { printHelp(); return 0; }
  const opts = { _: [] };
  const valueFlags = new Set(['home', 'workspace', 'session', 'token', 'backup']);
  let command = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--version') { opts.version = true; continue; }
    if (a.startsWith('--')) {
      let key; let val;
      const eq = a.indexOf('=');
      if (eq > 0) { key = a.slice(2, eq); val = a.slice(eq + 1); }
      else {
        key = a.slice(2);
        if (!valueFlags.has(key)) throw new UserError(`未知参数：--${key}`);
        if (i + 1 >= argv.length) throw new UserError(`参数 --${key} 后面缺少数值`);
        val = argv[++i];
      }
      if (!valueFlags.has(key)) throw new UserError(`未知参数：--${key}`);
      opts[key] = val;
      continue;
    }
    if (a.startsWith('-')) throw new UserError(`未知参数：${a}`);
    if (command === null) command = a;
    else throw new UserError(`多余的参数：${a}`);
  }
  if (opts.help) { printHelp(); return 0; }
  if (opts.version) { console.log(TOOL_VERSION); return 0; }
  if (!command) command = 'help';
  if (command === 'help') { printHelp(); return 0; }

  if (command === 'list') {
    if (opts.workspace || opts.session || opts.token || opts.backup) throw new UserError('list 不接受 --workspace / --session / --token / --backup。');
    const home = path.resolve(opts.home || defaultHome());
    const r = buildList(home);
    if (opts.json) printJson(r); else printList(r);
    return 0;
  }
  if (command === 'plan') {
    if (!opts.workspace) throw new UserError('plan 需要 --workspace "工作区标题或ID"。');
    if (opts.token || opts.backup) throw new UserError('plan 不接受 --token / --backup（那是 apply 用的）。');
    const home = path.resolve(opts.home || defaultHome());
    const analysis = buildPlan({ ...opts, home });
    if (opts.json) printJson(analysis.plan); else printPlan(analysis.plan);
    return 0;
  }
  if (command === 'apply') {
    if (!opts.workspace) throw new UserError('apply 需要 --workspace "工作区标题或ID"。');
    if (!opts.token) throw new UserError('apply 需要 --token 确认码。请先运行 plan 并把清单交给用户确认。');
    const home = path.resolve(opts.home || defaultHome());
    const res = applyPlan({ ...opts, home });
    if (opts.json) printJson(res);
    return 0;
  }
  if (command === 'restore') {
    if (!opts.backup) throw new UserError('restore 需要 --backup "备份目录路径"。');
    const res = restoreBackup(opts);
    if (opts.json) printJson(res);
    return 0;
  }
  throw new UserError(`未知命令：${command}（可用 list / plan / apply / restore / help）`);
}

function argvFromEnvironmentOrCommandLine() {
  // run.ps1 passes argv through this UTF-8 base64 JSON variable so Chinese
  // titles, spaces and quotes survive the Windows PowerShell 5.1 -> Electron
  // process boundary without hand-built command-line quoting.
  const packed = process.env.DSH_CHAT_CLEANER_ARGS_B64;
  if (packed) {
    const decoded = Buffer.from(packed, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string')) {
      throw new Error('internal: invalid DSH_CHAT_CLEANER_ARGS_B64');
    }
    return parsed;
  }
  return process.argv.slice(2);
}

if (require.main === module) {
  try {
    const code = main(argvFromEnvironmentOrCommandLine());
    process.exitCode = typeof code === 'number' ? code : 0;
  } catch (err) {
    if (err && err.name === 'UserError') {
      process.stderr.write('错误：' + err.message + '\n');
      process.exitCode = err.exitCode || 2;
    } else {
      process.stderr.write('意外错误：' + (err && err.stack || err) + '\n');
      process.exitCode = 1;
    }
  }
}

module.exports = { TOOL_VERSION };
