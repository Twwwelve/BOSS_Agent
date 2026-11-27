import hashlib
import os
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit
from typing import Literal

import keyring
from fastapi import FastAPI, UploadFile, File, HTTPException, Request
from fastapi.responses import JSONResponse, FileResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware
from PIL import Image, ImageDraw
from pydantic import BaseModel, Field

from backend.persistence.storage import Store, uid, now
from backend.domain.models import TaskConfig, JobPreferences, ProfileUpdate, profile_with_defaults
from backend.agent.workflow import Engine
from backend.integrations.adapters import fixture_jobs, MockAdapter
from backend.integrations.ai import Analyzer, get_key, SERVICE
from backend.integrations.notifications import toast
from backend.services.boss import BossService, create_preview
from backend.integrations.extension import ExtensionBridge, extension_router, extension_origin, BRIDGE_PATHS
from backend.services.salary import salary_router, ENCODED, normalize_salary
from backend.agent.preparation import BatchPreparationInput, PreparationInput, PreparationService
from backend.services.live_delivery import LIVE_PATHS, LiveDeliveryService, live_router
from backend.integrations.ocr import ResumeOCR
from backend.services.profile_files import normalize_resume_files, normalize_legacy_images
from backend.services.batch_delivery import BATCH_PATHS, BatchDeliveryService, batch_router
from backend.services.delivery_monitor import MONITOR_PATHS, monitor_router, monitor_enabled
from backend.services.jd_retention import clean_existing_jds, clean_pending_jds
from backend.services.review_feedback import ScreeningReview, save_feedback

ROOT=Path(__file__).resolve().parents[2]


def create_app(data_dir=None):
    store=Store(data_dir or os.environ.get('BOSS_AGENT_DATA', ROOT/'data'))
    assets=store.root/'assets'
    assets.mkdir(exist_ok=True)
    engine=Engine(store)
    boss=BossService(store)
    bridge=ExtensionBridge(store)
    preparation=PreparationService(store)
    live=LiveDeliveryService(store, bridge)
    batches=BatchDeliveryService(store, live)
    ocr=ResumeOCR(store)
    # Format-only upgrade: keep original assets and immutable application snapshots.
    for profile in store.all('profile'):
        if profile.get('source') == 'UPLOAD' and any(not image['id'].lower().endswith('.png') for image in profile.get('images', [])):
            try:
                converted = normalize_legacy_images(profile['images'], assets)
                store.put('profile', {**profile, 'images': converted})
            except ValueError:
                pass  # Keep the original record available for a recoverable file error.

    # Preserve old raw captures while removing unreadable digits from business fields.
    with store.tx() as db:
        import json
        for record in db.execute("SELECT body FROM objects WHERE kind='boss_job'").fetchall():
            job = json.loads(record[0])
            if ENCODED.search(job.get('salary', '')):
                store.put('boss_job', normalize_salary(store, job, db), db)

    @asynccontextmanager
    async def lifespan(app):
        store.recover()
        preparation.recover()
        live.recover()
        batches.recover()
        ocr.recover()
        ocr.backfill()
        clean_existing_jds(store)
        if os.environ.get('BOSS_AGENT_OPEN_LOGIN') == '1':
            boss.open()
        yield
        engine.shutdown()
        preparation.shutdown()
        ocr.shutdown()

    app=FastAPI(title='BOSS Agent 本地演示版', lifespan=lifespan)
    app.state.store, app.state.engine, app.state.boss = store, engine, boss
    app.state.preparation, app.state.live, app.state.batches = preparation, live, batches
    app.include_router(batch_router(batches))
    app.add_middleware(TrustedHostMiddleware,allowed_hosts=['127.0.0.1','localhost','testserver'])

    @app.middleware('http')
    async def local_request_guard(request: Request, call_next):
        is_bridge = request.url.path in BRIDGE_PATHS | LIVE_PATHS | BATCH_PATHS | MONITOR_PATHS
        origin = request.headers.get('origin', '')
        if is_bridge and request.method == 'OPTIONS':
            if not extension_origin(origin):
                return JSONResponse({'detail': '不允许跨站操作'}, status_code=403)
            return Response(status_code=204, headers={
                'Access-Control-Allow-Origin': origin, 'Vary': 'Origin',
                'Access-Control-Allow-Methods': 'POST',
                'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Boss-Extension'})
        if is_bridge:
            if origin and not extension_origin(origin):
                return JSONResponse({'detail': '扩展来源不匹配'}, status_code=403)
            if len(await request.body()) > 512 * 1024:
                return JSONResponse({'detail': '读取数据过大'}, status_code=413)
        elif request.method not in ('GET','HEAD','OPTIONS'):
            if request.headers.get('x-requested-with')!='BossAgent':
                return JSONResponse({'detail':'请求缺少本地应用标识'},status_code=403)
            origin=request.headers.get('origin')
            if origin and (urlsplit(origin).hostname not in ('127.0.0.1','localhost','testserver') or urlsplit(origin).port not in (8765,5173,None)):
                return JSONResponse({'detail':'不允许跨站操作'},status_code=403)
        response=await call_next(request)
        if is_bridge and extension_origin(origin):
            response.headers['Access-Control-Allow-Origin'] = origin
            response.headers['Vary'] = 'Origin'
        response.headers['X-Content-Type-Options']='nosniff'
        response.headers['Cache-Control']='no-store'
        return response

    @app.exception_handler(KeyError)
    async def not_found(request, exc):
        return JSONResponse({'detail':'记录不存在'},status_code=404)

    @app.exception_handler(ValueError)
    async def invalid(request, exc):
        return JSONResponse({'detail':str(exc)},status_code=400)

    def settings():
        try: return {**store.get('settings','main'), 'model': 'deepseek-flash'}
        except KeyError: return {'id':'main','model':'deepseek-flash'}

    @app.get('/api/state')
    def state():
        return dict(profiles=[profile_with_defaults(profile) for profile in store.all('profile')],tasks=store.all('task'),deliveries=store.deliveries(),
            actions=[{k:v for k,v in a.items() if k!='payload'} for a in store.actions()],events=store.all('event'),
            calls=store.all('call')[:100],settings={**settings(),'has_key':bool(get_key())},greeting_preset=load_greeting_preset(),
            capabilities={'real_send':False,'single_send':True,'batch_send':True,'browser':True,'boss_read':True,'extension':True},active_task=engine.active_task)

    class SettingsInput(BaseModel):
        model: Literal['deepseek-flash'] = 'deepseek-flash'
        api_key: str|None=Field(default=None,max_length=500)

    @app.post('/api/settings')
    def save_settings(body: SettingsInput):
        if body.api_key:
            try: keyring.set_password(SERVICE,'api_key',body.api_key)
            except Exception: raise HTTPException(503,'Windows 凭据存储不可用，密钥未保存')
        store.put('settings',{'id':'main','model':body.model})
        return {'model':body.model,'has_key':bool(get_key())}

    @app.post('/api/demo/profile')
    def demo_profile():
        ident=uid()
        images=[]
        for i in range(2):
            image_id=uid()+'.png'
            im=Image.new('RGB',(900,1200),'white')
            draw=ImageDraw.Draw(im)
            draw.text((60,80),f'DEMO RESUME - PAGE {i+1}\n\nSAMPLE ONLY / NOT A REAL PERSON\n\nPython, LangGraph\nAI application project',fill='black',font_size=28)
            im.save(assets/image_id)
            images.append({'id':image_id,'name':f'演示简历第{i+1}页.png','url':f'/api/assets/{image_id}'})
        return store.put('profile',dict(id=ident,name='演示候选人（虚构）',text='本科毕业。熟悉 Python、LangGraph。完成过本地 AI 应用项目。',
            education=2,images=images,confirmed=True,source='DEMO',skills='',preferences=JobPreferences().model_dump()))

    @app.post('/api/profiles/upload')
    async def upload(files: list[UploadFile]=File(...)):
        images, pages = await normalize_resume_files(files, assets)
        return ocr.create(dict(id=uid(), name='待确认简历', education=0, images=images, confirmed=False, source='UPLOAD',
                               skills='', greeting=load_greeting_preset().get('text', ''), preferences=JobPreferences().model_dump()), pages)

    @app.post('/api/profiles/{ident}/files')
    async def replace_profile_files(ident: str, files: list[UploadFile]=File(...)):
        current = store.get('profile', ident)
        if current.get('source') != 'UPLOAD':
            raise ValueError('请为真实资料上传简历')
        images, pages = await normalize_resume_files(files, assets)
        return ocr.create({'id': ident, 'images': images}, pages, replacing=True)

    class ProfileGreeting(BaseModel):
        text: str = Field(max_length=2000)

    @app.post('/api/profiles/{ident}/greeting')
    def update_profile_greeting(ident: str, body: ProfileGreeting):
        with store.tx() as db:
            profile = profile_with_defaults(store.get('profile', ident, db))
            profile['greeting'] = body.text.strip()
            return store.put('profile', profile, db)

    @app.put('/api/profiles/{ident}')
    def confirm(ident: str, body: ProfileUpdate):
        if not body.text.strip(): raise ValueError('请填写并确认真实资料文本')
        with store.tx() as db:
            profile=profile_with_defaults(store.get('profile',ident,db))
            manual = set(profile.get('manual_fields', []))
            for field in ('education', 'skills', 'projects'):
                if field in body.model_fields_set and getattr(body, field) != profile.get(field):
                    manual.add(field)
            profile['manual_fields'] = sorted(manual)
            if body.confirmed or body.text != profile['text']:
                ocr.mark_edited(ident, db)
            profile.update(body.model_dump(exclude={'skills', 'preferences', 'greeting', 'projects'}))
            for key in ('skills', 'preferences', 'greeting', 'projects'):
                if key in body.model_fields_set:
                    profile[key] = body.model_dump()[key]
            profile['images'] = normalize_legacy_images(profile.get('images', []), assets)
            return store.put('profile',profile,db)

    @app.post('/api/profiles/{ident}/ocr/retry')
    def retry_ocr(ident: str):
        return ocr.retry(ident)

    @app.post('/api/profiles/{ident}/parse')
    def reparse_resume(ident: str):
        return ocr.retry(ident, reparse=True)

    class GenerateGreeting(BaseModel):
        instructions: str = Field(default='', max_length=800)

    @app.post('/api/profiles/{ident}/generate-greeting')
    def generate_profile_greeting(ident: str, body: GenerateGreeting):
        profile = profile_with_defaults(store.get('profile', ident))
        if not profile.get('text', '').strip():
            raise ValueError('请等待简历识别完成')
        preferences = profile.get('preferences') or {}
        text = Analyzer(store, 'deepseek', 'deepseek-flash').greeting(profile,
            {'title': '、'.join(preferences.get('desired_roles') or []) or '意向岗位', 'jd': ''},
            {'greeting_mode': 'ai', 'greeting_instructions': body.instructions})
        return {'text': text}

    @app.get('/api/assets/{ident}')
    def asset(ident: str):
        if Path(ident).name!=ident or not all(c.isalnum() or c=='.' for c in ident):
            raise HTTPException(404)
        target=assets/ident
        if not target.is_file(): raise HTTPException(404)
        return FileResponse(target)

    @app.post('/api/tasks')
    def task_create(body: TaskConfig):
        profile=profile_with_defaults(store.get('profile',body.profile_id))
        if not profile['confirmed'] or not profile['images']:
            raise ValueError('请先确认个人资料和简历图片')
        if body.ai_mode=='deepseek' and not get_key():
            raise ValueError('请先配置 DeepSeek API Key')
        obj=dict(id=uid(),name=body.name,status='ready',config=body.model_dump(),profile=profile,
                 model=settings()['model'],success_count=0,error='',created_at=now(),jobs=fixture_jobs(body.model_dump()))
        return store.put('task',obj)

    @app.post('/api/tasks/{ident}/{command}')
    def control(ident: str,command: str):
        if command in ('start','resume'):
            engine.start(ident)
        elif command in ('pause','stop'):
            engine.control(ident,command)
        elif command=='resolve-demo':
            task=store.get('task',ident)
            if engine.active_task==ident or task['status']!='paused':
                raise ValueError('仅可解除已暂停模拟任务的注入故障')
            MockAdapter(store,task).resolve()
        else: raise HTTPException(404)
        return {'status':'ok'}

    @app.post('/api/demo/messages')
    def demo_messages():
        analyzer=Analyzer(store,'demo')
        added=False
        for text in ['明天下午三点方便面试吗？','原定面试改到周五下午三点','目前暂不安排面试','请发一下简历','明天下午方便吗？','收到，谢谢']:
            ident='demo-msg-'+hashlib.sha256(text.encode()).hexdigest()[:16]
            try: store.get('event',ident); continue
            except KeyError: pass
            result=analyzer.classify(text)
            store.put('event',dict(id=ident,kind=result.kind,text=text,important=result.important,created_at=now(),source='DEMO',job_id=None))
            added=True
        # One batch toast, not one toast for every historical sample.
        if added:
            toast('演示消息')
        return {'status':'ok'}

    @app.post('/api/browser/open')
    def open_browser():
        return boss.open()

    @app.get('/api/boss/state')
    def boss_state():
        clean_pending_jds(store)
        return {'browser':boss.state(),'extension':bridge.status(),'jobs':store.all('boss_job'),'drafts':store.all('boss_draft'),
                'greeting_preset': load_greeting_preset(),
                'preparations':store.all('boss_preparation'), 'live_deliveries':live.all(), 'delivery_batches':batches.all(), 'send_probes':store.all('boss_send_probe'),
                'read_diagnostics':store.all('extension_diagnostic'), 'chat_verifications':store.all('boss_chat_verification'),
                'monitor_enabled':monitor_enabled(store), 'delivery_monitor':store.all('boss_delivery_monitor'), 'monitor_status':next(iter(store.all('boss_monitor_status')), None)}

    @app.post('/api/boss/prepare')
    def boss_prepare(body: PreparationInput):
        return preparation.start(body, settings()['model'])

    @app.post('/api/boss/preparations/{ident}/review')
    def review_screening(ident: str, body: ScreeningReview):
        from backend.agent.preparation import application_profile, validate_screening
        with store.tx() as db:
            row = store.get('boss_preparation', ident, db)
            if row.get('manual_review'):
                if row['manual_review'].get('decision', 'approve') != body.decision:
                    raise ValueError('该岗位已经审核，请勿重复变更审核结论')
                return row
            if row['status'] != 'rejected' or row.get('assessment', {}).get('grade') != '信息不足':
                raise ValueError('仅可审核信息不足的待确认岗位')
            job = store.get('boss_job', row['job_id'], db)
            if job.get('availability') == 'closed':
                raise ValueError('职位已关闭')
            if body.decision == 'approve':
                profile = application_profile(store, store.get('profile', row['profile_id'], db))
                conditions = {**JobPreferences.model_validate(profile.get('preferences') or {}).model_dump(), 'city': ''}
                validate_screening({**row, 'status': 'screened'}, job, profile, conditions)
            row['manual_review'] = {'confirmed_at': now(), 'original_assessment': row['assessment'], 'decision': body.decision}
            if body.decision == 'reject':
                from backend.services.jd_retention import clear_ineligible_jd
                feedback = save_feedback(store, row, job, body, db)
                row.update(status='rejected', phase='done', assessment={**row['assessment'], 'grade': '不匹配', 'reason': '人工拒绝' + ('：' + '、'.join(body.reasons) if body.reasons else '')})
                row['manual_review']['feedback_id'] = feedback['id'] if feedback else None
                store.put('boss_preparation', row, db)
                clear_ineligible_jd(store, job, db, 'manual_rejection')
                return row
            row['assessment'] = {**row['assessment'], 'grade': '可以尝试', 'reason': '人工审核通过。' + row['assessment'].get('reason', '')}
            row.update(status='screened', phase='done', error='', screen_only=True)
            return store.put('boss_preparation', row, db)

    class GreetingPreset(BaseModel):
        text: str = Field(default='', max_length=2000)
        instructions: str = Field(default='', max_length=800)

    @app.post('/api/boss/greeting-preset/save')
    def save_greeting_preset(body: GreetingPreset):
        with store.tx() as db:
            try:
                row = store.get('boss_greeting_preset', 'main', db)
            except KeyError:
                row = dict(id='main', text='', instructions='')
            row.update(body.model_dump(exclude_unset=True))
            return store.put('boss_greeting_preset', row, db)

    @app.post('/api/boss/greeting-preset/load')
    def load_greeting_preset():
        try:
            return store.get('boss_greeting_preset', 'main')
        except KeyError:
            return dict(text='', instructions='')

    @app.post('/api/boss/prepare-batch')
    def boss_prepare_batch(body: BatchPreparationInput):
        return preparation.start_batch(body, settings()['model'])

    @app.post('/api/boss/refresh')
    def boss_refresh():
        return boss.command('refresh')

    @app.post('/api/boss/read-current')
    def boss_read():
        return boss.command('read')

    class BossSearch(BaseModel):
        keyword: str=Field(min_length=1,max_length=100)

    @app.post('/api/boss/search')
    def boss_search(body: BossSearch):
        if not body.keyword.strip(): raise ValueError('请输入岗位关键词')
        return boss.command('search',{'keyword':body.keyword.strip()})

    class BossJobInput(BaseModel):
        job_id: str=Field(min_length=1,max_length=100)

    @app.post('/api/boss/open-job')
    def boss_job(body: BossJobInput):
        store.get('boss_job',body.job_id)
        return boss.command('open_job',body.model_dump())

    class BossPreview(BossJobInput):
        profile_id: str=Field(min_length=1,max_length=100)
        greeting_mode: Literal['manual','ai']='manual'
        manual_greeting: str=Field(default='',max_length=2000)

    @app.post('/api/boss/preview')
    def boss_preview(body: BossPreview):
        return create_preview(store,body,Analyzer(store,'deepseek',settings()['model']))

    # This build cannot dispatch real messages, even through a handcrafted request.
    @app.post('/api/boss/send')
    def boss_send():
        raise HTTPException(409,'真实发送尚未启用；请先确认测试岗位并完成发送适配验证')

    app.include_router(extension_router(bridge))
    app.include_router(salary_router(store))
    app.include_router(live_router(live))
    app.include_router(monitor_router(store, bridge))

    dist=ROOT/'frontend'/'dist'
    if dist.is_dir():
        app.mount('/',StaticFiles(directory=dist,html=True),name='ui')
    else:
        @app.get('/')
        def no_ui(): return {'message':'请先在 frontend 执行 npm install 和 npm run build，再重启服务'}
    return app


app=create_app()
