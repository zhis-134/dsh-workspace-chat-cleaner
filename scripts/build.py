"""Build three Windows downloads from explicit paths, never from the working tree as a whole."""
from hashlib import sha256
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'
DSH = 'dsh-workspace-chat-cleaner'
CODEX = 'codex-workspace-cleaner'
VERSION = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
CODEX_VERSION = '1.1.0'
DSH_FILES = (
    'SKILL.md', 'bin/dsh-chat-cleaner.cjs', 'bin/dsh-folder-cleaner.cjs',
    'bin/dsh-chat-cleaner.cmd', 'bin/ai-folder-cleaner.cmd', 'bin/run.ps1', 'bin/run-folder.ps1',
    'docs/DATA-MAP.zh-CN.md', 'docs/FOLDER-CLEANUP.zh-CN.md', 'docs/OTHER-MODELS-PROMPT.zh-CN.md',
)
CODEX_FILES = (
    'SKILL.md', 'agents/openai.yaml', 'references/operations.zh-CN.md',
    'scripts/chat.py', 'scripts/folder.py', 'scripts/live.py',
)


def read(name):
    path = ROOT / name
    if path.resolve() != path or not path.is_file():
        raise ValueError(f'Missing or redirected file: {name}')
    content = path.read_bytes().replace(b'\r\n', b'\n')
    if name.endswith(('.cmd', '.ps1')):
        content = content.replace(b'\n', b'\r\n')
    return content


def prefix(folder, files):
    return {folder + '/' + key: data for key, data in files.items()}


def checksums(files):
    return ''.join(f'{sha256(files[k]).hexdigest()}  {k}\n' for k in sorted(files)).encode()


def archive(name, files):
    target = DIST / name
    if target.is_symlink():
        raise ValueError(f'Redirected output: {name}')
    with ZipFile(target, 'w') as z:
        for key, data in sorted(files.items()):
            # Fixed entry metadata to keep independent builds comparable.
            info = ZipInfo(key)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            z.writestr(info, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(target) as z:
        if z.namelist() != sorted(files) or any(z.read(k) != data for k, data in files.items()):
            raise ValueError(f'Archive verification failed: {name}')
    print(f'{name}: {len(files)} files verified')
    return target.read_bytes()


def main():
    DIST.mkdir(exist_ok=True)
    if DIST.resolve() != DIST:
        raise ValueError('Refusing redirected output directory')
    dsh = {name: read(name) for name in DSH_FILES}
    codex = {name: read(f'{CODEX}/{name}') for name in CODEX_FILES}
    portable = {name: read('cleanup-kit/' + name) for name in ('README.md', 'START-HERE.md', 'CHECK.ps1')}
    portable['LICENSE'] = read('LICENSE')
    portable.update(prefix(DSH, {**dsh, 'README.md': read('docs/DSH.zh-CN.md')}))
    portable.update(prefix(CODEX, codex))
    guide = f'{CODEX}/references/operations.zh-CN.md'
    sections = portable[guide].decode().split('\n\n', 2)
    sections[1] = ('便携包无需安装。先读根目录 START-HERE.md，再按本工具的 SKILL.md 操作。'
                   '使用已有的 Python 3.12–3.14，清单和备份仅保存在本机。')
    portable[guide] = '\n\n'.join(sections).encode()
    portable['RELEASE.json'] = (json.dumps({
        'product': 'AI Cleanup Kit', 'version': VERSION, 'platform': 'Windows',
        'entry': 'START-HERE.md', 'preflight': 'CHECK.ps1',
        'components': [{'name': 'DSH', 'version': VERSION}, {'name': 'Codex', 'version': CODEX_VERSION}],
    }, indent=2) + '\n').encode()
    portable['SHA256SUMS'] = checksums(portable)
    for name in ('README.md', 'LICENSE', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md',
                 'docs/DSH.zh-CN.md', 'install-for-dsh.cmd', 'install-for-dsh.ps1'):
        dsh[name] = read(name)
    for name in ('install-for-codex.cmd', 'install-for-codex.ps1'):
        codex[name] = read(f'{CODEX}/{name}')
    codex['LICENSE'] = read('LICENSE')
    downloads = {
        f'AI-Cleanup-Kit-v{VERSION}.zip': portable,
        f'{DSH}-v{VERSION}.zip': prefix(DSH, dsh),
        f'{CODEX}-v{CODEX_VERSION}.zip': prefix(CODEX, codex),
    }
    sums = checksums({name: archive(name, files) for name, files in downloads.items()})
    manifest = DIST / 'SHA256SUMS'
    if manifest.is_symlink():
        raise ValueError('Refusing redirected checksum file')
    manifest.write_bytes(sums)
    print(sums.decode(), end='')


if __name__ == '__main__':
    main()
