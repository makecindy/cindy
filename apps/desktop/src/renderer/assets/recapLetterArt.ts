import type { Brush } from './recapCharts';
import type { RecapLetter } from '../components/settings/usage/recapLetter';
import { ease } from './recapPalette';

export function drawLetter(b: Brush, letter: RecapLetter, ms: number) {
  const { c, w, theme, paper, muted, accent, line, rect } = b;
  const wide = w > 400;
  const margin = wide ? 44 : 22;
  const width = w - margin * 2;
  const right = w - margin;
  const serif = theme === 'lanterns' || theme === 'mountains' || theme === 'prism';
  const reveal = (step: number) => ease((ms - 80 - step * 230) / 480);
  const enter = (step: number) => {
    const progress = reveal(step);
    c.save();
    c.globalAlpha *= progress;
    c.translate(0, 7 * (1 - progress));
  };
  function write(
    text: string,
    x: number,
    y: number,
    size: number,
    weight: number,
    color: string,
    align: CanvasTextAlign = 'left',
    display = false,
  ) {
    const italic = display && (theme === 'pulse' || theme === 'prism') ? 'italic ' : '';
    const face = display && serif ? 'Georgia,"Songti SC",serif' : 'Inter,system-ui,sans-serif';
    const font = (px: number) => italic + weight + ' ' + px + 'px ' + face;
    c.font = font(size);
    c.fillStyle = color;
    c.textAlign = align;
    const measured = c.measureText(text).width;
    if (measured > width) c.font = font(Math.max(size * 0.72, (size * width) / measured));
    c.fillText(text, x, y, width);
  }
  const top = wide ? 76 : 64;
  const keywordY = wide ? 126 : 102;
  const descY = wide ? 154 : 125;
  const ruleY = wide ? 168 : 138;
  const bodyY = wide ? 198 : 160;
  const step = wide ? 27 : 21;
  const closeY = bodyY + step * 2 + (wide ? 40 : 30);
  enter(0);
  write(letter.title, margin, top, wide ? 13.5 : 13, 620, muted);
  write(letter.sign, right, top, wide ? 13.5 : 13, 560, muted, 'right');
  c.restore();
  enter(1);
  write(letter.keyword, margin, keywordY, wide ? 42 : 33, 820, accent, 'left', true);
  c.restore();
  enter(2);
  write(letter.description, margin, descY, wide ? 16 : 14.5, 560, muted);
  c.restore();
  enter(3);
  rect(margin, ruleY, width, 1, line);
  rect(margin, ruleY - 0.75, 24, 2.25, accent, 1);
  c.restore();
  letter.lines.forEach((text, i) => {
    enter(4 + i);
    write(text, margin, bodyY + step * i, wide ? 17.5 : 15.5, 540, paper);
    c.restore();
  });
  enter(7);
  write(letter.closing, margin, closeY, wide ? 19 : 16.5, 720, accent, 'left', true);
  c.restore();
}
