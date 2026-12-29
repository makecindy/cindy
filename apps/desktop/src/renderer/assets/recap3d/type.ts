import type { RecapScene } from '../../components/settings/usage/yearRecap';

export function compose(
  c: CanvasRenderingContext2D,
  theme: 'pulse' | 'prism' | 'lanterns',
  frame: RecapScene,
  w: number,
  page: number,
  ms: number,
  source: string,
  logo: HTMLImageElement,
  pages = 5,
) {
  const sprint = theme === 'pulse',
    metal = theme === 'prism',
    wide = w > 400;
  const white = '#fffdf8',
    ink = '#231a49',
    aqua = '#7dfffc',
    gold = '#ffdb94';
  const text = metal ? ink : white;
  const accent = sprint ? aqua : metal ? '#5138ce' : gold;
  const serif = '"Times New Roman",Georgia,"Songti SC","Noto Serif CJK SC",serif';
  const sans = 'Inter,system-ui,sans-serif';
  const pad = wide ? 40 : 24;
  const ease = (x: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
  const intro = page === 0 ? 1 : ease(ms / 650);
  const out = frame.stats ? 0 : ease((ms - 3640) / 360);
  const life = intro * (1 - out);
  const progress = ms / 4000;
  const label = (
    s: string,
    x: number,
    y: number,
    max: number,
    size: number,
    font: string,
    color: string,
    align: CanvasTextAlign = 'left',
  ) => {
    c.fillStyle = color;
    c.textAlign = align;
    c.font = font.replace('@', size + 'px');
    c.fillText(s, x, y, max);
  };
  const small = '600 @ ' + sans;
  const caption = '700 @ ' + serif;
  const mono = 'bold @ ui-monospace,monospace';
  const [digits, unit] = frame.value.match(/^([\d.,\u00A0\u202f]+)\s*(.*)$/u)?.slice(1) ?? [frame.value, ''];
  const shade = c.createLinearGradient(0, 0, 0, 500);
  if (sprint) {
    const vignette = c.createRadialGradient(w / 2, 244, 12, w / 2, 244, wide ? 355 : 228);
    vignette.addColorStop(0, '#030415ff');
    vignette.addColorStop(0.52, '#020412d7');
    vignette.addColorStop(1, '#02041200');
    c.fillStyle = vignette;
    c.fillRect(0, 0, w, 500);
    shade.addColorStop(0, '#000214ba');
    shade.addColorStop(0.18, '#00021400');
    shade.addColorStop(0.67, '#00021400');
    shade.addColorStop(1, '#000214dd');
  } else if (metal) {
    if (wide) {
      const fade = c.createLinearGradient(0, 0, 470, 0);
      fade.addColorStop(0, '#edeaff');
      fade.addColorStop(0.58, '#edeaffeb');
      fade.addColorStop(1, '#edeaff00');
      c.fillStyle = fade;
      c.fillRect(0, 0, w, 500);
    }
    shade.addColorStop(0, '#f2eefffa');
    shade.addColorStop(0.1, '#eeeaff88');
    shade.addColorStop(0.17, '#f9f7ff00');
    shade.addColorStop(0.43, '#f9f7ff00');
    shade.addColorStop(0.67, wide ? '#f9f7ff00' : '#fff6f2ea');
    shade.addColorStop(1, '#fff5f2');
  } else {
    shade.addColorStop(0, '#020920b8');
    shade.addColorStop(0.28, '#060a25a1');
    shade.addColorStop(0.58, '#060a2500');
    shade.addColorStop(0.8, '#060a2500');
    shade.addColorStop(1, '#060919e3');
  }
  c.fillStyle = shade;
  c.fillRect(0, 0, w, 500);
  if (logo.naturalWidth) c.drawImage(logo, pad, 21, 62, 21.2);
  if (sprint) {
    c.save();
    c.translate(w - pad - 76, 24);
    c.transform(1, 0, -0.32, 1, 0, 0);
    const bars = 13;
    const filled = Math.floor((page + progress) * (bars / pages)) + 1;
    for (let i = 0; i < bars; i++) {
      c.fillStyle = i < filled ? aqua : '#ffffff68';
      c.fillRect(i * 6, 0, 4, 11);
    }
    c.restore();
  } else if (metal) {
    c.shadowColor = '#fffbff';
    c.shadowBlur = 9;
    label(
      'Nº ' + String(page + 1).padStart(2, '0') + '   /   ' + String(pages).padStart(2, '0'),
      w - pad,
      38,
      108,
      13,
      'italic @ ' + serif,
      ink,
      'right',
    );
    c.shadowBlur = 0;
  } else {
    c.strokeStyle = gold;
    c.lineWidth = 0.8;
    c.beginPath();
    c.arc(w - pad - 12, 35, 11, 0, Math.PI * 2);
    c.stroke();
    label(
      ['一', '二', '三', '四', '五', '六', '七', '八'][page] ?? String(page + 1),
      w - pad - 12,
      40,
      18,
      14,
      caption,
      gold,
      'center',
    );
  }
  c.save();
  c.globalAlpha = life;
  if (sprint) {
    c.translate(w / 2, 247);
    const zoom = 0.46 + 0.54 * intro + 0.96 * out + 0.045 * progress;
    c.scale(zoom, zoom);
    c.shadowColor = '#040516';
    c.shadowBlur = 10;
    const box = wide ? 505 : 336;
    label(frame.title, 0, -68, box, 19, small, aqua, 'center');
    c.transform(1, 0, -0.14, 1, 0, 0);
    label(digits, 1, 15, box, wide ? 108 : 86, '950 @ ' + sans, white, 'center');
    c.transform(1, 0, 0.14, 1, 0, 0);
    label(unit, 0, 49, box, 23, small, aqua, 'center');
    if (!frame.stats) label(frame.note, 0, 88, box, 16, small, white, 'center');
  } else if (metal) {
    const y = wide ? 260 : 389;
    c.translate(pad - 2 - (1 - intro) * 85 + out * 60, 0);
    label(frame.title, 2, y - 68, 319, 17, small, accent);
    const max = wide ? 349 : 317;
    const numeralPx = digits.length > 6 ? 68 : 88;
    c.font = 'italic ' + numeralPx + 'px ' + serif;
    const unitSize = unit.length > 4 ? 18 : 28;
    const reserved = unit ? Math.min(123, unit.length * unitSize * 0.68 + 10) : 0;
    const span = Math.min(max - reserved + 18, c.measureText(digits).width);
    label(digits, -2, y, span, numeralPx, 'italic @ ' + serif, text);
    label(unit, span + 8, y - 2, wide ? 346 - span : 340 - span, unitSize, small, accent);
    if (!frame.stats) label(frame.note, 3, y + 33, 336, 15, small, text);
  } else {
    c.shadowColor = '#090824';
    c.shadowBlur = 16;
    const x = wide ? 246 : w / 2;
    c.translate(x, 17 * (1 - intro) - out * 24);
    label(frame.title, 0, 93, 340, 19, caption, gold, 'center');
    label(digits, 0, 164, wide ? 401 : 334, 77, '@ ' + serif, white, 'center');
    label(unit, 0, 199, 322, 23, caption, gold, 'center');
    if (!frame.stats) label(frame.note, 0, 231, 358, 16, caption, white, 'center');
  }
  c.restore();
  if (frame.stats) {
    c.save();
    const span = wide ? (metal ? 359 : 480) : w - 2 * pad;
    const x = wide && metal ? pad : (w - span) / 2;
    const top = metal ? (wide ? 316 : 426) : 421;
    if (!metal) {
      c.fillStyle = '#050b23ae';
      c.fillRect(0, top - 29, w, 64);
    }
    frame.stats.forEach(([name, value], i) => {
      c.globalAlpha = ease((ms - 90 * i) / 430);
      const middle = x + span * [0.14, 0.485, 0.842][i];
      label(value, middle, top, span * 0.3, 18, small, text, 'center');
      label(name, middle, top + 19, span * 0.31, 12, small, accent, 'center');
    });
    c.restore();
  }
  c.globalAlpha = 0.94;
  label(
    source,
    sprint ? w / 2 : pad,
    479,
    w - 2 * pad,
    wide ? 13 : 11.8,
    sprint ? mono : small,
    text,
    sprint ? 'center' : 'left',
  );
}
