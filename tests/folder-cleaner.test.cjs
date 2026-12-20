'use strict';

// Windows integration tests with isolated, synthetic fixtures.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const here = __dirname;
const runRoot = fs.mkdtempSync(path.join(here, '_run-'));
const core = path.resolve(here, '..', 'bin', 'dsh-folder-cleaner.cjs');
assert.ok(fs.existsSync(core), 'core script missing: ' + core);

function rm(p) { if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); }
function put(root, rel, content) {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  return f;
}
function tree(root) {
  const out = {};
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const r = rel ? rel + '/' + name : name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = 'LINK';
      else if (st.isDirectory()) { out[r] = 'DIR'; walk(abs, r); }
      else out[r] = st.size + ':' + crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    }
  };
  walk(root, '');
  return out;
}
function run(args, expect = 0) {
  const r = spawnSync(process.execPath, [core, ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_FOLDER_CLEANER_ARGS_B64: '' },
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== expect) {
    throw new Error(`command failed (wanted ${expect}, got ${r.status})\nargs: ${JSON.stringify(args)}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  }
  return r;
}
function json(args, expect = 0) {
  const r = run([...args, '--json'], expect);
  if (expect !== 0) return r;
  try { return JSON.parse(r.stdout); } catch (e) { throw new Error('not JSON: ' + r.stdout + '\n' + r.stderr); }
}
function localText(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('baseline mode: only new paths are candidates; modified/moved originals stay', async () => {
  const root = path.join(runRoot, 'baseline-project');
  const store = path.join(runRoot, 'baseline-store');
  fs.mkdirSync(root, { recursive: true });
  put(root, 'src/main.c', 'int main(void){ return 0; }\n');
  put(root, 'docs/notes.md', '# original notes\n');
  put(root, 'old/renamable.txt', 'original file that will be moved by the AI\n');
  put(root, 'keep/untouched.txt', 'do not touch me\n');
  fs.mkdirSync(path.join(root, 'old-empty-dir'));
  const snapBefore = json(['snapshot', '--root', root, '--store', store]);
  assert.equal(snapBefore.stats.files, 4);
  assert.match(snapBefore.id, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.equal(store, snapBefore.store);

  put(root, 'src/main.c', 'int main(void){ return 42; } // changed by AI\n');
  put(root, 'data/out.bin', Buffer.alloc(4096, 7));
  put(root, 'generated/chart.png', Buffer.from('not-a-real-png-but-a-new-file'));
  fs.mkdirSync(path.join(root, 'new-empty'));
  fs.mkdirSync(path.join(root, 'moved'));
  fs.renameSync(path.join(root, 'old', 'renamable.txt'), path.join(root, 'moved', 'renamable.txt'));
  fs.unlinkSync(path.join(root, 'docs', 'notes.md'));

  const plan = json(['plan', '--root', root, '--store', store]);
  assert.equal(plan.mode, 'baseline');
  assert.equal(plan.baselineId, snapBefore.id);
  assert.deepEqual(plan.candidateFiles.map((f) => f.path), ['data/out.bin', 'generated/chart.png']);
  assert.deepEqual(plan.candidateDirs.map((d) => d.path), ['data', 'generated', 'new-empty']);
  assert.deepEqual(plan.modifiedOriginal.map((f) => f.path), ['src/main.c']);
  assert.deepEqual(plan.missingOriginal.map((f) => f.path).sort(), ['docs/notes.md', 'old/renamable.txt']);
  assert.deepEqual(plan.possibleMovedOriginal.map((f) => [f.path, f.matchesOriginalPath]), [['moved/renamable.txt', 'old/renamable.txt']]);
  assert.match(plan.token, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.ok(plan.totals.candidateBytes >= 4096);

  // wrong token must fail before creating any backup
  const beforeWrong = tree(root);
  const wrong = run(['apply', '--root', root, '--store', store, '--token', '0000-0000-0000'], 2);
  assert.match(wrong.stderr, /确认码不匹配/);
  assert.deepEqual(tree(root), beforeWrong);
  assert.equal(fs.existsSync(path.join(store, 'backups')), false);

  // changing a candidate invalidates the old token
  fs.appendFileSync(path.join(root, 'data', 'out.bin'), Buffer.from([8]));
  const stale = run(['apply', '--root', root, '--store', store, '--token', plan.token], 2);
  assert.match(stale.stderr, /确认码不匹配/);
  const plan2 = json(['plan', '--root', root, '--store', store]);
  assert.notEqual(plan2.token, plan.token);
  assert.deepEqual(plan2.candidateFiles.map((f) => f.path), ['data/out.bin', 'generated/chart.png']);
  const beforeApply = tree(root);

  const applied = json(['apply', '--root', root, '--store', store, '--token', plan2.token]);
  assert.equal(applied.applied, true);
  assert.equal(applied.movedFiles, 2);
  assert.equal(applied.removedDirs, 3);
  assert.ok(fs.existsSync(applied.backupRoot));
  assert.equal(fs.existsSync(path.join(root, 'data', 'out.bin')), false);
  assert.equal(fs.existsSync(path.join(root, 'generated')), false);
  assert.equal(fs.existsSync(path.join(root, 'new-empty')), false);
  // original files survive, including the AI-edited one and the re-named original
  assert.equal(fs.readFileSync(path.join(root, 'src', 'main.c'), 'utf8'), 'int main(void){ return 42; } // changed by AI\n');
  assert.ok(fs.existsSync(path.join(root, 'moved', 'renamable.txt')));
  assert.ok(fs.existsSync(path.join(root, 'keep', 'untouched.txt')));
  assert.ok(fs.existsSync(path.join(root, 'old-empty-dir')));
  assert.deepEqual(plan2.contentSameMetaChanged, []);
  const afterApplyPlan = json(['plan', '--root', root, '--store', store]);
  assert.equal(afterApplyPlan.candidateFiles.length, 0);
  assert.equal(afterApplyPlan.candidateDirs.length, 0);

  // restore refuses to overwrite a conflicting file and changes nothing
  put(root, 'data/out.bin', 'a new file created by the user');
  const conflict = run(['restore', '--backup', applied.backupRoot], 2);
  assert.match(conflict.stderr, /拒绝覆盖/);
  assert.equal(fs.readFileSync(path.join(root, 'data', 'out.bin'), 'utf8'), 'a new file created by the user');
  assert.equal(fs.existsSync(path.join(root, 'generated', 'chart.png')), false);
  fs.unlinkSync(path.join(root, 'data', 'out.bin'));
  fs.rmdirSync(path.join(root, 'data'));

  const restored = json(['restore', '--backup', applied.backupRoot]);
  assert.equal(restored.restoredFiles, 2);
  assert.deepEqual(tree(root), beforeApply);

  // apply again, then purge the backup: irreversibility is expected
  const plan3 = json(['plan', '--root', root, '--store', store]);
  const applied2 = json(['apply', '--root', root, '--store', store, '--token', plan3.token]);
  const purged = json(['purge-backup', '--backup', applied2.backupRoot]);
  assert.equal(purged.purged, true);
  assert.equal(fs.existsSync(applied2.backupRoot), false);
  const restoreGone = run(['restore', '--backup', applied2.backupRoot], 2);
  assert.match(restoreGone.stderr, /找不到|读取备份清单失败/);
});

test('heuristic mode: --since only marks files born after cutoff as candidates', async () => {
  const root = path.join(runRoot, 'old-project');
  const store = path.join(runRoot, 'heuristic-store');
  fs.mkdirSync(root, { recursive: true });
  put(root, 'README.md', 'I was here before the AI.\n');
  put(root, 'src/app.c', 'int app(void){ return 1; }\n');
  put(root, 'assets/logo.png', Buffer.from('original-logo-bytes'));
  fs.mkdirSync(path.join(root, 'original-empty'));
  await sleep(1100);
  const since = new Date();
  const sinceText = localText(since);
  await sleep(1200);
  // AI-era additions
  put(root, 'tmp/debug.log', 'temp log\n');
  put(root, 'frames/frame_001.png', Buffer.from('frame-one'));
  put(root, 'debug.txt', 'top-level scratch\n');
  put(root, 'src/helper.c', 'int helper(void){ return 2; }\n');
  put(root, 'assets/new_ai.png', Buffer.from('new-ai-asset'));
  fs.mkdirSync(path.join(root, 'new-empty-dir'));
  // an original file touched after handover must still be kept and never rolled back
  fs.appendFileSync(path.join(root, 'README.md'), 'AI appended this.\n');

  // without a baseline and without --since it must refuse and explain
  const noBasis = run(['plan', '--root', root, '--store', store], 2);
  assert.match(noBasis.stderr, /还没有指定要清理/);
  assert.match(noBasis.stderr, /peek --root/);
  assert.match(noBasis.stderr, /--pick/);

  const plan = json(['plan', '--root', root, '--store', store, '--since', sinceText]);
  assert.equal(plan.mode, 'heuristic-since');
  assert.equal(plan.cutoffText, sinceText);
  assert.deepEqual(plan.candidateFiles.map((f) => f.path).sort(), ['assets/new_ai.png', 'debug.txt', 'frames/frame_001.png', 'src/helper.c', 'tmp/debug.log']);
  assert.deepEqual(plan.candidateDirs.map((d) => d.path).sort(), ['frames', 'new-empty-dir', 'tmp']);
  assert.equal(plan.originalFiles.includes('README.md'), true);
  assert.equal(plan.touchedOriginal.includes('README.md'), true);
  assert.equal(plan.originalFiles.includes('src/app.c'), true);
  assert.ok(plan.warnings.some((w) => w.includes('不是百分之百')));
  const before = tree(root);

  const applied = json(['apply', '--root', root, '--store', store, '--since', sinceText, '--token', plan.token]);
  assert.equal(applied.movedFiles, 5);
  assert.equal(applied.removedDirs, 3);
  assert.equal(fs.existsSync(path.join(root, 'debug.txt')), false);
  assert.equal(fs.existsSync(path.join(root, 'src', 'app.c')), true);
  assert.equal(fs.existsSync(path.join(root, 'src', 'helper.c')), false);
  assert.equal(fs.existsSync(path.join(root, 'frames')), false);
  assert.equal(fs.existsSync(path.join(root, 'original-empty')), true);
  assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), 'I was here before the AI.\nAI appended this.\n');

  const restored = json(['restore', '--backup', applied.backupRoot]);
  assert.equal(restored.restoredFiles, 5);
  assert.deepEqual(tree(root), before);
});

test('reparse points inside the root are never followed or candidates', async () => {
  const root = path.join(runRoot, 'junction-project');
  const outside = path.join(runRoot, 'outside-target');
  const store = path.join(runRoot, 'junction-store');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  put(root, 'original.txt', 'original');
  put(outside, 'outside-secret.txt', 'must never be touched');
  const link = path.join(root, 'linked-outside');
  fs.symlinkSync(outside, link, 'junction');
  let snap;
  try {
    snap = json(['snapshot', '--root', root, '--store', store]);
    assert.ok(snap.stats.reparse >= 1, 'junction should be recorded as reparse');
    assert.equal(snap.stats.files, 1, 'scanner must not descend into junction');
    const after = json(['plan', '--root', root, '--store', store]);
    assert.equal(after.mode, 'baseline');
    assert.ok(after.reparseKept.some((x) => x.path === 'linked-outside'));
    assert.equal(after.candidateFiles.some((f) => f.path.includes('outside-secret')), false);
    assert.equal(after.candidateDirs.some((d) => d.path === 'linked-outside'), false);
    assert.ok(fs.existsSync(path.join(outside, 'outside-secret.txt')));
    fs.unlinkSync(link);
  } finally {
    try { if (fs.existsSync(link)) fs.unlinkSync(link); } catch (_) {}
    rm(root); rm(outside);
  }
});

test('peek + manual --pick: no baseline and no time needed; only picked AI leftovers go', async () => {
  const root = path.join(runRoot, 'manual-project');
  const store = path.join(runRoot, 'manual-store');
  fs.mkdirSync(root, { recursive: true });
  put(root, 'src/main.c', 'original source, keep');
  put(root, 'README.md', '# original project readme');
  put(root, 'video_analysis/models/big.onnx', Buffer.alloc(5000, 1));
  put(root, 'video_analysis/frame_000.png', Buffer.from('frame'));
  put(root, 'dsh-inspect/ls.js', 'console.log("debug");');
  put(root, 'chatgpt-pair-qr.png', Buffer.from('qr screenshot'));
  put(root, 'src/other.c', 'another original file');

  const peek = json(['peek', '--root', root]);
  assert.equal(peek.kind, 'ai-folder-peek');
  assert.equal(peek.totals.files, 7);
  assert.deepEqual(peek.topEntries.map((t) => t.name).sort(), ['README.md', 'chatgpt-pair-qr.png', 'dsh-inspect', 'src', 'video_analysis']);
  assert.equal(peek.topEntries.find((t) => t.name === 'video_analysis').files, 2);
  assert.ok(peek.topEntries.find((t) => t.name === 'video_analysis').sampleFiles.some((p) => p.includes('frame_000')));
  assert.ok(peek.largestFiles.some((f) => f.path === 'video_analysis/models/big.onnx'));

  // pick rejects root itself, parent-relative escapes, missing paths, and mixing modes
  assert.match(run(['plan', '--root', root, '--store', store, '--pick', '.'], 2).stderr, /不能是文件夹本身/);
  assert.match(run(['plan', '--root', root, '--store', store, '--pick', '../outside'], 2).stderr, /不允许包含 \.\./);
  assert.match(run(['plan', '--root', root, '--store', store, '--pick', 'not-there'], 2).stderr, /找不到/);
  assert.match(run(['plan', '--root', root, '--store', store, '--pick', 'src', '--since', '2026-12-17 17:30'], 2).stderr, /不能和 --baseline/);

  const pickArgs = ['--pick', 'video_analysis', '--pick', 'dsh-inspect', '--pick', 'chatgpt-pair-qr.png'];
  const plan = json(['plan', '--root', root, '--store', store, ...pickArgs]);
  assert.equal(plan.mode, 'manual-pick');
  assert.deepEqual(plan.picks, ['video_analysis', 'dsh-inspect', 'chatgpt-pair-qr.png']);
  assert.deepEqual(plan.candidateFiles.map((f) => f.path).sort(), ['chatgpt-pair-qr.png', 'dsh-inspect/ls.js', 'video_analysis/frame_000.png', 'video_analysis/models/big.onnx']);
  assert.ok(plan.candidateDirs.some((d) => d.path === 'video_analysis'));
  assert.ok(plan.candidateDirs.some((d) => d.path === 'dsh-inspect'));
  assert.equal(plan.candidateDirs.some((d) => d.path === 'src'), false);
  assert.equal(plan.unselectedFileCount, 3);
  assert.ok(plan.warnings.some((w) => w.includes('人工指定候选')));
  const before = tree(root);

  // wrong token must not change anything
  const badToken = run(['apply', '--root', root, '--store', store, ...pickArgs, '--token', '0000-0000-0000'], 2);
  assert.match(badToken.stderr, /确认码不匹配/);
  assert.deepEqual(tree(root), before);

  const applied = json(['apply', '--root', root, '--store', store, ...pickArgs, '--token', plan.token]);
  assert.equal(applied.applied, true);
  assert.equal(applied.movedFiles, 4);
  assert.equal(applied.removedDirs, 3);
  assert.equal(fs.existsSync(path.join(root, 'video_analysis')), false);
  assert.equal(fs.existsSync(path.join(root, 'dsh-inspect')), false);
  assert.equal(fs.existsSync(path.join(root, 'chatgpt-pair-qr.png')), false);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'main.c'), 'utf8'), 'original source, keep');
  assert.equal(fs.existsSync(path.join(root, 'README.md')), true);
  assert.ok(fs.existsSync(applied.backupRoot));

  const back = json(['restore', '--backup', applied.backupRoot]);
  assert.equal(back.restoredFiles, 4);
  assert.deepEqual(tree(root), before);
});

test('Windows launcher keeps Chinese/space paths and the user-facing text intact', async () => {
  const root = path.join(runRoot, '中文 项目');
  const store = path.join(runRoot, '启动器 测试store');
  const launcher = path.resolve(here, '..', 'bin', 'run-folder.ps1');
  fs.mkdirSync(root, { recursive: true });
  put(root, '原有 文件.txt', 'keep');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, 'snapshot', '--root', root, '--store', store, '--label', '中文 标签', '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, DSH_CHAT_CLEANER_EXE: process.execPath },
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const snap = JSON.parse(r.stdout);
  assert.equal(snap.root, fs.realpathSync.native(root));
  assert.equal(snap.label, '中文 标签');
  await sleep(1100);
  put(root, '新增.md', 'new');
  const pr = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, 'plan', '--root', root, '--store', store, '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, DSH_CHAT_CLEANER_EXE: process.execPath },
  });
  assert.equal(pr.status, 0, pr.stderr || pr.stdout);
  const plan = JSON.parse(pr.stdout);
  assert.equal(plan.mode, 'baseline');
  assert.equal(plan.root, fs.realpathSync.native(root));
  assert.deepEqual(plan.candidateFiles.map((f) => f.path), ['新增.md']);
  assert.ok(plan.token);
});

test('a separate temp store supports backup, verification and restore', async () => {
  const root = path.join(runRoot, 'cross-volume-project');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-folder-cleaner-store-'));
  fs.mkdirSync(root, { recursive: true });
  try {
    put(root, 'orig.txt', 'original across volume test');
    const snap = json(['snapshot', '--root', root, '--store', store]);
    assert.equal(snap.stats.files, 1);
    put(root, 'new.bin', Buffer.alloc(256 * 1024, 0x5a));
    const plan = json(['plan', '--root', root, '--store', store]);
    assert.deepEqual(plan.candidateFiles.map((f) => f.path), ['new.bin']);
    const applied = json(['apply', '--root', root, '--store', store, '--token', plan.token]);
    assert.equal(applied.applied, true);
    assert.ok(fs.existsSync(path.join(applied.backupRoot, 'files', 'new.bin')));
    assert.equal(fs.existsSync(path.join(root, 'new.bin')), false);
    const back = json(['restore', '--backup', applied.backupRoot]);
    assert.equal(back.restoredFiles, 1);
    assert.equal(fs.readFileSync(path.join(root, 'new.bin')).length, 256 * 1024);
    assert.equal(fs.readFileSync(path.join(root, 'new.bin'))[100], 0x5a);
  } finally {
    rm(store);
  }
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('PASS  ' + t.name);
    } catch (e) {
      failed++;
      console.log('FAIL  ' + t.name);
      console.log(e && e.stack || e);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} tests passed`);
  rm(runRoot);
  process.exitCode = failed ? 1 : 0;
})();
