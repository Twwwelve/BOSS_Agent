import hashlib
import os
import subprocess
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import keyring
from fastapi import FastAPI, UploadFile, File, HTTPException, Request
from fastapi.responses import JSONResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware
from PIL import Image, ImageDraw
from pydantic import BaseModel, Field
from pypdf import PdfReader
import pypdfium2 as pdfium

from backend.storage import Store, uid, now
from backend.models import TaskConfig
from backend.workflow import Engine
from backend.adapters import fixture_jobs, MockAdapter
from backend.ai import Analyzer, get_key, SERVICE
from backend.notifications import toast

ROOT=Path(__file__).resolve().parent.parent


def create_app(data_dir=None):
    store=Store(data_dir or os.environ.get('BOSS_AGENT_DATA', ROOT/'data'))
    assets=store.root/'assets'
    assets.mkdir(exist_ok=True)
    engine=Engine(store)

    @asynccontextmanager
    async def lifespan(app):
        store.recover()
        yield
        engine.shutdown()

    app=FastAPI(title='BOSS Agent 本地演示版', lifespan=lifespan)
    app.state.store, app.state.engine = store, engine
    app.add_middleware(TrustedHostMiddleware,allowed_hosts=['127.0.0.1','localhost','testserver'])

    @app.middleware('http')
    async def local_request_guard(request: Request, call_next):
        if request.method not in ('GET','HEAD','OPTIONS'):
            if request.headers.get('x-requested-with')!='BossAgent':
                return JSONResponse({'detail':'请求缺少本地应用标识'},status_code=403)
            origin=request.headers.get('origin')
            if origin and (urlsplit(origin).hostname not in ('127.0.0.1','localhost','testserver') or urlsplit(origin).port not in (8765,5173,None)):
                return JSONResponse({'detail':'不允许跨站操作'},status_code=403)
        response=await call_next(request)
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
        try: return store.get('settings','main')
        except KeyError: return {'id':'main','model':'deepseek-flash'}

    @app.get('/api/state')
    def state():
        return dict(profiles=store.all('profile'),tasks=store.all('task'),deliveries=store.deliveries(),
            actions=[{k:v for k,v in a.items() if k!='payload'} for a in store.actions()],events=store.all('event'),
            calls=store.all('call')[:100],settings={**settings(),'has_key':bool(get_key())},
            capabilities={'real_send':False,'browser':True},active_task=engine.active_task)

    class SettingsInput(BaseModel):
        model: str=Field(default='deepseek-flash',min_length=1,max_length=100)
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
            education=2,images=images,confirmed=True,source='DEMO'))

    @app.post('/api/profiles/upload')
    async def upload(files: list[UploadFile]=File(...)):
        if not 1<=len(files)<=8:
            raise ValueError('一次上传 1 至 8 个文件')
        images,texts,created=[],[],[]
        try:
            for file in files:
                content=await file.read(20*1024*1024+1)
                if len(content)>20*1024*1024:
                    raise ValueError('单个文件不能超过 20MB')
                suffix=Path(file.filename or '').suffix.lower()
                if suffix not in ('.png','.jpg','.jpeg','.pdf'):
                    raise ValueError('只支持 JPG、PNG、PDF')
                fid=uid()+suffix
                location=assets/fid
                location.write_bytes(content)
                created.append(location)
                if suffix=='.pdf':
                    reader=PdfReader(location)
                    if reader.is_encrypted or not 1<=len(reader.pages)<=8:
                        raise ValueError('PDF 必须未加密，且为 1 至 8 页')
                    texts.extend(page.extract_text() or '' for page in reader.pages)
                    with pdfium.PdfDocument(str(location)) as pdf:
                        for i in range(len(pdf)):
                            page=pdf[i]
                            if page.get_width()*page.get_height()*4>20_000_000:
                                page.close()
                                raise ValueError('PDF 页面尺寸过大，请重新上传')
                            image_id=uid()+'.png'
                            bitmap=page.render(scale=2)
                            bitmap.to_pil().save(assets/image_id)
                            bitmap.close(); page.close()
                            created.append(assets/image_id)
                            images.append({'id':image_id,'name':f'{file.filename} 第{i+1}页','url':f'/api/assets/{image_id}'})
                else:
                    with Image.open(location) as im:
                        if im.format not in ('PNG','JPEG') or im.width*im.height>20_000_000:
                            raise ValueError('图片格式或尺寸不支持')
                        im.verify()
                    images.append({'id':fid,'name':file.filename,'url':f'/api/assets/{fid}'})
            if len(images)>8:
                raise ValueError('简历图片合计不能超过 8 张')
            return store.put('profile',dict(id=uid(),name='待确认简历',text='\n'.join(texts)[:30000],education=0,
                images=images,confirmed=False,source='UPLOAD'))
        except Exception as exc:
            for item in created:
                item.unlink(missing_ok=True)
            if isinstance(exc,ValueError): raise
            raise HTTPException(400,'文件无法解析，请检查文件完整性或改用图片上传')

    class ProfileUpdate(BaseModel):
        name: str=Field(min_length=1,max_length=100)
        text: str=Field(min_length=1,max_length=30000)
        confirmed: bool
        education: int=Field(default=0,ge=0,le=4)

    @app.put('/api/profiles/{ident}')
    def confirm(ident: str, body: ProfileUpdate):
        profile=store.get('profile',ident)
        profile.update(body.model_dump())
        if not body.text.strip(): raise ValueError('请填写并确认真实资料文本')
        return store.put('profile',profile)

    @app.get('/api/assets/{ident}')
    def asset(ident: str):
        if Path(ident).name!=ident or not all(c.isalnum() or c=='.' for c in ident):
            raise HTTPException(404)
        target=assets/ident
        if not target.is_file(): raise HTTPException(404)
        return FileResponse(target)

    @app.post('/api/tasks')
    def task_create(body: TaskConfig):
        profile=store.get('profile',body.profile_id)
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
        proc=getattr(app.state,'browser_proc',None)
        if proc and proc.poll() is None: return {'status':'already_open'}
        log=open(store.root/'browser.log','a',encoding='utf-8')
        try:
            app.state.browser_proc=subprocess.Popen([sys.executable,'-m','backend.browser_session',str(store.root)],cwd=ROOT,
                stdout=log,stderr=log,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        finally: log.close()
        return {'status':'opening','note':'仅打开专用浏览器供人工扫码；真实岗位读取和发送尚未接入'}

    dist=ROOT/'frontend'/'dist'
    if dist.is_dir():
        app.mount('/',StaticFiles(directory=dist,html=True),name='ui')
    else:
        @app.get('/')
        def no_ui(): return {'message':'请先在 frontend 执行 npm install 和 npm run build，再重启服务'}
    return app


app=create_app()
