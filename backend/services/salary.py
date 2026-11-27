"""Font-bound salary decoding. Unknown private-use digits are never guessed."""
import base64
import hashlib
import json
import re
from io import BytesIO

from fastapi import APIRouter
from fastapi.responses import Response
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field

from backend.persistence.storage import now

ENCODED = re.compile(r'[\ue000-\uf8ff]')


class SalaryFont(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: str = Field(pattern=r'^[a-f0-9]{64}$')
    chars: str = Field(min_length=1, max_length=10)
    png: str = Field(max_length=150000)


def save_fonts(store, samples, db):
    for sample in samples:
        if len(set(sample.chars)) != len(sample.chars) or any(not ENCODED.fullmatch(char) for char in sample.chars):
            raise ValueError('薪资字形字符不合法')
        try:
            prefix, encoded = sample.png.split(',', 1)
            if prefix != 'data:image/png;base64':
                raise ValueError()
            raw = base64.b64decode(encoded, validate=True)
            if hashlib.sha256(raw).hexdigest() != sample.id:
                raise ValueError()
            with Image.open(BytesIO(raw)) as image:
                if image.format != 'PNG' or image.width != 80 * len(sample.chars) or image.height != 110:
                    raise ValueError()
                image.verify()
        except Exception as exc:
            raise ValueError('薪资字形图片校验失败') from exc
        try:
            previous = store.get('salary_font', sample.id, db)
        except KeyError:
            previous = {}
        if previous and previous['chars'] != sample.chars:
            raise ValueError('字形图片与字符顺序不一致')
        store.put('salary_font', {**sample.model_dump(), 'digits': previous.get('digits', ''),
                                 'verified_at': previous.get('verified_at', ''), 'read_at': now()}, db)


def normalize_salary(store, row, db):
    raw = row.get('salary_raw', row.get('salary', ''))
    if not ENCODED.search(raw):
        return {**row, 'salary': raw, 'salary_raw': raw, 'salary_font': '', 'salary_status': 'plain' if raw else 'missing'}
    font_id = row.get('salary_font', '')
    try:
        font = store.get('salary_font', font_id, db)
    except KeyError:
        font = {}
    mapping = dict(zip(font.get('chars', ''), font.get('digits', '')))
    salary = ''.join(mapping.get(char, char) for char in raw)
    pending = bool(ENCODED.search(salary))
    return {**row, 'salary': '' if pending else salary, 'salary_raw': raw,
            'salary_font': font_id, 'salary_status': 'pending' if pending else 'verified'}


def salary_router(store):
    router = APIRouter(prefix='/api/salary')

    @router.get('/fonts')
    def fonts():
        return [{key: font[key] for key in ('id', 'chars', 'digits', 'verified_at')} |
                {'url': '/api/salary/fonts/' + font['id'] + '/image'} for font in store.all('salary_font')]

    @router.get('/fonts/{ident}/image')
    def image(ident: str):
        font = store.get('salary_font', ident)
        return Response(base64.b64decode(font['png'].split(',', 1)[1]), media_type='image/png')

    class Calibration(BaseModel):
        model_config = ConfigDict(extra='forbid')
        digits: str = Field(min_length=1, max_length=10, pattern=r'^[0-9]+$')

    @router.post('/fonts/{ident}')
    def calibrate(ident: str, body: Calibration):
        with store.tx() as db:
            font = store.get('salary_font', ident, db)
            if len(body.digits) != len(font['chars']) or len(set(body.digits)) != len(body.digits):
                raise ValueError('请按图片顺序填写数字，每个数字只能出现一次')
            font.update(digits=body.digits, verified_at=now())
            store.put('salary_font', font, db)
            rows = [json.loads(record[0]) for record in db.execute("SELECT body FROM objects WHERE kind='boss_job'")]
            changed = 0
            for row in rows:
                if row.get('salary_font') == ident:
                    store.put('boss_job', normalize_salary(store, row, db), db)
                    changed += 1
        return {'updated': changed}

    return router
