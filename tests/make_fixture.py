"""Generate a synthetic Desktop profile in an empty test directory. No product data needed."""

from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import sqlite3
from uuid import uuid4


def _id():
    return str(uuid4())


def _json(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _zstd(data):
    # Single-segment frame with one raw block. No zstd dependency on Python 3.12/3.13.
    size = len(data)
    if not 256 <= size < 65536:
        raise ValueError("unexpected frame size")
    return (bytes.fromhex("28 b5 2f fd 60") + (size - 256).to_bytes(2, "little")
            + (1 | (size << 3)).to_bytes(3, "little") + data)


@contextmanager
def _database(home, name, ddl):
    with closing(sqlite3.connect(home / (name + ".sqlite"))) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        if name != ".codex-global-state":
            db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=OFF")  # Throwaway fixture construction only.
        db.executescript(ddl)
        yield db


STATE = """
CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,metadata TEXT DEFAULT '{}',
 position INTEGER,created_at_ms INTEGER,updated_at_ms INTEGER);
CREATE TABLE project_roots(project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
 position INTEGER,path TEXT,PRIMARY KEY(project_id,position));
CREATE TABLE project_idempotency_keys(key TEXT PRIMARY KEY,project_id TEXT,created_at_ms INTEGER);
CREATE TABLE thread_sections(id TEXT PRIMARY KEY,name TEXT,appearance TEXT);
CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,created_at INTEGER,updated_at INTEGER,
 source TEXT,model_provider TEXT,cwd TEXT,title TEXT,sandbox_policy TEXT,approval_mode TEXT,
 tokens_used INTEGER DEFAULT 0,has_user_event INTEGER DEFAULT 0,archived INTEGER DEFAULT 0,
 archived_at INTEGER,git_sha TEXT,git_branch TEXT,git_origin_url TEXT,cli_version TEXT DEFAULT '',
 first_user_message TEXT DEFAULT '',agent_nickname TEXT,agent_role TEXT,memory_mode TEXT DEFAULT 'enabled',
 model TEXT,reasoning_effort TEXT,agent_path TEXT,created_at_ms INTEGER,updated_at_ms INTEGER,
 thread_source TEXT,preview TEXT DEFAULT '',recency_at INTEGER,recency_at_ms INTEGER,
 history_mode TEXT DEFAULT 'paginated',name TEXT,is_pinned INTEGER DEFAULT 0,
 thread_section_id TEXT REFERENCES thread_sections(id) ON DELETE SET NULL,
 section_position INTEGER,section_entered_at_ms INTEGER,project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
 originator TEXT,daybreak_enabled BOOLEAN,creator_user_id TEXT,creator_account_id TEXT,
 attached_thread_parent_id TEXT);
CREATE TABLE thread_dynamic_tools(thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
 position INTEGER,name TEXT,description TEXT,input_schema TEXT,defer_loading INTEGER DEFAULT 0,namespace TEXT,
 PRIMARY KEY(thread_id,position));
CREATE TABLE thread_attachments(id TEXT PRIMARY KEY,thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
 attachment_type TEXT,identity_key TEXT,payload TEXT,created_at INTEGER,UNIQUE(thread_id,attachment_type,identity_key));
CREATE TABLE guardian_review_feedback(id TEXT PRIMARY KEY,thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
 record BLOB);
CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT PRIMARY KEY,status TEXT);
CREATE TABLE thread_read_receipts(thread_id TEXT PRIMARY KEY,first_unread_turn TEXT,
 revision TEXT,last_published_turn TEXT);
CREATE TABLE session_model_ids(session_id TEXT,kind TEXT,external_key TEXT,ordinal INTEGER,
 initial_state TEXT,PRIMARY KEY(session_id,kind,external_key),UNIQUE(session_id,kind,ordinal));
CREATE TABLE rollout_migration_skipped_rollouts(migration_id TEXT,rollout_path TEXT,
 rollout_size_bytes INTEGER,rollout_modified_at_ns INTEGER,skip_reason TEXT,skipped_at INTEGER,
 PRIMARY KEY(migration_id,rollout_path));
"""

HISTORY = """
CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,rollout_ordinal INTEGER,status TEXT,
 error_json TEXT,started_at INTEGER,completed_at INTEGER,duration_ms INTEGER,first_user_item_id TEXT,
 final_agent_item_id TEXT,rollout_byte_offset INTEGER,rollout_end_ordinal INTEGER,
 rollout_end_byte_offset INTEGER,root_turn_id TEXT,PRIMARY KEY(thread_id,turn_id));
CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,
 created_at_ms INTEGER,item_json TEXT,item_type TEXT DEFAULT '',updated_at_ordinal INTEGER DEFAULT 0,
 started_at_ms INTEGER,completed_at_ms INTEGER,PRIMARY KEY(thread_id,turn_id,item_id));
CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER,
 next_rollout_ordinal INTEGER);
CREATE TABLE thread_realtime_items(thread_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,
 item_type TEXT,item_json TEXT,PRIMARY KEY(thread_id,item_id));
CREATE TRIGGER thread_realtime_items_projection_cleanup AFTER DELETE ON thread_history_projection_state
 BEGIN DELETE FROM thread_realtime_items WHERE thread_id=OLD.thread_id; END;
"""


def make(home: Path):
    home = Path(home).absolute()
    home.mkdir(parents=True, exist_ok=True)
    if home.is_symlink() or home.is_junction() or any(home.iterdir()):
        raise ValueError("fixture requires an empty private directory")
    ids = {name: _id() for name in "project legacy main child review other other_project".split()}
    main, other = ids["main"], ids["other"]
    legacy, other_legacy = ids["legacy"], _id()
    projects = [
        (ids["project"], legacy, "测试清理", str(home.parent / "原件")),
        (ids["other_project"], other_legacy, "保留项目", str(home.parent / "其他原件")),
    ]
    threads = {
        main: ("待清理对话", "vscode"),
        ids["child"]: ("", _json({"subagent": {"thread_spawn": {"parent_thread_id": main, "depth": 1}}})),
        ids["review"]: ("Guardian review", _json({"subagent": {"other": "guardian"}})),
        other: ("保留对话", "vscode"),
    }
    turns = {t: _id() for t in threads}
    for directory in ("thread-writer-locks", "project-metadata-locks", "archived_sessions",
                      "attachments", "generated_images", "cache"):
        (home / directory).mkdir()
    logs = home / "sessions" / "2024" / "01" / "01"
    logs.mkdir(parents=True)
    ts = 1704067200
    ms = 1000 * ts
    with _database(home, "state_5", STATE) as state, _database(home, "thread_history_1", HISTORY) as history:
        for i, (pid, lid, title, root) in enumerate(projects):
            state.execute("INSERT INTO projects VALUES(?,?,'{}',?,?,?)", (pid, title, i, ms, ms))
            state.execute("INSERT INTO project_roots VALUES(?,0,?)", (pid, root))
            state.execute("INSERT INTO project_idempotency_keys VALUES(?,?,?)", (lid, pid, ms))
        for tid, (title, source) in threads.items():
            root = projects[int(tid == other)][3]
            path = logs / f"rollout-2024-01-01T00-00-00-{tid}.jsonl"
            turn = turns[tid]
            stamp = "2024-01-01T00:00:00.000Z"
            entries = [
                {"timestamp": stamp, "type": "session_meta",
                 "payload": {"id": tid, "timestamp": stamp, "cwd": root, "originator": "test"}},
                {"timestamp": stamp, "type": "event_msg",
                 "payload": {"type": "task_complete", "turn_id": turn}},
            ]
            data = "".join(_json(item) + "\n" for item in entries).encode()
            actual = Path(str(path) + ".zst") if tid == ids["child"] else path
            actual.write_bytes(_zstd(data) if actual != path else data)
            os.utime(actual, (ts, ts))
            state.execute("""INSERT INTO threads(id,rollout_path,created_at,updated_at,source,
                model_provider,cwd,title,sandbox_policy,approval_mode,has_user_event,
                created_at_ms,updated_at_ms,recency_at,recency_at_ms,project_id)
                VALUES(?,?,?,?,?,'test',?,?,'{}','on-request',?,?,?,?,?,?)""",
                (tid, str(path), ts, ts, source, root, title, int(source == "vscode"), ms, ms,
                 ts, ms, ids["other_project"] if tid == other else None))
            if source == "vscode":
                state.execute("INSERT INTO thread_read_receipts VALUES(?,NULL,'1',?)", (tid, turn))
            history.execute("""INSERT INTO thread_turns
                (thread_id,turn_id,rollout_ordinal,status,started_at,completed_at,root_turn_id)
                VALUES(?,?,0,'completed',?,?,?)""",
                (tid, turn, ts, ts, turns[main] if tid == ids["review"] else None))
            history.execute("""INSERT INTO thread_items(thread_id,turn_id,item_id,rollout_ordinal,
                created_at_ms,item_json,item_type) VALUES(?,?,?,0,?,?,'agentMessage')""",
                (tid, turn, _id(), ms, _json({"type": "agentMessage", "text": title})))
            history.execute("INSERT INTO thread_history_projection_state VALUES(?,?,2)", (tid, len(data)))
        state.execute("INSERT INTO thread_spawn_edges VALUES(?,?,'open')", (main, ids["child"]))
    host = "local:" + str(home)
    settings = {
        "local-projects": {lid: {"id": lid, "name": title, "rootPaths": [root],
                                "createdAt": ms, "updatedAt": ms} for _, lid, title, root in projects},
        "project-order": [legacy, other_legacy],
        "app-server-project-id-by-legacy-project-id-by-host": {host: {lid: p for p, lid, _, _ in projects}},
        "thread-project-assignments": {t: {"projectKind": "local", "projectId": lid}
                                       for t, lid in [(main, legacy), (other, other_legacy)]},
        "thread-project-membership-host-ids": {main: host, other: host},
        "pinned-thread-ids": [main, other],
    }
    with _database(home, ".codex-global-state", """CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,
            PRIMARY KEY(scope,key)) WITHOUT ROWID;""") as db:
        db.executemany("INSERT INTO settings VALUES('global',?,?)", [(k, _json(v)) for k, v in settings.items()])
        db.execute("INSERT INTO settings VALUES('atom','prompt-history',?)",
                   (_json({main: ["待清理"], other: ["保留"]}),))
        db.execute("INSERT INTO settings VALUES('atom',?,'[]')", ("thread-tab-routes-v1:" + main,))
    with _database(home, "logs_2", """CREATE TABLE logs(id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER,ts_nanos INTEGER,level TEXT,target TEXT,feedback_log_body TEXT,module_path TEXT,
            file TEXT,line INTEGER,thread_id TEXT,process_uuid TEXT,estimated_bytes INTEGER DEFAULT 0);""") as db:
        db.executemany("INSERT INTO logs(ts,ts_nanos,level,target,thread_id) VALUES(?,0,'INFO','test',?)",
                       [(ts, t) for t in [*threads, None]])
    with _database(home, "queue_1", """CREATE TABLE queued_items(id TEXT PRIMARY KEY,thread_id TEXT,
            payload_json TEXT,queue_order INTEGER,created_at_ms INTEGER,updated_at_ms INTEGER);
            CREATE TABLE queued_thread_revisions(revision INTEGER PRIMARY KEY AUTOINCREMENT,thread_id TEXT UNIQUE);""") as db:
        db.execute("INSERT INTO queued_items VALUES(?,?,'{}',0,?,?)", (_id(), other, ms, ms))
    with _database(home, "goals_1", """CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY,goal_id TEXT,
            objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,
            created_at_ms INTEGER,updated_at_ms INTEGER);
            CREATE TABLE thread_goal_continuation_deferrals(thread_id TEXT PRIMARY KEY REFERENCES
            thread_goals(thread_id) ON DELETE CASCADE);"""):
        pass
    with _database(home, "memories_1", """CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY,
            source_updated_at INTEGER,raw_memory TEXT,rollout_summary TEXT,rollout_slug TEXT,generated_at INTEGER,
            usage_count INTEGER,last_usage INTEGER,selected_for_phase2 INTEGER,selected_for_phase2_source_updated_at INTEGER);"""):
        pass
    index = [{"id": t, "thread_name": label, "updated_at": stamp} for t, label in
             [(main, "旧标题"), (other, threads[other][0]), (main, threads[main][0])]]
    (home / "session_index.jsonl").write_bytes("".join(_json(r) + "\n" for r in index).encode())
    (home / "session_index.jsonl.lock").touch()
    return ids
