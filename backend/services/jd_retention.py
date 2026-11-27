"""Remove rejected jobs from the active database; preserve execution evidence."""
import json
from backend.persistence.storage import now


def clear_ineligible_jd(store, job, db, reason):
    # This is a physical row deletion, not an empty JD or an archive flag.
    db.execute("DELETE FROM objects WHERE kind='boss_job' AND id=?", (job['id'],))
    store.put('boss_job_removal', {'id': job['id'], 'reason': reason, 'removed_at': now()}, db)
    return True


def clean_pending_jds(store):
    # Migrate old empty-JD markers left by the earlier retention policy.
    with store.tx() as db:
        rows = db.execute("SELECT body FROM objects WHERE kind='boss_job' AND (json_extract(body,'$.jd_cleared_reason') IS NOT NULL OR json_extract(body,'$.jd_cleanup_pending') IS NOT NULL)").fetchall()
        for raw, in rows:
            job = json.loads(raw)
            clear_ineligible_jd(store, job, db, job.get('jd_cleared_reason') or job['jd_cleanup_pending'])


def clean_existing_jds(store):
    with store.tx() as db:
        latest = {}
        for raw, in db.execute("SELECT body FROM objects WHERE kind='boss_preparation' ORDER BY rowid DESC"):
            item = json.loads(raw)
            latest.setdefault(item.get('job_id'), item)
        for raw, in db.execute("SELECT body FROM objects WHERE kind='boss_job'").fetchall():
            job = json.loads(raw)
            task = latest.get(job['id'], {})
            if job.get('availability') == 'closed' or job.get('jd_cleared_reason') or job.get('jd_cleanup_pending'):
                clear_ineligible_jd(store, job, db, 'closed' if job.get('availability') == 'closed' else 'unmatched')
            elif task.get('status') == 'rejected' and task.get('assessment', {}).get('grade') == '不匹配':
                snapshot = task.get('job_snapshot')
                if snapshot and snapshot.get('jd') == job.get('jd'):
                    clear_ineligible_jd(store, job, db, 'unmatched')
