"""Mock external effects deliberately persist separately from the application ledger."""
class TransientFailure(Exception):
    pass


class UncertainResult(Exception):
    pass


class MockAdapter:
    def __init__(self, store, task):
        self.store, self.task = store, task

    def verify(self, action):
        with self.store.tx() as db:
            row = db.execute('SELECT visible FROM receipts WHERE action_id=?', (action['id'],)).fetchone()
        return 'absent' if row is None else ('confirmed' if row[0] else 'unknown')

    def send(self, action):
        with self.store.tx() as db:
            fixed = db.execute('SELECT resolved FROM faults WHERE task_id=?', (self.task['id'],)).fetchone()
        fault = 'none' if fixed and fixed[0] else self.task['config']['fault']
        if fault == 'image_failure' and action['seq'] == 2:
            raise TransientFailure('演示故障：第二张图片暂时无法发送')
        with self.store.tx() as db:
            db.execute('INSERT INTO send_log(action_id) VALUES(?)', (action['id'],))
            db.execute('INSERT OR REPLACE INTO receipts VALUES(?,?)', (action['id'], int(not(fault=='unknown' and action['seq']==1))))
        if action['seq'] == 1 and fault in ('receipt_lost','unknown'):
            raise UncertainResult('演示故障：请求已到达平台，但回执丢失')

    def resolve(self):
        with self.store.tx() as db:
            db.execute('INSERT OR REPLACE INTO faults VALUES(?,1)', (self.task['id'],))
            db.execute('UPDATE receipts SET visible=1 WHERE action_id IN (SELECT a.id FROM actions a JOIN deliveries d ON d.id=a.delivery_id WHERE d.task_id=?)', (self.task['id'],))
            # A new explicit recovery cycle; lifetime attempt counts remain visible.


def fixture_jobs(config):
    city = config['city'] or '上海'
    title = config['keyword']
    return [
        dict(id='demo-ai-001', title=title, company='示例科技 · 模拟', city=city, job_type=config['job_type'], education=2,
             salary_min=15000, salary_max=25000, jd='使用 Python 构建 AI 应用，使用 LangGraph 编排工作流。本科及以上，项目经验优先。'),
        dict(id='demo-ai-002', title=title+'（工程方向）', company='示例研发 · 模拟', city=city, job_type=config['job_type'], education=2,
             salary_min=14000, salary_max=22000, jd='使用 Python 开发服务，熟悉 Kubernetes 优先。本科及以上。'),
        dict(id='demo-ai-003', title=title+'（研究方向）', company='示例实验室 · 模拟', city=city, job_type=config['job_type'], education=3,
             salary_min=22000, salary_max=35000, jd='硕士及以上，使用 Python 研究算法。'),
        dict(id='demo-ai-004', title=title+'（待补充）', company='示例团队 · 模拟', city=city, job_type=config['job_type'], education=None,
             salary_min=None, salary_max=None, jd='参与新项目，岗位职责与学历要求待补充，薪资面议。'),
    ]
