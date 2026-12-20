"""Codex Windows 1.1.0: plan, rehearse (RAM only), apply, verify."""
import argparse
import json
import msvcrt
import os
from contextlib import closing, contextmanager, ExitStack
from pathlib import Path
import sqlite3
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import chat as core
from folder import checked, require, code, identity, write_new, hash_file

VERSION = "1.1.0"
QUIET = 120
SCOPE_VERSION = "codex-project-ids/1"


def read_prior(location):
    path = Path(location)
    if path.suffix.lower() != ".json":
        return core.from_backup(location)
    checked(path, True)
    doc = json.loads(path.read_bytes())
    digest = doc.pop("digest", None)
    require(set(doc) == {"schema", "project", "legacy", "ids"}
            and doc["schema"] == SCOPE_VERSION and digest == core.checksum(doc), "ID 清单不完整")
    ids = sorted(core.valid_id(t) for t in doc["ids"])
    return (core.valid_id(doc["project"]), core.valid_id(doc["legacy"]), ids, True)


def active(c, spec):
    ids = spec["ids"]
    in_ids = "(" + ",".join("?" for _ in ids) + ")"
    issues = []
    me = os.getenv("CODEX_THREAD_ID")
    if me in ids:
        issues.append("包含正在运行清理器的当前对话")
    for label, table, cond in [
        ("未结束的轮次", "h.thread_turns", "status not in ('completed','failed','interrupted','cancelled','canceled') or status is null"),
        ("队列有任务", "q.queued_items", "1"),
        ("存在目标任务", "a.thread_goals", "1")]:
        if c.execute(f"select 1 from {table} where thread_id in {in_ids} and ({cond}) limit 1", ids).fetchone():
            issues.append(label)
    if c.execute("select 1 from s.threads where id in " + in_ids + " and updated_at>=? limit 1",
                 [*ids, time.time()-QUIET]).fetchone():
        issues.append("两分钟内更新过对话")
    if any(f["identity"][3] > time.time_ns()-QUIET*10**9 for f in spec["files"]):
        issues.append("两分钟内更新过日志")
    if spec["prior"]:
        require(not spec["files"], "复查残留不能移动任何文件")
        if spec["indexRows"]:
            issues.append("旧 ID 又出现在会话索引里")
        for table in ["h.thread_items", "h.thread_turns", "h.thread_realtime_items", "h.thread_history_projection_state"]:
            if c.execute(f"select 1 from {table} where thread_id in {in_ids} limit 1", ids).fetchone():
                issues.append("仍有未核实的会话数据 " + table)
        if spec["removedProject"]:
            a = core.setting(c, "thread-project-assignments")
            if any(v.get("projectId") in (spec["project"], spec["legacy"]) and t not in ids for t,v in a.items()):
                issues.append("项目 ID 又关联了其他对话")
    if spec["files"] and not me:
        issues.append("无法识别当前对话 ID，请在 Codex 中运行或改用离线模式")
    return issues


@contextmanager
def lock_one(path):
    checked(path, True)
    with path.open("rb") as f:
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise ValueError("目标写入锁或索引锁正忙 " + path.name) from exc
        try:
            yield
        finally:
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)


@contextmanager
def locks(spec):
    with ExitStack() as stack:
        directory = core.HOME / "thread-writer-locks"
        if checked(directory, True, missing=True):
            if spec["files"]:
                stack.enter_context(lock_one(directory / ".coordination.lock"))
            for tid in spec["ids"]:
                path = directory / (tid + ".lock")
                if checked(path, True, missing=True):
                    stack.enter_context(lock_one(path))
        elif spec["files"]:
            raise ValueError("写入锁目录缺失")
        if spec["files"]:
            stack.enter_context(lock_one(core.HOME / "session_index.jsonl.lock"))
        yield


def prepare(c, args):
    me = os.getenv("CODEX_THREAD_ID")
    if args.project and me:
        projects, threads, owners = core.catalog(c)
        p = core.choose(projects, "project", args.project)
        chosen = [core.choose(p["chats"], "id", args.session)] if args.session else p["chats"]
        targets = core.related(c, {x["id"] for x in chosen}, threads, owners, p["project"])
        require(me not in targets, "当前对话属于目标，已在读取日志前停止")
    spec, payload, raw, keep, delta = core.gather(c, args, read_prior)
    spec["mode"] = VERSION
    spec["blockers"].extend(active(c, spec))
    if not spec["blockers"]:
        try:
            with locks(spec):
                pass
        except (OSError, ValueError) as exc:
            spec["blockers"].append(str(exc))
    return spec, payload, raw, keep, delta


def live_state(c, spec, payload):
    """Recheck target rows with the write transaction held. Rebuild shared settings from latest values."""
    ids = spec["ids"]
    problems = active(c, spec)
    require(not problems, str(problems))
    projects, threads, owners = core.catalog(c)
    if spec["prior"]:
        require(set(ids).isdisjoint(threads), "原聊天重新出现")
        if spec["removedProject"]:
            require(not any(p["project"] == spec["project"] or p["legacy"] == spec["legacy"]
                            for p in projects) and spec["legacy"] not in core.setting(c, "local-projects"),
                    "项目已重新登记")
    else:
        p = core.choose(projects, "project", spec["project"])
        main = {x["id"] for x in spec["chats"]}
        require(p["legacy"] == spec["legacy"] and main <= {x["id"] for x in p["chats"]}, "项目归属变化")
        if spec["whole"]:
            require(p["chats"] == spec["chats"] and not any(v == spec["project"] and t not in ids
                    for t, v in owners.items()), "项目成员变化")
        require(core.related(c, main, threads, owners, spec["project"]) == ids, "子记录变化")
    if spec["whole"] or spec["removedProject"]:
        assigned = core.setting(c, "thread-project-assignments")
        require(not any(t not in ids and v.get("projectId") and v["projectId"] in
                        (spec["legacy"], spec["project"]) for t,v in assigned.items()), "有新的项目关联")
    for table, clause, params in core.table_filters(spec):
        rows = c.execute("select * from " + table + " where " + clause, params)
        names, expected = payload["rows"][table]
        require([r[0] for r in rows.description] == names and rows.fetchall() == expected, "目标记录改变 " + table)
    delta = list(core.edits(c, spec))
    require([patch for patch, _ in delta] == payload["settings"], "目标缓存已变化，请重新预览")
    checked(core.HOME / core.INDEX, True)
    raw = (core.HOME / core.INDEX).read_bytes()
    keep, subset = core.split_index(raw, ids)
    require(subset == payload["index"], "目标索引变化")
    for f in spec["files"]:
        require(identity(checked(core.HOME / f["path"], True)) == f["identity"], "日志变化")
    return raw, keep, delta


def project_ids(c):
    return {r[0] for r in c.execute("select id from s.projects")}, {r[0] for r in c.execute("select id from s.threads")}


def execute_sql(c, spec, payload):
    raw, keep, delta = live_state(c, spec, payload)
    projects, chats = project_ids(c)
    core.remove(c, spec, delta, check_integrity=False)
    expected = (projects - ({spec["project"]} if spec["whole"] else set()), chats - set(spec["ids"]))
    require(project_ids(c) == expected, "非目标项目或对话发生变化")
    require(not list(core.edits(c, spec)), "有未移除的目标设置")
    require(not core.split_index(keep, spec["ids"])[1], "索引演练失败")
    for table, where, params in core.table_filters(spec):
        require(not c.execute("select 1 from " + table + " where " + where, params).fetchone(), "目标记录残留")
    return raw, keep


def clone(source):
    """Copy only to anonymous RAM databases, never create user backup files."""
    mem = sqlite3.connect(":memory:", isolation_level=None)
    try:
        mem.execute("pragma foreign_keys=on")
        mem.execute("pragma trusted_schema=off")
        mem.execute("pragma temp_store=memory")
        for alias in core.DBS:
            mem.execute("attach database ':memory:' as " + alias)
            with closing(sqlite3.connect(":memory:")) as tmp:
                source.backup(tmp, name=alias)
                data = bytearray(tmp.serialize())
                data[18:20] = b"\x01\x01"  # In-memory copy has no WAL sidecar.
                mem.deserialize(data, name=alias)
                del data
        return mem
    except BaseException:
        mem.close()
        raise


def rehearse(c, spec, payload):
    with closing(clone(c)) as tmp:
        original = project_ids(tmp)
        tmp.execute("begin immediate")
        execute_sql(tmp, spec, payload)
        core.verify_sql(tmp)
        left = project_ids(tmp)
        tmp.rollback()
        require(original == project_ids(tmp), "模拟回滚校验失败")
        live_state(tmp, spec, payload)
        return dict(memoryOnly=True, rollbackVerified=True, retainedProjects=len(left[0]),
                    retainedThreads=len(left[1]), removedInMemory=spec["tables"])


def after(spec, seconds):
    for delay in ((0, seconds) if seconds else (0,)):
        time.sleep(delay)
        with closing(core.connect()) as check:
            result = core.audit(check, spec)
            projects, chats = project_ids(check)
            result["reappeared"] = bool(chats.intersection(spec["ids"]) or
                    ((spec["whole"] or spec["removedProject"]) and spec["project"] in projects))
            result["clean"] &= not result["reappeared"]
            result["settingCounts"] = [[key.split(":")[0],len(changes)]
                                       for (_,key,changes),_ in core.edits(check, spec)]
            core.verify_sql(check)
            if not result["clean"]:
                return dict(status="residual_or_rewrite", audit=result, recheckAfterRestart=True)
    return dict(status="clean_at_last_check", audit=result, seconds=seconds, recheckAfterRestart=True)


def commit(spec, payload, token):
    require(token == code(spec) and not spec["blockers"], "确认码失效或目标正忙")
    require(spec["files"] or spec["indexRows"] or spec["settings"] or any(spec["tables"].values()), "无可清理项")
    # Reject stale requests before writing even a recoverable backup.
    with closing(core.connect()) as snapshot:
        live_state(snapshot, spec, payload)
    b = core.save(spec, payload)
    print("Backup: " + str(b), file=sys.stderr)
    for f in spec["files"]:
        require(core.file_info(core.HOME / f["path"]) == f, "备份期间日志变化")
    staged = []
    with locks(spec), closing(core.connect(True, timeout=0.2)) as c:
        started = time.monotonic()
        changed = False
        try:
            raw, keep = execute_sql(c, spec, payload)
            for i, f in enumerate(spec["files"]):
                source = core.HOME / f["path"]
                dest = b / ("staging-" + str(i))
                require(identity(checked(source, True)) == f["identity"], "原日志已更新")
                os.rename(source, dest)
                staged.append((source, dest, f))
                require(identity(checked(dest, True)) == f["identity"], "转移期间日志变化")
            core.replace_index(raw, keep)
            changed = raw != keep
            require(time.monotonic()-started < 1.5, "共享写事务耗时过长，取消")
            c.commit()
        except BaseException:
            c.rollback()
            for src, dest, f in reversed(staged):
                os.rename(dest, src)
            if changed:
                core.replace_index(keep, raw)
            raise
    write_new(b / "completed", code(spec).encode())
    core.verify_backup(b, core.manifest(b))
    for source, dest, f in staged:
        require(hash_file(dest, True) == f["sha256"], "隔离文件发生变化，保留供人工检查")
        dest.unlink()
    return dict(applied=True, backup=str(b), **after(spec, 3))


def run(argv):
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("cmd", choices=("plan", "rehearse", "apply", "verify"))
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--project")
    mode.add_argument("--prior")
    mode.add_argument("--backup")
    parser.add_argument("--session")
    parser.add_argument("--token")
    args = parser.parse_args(argv)
    args.pick_output = []
    if args.cmd == "verify":
        require(args.backup, "需要本次备份目录")
        b = core.backup_dir(args.backup)
        doc = core.manifest(b)
        core.verify_backup(b, doc)
        spec = doc["spec"]
        checked(b / "completed", True)
        require((b / "completed").read_text("ascii") == code(spec), "清理尚未完成")
        return after(spec, 0)
    require(not args.backup and not (args.session and not args.project), "选择项目或原备份")
    with closing(core.connect()) as c:
        spec, payload, *_ = prepare(c, args)
        view = core.issue(spec)
        if args.cmd == "plan":
            return view
        require(not spec["blockers"], "已停止 " + repr(spec["blockers"]))
        if args.cmd == "rehearse":
            return dict(plan=view, simulation=rehearse(c, spec, payload))
    return commit(spec, payload, args.token)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(dict(ok=True, **run(sys.argv[1:])), ensure_ascii=False))
    except Exception as exc:
        print(json.dumps(dict(ok=False, error=str(exc)), ensure_ascii=False))
        sys.exit(1)
