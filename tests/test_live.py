import json
import os
import sqlite3
import time
import unittest
from contextlib import closing
from unittest.mock import patch
import test_clean
from make_fixture import make
import live
import chat
import folder


class Live(unittest.TestCase):
    setUpBase = test_clean.Test.setUp
    def setUp(self):
        self.setUpBase()
        self.locks = self.home/'thread-writer-locks'
        (self.locks/'.coordination.lock').touch()
        for k in ('main','other','child'):
            (self.locks/(self.ids[k]+'.lock')).touch()
        env = patch.dict(os.environ, {'CODEX_THREAD_ID': self.ids['other']})
        env.start()
        self.addCleanup(env.stop)
        # Detect any accidental use of the all-process offline gate.
        p = patch.object(chat, 'offline', side_effect=AssertionError('wrong gate'))
        p.start()
        self.addCleanup(p.stop)

    def run_cmd(self, op, *extra):
        return live.run([op,*self.project,*extra])

    def test_concurrent(self):
        with live.lock_one(self.locks/(self.ids['other']+'.lock')):
            sim=self.run_cmd('rehearse')
            self.assertTrue(sim['simulation']['rollbackVerified'])
            self.assertFalse(chat.BASE.exists())
            with closing(sqlite3.connect(self.home/'.codex-global-state.sqlite')) as db, db:
                db.execute("update settings set value=? where key='prompt-history'",
                           (json.dumps({self.ids['main']:['待清理'],self.ids['other']:['new']}),))
            done=self.run_cmd('apply','--token',sim['plan']['token'])
            self.assertEqual(done['status'],'clean_at_last_check')
            self.assertEqual(self.png.read_bytes(),b'png')
            self.assertEqual(self.doc.read_bytes(),b'original')
            with closing(sqlite3.connect(self.home/'.codex-global-state.sqlite')) as db, db:
                value=json.loads(db.execute("select value from settings where key='prompt-history'").fetchone()[0])
                self.assertEqual(value,{self.ids['other']:['new']})
                value[self.ids['main']]=['stale']
                db.execute("update settings set value=? where key='prompt-history'",(json.dumps(value),))
            self.assertEqual(live.run(['verify','--backup',done['backup']])['status'],'residual_or_rewrite')
            prior=['--prior',done['backup']]
            plan=live.run(['plan',*prior])
            self.assertTrue(plan['token'])
            self.assertEqual(plan['files'],[])
            result=live.run(['apply',*prior,'--token',plan['token']])
            self.assertTrue(result['audit']['clean'])
            self.assertTrue(result['recheckAfterRestart'])
            with closing(sqlite3.connect(self.home/'.codex-global-state.sqlite')) as db, db:
                db.execute("update settings set value=? where key='prompt-history'",(json.dumps(value),))
            again=live.run(['verify','--backup',result['backup']])
            self.assertEqual(again['audit']['settingCounts'],[['prompt-history',1]])
            self.assertTrue(live.run(['plan','--prior',result['backup']])['removedProject'])

    def test_busy(self):
        self.assertTrue(self.run_cmd('plan')['token'])
        with live.lock_one(self.locks/(self.ids['child']+'.lock')):
            self.assertIsNone(self.run_cmd('plan')['token'])
        with patch.dict(os.environ, {'CODEX_THREAD_ID': self.ids['main']}):
            with self.assertRaisesRegex(ValueError,'读取日志前'):
                self.run_cmd('plan')
        with closing(sqlite3.connect(self.home/'thread_history_1.sqlite')) as db, db:
            db.execute("update thread_turns set status='inProgress' where thread_id=?",(self.ids['child'],))
        self.assertIsNone(self.run_cmd('plan')['token'])
        self.assertFalse(chat.BASE.exists())

    def test_recent(self):
        with closing(sqlite3.connect(self.home/'state_5.sqlite')) as db, db:
            db.execute("update threads set updated_at=? where id=?",(int(time.time()), self.ids['main']))
        self.assertIsNone(self.run_cmd('plan')['token'])

    def test_late_write(self):
        with closing(chat.connect()) as c:
            spec,payload,*_=live.prepare(c,live_parser(self.project))
        with closing(sqlite3.connect(self.home/'thread_history_1.sqlite')) as db, db:
            db.execute("update thread_turns set status='inProgress' where thread_id=?",(self.ids['child'],))
        with self.assertRaises(ValueError):
            live.commit(spec,payload,folder.code(spec))
        self.assertFalse(chat.BASE.exists())
        for f in spec['files']:
            self.assertTrue((self.home / f['path']).is_file())

    def test_single_rollback(self):
        params=['--session',self.ids['main']]
        spec = self.run_cmd('plan',*params)
        self.assertFalse(spec['whole'])
        old=(self.home/chat.INDEX).read_bytes()
        with patch.object(chat,'replace_index',side_effect=RuntimeError('injected failure')):
            with self.assertRaisesRegex(RuntimeError,'injected'):
                self.run_cmd('apply',*params,'--token',spec['token'])
        self.assertEqual(old,(self.home/chat.INDEX).read_bytes())
        for f in spec['files']:
            self.assertEqual(folder.hash_file(self.home/f['path'],True), f['sha256'])
        self.assertEqual(len(self.run_cmd('plan')['ids']),3)

    def test_session_busy_during_commit(self):
        spec=self.run_cmd('plan')
        with live.lock_one(self.home/'session_index.jsonl.lock'):
            self.assertIsNone(self.run_cmd('plan')['token'])
            with self.assertRaises(ValueError):
                self.run_cmd('apply','--token',spec['token'])
        self.assertFalse(chat.BASE.exists())

def live_parser(project):
    return chat.parse(['plan',*project])
