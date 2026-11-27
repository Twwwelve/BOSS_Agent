import pytest
from fastapi.testclient import TestClient
from backend.api.main import create_app
from tests.test_extension import EXT_ID, LOCAL, URL, capture, pair


LIST = 'https://www.zhipin.com/web/geek/jobs'
SCAN = 'c' * 32
OTHER_JOB = URL.replace('fixture_1', 'fixture_2')


def scan_list():
    payload = capture('0' * 32)
    payload.update(page_url=LIST, page_kind='list', scan_id=SCAN, scan_target=3)
    payload['jobs'][0]['jd'] = ''
    payload['jobs'].append({**payload['jobs'][0], 'url': OTHER_JOB})
    return payload


def scan_detail(capture_id='1' * 32, job_url=URL, inline=False):
    payload = capture(capture_id)
    payload.update(scan_id=SCAN, scan_target=3, page_url=job_url)
    payload['jobs'][0]['url'] = job_url
    if inline:
        payload.update(page_url=LIST, detail_url=job_url)
    return payload


def test_scan_counts_unique_acknowledged_jobs_across_batches(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        payload = capture()
        payload.update(page_url='https://www.zhipin.com/web/geek/jobs', page_kind='list', scan_id='c' * 32, scan_target=30)
        row = {**payload['jobs'][0], 'jd': ''}
        for index, offset in enumerate((0, 10)):
            payload['capture_id'] = str(index) * 32
            payload['jobs'] = [{**row, 'url': f'https://www.zhipin.com/job_detail/fixture_{i}.html'} for i in range(offset, offset + 15)]
            result = client.post('/api/extension/capture', headers=headers, json=payload)
            assert result.status_code == 200, result.text
        assert result.json()['scan_count'] == 25
        assert client.get('/api/boss/state').json()['extension']['last_count'] == 25
        assert client.post('/api/extension/capture', headers=headers, json=payload).json()['scan_count'] == 25
        payload['capture_id'] = '2' * 32
        payload['scan_target'] = 20
        assert client.post('/api/extension/capture', headers=headers, json=payload).status_code == 400
        payload['scan_target'] = 30
        payload['jobs'] = [{**row, 'url': f'https://www.zhipin.com/job_detail/fixture_{i}.html'} for i in range(25, 40)]
        assert client.post('/api/extension/capture', headers=headers, json=payload).status_code == 400
        assert len(client.get('/api/boss/state').json()['jobs']) == 25


def test_scan_details_count_only_once_and_preserve_listing_totals(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        submit = lambda payload: client.post('/api/extension/capture', headers=headers, json=payload)

        listing = scan_list()
        assert submit(listing).json()['scan_jd_count'] == 0
        first = scan_detail()
        inline = scan_detail('2' * 32, OTHER_JOB, inline=True)
        for payload, jd_count in ((first, 1), (scan_detail('3' * 32), 1), (inline, 2)):
            result = submit(payload)
            assert result.status_code == 200, result.text
            assert (result.json()['scan_count'], result.json()['scan_jd_count']) == (2, jd_count)
            status = client.get('/api/boss/state').json()['extension']
            assert (status['last_count'], status['last_jd_count']) == (2, jd_count)

        for payload in (first, inline, listing):
            replay = submit(payload).json()
            assert replay['duplicate'] and (replay['scan_count'], replay['scan_jd_count']) == (2, 2)
        scan = client.app.state.store.get('extension_scan', SCAN)
        assert scan['extension_id'] == EXT_ID
        assert scan['job_ids'] == scan['jd_job_ids'] == ['fixture_1', 'fixture_2']


@pytest.mark.parametrize('invalid', ['missing-scan', 'unknown-job', 'wrong-target', 'empty-jd', 'wrong-detail',
                                     'foreign-inline-page', 'multiple-rows', 'ownerless-old-scan', 'different-extension'])
def test_unrelated_detail_never_changes_scan_or_job_records(tmp_path, invalid):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        store = client.app.state.store
        if invalid != 'missing-scan':
            result = client.post('/api/extension/capture', headers=headers, json=scan_list())
            assert result.status_code == 200, result.text
        detail = scan_detail()
        if invalid == 'unknown-job':
            detail = scan_detail(job_url=URL.replace('fixture_1', 'foreign'))
        elif invalid == 'wrong-target':
            detail['scan_target'] = 4
        elif invalid == 'empty-jd':
            detail['jobs'][0]['jd'] = '  '
        elif invalid == 'wrong-detail':
            detail['page_url'] = OTHER_JOB
        elif invalid == 'foreign-inline-page':
            detail.update(page_url='https://www.zhipin.com/web/geek/job-recommend', detail_url=URL)
        elif invalid == 'multiple-rows':
            detail['jobs'].append({**detail['jobs'][0], 'url': OTHER_JOB})
        elif invalid == 'ownerless-old-scan':
            store.put('extension_scan', {'id': SCAN, 'target': 3, 'jobs': ['fixture_1', 'fixture_2'], 'page_url': LIST})
        elif invalid == 'different-extension':
            new_ext = 'b' * 32
            setup = client.post('/api/extension/setup', headers=LOCAL).json()
            headers = {'Origin': 'chrome-extension://' + new_ext, 'X-Boss-Extension': new_ext,
                       'Authorization': 'Bearer ' + setup['pairing_code']}
            paired = client.post('/api/extension/pair', headers=headers)
            assert paired.status_code == 200
            headers['Authorization'] = 'Bearer ' + paired.json()['token']

        before_scans = store.all('extension_scan')
        before_jobs = store.all('boss_job')
        result = client.post('/api/extension/capture', headers=headers, json=detail)
        assert result.status_code == 400, result.text
        assert store.all('extension_scan') == before_scans
        assert store.all('boss_job') == before_jobs
