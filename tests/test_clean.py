import sys
from contextlib import closing
import os
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from make_fixture import make
sys.path.insert(0,str(Path(__file__).resolve().parents[1] / 'codex-workspace-cleaner/scripts'))
import chat
import folder


class Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root/'.codex'
        self.ids = make(self.home)
        for module, attr, val in [(chat,'HOME',self.home),(chat,'BASE',self.root/'CodexChatBackups'),
                                  (folder,'BASE',self.root/'CodexFolderBackups'),(chat,'offline',lambda:None)]:
            p = patch.object(module,attr,val)
            p.start()
            self.addCleanup(p.stop)
        self.orig = self.root/'原件'
        self.orig.mkdir(exist_ok=True)
        self.doc = self.orig/'keep.docx'
        self.doc.write_bytes(b'original')
        self.project = ['--project', self.ids['project']]
        self.png = self.home/'generated_images'/self.ids['main']/'img.png'
        self.png.parent.mkdir(parents=True)
        self.png.write_bytes(b'png')

    def go(self,*args):
        return chat.run(chat.parse(list(map(str,args))))

    def test_chat(self):
        idx = self.home/'session_index.jsonl'
        initial = idx.read_bytes()
        plan = self.go('plan',*self.project)
        self.assertEqual(set(plan['ids']),{self.ids[k] for k in ('main','child','review')})
        self.assertEqual(len(plan['files']),3)
        with self.assertRaises(ValueError):
            self.go('apply',*self.project,'--token','wrong')
        result=self.go('apply',*self.project,'--token',plan['token'])
        self.assertTrue(result['verification']['clean'])
        b=result['backup']
        self.assertEqual(len(self.go('list')['projects']),1)
        self.assertEqual(self.png.read_bytes(),b'png')
        self.assertEqual(self.doc.read_bytes(),b'original')
        self.assertTrue(self.go('verify','--backup',b)['clean'])
        self.assertEqual(self.go('plan','--prior',b)['tables']['d.logs'],0)
        self.go('restore','--backup',b)
        self.assertEqual(initial,idx.read_bytes())
        self.assertEqual(len(self.go('list')['projects']),2)
        with self.assertRaises(ValueError):
            self.go('restore','--backup',b)
        token=self.go('purge-plan','--backup',b)['token']
        (Path(b)/'extra').write_text('preserve')
        with self.assertRaises(ValueError):
            self.go('purge-backup','--backup',b,'--token',token)
        self.assertTrue(Path(b).exists())

    def test_single(self):
        params=self.project+['--session',self.ids['main'],'--pick-output',str(self.png.parent.relative_to(self.home))]
        spec=self.go('plan',*params)
        self.png.write_bytes(b'edited')
        with self.assertRaises(ValueError):
            self.go('apply',*params,'--token',spec['token'])
        res=self.go('apply',*params,'--token',self.go('plan',*params)['token'])
        self.assertFalse(self.png.exists())
        self.assertEqual(len(self.go('list')['projects']),2)
        self.go('restore','--backup',res['backup'])
        self.assertEqual(self.png.read_bytes(),b'edited')
        with self.assertRaises(ValueError):
            self.go('plan',*self.project,'--pick-output','../x')

    def test_rollback(self):
        plan=self.go('plan',*self.project)
        with patch.object(chat,'offline',side_effect=[None,None,RuntimeError('opened')]):
            with self.assertRaises(RuntimeError):
                self.go('apply',*self.project,'--token',plan['token'])
        self.assertEqual(len(self.go('list')['projects']),2)
        for item in plan['files']:
            self.assertTrue((self.home/item['path']).exists())

    def test_folder(self):
        d=self.orig/'Cache'
        d.mkdir()
        p=d/'render.mp4'
        p.write_bytes(b'one')
        r=folder.root_path(str(self.orig))
        for key in ('.','../other','.git',str(self.home)):
            with self.assertRaises(ValueError):
                folder.plan(r,[key])
        spec=folder.plan(r,['Cache'])
        p.write_bytes(b'two')
        with self.assertRaises(ValueError):
            folder.apply(r,['Cache'],folder.code(spec))
        b=Path(folder.apply(r,['Cache'],folder.code(folder.plan(r,['Cache'])))['backup'])
        self.assertFalse(d.exists())
        folder.restore(b)
        self.assertEqual(p.read_bytes(),b'two')
        p.write_bytes(b'new')
        with self.assertRaises(ValueError):
            folder.restore(b)
        self.assertEqual(self.doc.read_bytes(),b'original')
        folder.purge_backup(b,folder.purge_backup(b)['token'])
        self.assertFalse(b.exists())

    def test_link(self):
        name=self.orig/'hard'
        os.link(self.doc,name)
        with self.assertRaises(ValueError):
            folder.plan(self.orig,['hard'])

    def test_conflict(self):
        with closing(sqlite3.connect(self.home/'state_5.sqlite')) as db, db:
            db.execute("update threads set project_id=? where id=?",(self.ids['other_project'],self.ids['child']))
        with self.assertRaises(ValueError):
            self.go('plan',*self.project)

    def test_reappearing_history(self):
        plan = self.go('plan',*self.project)
        b = self.go('apply',*self.project,'--token',plan['token'])['backup']
        with closing(sqlite3.connect(self.home/'.codex-global-state.sqlite')) as db, db:
            db.execute("UPDATE settings SET value=? WHERE key='prompt-history'",
                       (json.dumps({self.ids['main']:['again'],self.ids['other']:['unchanged']}),))
        self.assertFalse(self.go('verify','--backup',b)['clean'])
        spec = self.go('plan','--prior',b)
        self.assertEqual(spec['settings'],[['prompt-history',1]])
        b2 = self.go('apply','--prior',b,'--token',spec['token'])['backup']
        self.assertTrue(self.go('verify','--backup',b)['clean'])
        self.assertTrue(self.png.exists())
        self.go('restore','--backup',b2)
        self.assertFalse(self.go('verify','--backup',b)['clean'])

    def test_queued(self):
        with closing(sqlite3.connect(self.home/'queue_1.sqlite')) as db, db:
            db.execute("UPDATE queued_items SET thread_id=?",(self.ids['main'],))
        self.assertIsNone(self.go('plan',*self.project)['token'])

    def test_busy(self):
        with patch.object(chat,'offline',side_effect=ValueError('busy')):
            with self.assertRaises(ValueError):
                self.go('apply',*self.project,'--token','anything')
        self.assertEqual(len(self.go('list')['projects']),2)
