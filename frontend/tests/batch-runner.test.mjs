import test from 'node:test';
import assert from 'node:assert/strict';

test('batch executor checks each job, sends sequentially and reports real outcomes', async () => {
  const { runBatchQueue } = await import('../../extension/background/batch-runner.js');
  const calls = [], saved = [];
  let index = 0, checked = false;
  const io = {
    claim: async () => ({ lease_token: 'lease' }),
    persist: async value => saved.push(structuredClone(value)), clear: async () => calls.push('clear'),
    next: async body => {
      calls.push(`next:${index}`);
      if (index === 2) return { batch: { status: 'completed' } };
      if (!checked) return { batch: { status: 'running' }, check_job_id: `job-${index}` };
      assert.equal(body.availability_check_id, `check-${index}`);
      return { batch: { status: 'running' }, delivery: { id: `delivery-${index}` } };
    },
    check: async id => { calls.push(`check:${id}`); checked = true; return { checkId: `check-${index}` }; },
    execute: async delivery => { calls.push(`send:${delivery.id}`); assert.equal(saved.at(-1).stage, 'executing'); },
    report: async body => { calls.push(`report:${body.delivery_id}`); index++; checked = false; return { batch: { status: index === 2 ? 'completed' : 'running' } }; },
    wait: async () => {},
  };
  const result = await runBatchQueue(io, 'batch');
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls.filter(x => /^(check|send|report):/.test(x)), ['check:job-0','send:delivery-0','report:delivery-0','check:job-1','send:delivery-1','report:delivery-1']);
  assert.equal(calls.at(-1), 'clear');
});

test('a restarted executor reports interruption and never repeats a page send', async () => {
  const { runBatchQueue } = await import('../../extension/background/batch-runner.js');
  let reports = 0, cleared = false;
  const result = await runBatchQueue({
    claim: async () => assert.fail('reuse lease'), next: async () => assert.fail('no next job'),
    execute: async () => assert.fail('never replay an interrupted send'), check: async () => assert.fail(),
    persist: async () => {}, clear: async () => { cleared = true; },
    report: async body => { reports++; assert.equal(body.delivery_id, 'delivery'); return { batch: { status: 'paused' } }; },
  }, 'batch', { batch_id: 'batch', lease_token: 'lease', stage: 'executing', delivery_id: 'delivery' });
  assert.equal(result.status, 'paused');
  assert.equal(reports, 1); assert.equal(cleared, true);
});

test('execution failures are reported once and prevent advancing the queue', async () => {
  const { runBatchQueue } = await import('../../extension/background/batch-runner.js');
  let nextCount = 0;
  const result = await runBatchQueue({
    claim: async () => ({ lease_token: 'lease' }), persist: async () => {}, clear: async () => {},
    next: async () => { nextCount++; return { batch: { status: 'running' }, delivery: { id: 'delivery' } }; },
    execute: async () => { throw new Error('安全验证'); },
    report: async body => { assert.equal(body.error, '安全验证'); return { batch: { status: 'paused' } }; },
  }, 'batch');
  assert.equal(result.status, 'paused'); assert.equal(nextCount, 1);
});

test('network failure retains only a reporting checkpoint; recovery does not send again', async () => {
  const { runBatchQueue } = await import('../../extension/background/batch-runner.js');
  let checkpoint, sends = 0;
  await assert.rejects(runBatchQueue({
    claim: async () => ({ lease_token: 'lease' }), persist: async state => { checkpoint = structuredClone(state); }, clear: async () => assert.fail('retain the reporting checkpoint'),
    next: async () => ({ batch: { status: 'running' }, delivery: { id: 'delivery' } }), execute: async () => { sends++; },
    report: async () => { throw new Error('offline'); },
  }, 'batch'));
  assert.equal(checkpoint.stage, 'reporting'); assert.equal(checkpoint.delivery_id, 'delivery');
  const recovered = await runBatchQueue({
    report: async body => { assert.equal(body.delivery_id, 'delivery'); return { batch: { status: 'completed' } }; },
    clear: async () => {}, execute: async () => assert.fail('no replay'), next: async () => assert.fail('report first'),
  }, 'batch', checkpoint);
  assert.equal(recovered.status, 'completed'); assert.equal(sends, 1);
});
