// The backend owns ordering, authorization and completion. Never infer success
// from a page action returning, and never replay an interrupted page operation.
export async function runBatchQueue(io, batchId, checkpoint) {
  const lease = checkpoint?.lease_token ? checkpoint : await io.claim(batchId);
  const scope = { batch_id: batchId, lease_token: lease.lease_token };
  let state = { ...scope, stage: 'between', retries: checkpoint?.retries || 0 };
  const persist = async patch => { state = { ...state, ...patch }; await io.persist(state); };
  const finish = async batch => { await io.clear(); return batch; };
  try {
    if (['executing', 'reporting'].includes(checkpoint?.stage)) {
      const result = await io.report({ ...scope, ...(checkpoint.delivery_id ? { delivery_id: checkpoint.delivery_id } : {}),
        error: checkpoint.error || '后台执行曾中断，请核对当前岗位的送达记录' });
      if (result.batch?.status !== 'running') return finish(result.batch);
    }
    await persist({ stage: 'between', delivery_id: undefined, error: '' });
    let check = {};
    for (let step = 0; step < 200; step++) {
      const result = await io.next({ ...scope, ...check });
      if (result.batch?.status !== 'running') return finish(result.batch);
      if (result.check_job_id) {
        const observation = await io.check(result.check_job_id);
        if (!observation?.checkId) throw new Error('没有收到岗位状态核验结果');
        check = { job_id: result.check_job_id, availability_check_id: observation.checkId };
        continue;
      }
      check = {};
      if (result.wait) throw new Error('上次岗位执行尚未结束，请核对当前进度');
      if (!result.delivery?.id) throw new Error('没有收到可执行的批量岗位');
      const delivery_id = result.delivery.id;
      await persist({ stage: 'executing', delivery_id, error: '' });
      let error = '';
      try { await io.execute(result.delivery); }
      catch (reason) { error = String(reason.message || '当前岗位执行失败').slice(0, 500); }
      await persist({ stage: 'reporting', error });
      const reported = await io.report({ ...scope, delivery_id, error });
      if (reported.batch?.status !== 'running') return finish(reported.batch);
      await persist({ stage: 'between', delivery_id: undefined, error: '' });
      await io.wait?.(5000);
    }
    throw new Error('批量队列状态异常，已停止继续执行');
  } catch (reason) {
    const error = String(reason.message || '批量执行中断').slice(0, 500);
    try {
      const result = await io.report({ ...scope, ...(state.delivery_id ? { delivery_id: state.delivery_id } : {}), error });
      return finish(result.batch);
    } catch (reportError) {
      // A later alarm may only retry reporting. It cannot repeat page sends.
      if ([401, 403, 409].includes(reportError.status) || state.retries >= 2) await io.clear();
      else await persist({ stage: 'reporting', error, retries: state.retries + 1 });
      throw reason;
    }
  }
}
