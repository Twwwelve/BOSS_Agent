import sqlite3
import threading
import time
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.checkpoint.sqlite import SqliteSaver
from backend.integrations.ai import Analyzer
from backend.integrations.adapters import MockAdapter, TransientFailure, UncertainResult, fixture_jobs
from backend.persistence.storage import QuotaReached, uid, now
from backend.integrations.notifications import toast


class GraphState(TypedDict, total=False):
    task_id: str
    job: dict
    assessment: dict
    greeting: str
    delivery_id: str


class PauseRequested(Exception):
    pass


class Engine:
    def __init__(self, store, retry_delays=(2,5), step_delay=0.35):
        self.store, self.retry_delays, self.step_delay = store, retry_delays, step_delay
        self.lock = threading.Lock()
        self.active_task = None
        self.thread = None

    def analyzer(self, task):
        return Analyzer(self.store, task['config']['ai_mode'], task['model'])

    def checked(self, task_id):
        if self.store.get('task',task_id)['status'] != 'running':
            raise PauseRequested('任务已请求暂停或停止')

    def retry(self, fn, task_id):
        for i in range(3):
            self.checked(task_id)
            try:
                return fn()
            except (PauseRequested, QuotaReached):
                raise
            except Exception as exc:
                if i==2:
                    # LangGraph persists node exception strings in checkpoints.
                    # Never let raw provider exceptions cross this boundary.
                    raise ValueError(f'{type(exc).__name__}：AI 处理失败，已耗尽重试，请检查配置或输入') from None
                time.sleep(self.retry_delays[i])

    def graph(self, saver):
        def assess(s):
            task=self.store.get('task',s['task_id'])
            result=self.retry(lambda:self.analyzer(task).assess(task['profile'],s['job'],task['config']),task['id'])
            return {'assessment':result.model_dump()}

        def compose(s):
            task=self.store.get('task',s['task_id'])
            text=self.retry(lambda:self.analyzer(task).greeting(task['profile'],s['job'],task['config']),task['id'])
            return {'greeting':text}

        def record(s):
            did=self.store.add_delivery(s['task_id'],s['job'],s['assessment'],s.get('greeting',''))
            grade=s['assessment']['grade']
            if grade not in ('高度匹配','可以尝试'):
                self.store.delivery_status(did,'waiting' if grade=='信息不足' else 'skipped')
            return {'delivery_id':did}

        graph=StateGraph(GraphState)
        graph.add_node('assess',assess)
        graph.add_node('compose',compose)
        graph.add_node('record',record)
        graph.add_edge(START,'assess')
        graph.add_conditional_edges('assess',lambda s:'compose' if s['assessment']['grade'] in ('高度匹配','可以尝试') else 'record')
        graph.add_edge('compose','record')
        graph.add_edge('record',END)
        return graph.compile(checkpointer=saver)

    def start(self, task_id):
        with self.lock:
            if self.active_task is not None:
                raise ValueError('演示版只允许一个活跃任务')
            task=self.store.get('task',task_id)
            if task['status'] not in ('ready','paused'):
                raise ValueError('仅待开始或已暂停任务可以启动')
            self.active_task=task_id
            self.store.task_status(task_id,'running')
            self.thread=threading.Thread(target=self.run,args=(task_id,),daemon=True)
            self.thread.start()

    def control(self, task_id, command):
        with self.lock:
            task=self.store.get('task',task_id)
            if task['status'] in ('stopped','completed'):
                raise ValueError('任务已结束')
            if task['status']=='stopping':
                return  # A later pause cannot undo a stop request.
            in_flight=self.active_task==task_id and task['status'] in ('running','pausing')
            if command=='stop':
                self.store.task_status(task_id,'stopping' if in_flight else 'stopped')
            else:
                self.store.task_status(task_id,'pausing' if in_flight else 'paused')

    def finish(self, task_id, desired, error=''):
        # Share the control lock: stop cannot interleave between read and write.
        with self.lock:
            current=self.store.get('task',task_id)['status']
            target='stopped' if current in ('stopping','stopped') else 'paused' if current=='pausing' else desired
            self.store.task_status(task_id,target,error)

    def deliver(self, task, delivery, adapter=None):
        did=delivery['id']
        self.checked(task['id'])
        if not self.store.reserve(did,task['config']):
            return
        adapter=adapter or MockAdapter(self.store,task)
        self.store.ensure_actions(did,delivery['greeting'],task['profile']['images'])
        for action in self.store.actions(did):
            self.checked(task['id'])
            if action['status']=='CONFIRMED':
                continue
            if action['status'] in ('IN_FLIGHT','UNKNOWN'):
                observed=adapter.verify(action)
                if observed=='confirmed':
                    self.store.set_action(action['id'],'CONFIRMED')
                    continue
                if observed=='unknown':
                    raise UncertainResult('发送结果仍无法确认，暂停核验，不能重发')
            for attempt in range(3):
                self.checked(task['id'])
                self.store.set_action(action['id'],'IN_FLIGHT',increment=True)
                try:
                    adapter.send(action)
                    result=adapter.verify(action)
                    if result!='confirmed':
                        raise UncertainResult('发送后没有可靠回执')
                    self.store.set_action(action['id'],'CONFIRMED')
                    break
                except UncertainResult:
                    if adapter.verify(action)=='confirmed':
                        self.store.set_action(action['id'],'CONFIRMED')
                        break
                    self.store.set_action(action['id'],'UNKNOWN','结果待核验')
                    self.store.delivery_status(did,'partial')
                    raise
                except TransientFailure as exc:
                    self.store.set_action(action['id'],'FAILED',str(exc))
                    if attempt==2:
                        self.store.delivery_status(did,'partial')
                        raise
                    time.sleep(self.retry_delays[attempt])
                except Exception:
                    self.store.set_action(action['id'],'UNKNOWN','未知异常，需核验平台实际结果')
                    self.store.delivery_status(did,'partial')
                    raise
            time.sleep(self.step_delay)
        self.store.finalize(did)

    def run(self, task_id):
        try:
            task=self.store.get('task',task_id)
            with SqliteSaver.from_conn_string(str(self.store.root/'checkpoints.sqlite')) as saver:
                graph=self.graph(saver)
                # First classify; deterministic priority among the small demo batch.
                for job in task['jobs']:
                    self.checked(task_id)
                    config={'configurable':{'thread_id':f'{task_id}:{job["id"]}'}}
                    state=graph.get_state(config)
                    if state.values and not state.next:
                        continue
                    graph.invoke(None if state.values else {'task_id':task_id,'job':job},config)
                rows=self.store.deliveries(task_id)
                for delivery in sorted(rows,key=lambda d:0 if d['assessment']['grade']=='高度匹配' else 1):
                    if delivery['status'] in ('ready','sending','partial'):
                        self.deliver(task,delivery)
            # Do not overwrite an explicit stop/pause arriving during final action.
            self.finish(task_id,'completed')
        except QuotaReached as exc:
            self.finish(task_id,'completed',str(exc))
        except PauseRequested:
            self.finish(task_id,'paused')
        except Exception as exc:
            # Never persist arbitrary SDK exceptions: they may contain request secrets.
            message = str(exc) if isinstance(exc,(TransientFailure,UncertainResult)) else f'{type(exc).__name__}：处理失败，请检查模型配置、网络或资料；已暂停'
            self.finish(task_id,'paused',message)
            self.store.put('event',dict(id=uid(),kind='任务异常',text=message,important=True,created_at=now()))
            toast('任务异常')
        finally:
            with self.lock:
                self.active_task=None

    def shutdown(self):
        if self.active_task:
            self.control(self.active_task,'pause')
            if self.thread:
                self.thread.join(timeout=5)
