"""Validate resume uploads and produce ordered, immutable PNG assets."""
import hashlib
from io import BytesIO
from pathlib import Path

from fastapi import HTTPException
from PIL import Image, ImageOps
from pypdf import PdfReader
import pypdfium2 as pdfium

from backend.persistence.storage import uid


def normalize_legacy_images(images, assets):
    """An explicit save upgrades old JPEGs; historical assets remain immutable."""
    normalized, created = [], []
    try:
        for item in images:
            if Path(item['id']).suffix.lower() == '.png':
                normalized.append(item)
                continue
            source = (assets / item['id']).resolve()
            if source.parent != assets.resolve():
                raise ValueError('简历图片路径无效')
            image_id = uid() + '.png'
            target = assets / image_id
            created.append(target)
            with Image.open(source) as picture:
                if picture.width * picture.height > 20_000_000:
                    raise ValueError('简历图片尺寸过大')
                converted = ImageOps.exif_transpose(picture).convert('RGB')
                converted.info.clear()
                converted.save(target, format='PNG')
            if target.stat().st_size > 20 * 1024 * 1024:
                raise ValueError('转换后的单张图片超过 20MB，请重新上传')
            normalized.append({'id': image_id, 'name': Path(item.get('name') or '简历').stem + '.png', 'url': f'/api/assets/{image_id}', 'conversion': {'source': {**item, 'sha256': hashlib.sha256(source.read_bytes()).hexdigest()}, 'png_sha256': hashlib.sha256(target.read_bytes()).hexdigest()}})
        return normalized
    except Exception:
        for target in created:
            target.unlink(missing_ok=True)
        raise ValueError('简历图片无法转换为 PNG，请替换文件后重试') from None


async def normalize_resume_files(files, assets):
    if not 1 <= len(files) <= 8:
        raise ValueError('一次上传 1 至 8 个文件')
    images, pages, created = [], [], []
    originals = []

    def save_png(picture, name, text=''):
        if len(images) >= 8:
            raise ValueError('简历图片合计不能超过 8 张')
        image_id = uid() + '.png'
        target = assets / image_id
        created.append(target)
        if picture.mode not in ('1', 'L', 'LA', 'P', 'RGB', 'RGBA', 'I', 'I;16'):
            picture = picture.convert('RGB')
        picture.save(target, format='PNG')
        if target.stat().st_size > 20 * 1024 * 1024:
            raise ValueError('转换后的单张图片超过 20MB，请压缩后上传')
        images.append({'id': image_id, 'name': name, 'url': f'/api/assets/{image_id}'})
        pages.append({'image_id': image_id, 'text': text})

    try:
        for file in files:
            content = await file.read(20 * 1024 * 1024 + 1)
            if len(content) > 20 * 1024 * 1024:
                raise ValueError('单个文件不能超过 20MB')
            filename = Path((file.filename or '').replace('\\', '/')).name
            suffix = Path(filename).suffix.lower()
            stem = Path(filename).stem[:100] or '简历'
            if suffix not in ('.png', '.jpg', '.jpeg', '.pdf'):
                raise ValueError('只支持 JPG、PNG、PDF')
            source_id = uid() + suffix
            source_path = assets / source_id
            source_path.write_bytes(content)
            created.append(source_path)
            originals.append({'id': source_id, 'name': filename, 'sha256': hashlib.sha256(content).hexdigest()})
            if suffix == '.pdf':
                reader = PdfReader(BytesIO(content))
                if reader.is_encrypted or not 1 <= len(reader.pages) <= 8:
                    raise ValueError('PDF 必须未加密，且为 1 至 8 页')
                if len(images) + len(reader.pages) > 8:
                    raise ValueError('简历图片合计不能超过 8 张')
                with pdfium.PdfDocument(content) as pdf:
                    for index in range(len(pdf)):
                        blocks = []
                        try:
                            def visitor(value, cm, tm, font, size):
                                if value.strip():
                                    blocks.append({'text': value.strip(), 'position': [float(tm[4]), float(tm[5])], 'font_size': float(size), 'source': 'pdf_native'})
                            text = (reader.pages[index].extract_text(visitor_text=visitor) or '').strip()[:30000]
                            if text.count('\ufffd') > max(1, len(text) * 0.05):
                                text = ''
                        except Exception:
                            text = ''
                        page = pdf[index]
                        bitmap = None
                        try:
                            if page.get_width() * page.get_height() * 4 > 20_000_000:
                                raise ValueError('PDF 页面尺寸过大，请重新上传')
                            bitmap = page.render(scale=2)
                            save_png(bitmap.to_pil(), f'{stem}-{index + 1:02d}.png', text)
                            pages[-1]['blocks'] = blocks if text else []
                        finally:
                            if bitmap is not None:
                                bitmap.close()
                            page.close()
            else:
                with Image.open(BytesIO(content)) as picture:
                    if picture.format not in ('PNG', 'JPEG') or picture.width * picture.height > 20_000_000:
                        raise ValueError('图片格式或尺寸不支持')
                    picture.verify()
                with Image.open(BytesIO(content)) as picture:
                    # Bake EXIF orientation into pixels and strip camera metadata.
                    oriented = ImageOps.exif_transpose(picture)
                    oriented.info.clear()
                    save_png(oriented, f'{stem}.png')
        for page in pages:
            page['originals'] = originals
        return images, pages
    except Exception as exc:
        for target in created:
            target.unlink(missing_ok=True)
        if isinstance(exc, ValueError):
            raise
        raise HTTPException(400, '文件无法解析，请检查文件完整性或改用图片上传') from None
