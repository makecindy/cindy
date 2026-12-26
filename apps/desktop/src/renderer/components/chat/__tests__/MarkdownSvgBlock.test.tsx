// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { MarkdownRenderer } from '../MarkdownRenderer';
import { MarkdownSvgBlock, unclosedSvgFenceBodies } from '../MarkdownSvgBlock';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.classList.remove('dark');
});

const FLOWCHART = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60">
  <title>Two steps</title>
  <rect x="5" y="5" width="80" height="50" fill="#E3F2FD" stroke="#1976D2"/>
  <text x="45" y="35" text-anchor="middle">A</text>
  <line x1="85" y1="30" x2="115" y2="30" stroke="#333"/>
  <rect x="115" y="5" width="80" height="50" fill="none" stroke="#333"/>
</svg>`;
const HOSTILE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><script>alert(2)</script><rect width="5" height="5"/></svg>`;
const LOSSY = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5" filter="url(#f)"/></svg>`;

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 3 L21 21"/></svg>`;
const SCHEMED = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>rect { fill: #111111 } @media (prefers-color-scheme: dark) { rect { fill: #eeeeee } }</style><rect width="5" height="5"/></svg>`;
const LEGEND = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><text x="0" y="12"><tspan fill="#3F51B5">North</tspan> <tspan fill="#9C27B0">South</tspan></text></svg>`;

const drawing = (container: HTMLElement) => container.querySelector('svg[data-chat-rich-svg]');
const frameOf = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-chat-svg-drawing]')!;
const canvasOf = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-svg-canvas]');

describe('unclosedSvgFenceBodies', () => {
  it('lists only svg fences that have not closed', () => {
    expect(unclosedSvgFenceBodies('text\n```svg\n<svg>')).toEqual(['<svg>']);
    expect(unclosedSvgFenceBodies('```svg\n<svg></svg>\n```')).toEqual([]);
    expect(unclosedSvgFenceBodies('```svg\n<svg></svg>\n```\nmore\n```js\nx')).toEqual([]);
    expect(unclosedSvgFenceBodies('```js\nx')).toEqual([]);
    expect(unclosedSvgFenceBodies('````svg\n<svg>\n```')).toEqual(['<svg>\n```']);
    expect(unclosedSvgFenceBodies('~~~svg\n<svg></svg>\n~~~')).toEqual([]);
  });

  it('reads fences inside quotes and list items the way the renderer does', () => {
    expect(unclosedSvgFenceBodies('> ```svg\n> <svg>')).toEqual(['<svg>']);
    expect(unclosedSvgFenceBodies('> ```svg\n> <svg></svg>\n> ```')).toEqual([]);
    expect(unclosedSvgFenceBodies('> ```svg\n> <svg>\n\nafter')).toEqual(['<svg>']);
    expect(unclosedSvgFenceBodies('1. Step\n   ```svg\n   <svg>\n     <rect/>')).toEqual(['<svg>\n  <rect/>']);
    expect(unclosedSvgFenceBodies('1. Step\n   ```svg\n   <svg></svg>\n   ```')).toEqual([]);
    expect(unclosedSvgFenceBodies('- a\n  - b\n    ```svg\n    <svg>')).toEqual(['<svg>']);
  });

  it('treats only a real closing fence as the end, not content that looks like one', () => {
    expect(unclosedSvgFenceBodies('```svg\n<svg>\n    ```')).toEqual(['<svg>\n    ```']);
    expect(unclosedSvgFenceBodies('```svg\n<svg>\n> ```')).toEqual(['<svg>\n> ```']);
    expect(unclosedSvgFenceBodies('```svg\n<svg>\n   ```')).toEqual([]);
  });

  it('keeps nested, spaced and entity-encoded SVG fence languages eligible for parsing', () => {
    expect(unclosedSvgFenceBodies('> ~~~~ \tSvG title\n> <svg>')).toEqual(['<svg>']);
    expect(unclosedSvgFenceBodies('```s&#118;g\n<svg>')).toEqual(['<svg>']);
    expect(unclosedSvgFenceBodies('```typescript\nconst icon = "preview.svg"')).toEqual([]);
  });

  it('does not hold back a complete svg because an unclosed copy of it appears elsewhere', () => {
    expect(unclosedSvgFenceBodies('> ```svg\n> <svg></svg>\n\n```svg\n<svg></svg>\n```')).toEqual([]);
  });
});

describe('MarkdownSvgBlock', () => {
  it('shows source while the fence is open', () => {
    const { container } = render(<MarkdownSvgBlock raw={FLOWCHART} open />);
    expect(drawing(container)).toBeNull();
    expect(container.querySelector('code.language-svg')?.textContent).toBe(FLOWCHART);
    expect(screen.queryByLabelText('chat.svg.viewOriginal')).toBeNull();
  });

  it('draws the closed fence natively from whitelisted shapes', () => {
    const { container } = render(<MarkdownSvgBlock raw={FLOWCHART} />);
    const svg = drawing(container)!;
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('viewBox')).toBe('0 0 200 60');
    expect(svg.getAttribute('aria-label')).toBe('Two steps');
    expect(svg.querySelectorAll('rect')).toHaveLength(2);
    expect(svg.querySelector('text')?.textContent).toBe('A');
    expect(svg.querySelector('rect')!.style.fill).toBe('rgb(227, 242, 253)');
    expect(svg.querySelector('rect')!.style.stroke).toBe('rgb(25, 118, 210)');
    expect(svg.querySelector('text')!.style.fill).toBe('rgb(0, 0, 0)');
  });

  it('keeps original colors in both modes and wraps only the picture in a light canvas in dark mode', () => {
    const light = render(<MarkdownSvgBlock raw={FLOWCHART} />);
    expect(canvasOf(light.container)).toBeNull();
    expect(frameOf(light.container).style.backgroundColor).toBe('');
    const lightRect = drawing(light.container)!.querySelector('rect')!.getAttribute('style');
    light.unmount();
    document.documentElement.classList.add('dark');
    const dark = render(<MarkdownSvgBlock raw={FLOWCHART} />);
    const canvas = canvasOf(dark.container)!;
    expect(canvas.getAttribute('data-svg-canvas')).toBe('light');
    expect(canvas.style.backgroundColor).toBe('rgb(253, 253, 248)');
    expect(canvas.className).toContain('rounded-xl');
    expect(canvas.className).toContain('border-[var(--msg-tool-card-border)]');
    expect(canvas.contains(drawing(dark.container))).toBe(true);
    expect(frameOf(dark.container).style.backgroundColor).toBe('');
    expect(drawing(dark.container)!.querySelector('rect')!.getAttribute('style')).toBe(lightRect);
  });

  it('lets an svg that supports day and night follow the theme without a canvas', () => {
    document.documentElement.classList.add('dark');
    const icon = render(<MarkdownSvgBlock raw={ICON} />);
    expect(canvasOf(icon.container)).toBeNull();
    expect(drawing(icon.container)!.querySelector('path')!.getAttribute('style')).toContain('var(--text-primary)');
    icon.unmount();
    const schemed = render(<MarkdownSvgBlock raw={SCHEMED} />);
    expect(canvasOf(schemed.container)).toBeNull();
    expect(drawing(schemed.container)!.querySelector('rect')!.style.fill).toBe('rgb(238, 238, 238)');
    schemed.unmount();
    document.documentElement.classList.remove('dark');
    const lightSchemed = render(<MarkdownSvgBlock raw={SCHEMED} />);
    expect(drawing(lightSchemed.container)!.querySelector('rect')!.style.fill).toBe('rgb(17, 17, 17)');
  });

  it('keeps the color of each tspan in a line', () => {
    const { container } = render(<MarkdownSvgBlock raw={LEGEND} />);
    const spans = [...drawing(container)!.querySelectorAll('text tspan')] as SVGElement[];
    expect(spans.map((span) => [span.textContent, span.style.fill])).toEqual([
      ['North ', 'rgb(63, 81, 181)'],
      ['South', 'rgb(156, 39, 176)'],
    ]);
  });

  it('never puts the reply markup into the page', () => {
    const { container } = render(<MarkdownSvgBlock raw={HOSTILE} />);
    expect(drawing(container)).not.toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onload]')).toBeNull();
    expect(container.innerHTML).not.toContain('alert');
  });

  it('switches between the image and its source with one button', () => {
    const { container } = render(<MarkdownSvgBlock raw={FLOWCHART} />);
    expect(screen.queryByLabelText('chat.svg.viewImage')).toBeNull();
    fireEvent.click(screen.getByLabelText('chat.svg.viewSource'));
    expect(drawing(container)).toBeNull();
    expect(container.querySelector('code.language-svg')?.textContent).toBe(FLOWCHART);
    expect(screen.queryByLabelText('chat.svg.viewSource')).toBeNull();
    fireEvent.click(screen.getByLabelText('chat.svg.viewImage'));
    expect(drawing(container)).not.toBeNull();
  });

  it('copies the original text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<MarkdownSvgBlock raw={FLOWCHART} />);
    await act(async () => fireEvent.click(screen.getByLabelText('chat.svg.copy')));
    expect(writeText).toHaveBeenCalledWith(FLOWCHART);
    expect(screen.getByLabelText('chat.svg.copied')).not.toBeNull();
  });

  it('shows source with a note when the svg cannot be drawn, keeping copy and view original', () => {
    const { container } = render(<MarkdownSvgBlock raw="<svg></svg>" />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain('chat.svg.unsupported');
    expect(screen.getByLabelText('chat.svg.copy')).not.toBeNull();
    expect(screen.getByLabelText('chat.svg.viewOriginal')).not.toBeNull();
    expect(screen.queryByLabelText('chat.svg.viewSource')).toBeNull();
    expect(screen.queryByLabelText('chat.svg.viewImage')).toBeNull();
  });

  it('notes dropped effects without changing the drawing', () => {
    const { container } = render(<MarkdownSvgBlock raw={LOSSY} />);
    expect(drawing(container)).not.toBeNull();
    expect(container.textContent).toContain('chat.svg.lossyHint');
    cleanup();
    const grayscale = FLOWCHART.replace('#E3F2FD', 'none').replace('#1976D2', '#333');
    expect(render(<MarkdownSvgBlock raw={grayscale} />).container.textContent).not.toContain('chat.svg.lossyHint');
  });

  it('opens the original as a static data: image, not inserted markup', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    Object.assign(globalThis, {
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
    });
    render(<MarkdownSvgBlock raw={HOSTILE} />);
    await act(async () => fireEvent.click(screen.getAllByLabelText('chat.svg.viewOriginal')[0]));
    const viewer = document.querySelector('[data-svg-original-lightbox]')!;
    expect(viewer).not.toBeNull();
    const img = viewer.querySelector('img')!;
    expect(img.getAttribute('src')!.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(img.getAttribute('src')!.split(',').slice(1).join(','))).toBe(HOSTILE);
    const stage = viewer.querySelector('[data-svg-original-stage]')!;
    expect(stage.querySelector('svg')).toBeNull();
    expect(stage.querySelector('script')).toBeNull();
    expect(viewer.textContent).toContain('chat.svg.backgroundChecker');
    fireEvent.click(screen.getByText('chat.svg.backgroundDark'));
    expect(stage.getAttribute('data-backdrop')).toBe('dark');
    expect(viewer.textContent).toContain('10 × 10');
  });
});

describe('MarkdownRenderer svg fences', () => {
  const reply = (closed: boolean) => `Here it is:\n\n\`\`\`svg\n${FLOWCHART}\n${closed ? '```\n' : ''}`;

  it('keeps a long standalone SVG preview through sealing and stream completion', async () => {
    const raw = FLOWCHART.replace('</svg>', ' '.repeat(9000) + '</svg>');
    const open = '~~~svg\n' + raw;
    const closed = open + '\n~~~';
    const { container, rerender } = render(<MarkdownRenderer workingDir="" content={open} isStreaming />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain('<rect');
    rerender(<MarkdownRenderer workingDir="" content={closed} isStreaming />);
    await waitFor(() => expect(drawing(container)?.querySelectorAll('rect')).toHaveLength(2));
    rerender(<MarkdownRenderer workingDir="" content={closed} isStreaming={false} />);
    expect(drawing(container)?.querySelectorAll('rect')).toHaveLength(2);
  });

  it('keeps an open fence as source while streaming and draws it once closed', async () => {
    const { container, rerender } = render(<MarkdownRenderer workingDir="" content={reply(false)} isStreaming />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain('<rect');
    rerender(<MarkdownRenderer workingDir="" content={reply(true)} isStreaming />);
    await waitFor(() => expect(drawing(container)).not.toBeNull());
    rerender(<MarkdownRenderer workingDir="" content={reply(true)} isStreaming={false} />);
    expect(drawing(container)).not.toBeNull();
  });

  it('keeps an unclosed fence as source after generation ends', () => {
    const { container } = render(<MarkdownRenderer workingDir="" content={reply(false)} isStreaming={false} />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain('<rect');
  });

  it.each([
    ['a quote', (closed: boolean) => `> \`\`\`svg\n${FLOWCHART.split('\n').map((line) => `> ${line}`).join('\n')}\n${closed ? '> ```\n' : ''}`],
    ['a list item', (closed: boolean) => `1. Draw it:\n   \`\`\`svg\n${FLOWCHART.split('\n').map((line) => `   ${line}`).join('\n')}\n${closed ? '   ```\n' : ''}`],
  ])('keeps an open fence inside %s as source until it closes', async (_, nested) => {
    const { container, rerender } = render(<MarkdownRenderer workingDir="" content={nested(false)} isStreaming />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain('<rect');
    rerender(<MarkdownRenderer workingDir="" content={nested(false)} isStreaming={false} />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain('<rect');
    rerender(<MarkdownRenderer workingDir="" content={nested(true)} isStreaming={false} />);
    await waitFor(() => expect(drawing(container)).not.toBeNull());
  });

  it('draws a complete svg even when the same markup also sits in an unclosed quote fence', () => {
    const quoted = FLOWCHART.split('\n').map((line) => `> ${line}`).join('\n');
    const { container } = render(
      <MarkdownRenderer workingDir="" content={`> \`\`\`svg\n${quoted}\n\nAgain:\n\n\`\`\`svg\n${FLOWCHART}\n\`\`\`\n`} isStreaming={false} />,
    );
    expect(container.querySelectorAll('svg[data-chat-rich-svg]')).toHaveLength(2);
  });

  it('leaves bare svg text and other languages alone', () => {
    const { container } = render(
      <MarkdownRenderer workingDir="" content={`inline ${'<svg><rect width="1" height="1"/></svg>'} text\n\n\`\`\`xml\n${FLOWCHART}\n\`\`\`\n`} />,
    );
    expect(drawing(container)).toBeNull();
  });
});

describe('cindy-ui answers keep their own svg handling', () => {
  const cindyUi = (...ops: object[]) =>
    `\`\`\`cindy-ui\n${ops.map((op, index) => JSON.stringify({ ...(index === 0 ? { version: 1 } : {}), seq: index + 1, ...op })).join('\n')}\n\`\`\`\n`;

  it('renders a code node with language svg as a plain code block', () => {
    const content = cindyUi({ op: 'create', id: 'c', kind: 'code', props: { language: 'svg', text: FLOWCHART } });
    const { container } = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers />);
    expect(container.querySelector('[data-chat-svg-block]')).toBeNull();
    expect(drawing(container)).toBeNull();
    expect(container.querySelector('pre code.language-svg')?.textContent).toBe(`${FLOWCHART}\n`);
    expect(screen.getByLabelText('chat.markdownRenderer.copyCode')).toBeTruthy();
  });

  it('still previews an svg fence in the reply around the cindy-ui block', () => {
    const content = `\`\`\`svg\n${FLOWCHART}\n\`\`\`\n\n${cindyUi({ op: 'create', id: 'c', kind: 'code', props: { language: 'svg', text: FLOWCHART } })}`;
    const { container } = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers />);
    expect(container.querySelectorAll('[data-chat-svg-block]')).toHaveLength(1);
    expect(container.querySelector('.rich-answer-body pre code.language-svg')?.textContent).toBe(`${FLOWCHART}\n`);
  });

  it('draws the svg component with palette colors only', () => {
    const content = cindyUi({
      op: 'create',
      id: 'v',
      kind: 'svg',
      props: {
        viewBox: '0 0 100 60',
        alt: 'bars',
        shapes: [
          { type: 'rect', x: 10, y: 30, width: 15, height: 25, fill: 'success' },
          { type: 'rect', x: 40, y: 10, width: 15, height: 45, fill: '#ff0000', stroke: 'primary' },
          { type: 'text', x: 5, y: 10, text: 'Q1', fill: 'secondary' },
        ],
      },
    });
    const { container } = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers />);
    expect(container.querySelector('[data-svg-canvas]')).toBeNull();
    const svg = drawing(container)!;
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toBe('bars');
    expect(svg.getAttribute('viewBox')).toBe('0 0 100 60');
    expect(svg.getAttribute('style')).toBe('width: 100%; height: auto; display: block; fill: currentcolor;');
    const [first, second] = Array.from(svg.querySelectorAll('rect'));
    expect(first.getAttribute('style')).toBe('fill: var(--status-success);');
    expect(second.getAttribute('style')).toBe('stroke: var(--text-primary);');
    expect(svg.querySelector('text')?.outerHTML).toBe('<text x="5" y="10" style="fill: var(--text-secondary);">Q1</text>');
  });
});
