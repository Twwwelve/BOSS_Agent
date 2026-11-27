import pytest
from backend.persistence.storage import Store
from backend.services.jd_retention import clean_existing_jds, clear_ineligible_jd


def seed(store, grade, status='rejected'):
    store.put('boss_job', {'id': 'job', 'jd': '完整 JD', 'title': '工程师'})
    store.put('boss_preparation', {'id': 'screen', 'job_id': 'job', 'profile_id': 'p', 'status': status, 'assessment': {'grade': grade}, 'job_snapshot': {'jd': '完整 JD'}})


def test_rejected_job_is_physically_removed_but_review_is_kept(tmp_path):
    store=Store(tmp_path)
    seed(store, '不匹配')
    clean_existing_jds(store)
    with pytest.raises(KeyError): store.get('boss_job','job')
    assert store.get('boss_preparation','screen')['assessment']['grade']=='不匹配'
    assert 'jd' not in store.get('boss_job_removal','job')


def test_pending_review_and_passing_jobs_are_not_removed(tmp_path):
    store=Store(tmp_path)
    for grade,status in [('信息不足','rejected'),('可以尝试','screened'),('高度匹配','ready')]:
        seed(store,grade,status)
        clean_existing_jds(store)
        assert store.get('boss_job','job')['jd']


def test_old_empty_jd_marker_is_removed_on_migration(tmp_path):
    store=Store(tmp_path)
    store.put('boss_job', {'id':'job','jd':'','jd_cleared_reason':'unmatched'})
    clean_existing_jds(store)
    with pytest.raises(KeyError): store.get('boss_job','job')


def test_closed_job_is_removed_without_rejection_record(tmp_path):
    store=Store(tmp_path)
    seed(store,'高度匹配','screened')
    store.put('boss_job',{**store.get('boss_job','job'),'availability':'closed'})
    clean_existing_jds(store)
    with pytest.raises(KeyError): store.get('boss_job','job')


def test_explicit_fresh_capture_can_restore_a_removed_job(tmp_path):
    from backend.services.boss import save_jobs
    store=Store(tmp_path)
    original={'url':'https://www.zhipin.com/job_detail/job.html','title':'工程师','company':'公司','jd':'完整 JD'}
    save_jobs(store,[original])
    with store.tx() as db: clear_ineligible_jd(store,store.get('boss_job','job',db),db,'unmatched')
    restored=save_jobs(store,[original])[0]
    assert restored['jd']=='完整 JD'
    with pytest.raises(KeyError): store.get('boss_job_removal','job')


def test_removed_job_cannot_be_sent_from_an_old_approval(tmp_path):
    from backend.services.live_delivery import LiveDeliveryService
    from fastapi import HTTPException
    store=Store(tmp_path)
    seed(store,'不匹配')
    clean_existing_jds(store)
    service=LiveDeliveryService(store,None)
    with store.tx() as db:
        with pytest.raises(HTTPException): service.require_open_job('job',db)
