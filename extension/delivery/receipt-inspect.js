// Read-only diagnostics: no uploader, editor, click or receipt mutation.
export async function inspectReceiptPage(doc = document) {
  const visible = node => !!node?.getClientRects().length && !node.closest('[hidden], [aria-hidden="true"]');
  const rows = [...doc.querySelectorAll('.message-item.item-myself, .message-item.myself, .message-mine, .chat-message.mine')].filter(visible);
  const textRows = rows.filter(row => row.querySelector('.text-content'));
  const timed = textRows.filter(row => row.hasAttribute('data-message-time') || row.querySelector('time[datetime]'));
  const identified = textRows.filter(row => row.hasAttribute('data-message-id') || row.hasAttribute('data-msg-id') || /^(?:msg|message)[-_]/.test(row.id));
  const notes = [`文字时间标识:${timed.length}/${textRows.length}，消息标识:${identified.length}/${textRows.length}`];
  const images = rows.flatMap(row => [...row.querySelectorAll('.message-content img, .msg-content img, .image-content img, .message-image img, .message-img img')]
    .filter(img => visible(img) && !img.closest('.avatar, .emoji, .emoticon, .message-avatar'))).slice(-3);
  for (let index = 0; index < images.length; index++) {
    const img = images[index];
    let code = '不支持的图片链接';
    try {
      const url = new URL(img.currentSrc || img.getAttribute('src') || '');
      const keys = [...url.searchParams.keys()].filter(key => /^[a-zA-Z0-9_-]{1,40}$/.test(key)).slice(0, 10);
      notes.push(`图片${index + 1}结构:${Number(img.naturalWidth) || 0}x${Number(img.naturalHeight) || 0}，参数:${keys.join(',') || '无'}`);
      if (/^[a-z0-9.-]{1,150}$/i.test(url.hostname) && !url.username && !url.password)
        code = `不支持的图片来源:${url.protocol}//${url.hostname}`;
      const allowed = ['https://www.zhipin.com', 'https://img.bosszhipin.com', 'https://imgaz.bosszhipin.com'].includes(url.origin) &&
        !url.username && !url.password && !url.hash;
      if (allowed) {
        if (!/\.(?:jpe?g|png|gif|webp)$/i.test(url.pathname)) code = '图片链接缺少已支持的格式后缀';
        else {
          code = '请求失败（可能是网络或跨域限制）';
          const response = await fetch(url.href, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(2500) });
          code = !response.ok ? `HTTP ${response.status}`
            : !/^image\/(?:png|jpe?g|gif|webp)(?:;|$)/i.test(response.headers.get('content-type') || '') ? '响应类型不是支持的图片'
              : '图片响应可读取';
          if (code === '图片响应可读取' && response.body) {
            code = '图片内容读取失败';
            const reader = response.body.getReader(), chunks = [];
            let length = 0;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                length += value.byteLength;
                if (length > 20 * 1024 * 1024) { await reader.cancel(); code = '图片超过读取上限'; break; }
                chunks.push(value);
              }
            } finally { reader.releaseLock(); }
            if (code !== '图片超过读取上限') {
              const bytes = new Uint8Array(length);
              let offset = 0;
              for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
              const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
                .map(value => value.toString(16).padStart(2, '0')).join('');
              code = `图片响应可读取，sha256:${hash}`;
              if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function') {
                const bitmap = await createImageBitmap(new Blob([bytes]));
                try {
                  if (bitmap.width * bitmap.height <= 16000000) {
                    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
                    const context = canvas.getContext('2d');
                    context.drawImage(bitmap, 0, 0);
                    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
                    const pixelHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))]
                      .map(value => value.toString(16).padStart(2, '0')).join('');
                    code += `，pixels:${pixelHash}`;
                  }
                } finally { bitmap.close(); }
              }
            }
          } else await response.body?.cancel();
        }
      }
    } catch { /* Keep the bounded diagnostic; never return a private image URL. */ }
    notes.push(`图片${index + 1}:${code}`);
  }
  if (!images.length) notes.push('当前页面没有可见的本人图片消息');
  return notes;
}
