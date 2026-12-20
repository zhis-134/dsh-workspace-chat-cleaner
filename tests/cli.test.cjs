const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const core = path.resolve(__dirname, '../bin/dsh-folder-cleaner.cjs');
function cli(script, args) {
  const env = { ...process.env };
  delete env.DSH_CHAT_CLEANER_ARGS_B64;
  delete env.DSH_FOLDER_CLEANER_ARGS_B64;
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
}
test('both command line entrypoints show help', () => {
  for (const name of ['dsh-folder-cleaner.cjs', 'dsh-chat-cleaner.cjs']) {
    const result = cli(path.resolve(__dirname, '../bin', name), ['--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /plan/);
  }
});
test('preview preserves files, selects only requested files, and rejects unsafe selections', (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleaner-test-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const root = path.join(fixture, 'sample');
  const store = path.join(fixture, 'store');
  fs.mkdirSync(path.join(root, 'temporary'), { recursive: true });
  fs.writeFileSync(path.join(root, 'original.txt'), 'original');
  fs.writeFileSync(path.join(root, 'temporary', 'draft.txt'), 'draft');
  const args = ['--root', root, '--store', store];
  const peek = cli(core, ['peek', ...args, '--json']);
  assert.equal(peek.status, 0, peek.stderr);
  JSON.parse(peek.stdout);
  const result = cli(core, ['plan', ...args, '--pick', 'temporary', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.candidateFiles.map(f => f.path), ['temporary/draft.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'original.txt'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(root, 'temporary', 'draft.txt'), 'utf8'), 'draft');
  assert.equal(fs.existsSync(store), false, 'preview must not create a store');
  for (const pick of ['..', root]) {
    assert.notEqual(cli(core, ['plan', ...args, '--pick', pick]).status, 0);
  }
  const denied = cli(core, ['apply', ...args, '--pick', 'temporary', '--token', 'INVALID']);
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /确认码不匹配/);
  assert.equal(fs.readFileSync(path.join(root, 'temporary', 'draft.txt'), 'utf8'), 'draft');
  assert.equal(fs.existsSync(store), false);
});

test('DSH provider exposes the packaged guide and both launchers', async () => {
  const plugin = await import('../index.js');
  let provider;
  plugin.apply({ skills: { registerProvider(make) { provider = make(); } } });
  const [candidate] = await provider.list();
  assert.equal(candidate.name, 'dsh-workspace-chat-cleaner');
  const entry = await provider.get(candidate);
  assert.match(entry.content, /^# DSH/);
  for (const file of ['run.ps1', 'run-folder.ps1']) {
    assert.ok(fs.existsSync(path.join(entry.resourceBase.path, 'bin', file)));
  }
});

test('DSH keeps a single provider and separates Codex operations', async () => {
  const plugin = await import('../index.js');
  const providers = [];
  plugin.apply({ skills: { registerProvider(make) { providers.push(make()); } } });
  assert.equal(providers.length, 1);
  const [provider] = providers;
  const candidates = await provider.list();
  assert.equal(candidates.length, 1);
  const skill = await provider.get(candidates[0]);
  assert.match(skill.content, /codex-workspace-cleaner\/SKILL\.md/);
  const manifest = require('../package.json');
  assert.equal(cli(core, ['--version']).stdout.trim(), manifest.version);
  for (const file of ['SKILL.md', 'references/operations.zh-CN.md', 'scripts/chat.py', 'scripts/live.py', 'scripts/folder.py']) {
    const rel = `codex-workspace-cleaner/${file}`;
    assert.ok(manifest.files.includes(rel));
    assert.ok(fs.statSync(path.join(skill.resourceBase.path, rel)).isFile());
  }
});
