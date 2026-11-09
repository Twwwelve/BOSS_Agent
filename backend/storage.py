"""Persistent business ledger. All reservation/finalization changes are transactional."""
import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta
from pathlib import Path

CN = timezone(timedelta(hours=8))


def now():
    return datetime.now(timezone.utc).isoformat()


def uid():
    return uuid.uuid4().hex


class Store:
    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / 'business.sqlite'
        with self.tx() as db:
            db.executescript('''
            CREATE TABLE IF NOT EXISTS objects(kind TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(kind,id));
            CREATE TABLE IF NOT EXISTS deliveries(
              id TEXT PRIMARY KEY, task_id TEXT, job_id TEXT, mode TEXT, status TEXT,
              started_at TEXT, completed_at TEXT, quota_day TEXT, body TEXT);
            CREATE TABLE IF NOT EXISTS actions(
              id TEXT PRIMARY KEY, delivery_id TEXT, kind TEXT, seq INTEGER, payload TEXT,
              status TEXT, attempts INTEGER DEFAULT 0, error TEXT DEFAULT '',
              UNIQUE(delivery_id,seq));
            CREATE TABLE IF NOT EXISTS receipts(action_id TEXT PRIMARY KEY, visible INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS send_log(id INTEGER PRIMARY KEY AUTOINCREMENT, action_id TEXT);
            CREATE TABLE IF NOT EXISTS faults(task_id TEXT PRIMARY KEY, resolved INTEGER DEFAULT 0);
            ''')

    @contextmanager
    def tx(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            db.execute('BEGIN IMMEDIATE')
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def put(self, kind, obj, db=None):
        if db is None:
            with self.tx() as conn:
                return self.put(kind, obj, conn)
        db.execute('INSERT OR REPLACE INTO objects VALUES(?,?,?)', (kind, obj['id'], json.dumps(obj, ensure_ascii=False)))
        return obj

    def get(self, kind, ident, db=None):
        if db is None:
            with self.tx() as conn:
                return self.get(kind, ident, conn)
        row = db.execute('SELECT body FROM objects WHERE kind=? AND id=?', (kind, ident)).fetchone()
        if not row:
            raise KeyError(f'{kind} not found')
        return json.loads(row[0])

    def all(self, kind):
        with self.tx() as db:
            return [json.loads(r[0]) for r in db.execute('SELECT body FROM objects WHERE kind=? ORDER BY rowid DESC', (kind,))]

    def task_status(self, ident, status, error=''):
        with self.tx() as db:
            task = self.get('task', ident, db)
            task.update(status=status, error=error)
            return self.put('task', task, db)

    def recover(self):
        # No task silently resumes after process restart.
        for task in self.all('task'):
            if task['status'] in ('running', 'pausing'):
                self.task_status(task['id'], 'paused', '程序重启；请手动继续，系统将先核验发送记录')
            elif task['status'] == 'stopping':
                self.task_status(task['id'], 'stopped')

    def add_delivery(self, task_id, job, assessment, greeting):
        ident = f'{task_id}:{job["id"]}'
        body = dict(id=ident, task_id=task_id, job_id=job['id'], title=job['title'], company=job['company'],
                    assessment=assessment, greeting=greeting)
        with self.tx() as db:
            db.execute('INSERT OR IGNORE INTO deliveries(id,task_id,job_id,mode,status,body) VALUES(?,?,?,?,?,?)',
                       (ident, task_id, job['id'], 'MOCK', 'ready', json.dumps(body, ensure_ascii=False)))
        return ident

    def deliveries(self, task_id=None):
        with self.tx() as db:
            rows = db.execute('SELECT * FROM deliveries' + (' WHERE task_id=?' if task_id else '') + ' ORDER BY rowid',
                              (task_id,) if task_id else ()).fetchall()
        return [{**json.loads(r['body']), **{k:r[k] for k in ('status','started_at','completed_at','quota_day')}} for r in rows]

    def reserve(self, delivery_id, config, at=None):
        at = at or datetime.now(timezone.utc)
        day = at.astimezone(CN).date().isoformat()
        with self.tx() as db:
            row = db.execute('SELECT * FROM deliveries WHERE id=?', (delivery_id,)).fetchone()
            if row['status'] == 'success':
                return False
            if row['started_at']:
                return True  # Existing reservation retains original quota day.
            cutoff = (at - timedelta(hours=72)).isoformat()
            conflict = db.execute('''SELECT 1 FROM deliveries WHERE job_id=? AND mode=? AND id<>?
                AND (status='success' AND completed_at>? OR started_at IS NOT NULL AND status<>'success')''',
                (row['job_id'], row['mode'], delivery_id, cutoff)).fetchone()
            if conflict:
                db.execute("UPDATE deliveries SET status='skipped' WHERE id=?", (delivery_id,))
                return False
            count_task = db.execute('SELECT count(*) FROM deliveries WHERE task_id=? AND started_at IS NOT NULL', (row['task_id'],)).fetchone()[0]
            count_day = db.execute('SELECT count(*) FROM deliveries WHERE mode=? AND quota_day=? AND started_at IS NOT NULL', (row['mode'], day)).fetchone()[0]
            if count_task >= config['limit'] or count_day >= config['daily_limit']:
                raise QuotaReached('已达到单次或每日额度（包含待核验的预留名额）')
            db.execute("UPDATE deliveries SET status='sending',started_at=?,quota_day=? WHERE id=?", (at.isoformat(), day, delivery_id))
            return True

    def ensure_actions(self, delivery_id, greeting, images):
        with self.tx() as db:
            for seq, (kind, payload) in enumerate([('text', greeting)] + [('image', i['id']) for i in images]):
                db.execute('INSERT OR IGNORE INTO actions(id,delivery_id,kind,seq,payload,status) VALUES(?,?,?,?,?,?)',
                           (f'{delivery_id}:{seq}', delivery_id, kind, seq, payload, 'PENDING'))

    def actions(self, delivery_id=None):
        with self.tx() as db:
            return [dict(r) for r in db.execute('SELECT * FROM actions' + (' WHERE delivery_id=?' if delivery_id else '') + ' ORDER BY rowid,seq',
                                               (delivery_id,) if delivery_id else ())]

    def set_action(self, action_id, status, error='', increment=False):
        with self.tx() as db:
            db.execute('UPDATE actions SET status=?,error=?,attempts=attempts+? WHERE id=?', (status, error, int(increment), action_id))

    def delivery_status(self, delivery_id, status):
        with self.tx() as db:
            db.execute('UPDATE deliveries SET status=? WHERE id=?', (status, delivery_id))

    def finalize(self, delivery_id, at=None):
        with self.tx() as db:
            row = db.execute('SELECT * FROM deliveries WHERE id=?', (delivery_id,)).fetchone()
            if row['status'] == 'success':
                return
            task = self.get('task', row['task_id'], db)
            actions = db.execute('SELECT * FROM actions WHERE delivery_id=?', (delivery_id,)).fetchall()
            expected = len(task['profile']['images']) + 1
            if not row['started_at'] or len(actions) != expected or any(a['status'] != 'CONFIRMED' for a in actions):
                raise ValueError('发送未全部确认，不能记为成功')
            db.execute("UPDATE deliveries SET status='success',completed_at=? WHERE id=?", (at or now(), delivery_id))
            task['success_count'] += 1
            self.put('task', task, db)


class QuotaReached(Exception):
    pass
