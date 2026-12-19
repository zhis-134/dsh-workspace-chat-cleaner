#!/usr/bin/env node
'use strict';

/*
 * AI folder cleaner (a companion to the DSH workspace chat cleaner).
 *
 * It works on ONE folder chosen with --root and never follows links outside it.
 * Two modes:
 *   baseline   compare against a manifest taken before the AI started
 *   heuristic  no manifest: only files CREATED after the user's --since time
 *              are candidates; everything else is kept
 *
 * Nothing is deleted by plan. apply first moves candidates into a backup
 * folder; a separate, explicitly requested purge-backup permanently deletes
 * that backup. restore puts the moved files back.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const KIT_VERSION = '2.0.0';
const FOLDER_TOOL_VERSION = '1.0.0';
const BASELINE_KIND = 'ai-folder-baseline';
const BACKUP_KIND = 'ai-folder-cleanup-backup';
const PLAN_KIND = 'ai-folder-cleanup-plan';

class UserError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'UserError';
    this.exitCode = exitCode;
  }
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MiB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GiB';
}

function formatCount(n) {
  return Number(n).toLocaleString('en-US');
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function toLocalText(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function readJson(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new UserError(`读取${label}失败：${file}\n${e.message}`);
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new UserError(`${label}不是合法 JSON，已停止：${file}\n${e.message}`);
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-folder-cleaner-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function defaultStore() {
  if (process.env.AI_FOLDER_CLEANER_STORE) return path.resolve(process.env.AI_FOLDER_CLEANER_STORE);
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'AIFolderCleaner');
}

function lower(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isSameOrInside(parent, child) {
  const rel = path.relative(lower(parent), lower(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveTarget(rootArg) {
  if (!rootArg) throw new UserError('缺少 --root "<要处理的文件夹>"。');
  const abs = path.resolve(rootArg);
  let real;
  try {
    real = fs.realpathSync.native(abs);
  } catch (e) {
    throw new UserError(`找不到要处理的文件夹：${abs}`);
  }
  let st;
  try { st = fs.lstatSync(real); } catch (e) { throw new UserError(`无法读取文件夹：${real}\n${e.message}`); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new UserError(`--root 必须指向一个真实文件夹（不能是快捷方式/联接）：${abs}`);
  if (path.dirname(real) === real) throw new UserError('不能把整个磁盘根目录当作 --root。');
  const rootKey = sha256Text(toPosix(real).toLowerCase()).slice(0, 16);
  return { abs: real, input: abs, rootKey };
}

function resolveStore(storeArg, rootReal) {
  const store = path.resolve(storeArg || defaultStore());
  if (isSameOrInside(rootReal, store)) {
    throw new UserError(
      `基线/备份目录不能放在要清理的文件夹里面：\n  ${store}\n请用 --store 指定这个文件夹外面的位置。`
    );
  }
  return store;
}

function fullPath(root, rel) {
  return path.join(root, ...rel.split('/'));
}

function scanTree(root) {
  const entries = [];
  const visit = (abs, rel) => {
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { throw new UserError(`扫描失败，已停止：${abs}\n${e.message}`); }
    let type;
    if (st.isSymbolicLink()) type = 'reparse';
    else if (st.isDirectory()) type = 'directory';
    else if (st.isFile()) type = 'file';
    else type = 'other';
    if (rel) {
      const e = {
        path: rel,
        type,
        mtimeMs: Math.round(st.mtimeMs),
        birthtimeMs: Math.round(st.birthtimeMs || 0),
      };
      if (type === 'file') e.size = st.size;
      if (type === 'reparse') {
        try { e.link = fs.readlinkSync(abs); } catch (_) { e.link = null; }
      }
      entries.push(e);
    }
    if (type === 'directory') {
      let names;
      try { names = fs.readdirSync(abs); } catch (e) { throw new UserError(`扫描目录失败，已停止：${abs}\n${e.message}`); }
      names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const name of names) visit(path.join(abs, name), rel ? rel + '/' + name : name);
    }
  };
  visit(root, '');
  return entries;
}

function addHashes(root, entries) {
  for (const e of entries) {
    if (e.type !== 'file') continue;
    try { e.sha256 = sha256File(fullPath(root, e.path)); }
    catch (err) { throw new UserError(`无法读取文件做指纹校验，已停止：${fullPath(root, e.path)}\n${err.message}`); }
  }
  return entries;
}

function snapshotStats(entries) {
  const s = { files: 0, dirs: 0, reparse: 0, other: 0, bytes: 0 };
  for (const e of entries) {
    if (e.type === 'file') { s.files++; s.bytes += e.size; }
    else if (e.type === 'directory') s.dirs++;
    else if (e.type === 'reparse') s.reparse++;
    else s.other++;
  }
  return s;
}

function baselineDigest(root, entries) {
  const h = crypto.createHash('sha256');
  h.update(root.toLowerCase() + '\n');
  for (const e of entries) {
    h.update(JSON.stringify([
      e.path, e.type, e.size === undefined ? null : e.size,
      e.mtimeMs === undefined ? null : e.mtimeMs,
      e.birthtimeMs === undefined ? null : e.birthtimeMs,
      e.sha256 || null,
    ]));
    h.update('\n');
  }
  return h.digest('hex');
}

function indexPath(store) {
  return path.join(store, 'baselines', 'index.json');
}

function loadIndex(store) {
  const f = indexPath(store);
  if (!fs.existsSync(f)) return { schemaVersion: 1, roots: {} };
  const data = readJson(f, '基线索引');
  if (!data || data.schemaVersion !== 1 || typeof data.roots !== 'object' || !data.roots) {
    throw new UserError(`基线索引格式不认识，已停止：${f}`);
  }
  return data;
}

function createBaseline(opts) {
  const target = resolveTarget(opts.root);
  const store = resolveStore(opts.store, target.abs);
  const entries = addHashes(target.abs, scanTree(target.abs));
  const stats = snapshotStats(entries);
  const label = opts.label || path.basename(target.abs);
  let id = `${stampNow()}-${target.rootKey.slice(0, 6)}`;
  let n = 2;
  while (fs.existsSync(path.join(store, 'baselines', id + '.json'))) {
    id = `${stampNow()}-${target.rootKey.slice(0, 6)}-${n++}`;
  }
  const baseline = {
    kind: BASELINE_KIND,
    schemaVersion: 1,
    toolVersion: FOLDER_TOOL_VERSION,
    kitVersion: KIT_VERSION,
    id,
    label,
    root: target.abs,
    rootKey: target.rootKey,
    createdAt: new Date().toISOString(),
    stats,
    digest: baselineDigest(target.abs, entries),
    entries,
  };
  const file = path.join(store, 'baselines', id + '.json');
  writeJsonAtomic(file, baseline);
  const index = loadIndex(store);
  if (!index.roots[target.rootKey]) index.roots[target.rootKey] = { root: target.abs, baselineIds: [] };
  index.roots[target.rootKey].baselineIds.push(id);
  writeJsonAtomic(indexPath(store), index);
  return { baseline, store, file };
}

function listBaselines(opts) {
  const store = path.resolve(opts.store || defaultStore());
  const index = loadIndex(store);
  let roots = Object.values(index.roots);
  if (opts.root) {
    const target = resolveTarget(opts.root);
    roots = index.roots[target.rootKey] ? [index.roots[target.rootKey]] : [];
  }
  const rows = [];
  for (const r of roots) {
    for (const id of r.baselineIds) {
      const file = path.join(store, 'baselines', id + '.json');
      try {
        const b = readJson(file, '基线');
        rows.push({ id, root: b.root, label: b.label, createdAt: b.createdAt, stats: b.stats });
      } catch (_) {
        rows.push({ id, root: r.root, error: '基线文件缺失或损坏' });
      }
    }
  }
  return { store, baselines: rows };
}

function isoOf(ms) {
  return ms && ms > 0 ? new Date(ms).toISOString() : null;
}

function buildPeek(opts) {
  const target = resolveTarget(opts.root);
  const entries = scanTree(target.abs);
  const totals = snapshotStats(entries);
  const groups = new Map();
  for (const e of entries) {
    const top = e.path.includes('/') ? e.path.slice(0, e.path.indexOf('/')) : e.path;
    if (!groups.has(top)) groups.set(top, []);
    groups.get(top).push(e);
  }
  const topEntries = [...groups.keys()].sort().map((name) => {
    const items = groups.get(name);
    const self = items.find((e) => e.path === name);
    const files = items.filter((e) => e.type === 'file');
    const dirs = items.filter((e) => e.type === 'directory');
    const links = items.filter((e) => e.type === 'reparse');
    const others = items.filter((e) => e.type === 'other');
    const ext = new Map();
    for (const f of files) {
      const k = (path.extname(f.path) || '(无扩展名)').toLowerCase();
      const v = ext.get(k) || { ext: k, files: 0, bytes: 0 };
      v.files++; v.bytes += f.size;
      ext.set(k, v);
    }
    const largest = files.slice().sort((a, b) => b.size - a.size).slice(0, 5).map((f) => ({ path: f.path, bytes: f.size }));
    const sample = files.slice().sort((a, b) => (a.path < b.path ? -1 : 1)).slice(0, 18).map((f) => f.path);
    for (const l of largest) if (!sample.includes(l.path)) sample.push(l.path);
    return {
      name,
      type: self ? self.type : 'unknown',
      bytes: files.reduce((n, f) => n + f.size, 0),
      files: files.length,
      dirs: dirs.length,
      reparse: links.length,
      other: others.length,
      created: self ? isoOf(self.birthtimeMs) : null,
      modified: self ? isoOf(self.mtimeMs) : null,
      extensions: [...ext.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 10),
      sampleFiles: sample,
      largestFiles: largest,
    };
  });
  const largestFiles = entries.filter((e) => e.type === 'file')
    .slice().sort((a, b) => b.size - a.size).slice(0, 20)
    .map((e) => ({ path: e.path, bytes: e.size, created: isoOf(e.birthtimeMs), modified: isoOf(e.mtimeMs) }));
  return {
    kind: 'ai-folder-peek',
    toolVersion: FOLDER_TOOL_VERSION,
    kitVersion: KIT_VERSION,
    root: target.abs,
    generatedAt: new Date().toISOString(),
    totals,
    topEntries,
    largestFiles,
  };
}

function localTimeText(iso) {
  if (!iso) return '未知';
  return toLocalText(new Date(iso));
}

function printPeek(res) {
  console.log('AI 接手文件夹清点（只读，没有改任何文件）');
  console.log('文件夹：' + res.root);
  console.log(`合计：文件 ${formatCount(res.totals.files)} 个、目录 ${formatCount(res.totals.dirs)} 个、${formatBytes(res.totals.bytes)}；联接/快捷方式 ${res.totals.reparse} 个、其它 ${res.totals.other} 个。`);
  console.log('');
  console.log('顶层项目（这些名字可以用在 --pick 后面）：');
  for (const t of res.topEntries) {
    const typeText = t.type === 'directory' ? '目录' : t.type === 'file' ? '文件' : t.type === 'reparse' ? '快捷方式/联接' : '其它';
    console.log(`  [${typeText}] ${t.name} — ${formatCount(t.files)} 个文件，${formatBytes(t.bytes)}${t.dirs ? '，' + formatCount(t.dirs) + ' 个子目录' : ''}`);
    console.log(`      创建：${localTimeText(t.created)}；修改：${localTimeText(t.modified)}`);
    if (t.reparse) console.log(`      内含快捷方式/联接 ${t.reparse} 个（不跟随、不清理）`);
    if (t.extensions.length) console.log('      文件类型：' + t.extensions.map((x) => `${x.ext} ${x.files}个/${formatBytes(x.bytes)}`).join('，'));
    if (t.files) console.log('      文件名样例：' + t.sampleFiles.slice(0, 10).join('、') + (t.sampleFiles.length > 10 ? ' …' : ''));
  }
  if (res.largestFiles.length) {
    console.log('');
    console.log('最大的文件：');
    for (const f of res.largestFiles.slice(0, 10)) console.log(`  ${formatBytes(f.bytes)}  ${f.path}`);
  }
  console.log('');
  console.log('以上只是只读清点。下一步：AI 根据名字、类型、内容样例判断哪些像 AI 产生的不需要的数据（不确定的保留），');
  console.log('用 plan --root "<文件夹>" --pick "<相对路径>"（可多次）生成具体清单和确认码给用户看。');
}

function normalizePickInput(target, raw) {
  let s = String(raw).trim();
  if (!s) throw new UserError('--pick 不能是空路径。');
  if (path.isAbsolute(s) || /^[A-Za-z]:/.test(s)) {
    const rel = path.relative(target.abs, path.resolve(s));
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new UserError(`--pick 必须在 --root 文件夹里面：${raw}`);
    }
    s = rel;
  }
  const parts = s.replace(/\\/g, '/').split('/').filter((x) => x.length > 0 && x !== '.');
  if (parts.length === 0) throw new UserError('--pick 不能是文件夹本身，要指定里面的具体子文件夹或文件。');
  if (parts.includes('..')) throw new UserError('--pick 不允许包含 ..：' + raw);
  return parts.join('/');
}

function classifyManual(target, current, picks) {
  const byLower = new Map(current.map((e) => [e.path.toLowerCase(), e]));
  const canonicalPicks = [];
  const fileSet = new Set();
  const dirSet = new Set();
  for (const raw of picks) {
    const rel = normalizePickInput(target, raw);
    const chosen = byLower.get(rel.toLowerCase());
    if (!chosen) throw new UserError(`--pick 指定的路径在文件夹里找不到：${rel}\n（可先运行 peek --root "<文件夹>" 看清里面有什么。）`);
    if (!canonicalPicks.includes(chosen.path)) canonicalPicks.push(chosen.path);
    if (chosen.type === 'reparse') throw new UserError(`不能把快捷方式/目录联接本身当候选：${chosen.path}`);
    if (chosen.type === 'other') throw new UserError(`不支持把这种特殊类型当候选：${chosen.path}`);
    if (chosen.type === 'file') {
      fileSet.add(chosen.path);
    } else if (chosen.type === 'directory') {
      const pref = chosen.path.toLowerCase() + '/';
      for (const x of current) {
        const px = x.path.toLowerCase();
        if (px === chosen.path.toLowerCase() || px.startsWith(pref)) {
          if (x.type === 'file') fileSet.add(x.path);
          else if (x.type === 'directory') dirSet.add(x.path);
        }
      }
    }
  }
  const candidateFiles = current.filter((e) => e.type === 'file' && fileSet.has(e.path)).map((e) => {
    addHashes(target.abs, [e]);
    return {
      path: e.path,
      type: 'file',
      size: e.size,
      mtimeMs: e.mtimeMs,
      birthtimeMs: e.birthtimeMs,
      sha256: e.sha256,
      reason: 'picked-by-ai',
    };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const candidateDirs = [];
  for (const d of [...dirSet].sort()) {
    const dl = d.toLowerCase(), pref = dl + '/';
    const blocked = current.some((x) => (x.type === 'reparse' || x.type === 'other') && (x.path.toLowerCase() === dl || x.path.toLowerCase().startsWith(pref)));
    if (!blocked) candidateDirs.push({ path: d, reason: 'picked-directory' });
  }
  candidateDirs.sort((a, b) => (a.path < b.path ? -1 : 1));
  const unselectedFileCount = current.filter((e) => e.type === 'file' && !fileSet.has(e.path)).length;
  return {
    mode: 'manual-pick',
    picks: canonicalPicks,
    candidateFiles,
    candidateDirs,
    unselectedFileCount,
  };
}

function loadBaseline(store, target, selector) {
  if (selector === 'none') return null;
  const index = loadIndex(store);
  const rec = index.roots[target.rootKey];
  let id;
  if (!selector || selector === 'latest') {
    if (!rec || rec.baselineIds.length === 0) return null;
    id = rec.baselineIds[rec.baselineIds.length - 1];
  } else {
    if (!rec || !rec.baselineIds.includes(selector)) {
      throw new UserError(`这个文件夹没有找到指定的基线：${selector}\n可先运行 baselines --root "文件夹" 查看。`);
    }
    id = selector;
  }
  const file = path.join(store, 'baselines', id + '.json');
  const b = readJson(file, '基线');
  if (!b || b.kind !== BASELINE_KIND || b.schemaVersion !== 1 || !Array.isArray(b.entries)) {
    throw new UserError(`基线格式不认识，已停止：${file}`);
  }
  if (lower(b.root) !== lower(target.abs) || b.rootKey !== target.rootKey) {
    throw new UserError(`基线属于另一个文件夹，已停止：${file}`);
  }
  if (b.digest !== baselineDigest(target.abs, b.entries)) {
    throw new UserError(`基线文件内容与自带的指纹不一致（可能损坏或被改过），已停止：${file}`);
  }
  return b;
}

function parseSince(value) {
  if (!value) throw new UserError('缺少 --since "<接手时间>"。');
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(String(value).trim());
  if (!m) throw new UserError('--since 时间格式请用 "YYYY-MM-DD HH:mm" 或 "YYYY-MM-DD HH:mm:ss"（本机时间）。');
  const y = +m[1], mo = +m[2], d = +m[3], hh = m[4] === undefined ? 0 : +m[4], mm = m[5] === undefined ? 0 : +m[5], ss = m[6] === undefined ? 0 : +m[6];
  const dt = new Date(y, mo - 1, d, hh, mm, ss);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt.getHours() !== hh || dt.getMinutes() !== mm || dt.getSeconds() !== ss) {
    throw new UserError(`--since 不是有效时间：${value}`);
  }
  if (dt.getTime() > Date.now() + 1000) throw new UserError('--since 不能晚于现在。');
  return { ms: dt.getTime(), text: toLocalText(dt) };
}

function lookupMap(entries) {
  const m = new Map();
  for (const e of entries) m.set(e.path, e);
  return m;
}

function sortedPathsUnder(entries, dir) {
  const prefix = dir + '/';
  return entries.filter((e) => e.path === dir || e.path.startsWith(prefix));
}

function classifyBaseline(target, current, baseline) {
  const baseMap = lookupMap(baseline.entries);
  const curMap = lookupMap(current);
  const unchangedFiles = [];
  const modifiedOriginal = [];
  const contentSameMetaChanged = [];
  const typeChangedKept = [];
  const newDirSet = new Set();
  const reparseKept = [];
  const otherKept = [];
  let pendingFiles = [];

  for (const e of current) {
    if (e.type === 'reparse') { reparseKept.push({ path: e.path, link: e.link || null }); continue; }
    if (e.type === 'other') { otherKept.push(e.path); continue; }
    const b = baseMap.get(e.path);
    if (e.type === 'directory') {
      if (!b) newDirSet.add(e.path);
      else if (b.type !== 'directory') typeChangedKept.push(e.path);
      continue;
    }
    if (e.type !== 'file') continue;
    if (b && b.type === 'file') {
      if (b.size === e.size && b.mtimeMs === e.mtimeMs) {
        unchangedFiles.push(e.path);
      } else {
        const h = sha256File(fullPath(target.abs, e.path));
        if (h === b.sha256) {
          contentSameMetaChanged.push(e.path);
        } else {
          modifiedOriginal.push({
            path: e.path,
            beforeSize: b.size,
            afterSize: e.size,
            beforeSha256: b.sha256.slice(0, 16),
            afterSha256: h.slice(0, 16),
          });
        }
      }
    } else if (b) {
      typeChangedKept.push(e.path);
    } else {
      addHashes(target.abs, [e]);
      pendingFiles.push({
        path: e.path,
        type: 'file',
        size: e.size,
        mtimeMs: e.mtimeMs,
        birthtimeMs: e.birthtimeMs,
        sha256: e.sha256,
        reason: 'new-since-baseline',
      });
    }
  }

  const missingOriginal = [];
  const missingFiles = [];
  for (const b of baseline.entries) {
    if (!curMap.has(b.path)) {
      const item = { path: b.path, type: b.type };
      if (b.type === 'file') item.size = b.size;
      missingOriginal.push(item);
      if (b.type === 'file') missingFiles.push(b);
    }
  }

  const possibleMovedOriginal = [];
  const candidateFiles = [];
  for (const f of pendingFiles) {
    const match = missingFiles.find((m) => m.size === f.size && m.sha256 === f.sha256);
    if (match) {
      possibleMovedOriginal.push({ path: f.path, matchesOriginalPath: match.path, sha256: f.sha256 });
    } else {
      candidateFiles.push(f);
    }
  }

  const keptLeafPaths = [
    ...unchangedFiles, ...modifiedOriginal.map((x) => x.path),
    ...contentSameMetaChanged, ...typeChangedKept, ...reparseKept.map((x) => x.path),
    ...otherKept, ...possibleMovedOriginal.map((x) => x.path),
  ];
  const candidateDirs = [];
  for (const d of [...newDirSet].sort()) {
    const prefix = d + '/';
    const hasKept = keptLeafPaths.some((p) => p === d || p.startsWith(prefix));
    if (!hasKept) candidateDirs.push({ path: d, reason: 'new-directory' });
  }

  return {
    mode: 'baseline',
    baselineId: baseline.id,
    baselineCreatedAt: baseline.createdAt,
    candidateFiles: candidateFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    candidateDirs: candidateDirs.sort((a, b) => (a.path < b.path ? -1 : 1)),
    unchangedFiles,
    modifiedOriginal,
    contentSameMetaChanged,
    typeChangedKept,
    reparseKept,
    otherKept,
    missingOriginal,
    possibleMovedOriginal,
  };
}

function classifyHeuristic(target, current, cutoff) {
  const candidateFiles = [];
  const originalFiles = [];
  const touchedOriginal = [];
  const unknownBirthtime = [];
  const newDirSet = new Set();
  const reparseKept = [];
  const otherKept = [];

  for (const e of current) {
    if (e.type === 'reparse') { reparseKept.push({ path: e.path, link: e.link || null }); continue; }
    if (e.type === 'other') { otherKept.push(e.path); continue; }
    if (!e.birthtimeMs || e.birthtimeMs <= 0) {
      if (e.type === 'file') unknownBirthtime.push({ path: e.path, type: e.type });
      continue;
    }
    if (e.type === 'directory') {
      if (e.birthtimeMs >= cutoff.ms) newDirSet.add(e.path);
      continue;
    }
    if (e.type !== 'file') continue;
    if (e.birthtimeMs >= cutoff.ms) {
      addHashes(target.abs, [e]);
      candidateFiles.push({
        path: e.path,
        type: 'file',
        size: e.size,
        mtimeMs: e.mtimeMs,
        birthtimeMs: e.birthtimeMs,
        sha256: e.sha256,
        reason: 'created-after-cutoff',
      });
    } else {
      originalFiles.push(e.path);
      if (e.mtimeMs >= cutoff.ms) touchedOriginal.push(e.path);
    }
  }

  const keptLeafPaths = [
    ...originalFiles, ...unknownBirthtime.map((x) => x.path),
    ...reparseKept.map((x) => x.path), ...otherKept,
  ];
  const candidateDirs = [];
  for (const d of [...newDirSet].sort()) {
    const prefix = d + '/';
    const hasKept = keptLeafPaths.some((p) => p === d || p.startsWith(prefix));
    if (!hasKept) candidateDirs.push({ path: d, reason: 'created-directory-after-cutoff' });
  }

  return {
    mode: 'heuristic-since',
    cutoffMs: cutoff.ms,
    cutoffText: cutoff.text,
    candidateFiles: candidateFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    candidateDirs: candidateDirs.sort((a, b) => (a.path < b.path ? -1 : 1)),
    originalFiles,
    touchedOriginal,
    unknownBirthtime,
    reparseKept,
    otherKept,
  };
}

function planToken(target, plan) {
  const payload = {
    v: 1,
    kind: PLAN_KIND,
    root: lower(target.abs),
    mode: plan.mode,
    baselineId: plan.baselineId || null,
    cutoffMs: plan.cutoffMs || null,
    files: plan.candidateFiles.map((f) => [f.path, f.size, f.mtimeMs, f.sha256]),
    dirs: plan.candidateDirs.map((d) => d.path),
  };
  return sha256Text(JSON.stringify(payload)).slice(0, 12).toUpperCase().match(/.{4}/g).join('-');
}

function dayKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function noBaselineHelp(target, entries) {
  return [
    '还没有指定要清理这个文件夹里的哪些路径。',
    '平时不需要基线、也不用问用户时间：',
    `  1) 先运行 peek --root "${target.abs}" 只读清点；`,
    '  2) 由 AI 根据名字、类型、大小、日期、内容样例挑出看起来是 AI 产生的不需要的数据（不确定的保留）；',
    '  3) 再用 plan --root "<文件夹>" --pick "<相对路径>"（可多次）生成具体清单，给用户确认。',
    '（高级可选：如果有开工前基线可用 --baseline latest；用户明确给了接手时间才用 --since。普通使用不需要。）',
    `文件夹：${target.abs}`,
    `当前共有 ${formatCount(entries.filter((e) => e.type === 'file').length)} 个文件。`,
  ].join('\n');
}

function buildPlan(opts) {
  const target = resolveTarget(opts.root);
  const store = resolveStore(opts.store, target.abs);
  const picks = Array.isArray(opts.pick) ? opts.pick : (opts.pick !== undefined ? [opts.pick] : []);
  const hasBaselineArg = opts.baseline !== undefined;
  const hasSinceArg = opts.since !== undefined;
  let cls;
  let current;
  let baseline = null;
  let since = null;
  if (picks.length > 0) {
    if (hasBaselineArg || hasSinceArg) throw new UserError('--pick 不能和 --baseline / --since 混用。');
    current = scanTree(target.abs);
    cls = classifyManual(target, current, picks);
  } else {
    if (opts.baseline !== 'none') baseline = loadBaseline(store, target, opts.baseline);
    if (opts.since !== undefined) since = parseSince(opts.since);
    if (baseline) {
      current = scanTree(target.abs);
      cls = classifyBaseline(target, current, baseline);
    } else if (since) {
      current = scanTree(target.abs);
      cls = classifyHeuristic(target, current, since);
    } else {
      current = scanTree(target.abs);
      throw new UserError(noBaselineHelp(target, current), 2);
    }
  }

  const totalCurrentFiles = current.filter((e) => e.type === 'file').length;
  const totalCurrentBytes = current.filter((e) => e.type === 'file').reduce((n, e) => n + e.size, 0);
  const candidateBytes = cls.candidateFiles.reduce((n, e) => n + e.size, 0);
  const plan = {
    kind: PLAN_KIND,
    toolVersion: FOLDER_TOOL_VERSION,
    kitVersion: KIT_VERSION,
    root: target.abs,
    store,
    generatedAt: new Date().toISOString(),
    ...cls,
    totals: {
      candidateFiles: cls.candidateFiles.length,
      candidateBytes,
      candidateDirs: cls.candidateDirs.length,
      totalCurrentFiles,
      totalCurrentBytes,
    },
    warnings: [],
  };
  if (plan.mode === 'heuristic-since') {
    plan.warnings.push('没有基线：只按文件创建时间晚于 --since 来近似挑候选，不是百分之百确定。请先看清单并向用户确认。');
  }
  if (plan.mode === 'baseline') {
    plan.warnings.push('有基线：只列基线里没有的新路径；原文件不改、不回滚；疑似被改名/移走的原文件已自动保留。');
  }
  if (plan.mode === 'manual-pick') {
    plan.warnings.push('人工指定候选：这些路径是 AI 根据文件夹内容挑出来的，不是按基线/时间自动判定。请把具体候选和理由给用户看，并等用户明确确认。');
  }
  plan.token = planToken(target, plan);
  return { target, store, plan, current };
}

function topLevelSummary(files) {
  const groups = new Map();
  for (const f of files) {
    const top = f.path.includes('/') ? f.path.split('/')[0] + '/' : f.path;
    const g = groups.get(top) || { top, files: 0, bytes: 0 };
    g.files++; g.bytes += f.size;
    groups.set(top, g);
  }
  return [...groups.values()].sort((a, b) => b.bytes - a.bytes);
}

function printPlan(plan) {
  console.log('AI 接手文件夹清场 · 清理计划（只读，尚未修改任何文件）');
  console.log('文件夹：' + plan.root);
  if (plan.mode === 'baseline') {
    console.log(`模式：有基线比对（基线 ${plan.baselineId}，建立于 ${plan.baselineCreatedAt}）`);
  } else if (plan.mode === 'manual-pick') {
    console.log('模式：AI 挑选指定（指定：' + plan.picks.join('、') + '）');
  } else {
    console.log(`模式：无基线 · 时间近似（只把 ${plan.cutoffText} 之后新建的文件列为候选）`);
  }
  console.log('');
  console.log(`【拟清理】文件 ${formatCount(plan.totals.candidateFiles)} 个，共 ${formatBytes(plan.totals.candidateBytes)}；以及会被清空的新增目录 ${formatCount(plan.totals.candidateDirs)} 个。`);
  const groups = topLevelSummary(plan.candidateFiles);
  if (groups.length) {
    console.log('按顶层项目：');
    for (const g of groups.slice(0, 25)) console.log(`  ${g.top}  ${formatCount(g.files)} 个文件  ${formatBytes(g.bytes)}`);
    if (groups.length > 25) console.log(`  ...另有 ${groups.length - 25} 项（--json 可看全部）`);
    console.log('最大的候选文件：');
    for (const f of plan.candidateFiles.slice().sort((a, b) => b.size - a.size).slice(0, 15)) {
      console.log(`  ${formatBytes(f.size)}  ${f.path}`);
    }
    if (plan.candidateFiles.length > 15) console.log(`  ...共 ${plan.candidateFiles.length} 个候选文件（--json 可看全部路径）`);
  } else {
    console.log('（没有可清理的候选文件）');
  }
  console.log('');
  console.log('【保留、不动】');
  if (plan.mode === 'baseline') {
    console.log(`  原文件内容没变：${formatCount(plan.unchangedFiles.length)} 个`);
    console.log(`  原文件被 AI 改过（不回滚、不删）：${formatCount(plan.modifiedOriginal.length)} 个`);
    if (plan.contentSameMetaChanged.length) console.log(`  原文件内容相同但时间等元数据被碰过：${formatCount(plan.contentSameMetaChanged.length)} 个`);
    if (plan.missingOriginal.length) console.log(`  原来有、现在找不到（只报告，不删别的）：${formatCount(plan.missingOriginal.length)} 个`);
    if (plan.possibleMovedOriginal.length) console.log(`  疑似把原文件改名/移走（自动保留）：${formatCount(plan.possibleMovedOriginal.length)} 个`);
  } else if (plan.mode === 'heuristic-since') {
    console.log(`  在接手时间之前已存在（保留）：${formatCount(plan.originalFiles.length)} 个`);
    console.log(`  其中接手时间后被改过（保留且不回滚）：${formatCount(plan.touchedOriginal.length)} 个`);
    if (plan.unknownBirthtime.length) console.log(`  创建时间未知（保留）：${formatCount(plan.unknownBirthtime.length)} 个`);
  } else {
    console.log(`  未被指定的其它文件（全部保持不动）：${formatCount(plan.unselectedFileCount)} 个`);
  }
  if (plan.reparseKept && plan.reparseKept.length) console.log(`  快捷方式/联接（不跟随、保留）：${formatCount(plan.reparseKept.length)} 个`);
  if (plan.otherKept && plan.otherKept.length) console.log(`  其他类型（保留）：${formatCount(plan.otherKept.length)} 个`);
  console.log('');
  for (const w of plan.warnings) console.log('提醒：' + w);
  console.log('');
  console.log('确认码（token）：' + plan.token);
  console.log('这一步只读出清单，没有改任何文件。把清单给用户看，用户明确同意后，才可用同一个确认码、同样的 --root 及 --pick（或 --baseline/--since）参数运行 apply。');
  console.log('apply 只是把候选移入可恢复的备份区，不会直接永久删除；要永久释放空间需用户再次确认后运行 purge-backup。');
}

function movePathPortable(src, dst, expectedSha256) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    try {
      if (expectedSha256 && sha256File(dst) !== expectedSha256) {
        throw new Error('跨盘复制后的指纹校验不一致：' + dst);
      }
    } catch (verifyErr) {
      try { fs.rmSync(dst, { force: true }); } catch (_) {}
      throw verifyErr;
    }
    try { fs.unlinkSync(src); } catch (unlinkErr) {
      try { fs.rmSync(dst, { force: true }); } catch (_) {}
      throw unlinkErr;
    }
  }
}

function buildBackupPath(store, token) {
  const base = `${stampNow()}-${String(token).replace(/-/g, '').slice(0, 6).toLowerCase()}`;
  let dir = path.join(store, 'backups', 'folder-cleanup-' + base);
  let n = 2;
  while (fs.existsSync(dir)) dir = path.join(store, 'backups', `folder-cleanup-${base}-${n++}`);
  return dir;
}

function applyPlan(opts) {
  if (!opts.token) throw new UserError('apply 必须带 --token 确认码。请先运行 plan 并把清单给用户确认。');
  const { target, store, plan } = buildPlan(opts);
  const given = String(opts.token).trim().toUpperCase();
  if (given !== plan.token) {
    throw new UserError('确认码不匹配（清单可能已经变了，或参数与 plan 时不一致）。请重新运行 plan，把新清单给用户确认后再应用。');
  }
  if (plan.candidateFiles.length === 0 && plan.candidateDirs.length === 0) {
    return { applied: true, noCandidates: true, root: target.abs, movedFiles: 0, removedDirs: 0, backupRoot: null, token: plan.token };
  }
  const backupRoot = buildBackupPath(store, plan.token);
  if (isSameOrInside(target.abs, backupRoot)) throw new UserError('备份目录不能位于待清理文件夹里面。');
  fs.mkdirSync(backupRoot, { recursive: true });
  const manifestPath = path.join(backupRoot, 'manifest.json');
  const manifest = {
    kind: BACKUP_KIND,
    schemaVersion: 1,
    toolVersion: FOLDER_TOOL_VERSION,
    kitVersion: KIT_VERSION,
    root: target.abs,
    createdAt: new Date().toISOString(),
    mode: plan.mode,
    baselineId: plan.baselineId || null,
    cutoffMs: plan.cutoffMs || null,
    cutoffText: plan.cutoffText || null,
    token: plan.token,
    status: 'in-progress',
    planned: {
      files: plan.candidateFiles.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
      dirs: plan.candidateDirs.map((d) => d.path),
    },
    movedFiles: [],
    removedDirs: [],
    warnings: [],
  };
  writeJsonAtomic(manifestPath, manifest);

  const movedFiles = [];
  const removedDirs = [];
  try {
    for (const f of plan.candidateFiles) {
      const src = fullPath(target.abs, f.path);
      const backupRel = toPosix(path.join('files', ...f.path.split('/')));
      const dst = path.join(backupRoot, ...backupRel.split('/'));
      let st;
      try { st = fs.lstatSync(src); } catch (err) { throw new Error(`候选文件不见了：${f.path}`); }
      if (!st.isFile() || st.isSymbolicLink()) throw new Error(`候选不再是普通文件，停止：${f.path}`);
      if (st.size !== f.size) throw new Error(`候选大小在计划后发生变化，停止：${f.path}`);
      if (sha256File(src) !== f.sha256) throw new Error(`候选内容在计划后发生变化，停止：${f.path}`);
      movePathPortable(src, dst, f.sha256);
      if (fs.existsSync(src)) throw new Error(`移动后源文件仍存在：${f.path}`);
      movedFiles.push({ path: f.path, size: f.size, sha256: f.sha256, mtimeMs: f.mtimeMs, backupRel });
    }
    manifest.movedFiles = movedFiles;
    manifest.status = 'files-moved';
    writeJsonAtomic(manifestPath, manifest);

    const dirsDeepFirst = plan.candidateDirs.slice().sort((a, b) => {
      const da = a.path.split('/').length, db = b.path.split('/').length;
      return db - da || (a.path < b.path ? -1 : 1);
    });
    for (const d of dirsDeepFirst) {
      const abs = fullPath(target.abs, d.path);
      let st;
      try { st = fs.lstatSync(abs); } catch (_) { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) {
        manifest.warnings.push(`跳过不是普通目录的候选目录：${d.path}`);
        continue;
      }
      const left = fs.readdirSync(abs);
      if (left.length !== 0) {
        manifest.warnings.push(`跳过非空的新增目录（里面有保留内容）：${d.path}`);
        continue;
      }
      fs.rmdirSync(abs);
      removedDirs.push({ path: d.path });
    }
    manifest.removedDirs = removedDirs;
    manifest.status = 'completed';
    manifest.completedAt = new Date().toISOString();
    manifest.movedBytes = movedFiles.reduce((n, f) => n + f.size, 0);
    writeJsonAtomic(manifestPath, manifest);
  } catch (err) {
    const rollbackErrors = [];
    for (const d of removedDirs.slice().reverse()) {
      try { fs.mkdirSync(fullPath(target.abs, d.path), { recursive: true }); } catch (e) { rollbackErrors.push(e.message); }
    }
    for (const f of movedFiles.slice().reverse()) {
      const src = fullPath(target.abs, f.path);
      const dst = path.join(backupRoot, ...f.backupRel.split('/'));
      try {
        if (!fs.existsSync(src) && fs.existsSync(dst)) movePathPortable(dst, src, f.sha256);
      } catch (e) { rollbackErrors.push(e.message); }
    }
    manifest.status = rollbackErrors.length ? 'rollback-failed' : 'rolled-back-after-error';
    manifest.error = String(err && err.message || err);
    manifest.rollbackErrors = rollbackErrors;
    manifest.updatedAt = new Date().toISOString();
    try { writeJsonAtomic(manifestPath, manifest); } catch (_) {}
    if (rollbackErrors.length) {
      throw new UserError(`清理中途失败，而且自动回滚也有错误；请保留备份目录并人工检查：${backupRoot}\n原因：${err.message}\n回滚错误：${rollbackErrors.join('; ')}`);
    }
    throw new UserError(`清理中途失败，已自动回滚，原文件未丢失。\n原因：${err.message}\n备份记录：${backupRoot}`);
  }
  return {
    applied: true,
    noCandidates: false,
    root: target.abs,
    mode: plan.mode,
    backupRoot,
    movedFiles: movedFiles.length,
    movedBytes: manifest.movedBytes,
    removedDirs: removedDirs.length,
    warnings: manifest.warnings,
    token: plan.token,
  };
}

function loadBackup(backupArg, allowedStatuses) {
  if (!backupArg) throw new UserError('缺少 --backup "<备份目录>"。');
  const backupRoot = path.resolve(backupArg);
  const manifestPath = path.join(backupRoot, 'manifest.json');
  const manifest = readJson(manifestPath, '备份清单');
  if (!manifest || manifest.kind !== BACKUP_KIND || manifest.schemaVersion !== 1) {
    throw new UserError(`这个目录不是本工具的文件夹清理备份，已停止：${backupRoot}`);
  }
  if (!allowedStatuses.includes(manifest.status)) {
    throw new UserError(`备份状态是 ${manifest.status}，不允许执行这个操作：${backupRoot}`);
  }
  if (typeof manifest.root !== 'string' || !Array.isArray(manifest.movedFiles) || !Array.isArray(manifest.removedDirs)) {
    throw new UserError(`备份清单不完整，已停止：${backupRoot}`);
  }
  return { backupRoot, manifest };
}

function restoreBackup(opts) {
  const { backupRoot, manifest } = loadBackup(opts.backup, ['completed', 'restored']);
  if (manifest.status === 'restored') throw new UserError('这份备份已经恢复过了。');
  const target = { abs: manifest.root };
  if (!fs.existsSync(target.abs) || !fs.statSync(target.abs).isDirectory()) {
    throw new UserError(`原来的文件夹不存在，无法恢复：${target.abs}`);
  }
  const conflicts = [];
  for (const f of manifest.movedFiles) {
    const src = path.join(backupRoot, ...f.backupRel.split('/'));
    const dst = fullPath(target.abs, f.path);
    if (!fs.existsSync(src)) conflicts.push(`备份里缺少：${f.path}`);
    else if (fs.existsSync(dst)) conflicts.push(`目标位置已经有同名文件，拒绝覆盖：${f.path}`);
  }
  if (conflicts.length) throw new UserError('无法恢复（没有改动任何文件）：\n' + conflicts.slice(0, 30).join('\n') + (conflicts.length > 30 ? `\n...共 ${conflicts.length} 项` : ''));
  let restored = 0;
  for (const f of manifest.movedFiles) {
    const src = path.join(backupRoot, ...f.backupRel.split('/'));
    const dst = fullPath(target.abs, f.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    movePathPortable(src, dst, f.sha256);
    if (fs.existsSync(src)) throw new Error(`恢复后备份副本仍存在：${src}`);
    if (Number.isFinite(f.mtimeMs)) fs.utimesSync(dst, new Date(f.mtimeMs), new Date(f.mtimeMs));
    restored++;
  }
  for (const d of manifest.removedDirs) fs.mkdirSync(fullPath(target.abs, d.path), { recursive: true });
  manifest.status = 'restored';
  manifest.restoredAt = new Date().toISOString();
  writeJsonAtomic(path.join(backupRoot, 'manifest.json'), manifest);
  return { restored: true, root: target.abs, restoredFiles: restored, restoredDirs: manifest.removedDirs.length, backupRoot };
}

function purgeBackup(opts) {
  const { backupRoot, manifest } = loadBackup(opts.backup, ['completed']);
  if (lower(path.resolve(manifest.root || '')) === lower(backupRoot)) throw new UserError('备份目录异常，已停止。');
  const fileCount = manifest.movedFiles.length;
  const bytes = manifest.movedBytes || manifest.movedFiles.reduce((n, f) => n + (f.size || 0), 0);
  fs.rmSync(backupRoot, { recursive: true, force: false });
  if (fs.existsSync(backupRoot)) throw new Error(`删除备份后目录仍存在：${backupRoot}`);
  return { purged: true, backupRoot, removedFiles: fileCount, removedBytes: bytes };
}

function printHelp() {
  console.log(`AI 接手文件夹清场器 v${FOLDER_TOOL_VERSION}（DSH 清理器套件 v${KIT_VERSION} 的新增部分）

简单用法（平时只用这三步，不需要基线，不用填时间；推荐 run-folder.ps1 / ai-folder-cleaner.cmd）：
  run-folder.ps1 peek --root "<文件夹>"
      只读清点：看看里面有什么、多大、什么时间创建、文件类型和名字样例。
  run-folder.ps1 plan --root "<文件夹>" --pick "<相对路径>" [--pick "<相对路径>" ...]
      把 AI 判断“像 AI 产生的、不需要的”候选路径列成清单和确认码（只读）。
      --pick 可以是子文件夹（清它整个子树）或单个文件；可写多次；路径相对于 --root。
  run-folder.ps1 apply --root "<文件夹>" --pick ... --token "XXXX-XXXX-XXXX"
      清单没变且用户明确确认后，把候选移入备份区（不是直接永久删）。
  run-folder.ps1 restore --backup "<备份目录>"
      把该次移入备份的文件放回原位（不覆盖已有文件）。
  run-folder.ps1 purge-backup --backup "<备份目录>"
      只有用户确认清理效果后才运行：永久删除这份备份。

所有命令加 --json 输出纯 JSON。默认备份位置：
  %LOCALAPPDATA%\\AIFolderCleaner   （可用 --store 或环境变量 AI_FOLDER_CLEANER_STORE 改）

规则：
  - 只清 --pick 指定的东西；没有被指定的文件一律不动；不确定的保留不选。
  - 不跟随快捷方式/目录联接，不碰文件夹外。
  - apply 后备份还在；先验证，之后用户另行确认再 purge-backup。
  - 高级可选（普通使用不需要）：snapshot 拍开工前基线；plan --baseline latest|none 或 --since "YYYY-MM-DD HH:mm" 可按基线/时间自动挑候选。`);
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function main(argv) {
  if (!argv.length) { printHelp(); return 0; }
  const opts = { _: [] };
  const valueFlags = new Set(['root', 'store', 'label', 'baseline', 'since', 'token', 'backup', 'pick']);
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
        if (i + 1 >= argv.length) throw new UserError(`参数 --${key} 后面缺少值`);
        val = argv[++i];
      }
      if (!valueFlags.has(key)) throw new UserError(`未知参数：--${key}`);
      if (key === 'pick') {
        if (!Array.isArray(opts.pick)) opts.pick = [];
        opts.pick.push(val);
      } else {
        opts[key] = val;
      }
      continue;
    }
    if (a.startsWith('-')) throw new UserError(`未知参数：${a}`);
    if (command === null) command = a;
    else throw new UserError(`多余的参数：${a}`);
  }
  if (opts.help) { printHelp(); return 0; }
  if (opts.version) { console.log(KIT_VERSION); return 0; }
  if (!command) command = 'help';
  if (command === 'help') { printHelp(); return 0; }

  if (command === 'peek') {
    if (!opts.root) throw new UserError('peek 需要 --root "<文件夹>"。');
    if (opts.token || opts.backup || opts.pick || opts.baseline || opts.since) throw new UserError('peek 只接受 --root / --store / --json。');
    const r = buildPeek(opts);
    if (opts.json) printJson(r); else printPeek(r);
    return 0;
  }
  if (command === 'snapshot' || command === 'baseline') {
    if (!opts.root) throw new UserError('snapshot 需要 --root "<文件夹>"。');
    const r = createBaseline(opts);
    if (opts.json) printJson({ ok: true, id: r.baseline.id, root: r.baseline.root, label: r.baseline.label, createdAt: r.baseline.createdAt, stats: r.baseline.stats, file: r.file, store: r.store });
    else {
      console.log(`基线已建立（只写了基线文件，没改文件夹里的内容）。`);
      console.log(`基线 ID：${r.baseline.id}`);
      console.log(`文件夹：${r.baseline.root}`);
      console.log(`文件 ${formatCount(r.baseline.stats.files)} 个，目录 ${formatCount(r.baseline.stats.dirs)} 个，共 ${formatBytes(r.baseline.stats.bytes)}；联接/快捷方式 ${r.baseline.stats.reparse} 个，其它 ${r.baseline.stats.other} 个。`);
      console.log(`基线文件：${r.file}`);
    }
    return 0;
  }
  if (command === 'baselines' || command === 'list-baselines') {
    const r = listBaselines(opts);
    if (opts.json) { printJson(r); return 0; }
    console.log(`基线目录：${r.store}`);
    if (!r.baselines.length) console.log('（没有基线）');
    for (const b of r.baselines) {
      if (b.error) console.log(`  ${b.id}  ${b.root}  [${b.error}]`);
      else console.log(`  ${b.id}  ${b.createdAt}  ${formatCount(b.stats.files)} 文件 ${formatBytes(b.stats.bytes)}  ${b.label}  ${b.root}`);
    }
    return 0;
  }
  if (command === 'plan') {
    if (!opts.root) throw new UserError('plan 需要 --root "<文件夹>"。');
    if (opts.token) throw new UserError('plan 不接受 --token（那是 apply 用的）。');
    const { plan } = buildPlan(opts);
    if (opts.json) printJson(plan); else printPlan(plan);
    return 0;
  }
  if (command === 'apply') {
    if (!opts.root) throw new UserError('apply 需要 --root "<文件夹>"。');
    if (!opts.token) throw new UserError('apply 需要 --token 确认码。请先运行 plan 并把清单给用户确认。');
    const res = applyPlan(opts);
    if (opts.json) printJson(res);
    else if (res.noCandidates) console.log('清单里没有可清理的候选，未改动任何文件。');
    else {
      console.log(`已把候选移入备份区（不是永久删）。`);
      console.log(`移入文件：${formatCount(res.movedFiles)} 个，${formatBytes(res.movedBytes)}；一并移除的新增空目录：${formatCount(res.removedDirs)} 个。`);
      console.log(`备份目录：${res.backupRoot}`);
      console.log('请检查原文件夹；确认没问题并明确说“删备份”后，才可运行 purge-backup 永久删除备份。反悔可运行 restore。');
      for (const w of res.warnings || []) console.log('提醒：' + w);
    }
    return 0;
  }
  if (command === 'restore') {
    const res = restoreBackup(opts);
    if (opts.json) printJson(res); else {
      console.log(`已从备份恢复：${formatCount(res.restoredFiles)} 个文件、${formatCount(res.restoredDirs)} 个目录。`);
      console.log(`文件夹：${res.root}`);
      console.log(`备份：${res.backupRoot}（保留，可确认后自行清理）`);
    }
    return 0;
  }
  if (command === 'purge-backup') {
    const res = purgeBackup(opts);
    if (opts.json) printJson(res); else console.log(`已永久删除备份：${res.backupRoot}\n（清单记录的文件 ${formatCount(res.removedFiles)} 个，${formatBytes(res.removedBytes)}；备份删除后不可用它恢复。）`);
    return 0;
  }
  throw new UserError(`未知命令：${command}（可用 peek / plan / apply / restore / purge-backup / help）`);
}

function argvFromEnvironmentOrCommandLine() {
  const packed = process.env.DSH_CHAT_CLEANER_ARGS_B64;
  if (packed) {
    const decoded = Buffer.from(packed, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string')) throw new Error('internal: invalid DSH_CHAT_CLEANER_ARGS_B64');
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

module.exports = {
  KIT_VERSION,
  FOLDER_TOOL_VERSION,
  createBaseline,
  listBaselines,
  buildPlan,
  applyPlan,
  restoreBackup,
  purgeBackup,
  parseSince,
  scanTree,
};
