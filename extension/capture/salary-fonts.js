// Executed in the page's isolated world: render only the public salary font.
// No screenshots, network interception, page variables or hard-coded digit map.
export async function sampleSalaryFonts(requests) {
  const samples = [];
  for (const request of requests.slice(0, 2)) {
    try {
      const [family, weight, style] = JSON.parse(request.style);
      if (!family || family.length > 500) continue;
      let chars = [...new Set([...request.raw].filter(char => /[\uE000-\uF8FF]/u.test(char)))].sort();
      // Include the complete codepoint block, NOT an assumed numerical mapping.
      if (chars.every(char => char >= '\ue031' && char <= '\ue03a')) chars = Array.from({ length: 10 }, (_, i) => String.fromCharCode(0xe031 + i));
      else if (chars.every(char => char >= '\ue8f0' && char <= '\ue8f9')) chars = Array.from({ length: 10 }, (_, i) => String.fromCharCode(0xe8f0 + i));
      if (!chars.length || chars.length > 10) continue;
      const font = `${style || 'normal'} ${weight || '400'} 48px ${family}`;
      await Promise.race([document.fonts.load(font, chars.join('')), new Promise((_, reject) => setTimeout(() => reject(new Error('font timeout')), 4000))]);
      const canvas = document.createElement('canvas'); canvas.width = 80 * chars.length; canvas.height = 110;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = '#111';
      for (let i = 0; i < chars.length; i++) {
        ctx.font = font; ctx.fillText(chars[i], i * 80 + 40, 65);
        ctx.font = '12px monospace'; ctx.fillText(chars[i].codePointAt(0).toString(16).toUpperCase(), i * 80 + 40, 95);
      }
      const png = canvas.toDataURL('image/png');
      const bytes = Uint8Array.from(atob(png.split(',')[1]), char => char.charCodeAt(0));
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const id = [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      samples.push({ style: request.style, id, chars: chars.join(''), png });
    } catch { /* Unavailable font remains explicitly unrecognized; never guess. */ }
  }
  return samples;
}

export function attachSalaryFonts(data, samples) {
  const fonts = new Map(samples.map(sample => [sample.style, sample]));
  return { ...data, jobs: data.jobs.map(({ _salary_style, ...job }) => ({ ...job,
    ...(_salary_style ? { salary_font: fonts.get(_salary_style)?.id || '' } : {}) })),
    salary_fonts: samples.map(({ style, ...sample }) => sample) };
}
