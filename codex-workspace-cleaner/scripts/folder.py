"""Explicit file selection and recoverable cleanup of an ordinary Windows folder."""
import argparse
import collections
import ctypes
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import shutil
import stat
import sys
import time


BASE = Path.home() / "CodexFolderBackups"
SCHEMA = "codex-folder/1"
RESERVED = {
    ".git", ".hg", ".svn", ".codex", ".dsh", ".agents", ".ssh", ".gnupg",
    ".aws", ".azure", ".kube", ".config", "appdata", "windows", "programdata",
    "program files", "program files (x86)", "$recycle.bin", "system volume information",
    "codexfolderbackups", "codexchatbackups", "aifoldercleaner", "auth.json",
    "credentials.json", ".credentials.yaml", ".env", "desktop.ini", "ntuser.dat", ".sites-checkout",
}


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def encode(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()


def code(obj):
    return hashlib.sha256(encode(obj)).hexdigest()[:24].upper()


def safe_parts(parts, internal=False):
    for part in parts:
        low = part.casefold()
        require(part not in {"", ".", ".."} and part.rstrip(" .") == part
                and not re.search(r'[<>:"|?*\x00-\x1f]', part)
                and not (os.path.isreserved(part) if hasattr(os.path, "isreserved")
                         else PureWindowsPath(part).is_reserved()), f"非法路径段 {part}")
        require(internal or (low not in RESERVED and not low.startswith(".env.")
                             and not low.endswith((".lnk", ".url", ".pfx", ".pem", ".key"))),
                f"已保护 {part}")


def checked(p, internal=False, missing=False):
    """Validate every component before traversing it. Never accept links or aliases."""
    require(p.is_absolute() and not str(p).startswith("\\\\") and p != Path(p.anchor),
            f"仅支持本地绝对路径，不能选整个磁盘 {p}")
    if os.name == "nt":
        require(ctypes.windll.kernel32.GetDriveTypeW(p.anchor) in (2, 3, 6), "不支持网络盘")
    safe_parts(p.parts[1:], internal)
    cur = Path(p.anchor)
    for part in p.parts[1:]:
        cur /= part
        try:
            s = cur.lstat()
        except FileNotFoundError:
            if missing:
                return None
            raise
        # Reparse points (junctions, symlinks), offline files, recall-on-access.
        require(not stat.S_ISLNK(s.st_mode) and not (
            getattr(s, "st_file_attributes", 0) & (0x400 | 0x1000 | 0x40000 | 0x400000)),
            f"链接或云端占位项 {cur}")
        require(stat.S_ISDIR(s.st_mode) or (cur == p and stat.S_ISREG(s.st_mode)
                and s.st_nlink == 1), f"硬链接或特殊文件 {cur}")
    require(p.resolve(strict=True) == p, f"路径别名 {p}")
    return s


def root_path(where):
    root = Path(where)
    require(stat.S_ISDIR(checked(root).st_mode), "需要文件夹")
    require(root != Path.home() and root != Path.home().parent
            and not BASE.is_relative_to(root) and not root.is_relative_to(BASE),
            "不能清理用户主目录、备份区或其父目录")
    return root


def child(root, path):
    p = Path(path)
    if not p.is_absolute():
        require(not p.anchor, "不能用盘符相对地址或当前盘根路径")
        p = root / p
    require(p != root and p.is_relative_to(root), f"不能选中根目录或其外部 {p}")
    safe_parts(p.relative_to(root).parts)
    return p


def walk(p, skipped=None, internal=False):
    try:
        s = checked(p, internal)
        if stat.S_ISDIR(s.st_mode):
            for item in sorted(p.iterdir()):
                yield from walk(item, skipped, internal)
        else:
            yield p, s
    except (ValueError, OSError) as exc:
        if skipped is None:
            raise
        skipped.append(str(exc))


def peek(root):
    rows, skipped = [], []
    for p in sorted(root.iterdir()):
        types = collections.Counter()
        samples, largest, size = [], None, 0
        for f, s in walk(p, skipped):
            types[f.suffix.lower()] += 1
            size += s.st_size
            name = str(f.relative_to(root))
            if len(samples) < 5:
                samples.append(name)
            if not largest or s.st_size > largest["bytes"]:
                largest = {"path": name, "bytes": s.st_size}
        s = p.lstat()
        rows.append({"name": p.name, "files": sum(types.values()), "bytes": size,
                     "created": getattr(s, "st_birthtime", s.st_ctime),
                     "modified": s.st_mtime, "types": types.most_common(8),
                     "samples": samples, "largest": largest})
    return {"root": str(root), "entries": rows, "skipped": skipped}


def hash_file(p, internal=False):
    s = checked(p, internal)
    require(stat.S_ISREG(s.st_mode), f"不是普通文件 {p}")
    with p.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    require(identity(s) == identity(checked(p, internal)), f"读取时文件发生变化 {p}")
    return digest


def identity(s):
    return [s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns]


def plan(root, picks):
    selected = sorted(child(root, arg) for arg in picks)
    require(len(set(selected)) == len(selected) and not any(
        parent in selected for p in selected for parent in p.parents), "不要重复或重叠选择")
    files, dirs = [], set()
    for p in selected:
        for f, s in walk(p):
            digest = hash_file(f)
            require(identity(checked(f)) == identity(s), f"文件已变化 {f}")
            files.append({"path": str(f.relative_to(root)), "bytes": s.st_size,
                          "identity": identity(s), "sha256": digest})
            for d in f.parents:
                if not d.is_relative_to(p):
                    break
                dirs.add(str(d.relative_to(root)))
    require(files, "未选择任何普通文件")
    return {"schema": SCHEMA, "root": str(root), "rootId": identity(checked(root))[:2],
            "files": files, "count": len(files), "bytes": sum(r["bytes"] for r in files),
            "emptyAfterMove": sorted(dirs, key=lambda d: (-len(Path(d).parts), d)),
            "backupBase": str(BASE)}


def copy_new(source, dest, digest, restoring):
    checked(source, restoring)
    require(checked(dest, not restoring, missing=True) is None, f"目标已存在 {dest}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    checked(dest.parent, not restoring)
    if os.name == "nt":
        # CopyFileW preserves NTFS alternate data streams and refuses any overwrite.
        if not ctypes.windll.kernel32.CopyFileW(str(source), str(dest), True):
            raise ctypes.WinError()
    else:
        with source.open("rb") as src, dest.open("xb") as out:
            shutil.copyfileobj(src, out)
    require(hash_file(dest, not restoring) == digest, f"副本校验失败 {dest}")


def write_new(p, data):
    with p.open("xb") as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())


def apply(root, picks, token):
    spec = plan(root, picks)
    require(token == code(spec), "清单已变化或确认码错误，请重新 plan")
    checked(BASE, True, missing=True)
    BASE.mkdir(exist_ok=True)
    checked(BASE, True)
    b = BASE / ("folder-cleanup-" + time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(6))
    b.mkdir()
    checked(b, True)
    removed = []
    try:
        write_new(b / "manifest.json", encode(spec))
        for r in spec["files"]:
            f = child(root, r["path"])
            require(identity(checked(f)) == r["identity"], f"文件已变化 {f}")
            copy_new(f, b / "files" / r["path"], r["sha256"], False)
        require(plan(root, picks) == spec, "备份时清单变化，已停止")
        write_new(b / "verified", token.encode())
        for r in spec["files"]:
            f = child(root, r["path"])
            require(hash_file(f) == r["sha256"] and identity(checked(f)) == r["identity"],
                    f"原件已变化 {f}")
            require(hash_file(b / "files" / r["path"], True) == r["sha256"], "备份已变化")
            f.unlink()
            removed.append(r)
        kept = []
        for path in spec["emptyAfterMove"]:
            d = child(root, path)
            checked(d)
            try:
                d.rmdir()
            except OSError:
                kept.append(path)
        write_new(b / "completed", token.encode())
        return {"backup": str(b), "moved": spec["count"], "bytes": spec["bytes"],
                "retainedDirectories": kept}
    except BaseException as exc:
        failed = []
        for r in reversed(removed):
            try:
                copy_new(b / "files" / r["path"], child(root, r["path"]), r["sha256"], True)
            except Exception as err:
                failed.append(str(err))
        raise RuntimeError(f"已停止。备份 {b}。回滚未完成项 {failed}。原因 {exc}") from exc


def inspect_backup(b, purge=False):
    require(b.parent == BASE and re.fullmatch(r"folder-cleanup-\d{8}-\d{6}-[0-9a-f]{12}", b.name),
            "只处理本工具默认备份区内的单次备份")
    checked(b, True)
    manifest = b / "manifest.json"
    checked(manifest, True)
    spec = json.loads(manifest.read_bytes())
    require(spec["schema"] == SCHEMA and spec["backupBase"] == str(BASE)
            and spec["files"] and len(spec["files"]) == spec["count"], "备份格式不符")
    expected = {manifest, b / "verified"}
    if purge:
        expected.add(b / "completed")
    for p in expected - {manifest}:
        checked(p, True)
        require(p.read_bytes() == code(spec).encode(), "未完成或清单被修改")
    payload = b / "files"
    for r in spec["files"]:
        rel = Path(r["path"])
        require(not rel.anchor and rel.parts, "非法备份记录")
        safe_parts(rel.parts)
        p = payload / rel
        require(p not in expected and hash_file(p, True) == r["sha256"], f"备份已变化 {p}")
        expected.add(p)
    dirs = {a for p in expected for a in p.parents if a != b and a.is_relative_to(b)}
    if purge:
        for d in [b, *sorted(dirs)]:
            checked(d, True)
            require(set(d.iterdir()) == {x for x in dirs | expected if x.parent == d},
                    f"备份中另有文件或缺少记录 {d}")
    return spec, expected, dirs


def restore(b):
    spec, _, _ = inspect_backup(b)
    root = root_path(spec["root"])
    require(identity(checked(root))[:2] == spec["rootId"], "原目录身份已变更")
    pending = []
    for r in spec["files"]:
        path = child(root, r["path"])
        if checked(path, missing=True) is None:
            pending.append((r, path))
        else:
            require(hash_file(path) == r["sha256"], f"原位置有不同文件，拒绝覆盖 {path}")
    for r, path in pending:
        copy_new(b / "files" / r["path"], path, r["sha256"], True)
    return {"restored": len(pending), "backupRetained": str(b)}


def purge_backup(b, token=None):
    spec, files, dirs = inspect_backup(b, purge=True)
    confirm = code(["purge", str(b), spec])
    if token is None:
        return {"backup": str(b), "root": spec["root"], "files": spec["files"],
                "bytes": spec["bytes"], "token": confirm, "irreversible": True}
    require(confirm == token, "请先单独确认永久删除此备份，确认码不匹配")
    for f in sorted(files, key=lambda x: -len(x.parts)):
        checked(f, True)
        f.unlink()
    for d in sorted(dirs, key=lambda x: -len(x.parts)):
        checked(d, True)
        d.rmdir()
    checked(b, True)
    b.rmdir()
    return {"purged": str(b)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="cmd", required=True)
    for name in ("peek", "plan", "apply", "restore", "purge-plan", "purge-backup"):
        p = commands.add_parser(name)
        p.add_argument("--json", action="store_true")
        p.add_argument("--root" if name in ("peek", "plan", "apply") else "--backup", required=True)
        if name in ("plan", "apply"):
            p.add_argument("--pick", action="append", required=True)
        if name in ("apply", "purge-backup"):
            p.add_argument("--token", required=True)
    a = parser.parse_args()
    if a.cmd == "peek":
        return peek(root_path(a.root))
    if a.cmd == "plan":
        spec = plan(root_path(a.root), a.pick)
        return {**spec, "token": code(spec)}
    if a.cmd == "apply":
        return apply(root_path(a.root), a.pick, a.token)
    if a.cmd == "restore":
        return restore(Path(a.backup))
    return purge_backup(Path(a.backup), getattr(a, "token", None))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps({"ok": True, **main()}, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)
