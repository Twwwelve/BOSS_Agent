"""Local image OCR and asynchronous resume text extraction."""
import json
import os
import subprocess
import sys
from functools import lru_cache
from pathlib import Path
from queue import Queue
from threading import Event, Lock, Thread
from uuid import uuid4


def uid():
    return uuid4().hex

class OCRUnavailable(RuntimeError):
    pass


class OCRText(str):
    def __new__(cls, text, blocks=None):
        result = super().__new__(cls, text)
        result.blocks = blocks or []
        return result


def _prepare_windows_worker():
    """Configure this OCR child only; never modify the server or shared DLL files."""
    if sys.platform != 'win32':
        return
    import ctypes

    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    # CREATE_NO_WINDOW does not suppress native-crash dialogs. Preserve existing flags.
    kernel32.SetErrorMode(kernel32.GetErrorMode() | 0x0001 | 0x0002)
    try:
        # Anaconda's application-local MSVCP140 can be too old for ONNX Runtime.
        # Restrict lookup to Windows' system directory, without changing global PATH.
        ctypes.WinDLL('msvcp140.dll', winmode=0x00000800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    except OSError:
        raise OCRUnavailable() from None


@lru_cache(maxsize=1)
def _engine():
    try:
        import rapidocr
        import onnxruntime

        models = Path(rapidocr.__file__).parent / 'models'
        paths = {'Det': models / 'PP-OCRv6_det_small.onnx', 'Cls': models / 'ch_ppocr_mobile_v2.0_cls_mobile.onnx',
                 'Rec': models / 'PP-OCRv6_rec_small.onnx'}
        if 'CPUExecutionProvider' not in onnxruntime.get_available_providers() or not all(p.is_file() for p in paths.values()):
            raise OCRUnavailable()
        # Explicit bundled paths keep recognition offline, even if a model file is missing.
        return rapidocr.RapidOCR(params={
            **{f'{stage}.model_path': str(path) for stage, path in paths.items()},
            'Global.log_level': 'critical',
            'EngineConfig.onnxruntime.intra_op_num_threads': 2,
            'EngineConfig.onnxruntime.inter_op_num_threads': 1,
        })
    except (ImportError, OSError, OCRUnavailable):
        raise OCRUnavailable() from None


_HEADINGS = {'个人简介', '个人信息', '教育经历', '教育背景', '工作经历', '实习经历', '项目经历', '校园经历',
             '专业技能', '技能特长', '荣誉奖项', '证书', '自我评价', 'profile', 'education', 'experience', 'skills', 'projects'}


def _layout(boxes, texts):
    # Distinguish actual two-column sections from school/date fragments on one row.
    if len(boxes) >= 6:
        left = min(float(x) for box in boxes for x, _ in box)
        right = max(float(x) for box in boxes for x, _ in box)
        middle = (left + right) / 2
        groups = [[(box, text) for box, text in zip(boxes, texts) if (min(float(x) for x, _ in box) < middle) == is_left] for is_left in (True, False)]
        has_heading = lambda group: any(text.strip('：: ').casefold() in _HEADINGS for _, text in group)
        crosses = any(min(float(x) for x, _ in box) < middle < max(float(x) for x, _ in box) for box in boxes)
        if not crosses and all(len(group) >= 3 and has_heading(group) for group in groups):
            return '\n\n'.join(_layout([box for box, _ in group], [text for _, text in group]) for group in groups)
    segments = []
    for box, text in zip(boxes, texts):
        if text := text.strip():
            top, bottom = min(float(y) for _, y in box), max(float(y) for _, y in box)
            segments.append(((top + bottom) / 2, min(float(x) for x, _ in box), max(1, bottom - top), text))
    rows = []
    for y, x, height, text in sorted(segments):
        if rows and abs(y - rows[-1][0]) < min(height, rows[-1][1]) * 0.55:
            rows[-1][2].append((x, text))
        else:
            rows.append((y, height, [(x, text)]))
    lines = []
    for index, (y, height, row) in enumerate(rows):
        text = '  '.join(part for _, part in sorted(row))
        heading = text.strip('：: ').casefold() in _HEADINGS
        if lines and (heading or y - rows[index - 1][0] > max(height, rows[index - 1][1]) * 2.4):
            lines.append('')
        lines.append(text)
    return '\n'.join(lines)


def _read_local_image(path):
    from PIL import Image, ImageOps

    with Image.open(path) as source:
        image = ImageOps.exif_transpose(source).convert('RGB')
        result = _engine()(image)
    if not result.txts:
        return ''
    if result.boxes is None:
        return '\n'.join(result.txts)
    blocks = [{'text': text, 'box': [[float(x), float(y)] for x, y in box], 'source': 'rapidocr'} for box, text in zip(result.boxes, result.txts)]
    return OCRText(_layout(result.boxes, result.txts), blocks)


def read_image(path):
    """A bounded subprocess keeps native OCR/DLL failures out of the web server."""
    env = {key: value for key, value in os.environ.items() if key.upper() != 'DEEPSEEK_API_KEY'}
    run = subprocess.run([sys.executable, '-I', '-B', str(Path(__file__).resolve()), str(path.resolve())],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding='utf-8', timeout=45,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), env=env)
    if run.returncode in (3, -1073741819, 3221225477):
        raise OCRUnavailable()
    if run.returncode:
        raise ValueError('文字识别失败')
    result = json.loads(run.stdout)
    return OCRText(result.get('text', ''), result.get('blocks', [])) if isinstance(result, dict) else result if isinstance(result, str) else ''


def _join_pages(parts):
    return '\n\n'.join(text.strip() for text in parts if text.strip())[:30000]


class ResumeOCR:
    def __init__(self, store):
        self.store = store
        self.queue = Queue()
        self.stopping = Event()
        self.lock = Lock()
        self.worker = None

    def create(self, profile, pages, replacing=False):
        pending = any(not page['text'].strip() for page in pages)
        text = _join_pages(page['text'] for page in pages)
        with self.store.tx() as db:
            if replacing:
                current = self.store.get('profile', profile['id'], db)
                if current.get('source') != 'UPLOAD':
                    raise ValueError('请为真实资料上传简历')
                self.store.put('profile_version', {**current, 'id': uid(), 'profile_id': current['id']}, db)
                profile = {**current, 'images': profile['images'], 'confirmed': False}
            profile.update(text=text, ocr_text=text, ocr_status='pending' if pending else 'ready', ocr_error='')
            profile['confirmed'] = False
            profile['ocr_status'] = 'pending'
            self.store.put('profile', profile, db)
            self.store.put('profile_ocr', {'id': profile['id'], 'pages': pages, 'auto_seed': True, 'generation': uid()}, db)
        self._schedule(profile['id'])
        return profile

    def mark_edited(self, ident, db):
        try:
            task = self.store.get('profile_ocr', ident, db)
        except KeyError:
            return
        if task['auto_seed']:
            self.store.put('profile_ocr', {**task, 'auto_seed': False}, db)

    def retry(self, ident, reparse=False):
        with self.store.tx() as db:
            profile = self.store.get('profile', ident, db)
            if profile.get('source') != 'UPLOAD' or (not reparse and profile.get('ocr_status') != 'failed') or profile.get('ocr_status') in ('pending', 'running'):
                raise ValueError('当前资料没有可重试的文字识别任务')
            try:
                task = self.store.get('profile_ocr', ident, db)
            except KeyError:
                task = {'id': ident, 'pages': [{'image_id': item['id'], 'text': ''} for item in profile['images']], 'auto_seed': not profile.get('confirmed')}
            if reparse:
                # A cached legacy summary is not an OCR result. Re-read every PNG.
                task = {**task, 'pages': [{'image_id': item['id'], 'text': '', 'originals': profile.get('originals', [])} for item in profile['images']]}
                self.store.put('profile_version', {**profile, 'id': uid(), 'profile_id': ident}, db)
            self.store.put('profile_ocr', {**task, 'generation': uid()}, db)
            profile.update(ocr_status='pending', ocr_error='')
            self.store.put('profile', profile, db)
        self._schedule(ident)
        return profile

    def recover(self):
        for profile in self.store.all('profile'):
            if profile.get('ocr_status') in ('pending', 'running'):
                profile.update(ocr_status='failed', ocr_error='文字识别被中断，可重试或手工补充')
                self.store.put('profile', profile)

    def backfill(self):
        """Add facts to legacy resumes without touching their manual fields or sends."""
        for profile in self.store.all('profile'):
            if profile.get('source') != 'UPLOAD' or profile.get('resume_facts') or not profile.get('images') or not profile.get('confirmed') or not profile.get('text', '').strip():
                continue
            if not all((self.store.root / 'assets' / item['id']).is_file() for item in profile['images']):
                continue
            with self.store.tx() as db:
                current = self.store.get('profile', profile['id'], db)
                if current.get('ocr_status') in ('pending', 'running'):
                    continue
                try:
                    task = self.store.get('profile_ocr', profile['id'], db)
                    if not all(page.get('text') for page in task['pages']):
                        raise KeyError()
                except KeyError:
                    task = {'id': current['id'], 'pages': [{'image_id': current['images'][0]['id'], 'text': current['text'], 'source': 'legacy_text'}]}
                fields = set(current.get('manual_fields', []))
                fields.update(field for field in ('education', 'skills', 'projects') if current.get(field))
                current.update(manual_fields=sorted(fields), ocr_status='pending')
                self.store.put('profile', current, db)
                self.store.put('profile_ocr', {**task, 'auto_seed': False, 'generation': uid()}, db)
            self._schedule(current['id'])

    def shutdown(self):
        with self.lock:
            self.stopping.set()
            self.queue.put(None)

    def _schedule(self, ident):
        with self.lock:
            if not self.stopping.is_set():
                if self.worker is None or not self.worker.is_alive():
                    worker = Thread(target=self._work, name='resume-ocr', daemon=True)
                    try:
                        worker.start()
                    except RuntimeError:
                        worker = None
                    self.worker = worker
                if self.worker is not None:
                    self.queue.put(ident)
                    return
        with self.store.tx() as db:
            profile = self.store.get('profile', ident, db)
            profile.update(ocr_status='failed', ocr_error='无法启动文字识别，可重试或手工补充')
            self.store.put('profile', profile, db)

    def _work(self):
        while not self.stopping.is_set():
            ident = self.queue.get()
            if ident is None or self.stopping.is_set():
                return
            self._extract(ident)

    def _extract(self, ident):
        from backend.services.resume_facts import extract_facts, apply_facts
        with self.store.tx() as db:
            task = self.store.get('profile_ocr', ident, db)
            profile = self.store.get('profile', ident, db)
            if profile.get('ocr_status') != 'pending':
                return
            profile.update(ocr_status='running', ocr_error='')
            self.store.put('profile', profile, db)

        parts, failed_pages = [], 0
        unavailable = False
        assets = (self.store.root / 'assets').resolve()
        for page in task['pages']:
            if self.stopping.is_set():
                return
            text = page['text']
            if not text and not unavailable:
                try:
                    path = (assets / page['image_id']).resolve()
                    if path.parent != assets:
                        raise ValueError()
                    extracted = read_image(path)
                    page['blocks'] = getattr(extracted, 'blocks', [])
                    text = extracted.strip()
                except (OCRUnavailable, ImportError):
                    unavailable = True
                except Exception:
                    pass
            failed_pages += not bool(text)
            parts.append(text)
            page['text'] = text
        text = _join_pages(parts)
        facts = extract_facts(self.store, text) if text else None
        if facts:
            for fact in ([facts['education']] if facts.get('education') else []) + facts['skills'] + facts['projects']:
                fact['sources'] = []
                for page_index, page in enumerate(task['pages']):
                    for block_index, block in enumerate(page.get('blocks', [])):
                        block_text = block.get('text', '').strip()
                        if block_text and (block_text in fact['quote'] or fact['quote'] in block_text):
                            fact['sources'].append({'page': page_index + 1, 'block': block_index})
        error = ''
        if unavailable:
            error = '本地文字识别组件不可用。请运行 setup.ps1 后重试，也可手工补充'
        elif failed_pages:
            error = f'有 {failed_pages} 页未识别出文字。原图已保留，可重试或手工补充'
        with self.store.tx() as db:
            if self.stopping.is_set():
                return
            profile = self.store.get('profile', ident, db)
            latest = self.store.get('profile_ocr', ident, db)
            if latest.get('generation') != task.get('generation'):
                return  # A replaced resume owns a new OCR generation.
            profile.update(ocr_text=text, ocr_status='failed' if error else 'ready', ocr_error=error)
            if facts and not error:
                apply_facts(profile, text, facts, latest['auto_seed'])
                if latest['auto_seed']:
                    profile['confirmed'] = True
                if profile.get('name') in ('待确认简历', '新简历'):
                    profile['name'] = (profile.get('images', [{}])[0].get('name', '简历').rsplit('.', 1)[0])
            profile['originals'] = task['pages'][0].get('originals', []) if task['pages'] else []
            profile['resume_layout'] = {'version': 1, 'pages': [{'page': None if page.get('source') == 'legacy_text' else index + 1, 'text': page['text'], 'blocks': page.get('blocks', [])} for index, page in enumerate(task['pages'])], 'markdown': text}
            self.store.put('profile', profile, db)
            self.store.put('profile_ocr', {**latest, 'pages': task['pages']}, db)


if __name__ == '__main__':
    try:
        _prepare_windows_worker()
        extracted = _read_local_image(Path(sys.argv[1]))
        print(json.dumps({'text': str(extracted)[:30000], 'blocks': getattr(extracted, 'blocks', [])}))
    except OCRUnavailable:
        sys.exit(3)
    except Exception:
        sys.exit(1)
