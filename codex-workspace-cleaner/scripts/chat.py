"""Offline local Codex chat cleanup for the Windows state_5/history_1 layout."""
import argparse
import base64
from collections import defaultdict
from contextlib import closing
import csv
import json
import os
import hashlib
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import sys
import time
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from folder import checked, code, encode, hash_file, identity, require, write_new, walk

HOME = Path.home() / ".codex"
BASE = Path.home() / "CodexChatBackups"
DBS = dict(s="state_5", h="thread_history_1", g=".codex-global-state", d="logs_2",
           q="queue_1", a="goals_1", m="memories_1")
SCHEMA = "codex-cleaner/1"
INDEX = "session_index.jsonl"


def valid_id(s):
    require(isinstance(s, str) and str(uuid.UUID(s)) == s, "无效 ID")
    return s


def offline():
    require(os.name == "nt", "仅支持 Windows")
    exe = Path(os.environ["SystemRoot"]) / "System32" / "tasklist.exe"
    p = subprocess.run([str(exe), "/FO", "CSV", "/NH"], capture_output=True, check=True)
    names = {r[0].casefold() for r in csv.reader(p.stdout.decode("mbcs", "replace").splitlines()) if r}
    require("tasklist.exe" in names, "无法核对进程")
    require(names.isdisjoint({"chatgpt.exe", "codex.exe", "codex-desktop.exe"}),
            "请完全退出 ChatGPT / Codex 桌面端和 CLI，在独立终端中执行。不会强制结束进程。")


def connect(write=False, timeout=3):
    checked(HOME, True)
    c = sqlite3.connect(":memory:", uri=True, isolation_level=None, timeout=timeout)
    try:
        return attach(c, write)
    except BaseException:
        c.close()
        raise


def attach(c, write):
    c.execute("pragma foreign_keys=on")
    c.execute("pragma trusted_schema=off")
    for alias, filename in DBS.items():
        f = HOME / (filename + ".sqlite")
        checked(f, True)
        for suffix in ("-wal", "-shm", "-journal"):
            checked(Path(str(f) + suffix), True, missing=True)
        c.execute("attach database ? as " + alias, (f.as_uri() + ("?mode=rw" if write else "?mode=ro"),))
        if write:
            c.execute("pragma " + alias + ".synchronous=full")
    if not write:
        c.execute("pragma query_only=on")
    c.execute("begin immediate" if write else "begin")
    for alias, version in (("s", 64), ("h", 9)):
        if c.execute(f"select 1 from {alias}.sqlite_master where name='_sqlx_migrations'").fetchone():
            require(c.execute(f"select max(version) from {alias}._sqlx_migrations").fetchone()[0] == version,
                    "不支持的数据库版本，停止")
    return c


def setting(c, key):
    row = c.execute("select value from g.settings where scope='global' and key=?", (key,)).fetchone()
    return json.loads(row[0]) if row else {}


def catalog(c):
    local = setting(c, "local-projects")
    byhost = setting(c, "app-server-project-id-by-legacy-project-id-by-host")
    links = byhost.get("local:" + str(HOME), {})
    assignments = setting(c, "thread-project-assignments")
    data = {}
    for pid, name in c.execute("select id,name from s.projects"):
        roots = [r[0] for r in c.execute("select path from s.project_roots where project_id=? order by position", (pid,))]
        old = [k for k, v in local.items() if links.get(k) == pid or
               (k not in links and v.get("rootPaths") == roots and v.get("name") == name)]
        require(len(old) <= 1, "项目映射不唯一")
        if old:
            require(local[old[0]].get("rootPaths") == roots, "项目路径映射冲突")
        data[pid] = dict(project=pid, name=name, roots=roots, legacy=old[0] if old else None, chats=[])
    reverse = {p["legacy"]: k for k, p in data.items() if p["legacy"]}
    owners, threads = {}, {}
    for t, pid, title, name, archived, src, attached, path in c.execute(
            "select id,project_id,substr(title,1,80),substr(name,1,80),archived,source,attached_thread_parent_id,rollout_path from s.threads"):
        mapped = assignments.get(t, {}).get("projectId")
        mapped = reverse.get(mapped, mapped)
        require(not (pid and mapped and pid != mapped), "对话归属冲突")
        owners[t] = pid or mapped
        threads[t] = (src, attached, path)
        if owners[t] in data and not src.startswith('{"subagent"'):
            data[owners[t]]["chats"].append(dict(id=t, title=name or title or "", archived=bool(archived)))
    for p in data.values():
        p["chats"].sort(key=lambda x: x["id"])
    return list(data.values()), threads, owners


def choose(items, key, label):
    hits = [x for x in items if x[key] == label or x.get("title", x.get("name")) == label]
    require(len(hits) == 1, "未找到唯一目标，请先 list 并用完整 ID")
    return hits[0]


def related(c, main, threads, owners, pid):
    parents = defaultdict(set)
    for p, t in c.execute("select parent_thread_id,child_thread_id from s.thread_spawn_edges"):
        parents[t].add(p)
    for t, (src, parent, _) in threads.items():
        if parent:
            parents[t].add(parent)
        if src.startswith("{"):
            metadata = json.loads(src).get("subagent", {})
            if isinstance(metadata, dict):
                if metadata.get("other") == "guardian":
                    parents[t].update(r[0] for r in c.execute(
                        "select b.thread_id from h.thread_turns a left join h.thread_turns b "
                        "on a.root_turn_id=b.turn_id where a.thread_id=?", (t,)))
                if isinstance(metadata.get("thread_spawn"), dict):
                    p = metadata["thread_spawn"].get("parent_thread_id")
                    if p:
                        parents[t].add(p)
    ids = set(main)
    while True:
        new = {t for t, ps in parents.items() if ps & ids} - ids
        if not new:
            break
        ids.update(new)
    for t in ids:
        valid_id(t)
        require(t in threads and owners[t] in (None, pid) and parents[t] <= ids, "共享、跨项目或缺失的子记录，停止")
        require(t in main or threads[t][0].startswith('{"subagent"') or threads[t][1] in ids,
                "无法确认关联记录")
    return sorted(ids)


def table_filters(spec):
    ids = spec["ids"]
    marks = "(" + ",".join("?" for _ in ids) + ")"
    if spec["whole"]:
        yield "s.projects", "id=?", [spec["project"]]
        for table in ("project_roots", "project_idempotency_keys"):
            yield "s." + table, "project_id=?", [spec["project"]]
    if not spec["prior"]:
        yield "s.threads", "id in " + marks, ids
        yield "s.thread_spawn_edges", "child_thread_id in " + marks, ids
        yield "s.session_model_ids", "session_id in " + marks, ids
        for t in ("s.thread_read_receipts", "s.thread_dynamic_tools", "s.thread_attachments",
                  "s.guardian_review_feedback", "h.thread_history_projection_state",
                  "h.thread_turns", "h.thread_items", "h.thread_realtime_items", "q.queued_thread_revisions"):
            yield t, "thread_id in " + marks, ids
    yield "d.logs", "thread_id in " + marks, ids


def edits(c, spec):
    ids = set(spec["ids"])
    refs = ids.copy()
    prefixes = ("thread-tab-routes-v1:", "thread-reference-capability:", "thread-client-id-v1:local%3A",
                "sites-feedback-tags-v1:")
    individual = {prefix + t for t in ids for prefix in prefixes}
    if spec["whole"] or spec["removedProject"]:
        refs.add(spec["project"])
        if spec["legacy"]:
            refs.update((spec["legacy"], "codex:project:" + spec["legacy"]))
            individual.add("sidebar-project-expanded-v1-codex:" + spec["legacy"])
    keys = {"prompt-history", "app-server-pinned-thread-order-v1", "client-thread-bindings-v1",
            "heartbeat-thread-permissions-by-id", "thread-descriptions-v1", "unified-sidebar-project-order-v1",
            "app-server-project-id-by-legacy-project-id-by-host", "electron-thread-read-state-v1",
            "local-projects", "pinned-thread-ids", "project-order", "thread-project-assignments",
            "thread-project-membership-host-ids", "recent-workspace-files-v3", "sidebar-project-thread-orders"}
    for scope, key, raw in c.execute("select scope,key,value from g.settings order by scope,key"):
        if key in individual:
            yield [scope, key, [["whole", [], key, raw]]], None
            continue
        if key not in keys and not key.startswith(("electron-owner-value:app-server-migrated-pinned-thread-ids-by-host:",
                                                    "electron-owner-value:app-server-projects-migration-by-host:")):
            continue
        if not any(t in raw for t in refs):
            continue
        changes = []

        def prune(v, path):
            if isinstance(v, dict):
                out = {}
                for k, x in v.items():
                    match = k in refs or (key == "client-thread-bindings-v1" and isinstance(x, str) and x in ids)
                    if key == "recent-workspace-files-v3" and k.startswith("["):
                        parts = json.loads(k)
                        match = (isinstance(parts, list) and len(parts) == 3 and parts[0] == "local"
                                 and parts[1] in {"local:" + t for t in ids})
                    if match:
                        changes.append(["key", path, k, x])
                    elif key in ("prompt-history", "recent-workspace-files-v3"):
                        out[k] = x
                    else:
                        out[k] = prune(x, path + [k])
                return out
            if isinstance(v, list):
                out = []
                for i, x in enumerate(v):
                    if isinstance(x, str) and x in refs:
                        changes.append(["at", path, i, x])
                    else:
                        out.append(x)
                return out
            return v

        new = prune(json.loads(raw), [])
        if changes:
            yield [scope, key, changes], json.dumps(new, ensure_ascii=False, separators=(",", ":"))


def outputs(ids):
    roots = []
    for t in ids:
        p = HOME / "generated_images" / t
        if checked(p, True, missing=True):
            roots.append(p)
    dates = HOME / "visualizations"
    if checked(dates, True, missing=True):
        days = [dates]
        for width in (4, 2, 2):
            days = [p for d in days for p in d.iterdir() if p.name.isdigit() and len(p.name) == width
                    and checked(p, True) and p.is_dir()]
        for d in days:
            roots.extend(p for p in d.iterdir() if p.name in ids and checked(p, True) and p.is_dir())
    result = []
    for root in sorted(roots):
        files = list(walk(root, internal=True))
        if files:
            result.append(dict(path=str(root.relative_to(HOME)), files=len(files), bytes=sum(s.st_size for p, s in files)))
    return result


def backup_dir(b):
    b = Path(b)
    require(b.parent == BASE and b.name not in ("", ".", "..") and checked(b, True), "仅接受本机清理备份")
    return b


def from_backup(path):
    b = backup_dir(path)
    checked(b / "manifest.json", True)
    doc = json.loads((b / "manifest.json").read_bytes())
    if doc.get("schema") == SCHEMA:
        verify_backup(b, doc)
        spec = doc["spec"]
        checked(b / "completed", True)
        require((b / "completed").read_text("ascii") == code(spec), "未完成的备份，不能据此清理")
        return spec["project"], spec["legacy"], spec["ids"], spec["whole"] or spec["removedProject"]
    # Legacy on-device backup: require independent cross-check of project and threads.
    require(hash_file(b / "records.sqlite", True) == doc["database_sha256"], "旧备份校验失败")
    with closing(sqlite3.connect((b / "records.sqlite").as_uri() + "?mode=ro", uri=True)) as old:
        require(old.execute("select id from s_projects").fetchall() == [(doc["project"],)], "旧项目不匹配")
        require({r[0] for r in old.execute("select id from s_threads")} == set(doc["files"]), "旧备份 ID 不匹配")
        require(any(k == "local-projects" and any(x[2] == doc["legacy"] for x in json.loads(v))
                    for k, v in old.execute("select key,patch from delta")), "旧映射不匹配")
    return doc["project"], doc["legacy"], sorted(doc["files"]), True


def split_index(raw, ids):
    kept, saved = [], []
    for i, line in enumerate(raw.splitlines(keepends=True)):
        if line.strip() and json.loads(line).get("id") in ids:
            saved.append([i, base64.b64encode(line).decode()])
        else:
            kept.append(line)
    return b"".join(kept), saved


def file_info(p):
    st = checked(p, True)
    return dict(path=str(p.relative_to(HOME)), identity=identity(st), bytes=st.st_size, sha256=hash_file(p, True))


def gather(c, args, prior_loader=None):
    projects, threads, owners = catalog(c)
    whole = False
    removed = False
    selected = []
    if args.prior:
        require(not args.project and not args.session, "旧备份和项目选择不能混用")
        pid, legacy, ids, removed = (prior_loader or from_backup)(args.prior)
        require(set(ids).isdisjoint(threads), "原对话又出现了，请重新按项目清点")
        if removed:
            require(all(p["project"] != pid for p in projects) and legacy not in setting(c, "local-projects")
                    and not any(owner == pid for owner in owners.values()), "项目已重新登记")
    else:
        p = choose(projects, "project", args.project)
        pid, legacy, whole = p["project"], p["legacy"], not args.session
        selected = p["chats"] if whole else [choose(p["chats"], "id", args.session)]
        require(selected, "没有可确认归属的主对话")
        ids = related(c, {x["id"] for x in selected}, threads, owners, pid)
        if whole:
            require(not any(o == pid and t not in ids for t, o in owners.items()), "仍有未归类对话")
            require(not any(v.get("projectId") in {pid, legacy} and t not in ids for t, v in
                            setting(c, "thread-project-assignments").items() if v.get("projectId")), "尚有未归属登记")
    valid_id(pid)
    if legacy:
        valid_id(legacy)
    require(0 < len(ids) <= 900 and len(set(ids)) == len(ids), "记录数量异常")
    spec = dict(home=str(HOME), project=pid, legacy=legacy, ids=ids, whole=whole, removedProject=removed,
                prior=args.prior, chats=selected, files=[], blockers=[], outputs=outputs([valid_id(t) for t in ids]))
    marks = "(" + ",".join("?" for _ in ids) + ")"
    for table in ("q.queued_items", "a.thread_goals"):
        if c.execute("select 1 from " + table + " where thread_id in " + marks, ids).fetchone():
            spec["blockers"].append(table)
    spec["preservedMemoryRows"] = c.execute("select count(*) from m.stage1_outputs where thread_id in " + marks, ids).fetchone()[0]
    spec["unfinished"] = [r[0] for r in c.execute("select distinct thread_id from h.thread_turns where status='inProgress' and thread_id in " + marks, ids)]
    for t in ids:
        if args.prior:
            continue
        path = Path(threads[t][2].removeprefix("\\\\?\\"))
        require(path.is_relative_to(HOME / "sessions") or path.is_relative_to(HOME / "archived_sessions"), "日志越界")
        require(path.name.endswith(("-" + t + ".jsonl", "-" + t + ".jsonl.zst")), "日志 ID 不符")
        paths = [path] if path.suffix == ".zst" else [path, Path(str(path) + ".zst")]
        found = [x for x in paths if checked(x, True, missing=True)]
        if len(found) != 1:
            spec["blockers"].append("缺失或重复日志 " + t)
        else:
            spec["files"].append(file_info(found[0]))
    allowed = {Path(x["path"]) for x in spec["outputs"]}
    for item in sorted(set(args.pick_output or [])):
        rel = Path(item)
        require(rel in allowed and ".." not in rel.parts and not rel.anchor, "仅能选清单中完整的生成目录")
        p = HOME / rel
        for project in projects:
            for root in project["roots"]:
                r = Path(root.removeprefix("\\\\?\\"))
                require(not p.is_relative_to(r) and not r.is_relative_to(p), "产物路径与登记项目重叠")
        for f, _ in walk(p, internal=True):
            require(not {".git", ".env", ".ssh", ".aws"} & {s.lower() for s in f.relative_to(p).parts}, "含版本库或敏感文件，保留")
            spec["files"].append(file_info(f))
    require(len({Path(f["path"]) for f in spec["files"]}) == len(spec["files"]), "重复文件")
    checked(HOME / INDEX, True)
    raw = (HOME / INDEX).read_bytes()
    keep, index_rows = split_index(raw, ids)
    delta = list(edits(c, spec))
    spec["settings"] = [[k.split(":")[0], len(ch)] for (s, k, ch), v in delta]
    spec["pickedOutputs"] = sorted(set(args.pick_output or []))
    spec["indexRows"] = len(index_rows)
    spec["bytes"] = sum(f["bytes"] for f in spec["files"])
    spec["tables"] = {}
    records = {}
    for t, w, a in table_filters(spec):
        rows = c.execute("select * from " + t + " where " + w, a)
        values = list(rows)
        spec["tables"][t] = len(values)
        records[t] = ([x[0] for x in rows.description], values)
    payload = dict(rows=records, settings=[patch for patch, value in delta], index=index_rows)
    spec["payloadHash"] = checksum(payload)
    return spec, payload, raw, keep, delta

def packed(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      default=lambda b: {"binary": base64.b64encode(b).decode()}).encode()


def checksum(obj):
    return hashlib.sha256(packed(obj)).hexdigest()


def issue(spec):
    return dict(spec, token=code(spec) if not spec["blockers"] else None)


def manifest(b):
    checked(b / "manifest.json", True)
    return json.loads((b / "manifest.json").read_bytes())


def verify_backup(b, doc):
    require(doc["schema"] == SCHEMA and doc["spec"]["home"] == str(HOME), "备份不属于当前用户")
    require(re.fullmatch(r"chat-[0-9]{8}-[0-9]{6}-[a-f0-9]{12}", b.name), "备份目录格式错误")
    checked(b / "verified", True)
    require((b / "verified").read_text("ascii") == checksum(doc), "备份清单已变化")
    spec = doc["spec"]
    require(hash_file(b / "rows.json", True) == spec["payloadHash"], "备份记录已变化")
    for i, item in enumerate(spec["files"]):
        rel = Path(item["path"])
        require(not rel.anchor and ".." not in rel.parts and rel.parts[0] in
                ("sessions", "archived_sessions", "generated_images", "visualizations"), "备份路径错误")
        require(hash_file(b / str(i), True) == item["sha256"], "备份文件校验失败")


def save(spec, payload):
    checked(BASE, True, missing=True)
    BASE.mkdir(exist_ok=True)
    b = BASE / ("chat-" + time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(6))
    b.mkdir()
    checked(b, True)
    doc = dict(schema=SCHEMA, spec=spec)
    write_new(b / "manifest.json", encode(doc))
    write_new(b / "rows.json", packed(payload))
    for i, f in enumerate(spec["files"]):
        source = HOME / f["path"]
        require(file_info(source) == f, "原文件变化，请重新生成清单")
        copy(source, b / str(i))
    write_new(b / "verified", checksum(doc).encode())
    verify_backup(b, doc)
    return b


def copy(source, dest):
    import shutil
    checked(source, True)
    require(checked(dest, True, missing=True) is None, "拒绝覆盖 " + str(dest))
    dest.parent.mkdir(exist_ok=True, parents=True)
    checked(dest.parent, True)
    with source.open("rb") as reader, dest.open("xb") as writer:
        shutil.copyfileobj(reader, writer)
        writer.flush()
        os.fsync(writer.fileno())
    shutil.copystat(source, dest)


def replace_index(old, new):
    if old == new:
        return
    f = HOME / INDEX
    checked(f, True)
    require(f.read_bytes() == old, "索引已变化")
    tmp = HOME / (INDEX + "." + secrets.token_hex(8) + ".tmp")
    write_new(tmp, new)
    os.replace(tmp, f)


def verify_sql(c):
    for alias in DBS:
        require(not c.execute(f"pragma {alias}.foreign_key_check").fetchone(), "外键错误 " + alias)
        require(c.execute(f"pragma {alias}.quick_check").fetchall() == [("ok",)], "完整性检查失败 " + alias)


def remove(c, spec, delta, *, check_integrity=True):
    before = {t: c.execute("select count(*) from " + t).fetchone()[0] for t in spec["tables"]}
    for (scope, key, _), value in delta:
        if value is None:
            c.execute("delete from g.settings where scope=? and key=?", (scope, key))
        else:
            c.execute("update g.settings set value=? where scope=? and key=?", (value, scope, key))
    for t, w, a in reversed(list(table_filters(spec))):
        result = c.execute("delete from " + t + " where " + w, a)
        require(result.rowcount == spec["tables"][t], "意外记录变化 " + t)
    for t, total in before.items():
        require(c.execute("select count(*) from " + t).fetchone()[0] == total - spec["tables"][t],
                "发生意外联动，取消清理 " + t)
    if check_integrity:
        verify_sql(c)


def apply(c, args):
    spec, payload, raw, keep, delta = gather(c, args)
    require(not spec["blockers"] and args.token == code(spec), "清单变化、被阻止或确认码不符")
    require(spec["files"] or delta or spec["indexRows"] or any(spec["tables"].values()), "没有可处理的内容")
    b = save(spec, payload)
    print("Backup: " + str(b), file=sys.stderr)
    moved = []
    offline()
    try:
        remove(c, spec, delta)
        for i, f in enumerate(spec["files"]):
            source = HOME / f["path"]
            require(file_info(source) == f and hash_file(b / str(i), True) == f["sha256"], "文件变化")
            source.unlink()
            moved.append((i, source))
        replace_index(raw, keep)
        offline()
        c.commit()
    except BaseException:
        c.rollback()
        if (HOME / INDEX).read_bytes() == keep:
            replace_index(keep, raw)
        for i, f in moved:
            copy(b / str(i), f)
        raise
    write_new(b / "completed", code(spec).encode())
    return dict(backup=str(b), applied=True, verification=audit(c, spec))


def audit(c, spec):
    present = {t: c.execute("select count(*) from " + t + " where " + w, a).fetchone()[0]
               for t, w, a in table_filters(spec)}
    residual = [x[1] for x, v in edits(c, spec)]
    index = split_index((HOME / INDEX).read_bytes(), spec["ids"])[1]
    remaining = [x["path"] for x in spec["files"] if (HOME / x["path"]).exists()]
    return dict(clean=not (any(present.values()) or residual or index or remaining),
                rows=present, settings=residual, indexRows=len(index), files=remaining, outputs=outputs(spec["ids"]))


def restore_settings(c, patches):
    for scope, key, changes in patches:
        row = c.execute("select value from g.settings where scope=? and key=?", (scope, key)).fetchone()
        if changes[0][0] == "whole":
            require(row is None, "已有同名设置")
            c.execute("insert into g.settings(scope,key,value) values(?,?,?)", (scope, key, changes[0][3]))
            continue
        require(row, "设置已变更")
        data = json.loads(row[0])
        for kind, path, slot, value in changes:
            obj = data
            for p in path:
                obj = obj[p]
            if kind == "key":
                require(slot not in obj, "设置冲突")
                obj[slot] = value
            else:
                require(value not in obj, "列表冲突")
                obj.insert(slot, value)
        c.execute("update g.settings set value=? where scope=? and key=?", (encode(data).decode(), scope, key))


def restore(c, b, spec):
    require(audit(c, spec)["clean"], "原位置或同 ID 记录已存在，拒绝覆盖")
    data = json.loads((b / "rows.json").read_bytes(), object_hook=lambda x:
                      base64.b64decode(x["binary"]) if set(x) == {"binary"} else x)
    if spec["whole"]:
        for row in data["rows"]["s.project_roots"][1]:
            require(not c.execute("select 1 from s.project_roots where path=?", (row[2],)).fetchone(), "项目路径已重新使用")
    elif not spec["prior"]:
        require(c.execute("select 1 from s.projects where id=?", (spec["project"],)).fetchone(), "原项目缺失")
    for t, w, a in table_filters(spec):
        names, records = data["rows"][t]
        cols = [x[0] for x in c.execute("select * from " + t + " limit 0").description]
        require(cols == names, "数据布局改变，停止恢复")
        c.executemany("insert into " + t + " values(" + ",".join("?" for x in names) + ")", records)
    restore_settings(c, data["settings"])
    verify_sql(c)
    old = (HOME / INDEX).read_bytes()
    lines = old.splitlines(keepends=True)
    for i, v in data["index"]:
        lines.insert(i, base64.b64decode(v))
    new = b"".join(lines)
    created = []
    offline()
    try:
        for i, f in enumerate(spec["files"]):
            dest = HOME / f["path"]
            copy(b / str(i), dest)
            created.append((dest, f["sha256"]))
            require(hash_file(dest, True) == f["sha256"], "恢复校验失败")
        replace_index(old, new)
        offline()
        c.commit()
    except BaseException:
        c.rollback()
        if (HOME / INDEX).read_bytes() == new:
            replace_index(new, old)
        for dest, sha in created:
            if hash_file(dest, True) == sha:
                dest.unlink()
        raise
    return dict(restored=True, retainedBackup=str(b))


def purge(b, doc, token):
    paths = [b / str(i) for i, _ in enumerate(doc["spec"]["files"])]
    paths.extend(b / x for x in ("rows.json", "completed", "verified", "manifest.json"))
    require(set(paths) == set(b.iterdir()), "备份包含额外内容，拒绝永久删除")
    confirm = code(["permanent", str(b), doc])
    if token is None:
        return dict(backup=str(b), bytes=sum(checked(f, True).st_size for f in paths), token=confirm, irreversible=True)
    require(token == confirm, "永久删除确认码不符")
    for p in paths:
        checked(p, True)
        p.unlink()
    b.rmdir()
    return dict(purged=str(b))


def run(args):
    if args.cmd in ("restore", "verify", "purge-plan", "purge-backup"):
        b = backup_dir(args.backup)
        doc = manifest(b)
        verify_backup(b, doc)
        spec = doc["spec"]
        checked(b / "completed", True)
        require((b / "completed").read_text("ascii") == code(spec), "备份未完成")
        if args.cmd.startswith("purge"):
            return purge(b, doc, getattr(args, "token", None))
    write = args.cmd in ("apply", "restore")
    if write:
        offline()
    with closing(connect(write)) as c:
        if args.cmd == "list":
            return dict(projects=catalog(c)[0])
        if args.cmd == "plan":
            return issue(gather(c, args)[0])
        if args.cmd == "apply":
            return apply(c, args)
        if args.cmd == "verify":
            return audit(c, spec)
        return restore(c, b, spec)


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for cmd in ("list", "plan", "apply", "verify", "restore", "purge-plan", "purge-backup"):
        p = sub.add_parser(cmd, allow_abbrev=False)
        if cmd in ("plan", "apply"):
            g = p.add_mutually_exclusive_group(required=True)
            g.add_argument("--project")
            g.add_argument("--prior")
            p.add_argument("--session")
            p.add_argument("--pick-output", action="append")
        elif cmd != "list":
            p.add_argument("--backup", required=True)
        if cmd in ("apply", "purge-backup"):
            p.add_argument("--token", required=True)
    return parser.parse_args(argv)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(dict(ok=True, **run(parse())), ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        sys.exit(1)
