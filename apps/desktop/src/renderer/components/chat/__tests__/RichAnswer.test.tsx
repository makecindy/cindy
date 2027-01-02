import { VideoSitePreview } from '../VideoSitePreview';
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: Record<string, string>) =>
  key === 'richAnswer.rejection.line' ? `Line ${values?.line}` :
  key === 'richAnswer.rejection.missing' ? `Missing ${values?.field}` :
  key === 'richAnswer.rejection.invalid' ? `Invalid ${values?.field}` :
  key === 'richAnswer.requestImageAgainMessage' ? `Show the existing image ${values?.name} (${values?.source}) again without generating a new image.` : key,
}) }));
import { RichAnswer } from '../RichAnswer';
import type { RichNode } from '@cindy/maker-shared/rich-answer';
const resizeCallbacks = new Map<Element, () => void>();
afterEach(() => {
  cleanup();
  resizeCallbacks.clear();
  vi.useRealTimers();
});
vi.stubGlobal(
  'ResizeObserver',
  class {
    constructor(private readonly notify: () => void) {}
    observe(element: Element) {
      resizeCallbacks.set(element, this.notify);
    }
    unobserve(element: Element) {
      if (resizeCallbacks.get(element) === this.notify) resizeCallbacks.delete(element);
    }
    disconnect() {
      for (const [element, notify] of resizeCallbacks) {
        if (notify === this.notify) resizeCallbacks.delete(element);
      }
    }
  },
);
const line = (seq: number, op: Record<string, unknown>) => JSON.stringify({ seq, ...op }) + '\n';
it('browses acceptance evidence, loading screenshots only for the selected record', async () => {
  const source = line(1, { op: 'create', id: 'qa', kind: 'evidence', props: { items: [
    { id: 'normal', label: 'Standard quote', status: 'passed', actual: 'Quote produced' },
    { id: 'stock', label: 'Catalog search', status: 'failed', statusLabel: 'Failed',
      expected: 'Find listed item', actual: 'No item found', actualSrc: 'https://example.com/stock.png',
      url: 'https://example.com/evidence' },
  ] } });
  const renderMedia = vi.fn((node: RichNode) => <span>{String(node.props.src)}</span>);
  await act(async () => {
    render(<RichAnswer source={source} stateKey="evidence-browser" complete renderMarkdown={text => text} renderMedia={renderMedia} />);
  });
  const picker = () => screen.getByRole('combobox', { name: 'Evidence' });
  const filter = screen.getByRole('checkbox', { name: 'Only failures' });
  expect(screen.getByText('Quote produced')).toBeTruthy();
  expect(screen.queryByText('No item found')).toBeNull();
  expect(renderMedia).not.toHaveBeenCalled();

  fireEvent.change(picker(), { target: { value: 'stock' } });
  expect(screen.getByText('Find listed item')).toBeTruthy();
  expect(screen.getByText('No item found')).toBeTruthy();
  expect(screen.getByText('https://example.com/stock.png')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open original' }).getAttribute('title')).toBe('https://example.com/evidence');

  fireEvent.click(filter);
  expect(screen.queryByRole('option', { name: 'Standard quote' })).toBeNull();
  expect(screen.getByRole('option', { name: 'Catalog search' })).toBeTruthy();
  fireEvent.click(filter);
  expect(screen.getByRole('option', { name: 'Standard quote' })).toBeTruthy();
  expect(screen.getByText('No item found')).toBeTruthy();
});

it('shows an empty result for the failure filter when all evidence passed', async () => {
  const source = line(1, { op: 'create', id: 'qa', kind: 'evidence', props: { items: [
    { id: 'normal', label: 'Standard quote', status: 'passed', actual: 'Quote produced' },
  ] } });
  await act(async () => {
    render(<RichAnswer source={source} stateKey="evidence-empty" complete renderMarkdown={text => text} />);
  });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Only failures' }));
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByText('No matching evidence.')).toBeTruthy();
});
it('locates a rejected create between readable components without enabling actions', () => {
  const source =
    line(1, { op: 'create', id: 'a', kind: 'text', props: { text: 'Visible first' } }) +
    line(2, { op: 'create', id: 'bad', props: { text: 'Dropped' } }) +
    line(3, { op: 'create', id: 'b', kind: 'text', props: { text: 'Visible last' } });
  render(<RichAnswer source={source} stateKey="line-diagnostic" complete renderMarkdown={text => text} />);
  expect(screen.getByText('Visible first')).toBeTruthy();
  expect(screen.getByText('Visible last')).toBeTruthy();
  expect(screen.queryByText('Dropped')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Line 2 · seq=2 · id=bad · Missing kind');
  expect(screen.queryByRole('button')).toBeNull();
});

it('recovers rejected source verbatim without executing it and hides recovery for valid blocks', async () => {
  const start = line(1, { op: 'create', id: 'first', kind: 'text', props: { text: 'Before' } });
  const end = line(3, { op: 'create', id: 'child', parent: 'group', kind: 'text', props: { text: '<img src=x>' } }) +
    line(4, { op: 'create', id: 'last', kind: 'text', props: { text: 'After' } });
  const source = start + '{"seq":2,\n' + end;
  const writeText = vi.fn().mockResolvedValue(undefined);
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    const { container, rerender } = render(
      <RichAnswer source={source} stateKey="broken" complete renderMarkdown={text => text} />,
    );
    expect(screen.getByText('Before')).toBeTruthy();
    expect(screen.getByText('After')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/Line 2.*Line 3/);
    expect(container.querySelector('pre')).toBeNull();
    fireEvent.click(screen.getByText('richAnswer.viewSource'));
    const copy = await screen.findByRole('button', { name: 'richAnswer.copySource' });
    expect(container.querySelector('pre')?.textContent).toBe(source);
    expect(container.querySelector('img')).toBeNull();
    await act(async () => { fireEvent.click(copy); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(source);
    expect(screen.getByText('chat.messageActionBar.copied')).toBeTruthy();
    writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'));
    await act(async () => { fireEvent.click(copy); });
    expect(screen.getByText('richAnswer.copySourceFailed')).toBeTruthy();
    expect(container.querySelector('pre')?.closest('[data-chat-copy-exclude]')).toBeNull();
    const valid = start + line(2, { op: 'create', id: 'group', kind: 'stack' }) + end;
    rerender(<RichAnswer source={valid} stateKey="valid" complete renderMarkdown={text => text} />);
    expect(screen.getByText('<img src=x>')).toBeTruthy();
    expect(screen.queryByText('richAnswer.viewSource')).toBeNull();
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('locates an omitted table column while keeping the other columns and actions usable', () => {
  const source =
    line(1, { op: 'create', id: 'costs', kind: 'table', props: {
      columns: [{ key: '金额(元)' }, { key: 'No.' }], rows: [{ '金额(元)': 12, 'No.': 1 }],
    } }) +
    line(2, { op: 'create', id: 'go', kind: 'button', props: { label: 'Continue', set: { picked: 1 } } });
  render(<RichAnswer source={source} stateKey="omitted-column" complete renderMarkdown={text => text} />);
  expect(screen.getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['金额(元)']);
  expect(screen.getByRole('cell').textContent).toBe('12');
  expect(screen.getByRole('status').textContent).toContain('Line 1 · seq=1 · id=costs · Invalid columns[1].key');
  expect(screen.getByRole('button', { name: 'Continue' }).hasAttribute('disabled')).toBe(false);
});

it('renders CSS-wrapped choices once and still measures their folding previews', () => {
  vi.useFakeTimers();
  const source =
    line(1, { op: 'create', id: 'intro', kind: 'markdown', props: { text: 'Weekend' } }) +
    line(2, { op: 'create', id: 'options', kind: 'grid', props: { columns: 2 } }) +
    line(3, { op: 'create', id: 'walk', parent: 'options', kind: 'button', props: {
      label: '按街区安排两天的步行路线，并列出沿途可以休息的地方', send: '按街区安排步行路线。',
    } }) +
    line(4, { op: 'create', id: 'map', parent: 'options', kind: 'button', props: { label: '只看地图', send: '显示路线地图。' } });
  const renderMarkdown = vi.fn((text: string) => <span>{text}</span>);
  const { container } = render(<RichAnswer source={source} complete stateKey="choices" renderMarkdown={renderMarkdown} />);
  expect(renderMarkdown).toHaveBeenCalledTimes(1);
  expect(resizeCallbacks.has(container.querySelector('[data-rich-answer]')!)).toBe(false);
  const preview = screen.getByText('按街区安排步行路线。');
  Object.defineProperty(preview, 'scrollHeight', { value: 80 });
  act(() => {
    resizeCallbacks.get(preview)!();
    vi.advanceTimersToNextFrame();
  });
  expect(screen.getByRole('button', { name: 'richAnswer.showMore' })).toBeTruthy();
  expect(renderMarkdown).toHaveBeenCalledTimes(1);
});

it.each(['$width', '\\u0024width'])('tracks %s when a stream adds a width expression', (ref) => {
  vi.useFakeTimers();
  const source = line(1, { op: 'create', id: 'size', kind: 'text', props: { text: 'Size' } });
  const props = { stateKey: 'width', renderMarkdown: () => null };
  const view = render(<RichAnswer {...props} source={source} complete={false} />);
  const root = view.container.querySelector('[data-rich-answer]')!;
  expect(resizeCallbacks.has(root)).toBe(false);
  let width = 320;
  Object.defineProperty(root, 'clientWidth', { get: () => width });
  const patch = line(2, { op: 'patch', id: 'size', props: { value: { ref: '$width' } } });
  view.rerender(<RichAnswer {...props} source={source + patch.replace('$width', ref)} complete />);
  expect(screen.getByText('320')).toBeTruthy();
  width = 720;
  act(() => {
    resizeCallbacks.get(root)!();
    vi.advanceTimersToNextFrame();
  });
  expect(screen.getByText('720')).toBeTruthy();
  view.rerender(<RichAnswer {...props} source={source} complete />);
  expect(screen.getByText('Size')).toBeTruthy();
  expect(resizeCallbacks.has(root)).toBe(false);
});

it('preserves edited controls through patches, finalization and remount', () => {
  const source =
    line(1, {
      op: 'create',
      id: 'name',
      kind: 'input',
      props: { label: 'Name', default: 'Original' },
    }) + line(2, { op: 'create', id: 'note', kind: 'text', props: { text: 'Before' } });
  const props = { stateKey: 'stream-state', renderMarkdown: (text: string) => <span>{text}</span> };
  const view = render(<RichAnswer {...props} source={source} complete={false} />);
  const input = screen.getByLabelText('Name');
  fireEvent.change(input, { target: { value: 'Edited' } });
  const updated =
    source +
    line(3, { op: 'patch', id: 'name', props: { default: 'New default' } }) +
    line(4, { op: 'append', id: 'note', text: ' and after' });
  view.rerender(<RichAnswer {...props} source={updated} complete={true} />);
  expect(screen.getByLabelText('Name')).toBe(input);
  expect((input as HTMLInputElement).value).toBe('Edited');
  fireEvent(window, new Event('pagehide'));
  const saved = JSON.parse(localStorage.getItem('cindy.richAnswer.viewState.v1')!);
  expect(saved.entries.find(([key]: [string]) => key === 'test-owner:stream-state')[1].name).toBe(
    'Edited',
  );
  expect(screen.getByText('Before and after')).toBeTruthy();
  view.unmount();
  render(<RichAnswer {...props} source={updated} complete />);
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Edited');
});
it('routes image media through the host renderer without evaluating generated markup', () => {
  const source =
    line(1, {
      op: 'create',
      id: 'image',
      kind: 'image',
      props: { src: 'library:assets/a.png', alt: 'Preview' },
    }) +
    line(2, {
      op: 'create',
      id: 'text',
      kind: 'text',
      props: { text: '<script>throw 1</script>' },
    });
  const renderMarkdown = vi.fn((text: string) => <span>{text}</span>);
  const view = render(
    <RichAnswer stateKey="media" source={source} complete renderMarkdown={renderMarkdown} />,
  );
  expect(renderMarkdown).toHaveBeenCalledWith('![Preview](<library:assets/a.png>)', 'image');
  expect(view.container.querySelector('script')).toBeNull();
  expect(screen.getByText('<script>throw 1</script>')).toBeTruthy();
});

it.each(['cindy-media://__SCALE__', 'cindy-media://__A2__', `cindy-media://blobs/${'a'.repeat(51)}.png`])(
  'explains the invalid image reference and requests redelivery only on a click: %s', async (src) => {
    const { SessionQuickSendProvider } = await import('../SessionQuickSendContext');
    const { waitFor } = await import('@testing-library/react');
    const send = vi.fn().mockResolvedValue(true);
    const renderMedia = vi.fn((node: RichNode) => <span data-image-source={String(node.props.src)}>Loaded image</span>);
    const source = line(1, { op: 'create', id: 'image', kind: 'image', props: { src, alt: 'Comparison' } })
      + line(2, { op: 'create', id: 'note', kind: 'text', props: { text: 'Other results' } });
    const props = { source, stateKey: src, renderMedia, renderMarkdown: (text: string) => <span>{text}</span> };
    const element = (complete: boolean) => <SessionQuickSendProvider value={{ send }}><RichAnswer {...props} complete={complete} /></SessionQuickSendProvider>;
    const view = render(element(false));
    expect(screen.queryByRole('button')).toBeNull();
    expect(renderMedia).not.toHaveBeenCalled();
    view.rerender(element(true));
    expect(screen.getByRole('status').textContent).toBe('richAnswer.invalidImageReference');
    expect(screen.getByText('Other results')).toBeTruthy();
    const visibleText = `Show the existing image "Comparison" (${JSON.stringify(src)}) again without generating a new image.`;
    expect(screen.getByText(visibleText)).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'richAnswer.requestImageAgain' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(visibleText, { literalText: true, independent: true });
    await waitFor(() => expect((screen.getByRole('button', { name: 'richAnswer.sent' }) as HTMLButtonElement).disabled).toBe(true));
    view.unmount();
    render(element(true));
    expect((screen.getByRole('button', { name: 'richAnswer.sent' }) as HTMLButtonElement).disabled).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it.each([
  `cindy-media://blobs/${'a'.repeat(64)}.png`,
  `cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`,
  `cindy-media://client-wallpaper/${'a'.repeat(64)}.mp4`,
])('keeps invalid-image recovery read-only and routes a corrected supported source: %s', (src) => {
  const source = line(1, { op: 'create', id: 'image', kind: 'image', props: { src: 'cindy-media://__IMAGE__', alt: 'Preview' } });
  const renderMedia = vi.fn((node: RichNode) => <span data-image-source={String(node.props.src)}>Loaded image</span>);
  const props = { stateKey: 'invalid-image-readonly', renderMedia, renderMarkdown: (text: string) => <span>{text}</span>, complete: true };
  const view = render(<RichAnswer {...props} source={source} />);
  expect((screen.getByRole('button', { name: 'richAnswer.requestImageAgain' }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<RichAnswer {...props} source={source + line(2, { op: 'patch', id: 'image', props: { src } })} />);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByText('Loaded image')).toBeTruthy();
  expect(renderMedia.mock.calls[0][0].props.src).toBe(src);
});
it('renders pending calculated references, resolves them and isolates invalid final values', () => {
  const first =
    line(1, {
      op: 'create',
      id: 'total',
      kind: 'stat',
      props: { label: 'Total', value: { ref: 'price' } },
    }) +
    line(2, { op: 'create', id: 'note', kind: 'text', props: { text: 'Existing explanation' } });
  const props = {
    stateKey: 'forward-reference',
    renderMarkdown: (text: string) => <span>{text}</span>,
  };
  const view = render(<RichAnswer {...props} source={first} complete={false} />);
  expect(screen.getByRole('status').textContent).toBe('…');
  view.rerender(
    <RichAnswer
      {...props}
      source={first + line(3, { op: 'create', id: 'price', kind: 'stat', props: { value: 25 } })}
      complete
    />,
  );
  expect(screen.queryByText('…')).toBeNull();
  expect(screen.getAllByText('25')).toHaveLength(2);
  view.rerender(<RichAnswer {...props} source={first} complete />);
  expect(screen.getByRole('status').textContent).toBe('richAnswer.calculationUnavailable');
  expect(screen.getByText('Existing explanation')).toBeTruthy();
});

it('labels chart points in place and updates them when the model revises a value', () => {
  const source = line(1, {
    op: 'create',
    id: 'trend',
    kind: 'chart',
    props: {
      label: '收入（万元）',
      variant: 'line',
      data: [
        { label: '1月', value: 12 },
        { label: '2月', value: 18 },
      ],
    },
  });
  const props = { stateKey: 'chart-labels', renderMarkdown: (text: string) => <span>{text}</span> };
  const view = render(<RichAnswer {...props} source={source} complete={false} />);
  expect(screen.getByRole('img').getAttribute('aria-label')).toContain('1月: 12, 2月: 18');
  expect([...view.container.querySelectorAll('svg text')].map((n) => n.textContent)).toContain(
    '12',
  );
  expect(screen.getByText('2月')).toBeTruthy();
  view.rerender(
    <RichAnswer
      {...props}
      source={
        source +
        line(2, {
          op: 'patch',
          id: 'trend',
          props: {
            data: [
              { label: '1月', value: 12 },
              { label: '2月', value: -6 },
            ],
          },
        })
      }
      complete
    />,
  );
  expect(screen.getByRole('img').getAttribute('aria-label')).toContain('2月: -6');
  expect(view.container.querySelectorAll('circle')).toHaveLength(2);
  expect(view.container.querySelector('polyline')?.getAttribute('points')).not.toMatch(
    /NaN|Infinity/,
  );
});

it('renders native icon explanations and keeps unknown icon text readable', () => {
  const source =
    line(1, {
      op: 'create',
      id: 'mail',
      kind: 'icon',
      props: { name: 'mail', label: '邮件', text: '收发工作消息' },
    }) +
    line(2, {
      op: 'create',
      id: 'other',
      kind: 'icon',
      props: { name: 'https://invalid.example/icon.svg', label: '未知入口', text: '保留说明' },
    });
  const view = render(
    <RichAnswer
      stateKey="icons"
      source={source}
      complete
      renderMarkdown={(text) => <span>{text}</span>}
    />,
  );
  expect(screen.getByText('邮件')).toBeTruthy();
  expect(screen.getByText('收发工作消息')).toBeTruthy();
  expect(screen.getByText('保留说明')).toBeTruthy();
  expect(view.container.querySelectorAll('svg')).toHaveLength(2);
  expect(view.container.querySelector('img, button, a')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('renders model styling and vector geometry and applies a local visual patch', () => {
  const source =
    line(1, {
      op: 'create',
      id: 'title',
      kind: 'heading',
      props: { text: '自由排版', style: { color: 'secondary', fontSize: 32 } },
    }) +
    line(2, {
      op: 'create',
      id: 'custom',
      kind: 'svg',
      props: {
        label: '自绘图',
        viewBox: [0, 0, 400, 200],
        shapes: [
          { type: 'path', d: 'M 0 100 L 400 20', stroke: 'success', strokeWidth: 4 },
          { type: 'text', x: 10, y: 20, text: '模型标注' },
          { type: 'script', text: 'alert(1)' },
        ],
      },
    });
  const props = {
    stateKey: 'visual-controls',
    renderMarkdown: (text: string) => <span>{text}</span>,
  };
  const view = render(<RichAnswer {...props} source={source} complete={false} />);
  expect(screen.getByText('自由排版').style.fontSize).toBe('32px');
  expect(screen.getByLabelText('自绘图').querySelector('path')?.style.stroke).toBe(
    'var(--status-success)',
  );
  expect(screen.getByLabelText('自绘图').querySelector('script')).toBeNull();
  const updated =
    source +
    line(3, { op: 'patch', id: 'title', props: { style: { color: 'danger', fontSize: 24 } } });
  view.rerender(<RichAnswer {...props} source={updated} complete />);
  expect(screen.getByText('自由排版').style.fontSize).toBe('24px');
  expect(screen.getByText('自由排版').style.color).toBe('var(--error-fg)');
});

it('keeps range styling and updates the displayed value and suffix with the keyboard', () => {
  const source = line(1, {
    op: 'create', id: 'volume', kind: 'range',
    props: { label: 'Volume', min: 10, step: 5, suffix: '%', style: { fontSize: 18 } },
  });
  render(<RichAnswer source={source} complete stateKey="volume" renderMarkdown={(text) => <span>{text}</span>} />);

  const slider = screen.getByRole('slider', { name: 'Volume' });
  expect(screen.getByText('10%').closest<HTMLElement>('[style*="font-size"]')?.style.fontSize).toBe('18px');
  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  expect(screen.getByText('15%')).toBeTruthy();
});

it('renders markdown with an empty style string without reporting incomplete content', () => {
  const source =
    line(1, { version: 1, op: 'create', id: 'stack', kind: 'stack' }) +
    line(2, {
      op: 'create',
      id: 'note',
      kind: 'markdown',
      parent: 'stack',
      props: { text: 'Keep this note visible', style: '' },
    });
  render(
    <RichAnswer
      source={source}
      stateKey="empty-style"
      complete
      renderMarkdown={(text) => <span>{text}</span>}
    />,
  );
  expect(screen.getByText('Keep this note visible')).toBeTruthy();
  expect(screen.queryByText('richAnswer.incomplete')).toBeNull();
});

it('preserves line-height units and keeps dense chart dates on the plot axis', () => {
  const source =
    line(1, {
      op: 'create',
      id: 'heading',
      kind: 'heading',
      style: { fontSize: 30, lineHeight: 1.25 },
      props: { text: '标题换行' },
    }) +
    line(2, {
      op: 'create',
      id: 'text',
      kind: 'text',
      props: { text: '两行正文', style: { fontSize: 20, lineHeight: 32 } },
    }) +
    line(3, {
      op: 'create',
      id: 'chart',
      kind: 'chart',
      props: {
        label: '价格',
        variant: 'line',
        showValues: false,
        data: Array.from({ length: 11 }, (_, i) => ({
          label: `10/${i + 2}`,
          value: 24000 + i * 30,
        })),
      },
    });
  const view = render(
    <RichAnswer
      source={source}
      complete
      stateKey="regression-layout"
      renderMarkdown={(text) => <span>{text}</span>}
    />,
  );
  expect(screen.getByText('标题换行').style.lineHeight).toBe('1.25');
  expect(screen.getByText('两行正文').style.lineHeight).toBe('32px');
  const svg = screen.getByRole('img');
  expect(svg.textContent).toContain('10/2');
  expect(view.container.querySelector('dl')).toBeNull();
  expect(svg.getAttribute('aria-label')).toContain('10/12: 24300');
  const y = [...svg.querySelectorAll('circle')].map((c) => Number(c.getAttribute('cy')));
  expect(Math.max(...y) - Math.min(...y)).toBeGreaterThan(100);
});

it('loads a site player on demand, retains its source link and disposes it on replacement', () => {
  const view = render(<VideoSitePreview src="https://youtube.com/watch?v=glW1pXWebnY" title="Tutorial" />);
  expect(view.container.querySelector('webview')).toBeNull();
  expect(screen.getByRole('link').getAttribute('href')).toBe('https://www.youtube.com/watch?v=glW1pXWebnY');
  fireEvent.click(screen.getByRole('button'));
  const guest = view.container.querySelector('webview')!;
  expect(guest.getAttribute('src')).toContain('youtube.com/embed/glW1pXWebnY');
  expect(view.container.querySelector('video')).toBeNull();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(guest.isConnected).toBe(true);
  vi.restoreAllMocks();
  view.rerender(<VideoSitePreview src="https://youtu.be/6b9FKpTeV28" title="Next" />);
  expect(guest.isConnected).toBe(false);
  expect(view.container.querySelector('webview')).toBeNull();
  fireEvent.click(screen.getByRole('button'));
  view.unmount();
  expect(document.querySelector('webview')).toBeNull();
});

it('bounds fixed widths and leaves backgrounds and literal colors to the host', () => {
  const source =
    line(1, { op: 'create', id: 'card', kind: 'stack', props: { style: { backgroundColor: '#14161b', width: 720, minWidth: 480 } } }) +
    line(2, { op: 'create', id: 'faint', kind: 'text', parent: 'card', props: { text: 'Faint', style: { color: { light: '#222', dark: '#222' } } } });
  render(<RichAnswer stateKey="bounds" source={source} complete renderMarkdown={(text) => <span>{text}</span>} />);
  const card = screen.getByText('Faint').parentElement!;
  expect(card.style.backgroundColor).toBe('');
  expect(card.style.maxWidth).toBe('100%');
  expect(card.style.minWidth).toBe('min(480px, 100%)');
  expect(screen.getByText('Faint').style.color).toBe('');
});

it('lets a narrow fixed-height row grow when its columns stack, then restores it when widened', () => {
  vi.useFakeTimers();
  const source =
    line(1, { op: 'create', id: 'header', kind: 'row', props: { weights: [4, 1], style: { height: 28, gap: 4 } } }) +
    line(2, { op: 'create', id: 'title', parent: 'header', kind: 'text', props: { text: 'Request' } }) +
    line(3, { op: 'create', id: 'status', parent: 'header', kind: 'badge', props: { text: 'Approved' } }) +
    line(4, { op: 'create', id: 'amount', kind: 'heading', props: { text: '¥128,000' } });
  const view = render(<RichAnswer stateKey="wrapped-header" source={source} complete renderMarkdown={(text) => <span>{text}</span>} />);
  const root = view.container.querySelector('[data-rich-answer]')!;
  const header = view.container.querySelector('[data-rich-node="header"]') as HTMLElement;
  let width = 320;
  Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => width });
  const resize = () => act(() => {
    resizeCallbacks.get(root)?.();
    vi.advanceTimersToNextFrame();
  });
  resize();
  expect(header.style.height).toBe('auto');
  expect(header.style.minHeight).toBe('28px');
  width = 720;
  resize();
  expect(header.style.height).toBe('28px');
  expect(header.style.minHeight).toBe('');
});

it.each([{ mobileColumns: 2 }, { columns: 1 }])(
  'lets a narrow fixed-height plain row grow when it stacks without weights (%o)',
  (props) => {
    vi.useFakeTimers();
    const source =
      line(1, { op: 'create', id: 'header', kind: 'row', props: { ...props, style: { height: 28, gap: 4 } } }) +
      line(2, { op: 'create', id: 'title', parent: 'header', kind: 'text', props: { text: 'Request' } }) +
      line(3, { op: 'create', id: 'status', parent: 'header', kind: 'badge', props: { text: 'Approved' } }) +
      line(4, { op: 'create', id: 'amount', kind: 'heading', props: { text: '¥128,000' } });
    const view = render(<RichAnswer stateKey="wrapped-plain-row" source={source} complete renderMarkdown={(text) => <span>{text}</span>} />);
    const root = view.container.querySelector('[data-rich-answer]')!;
    const header = view.container.querySelector('[data-rich-node="header"]') as HTMLElement;
    let width = 320;
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => width });
    const resize = () => act(() => {
      resizeCallbacks.get(root)?.();
      vi.advanceTimersToNextFrame();
    });
    resize();
    expect(header.style.height).toBe('auto');
    expect(header.style.minHeight).toBe('28px');
    width = 720;
    resize();
    expect(header.style.height).toBe('28px');
    expect(header.style.minHeight).toBe('');
  },
);

it('tracks width for a fixed-height row whose height comes from a dynamic style expression', () => {
  vi.useFakeTimers();
  const source =
    line(1, { op: 'create', id: 'compact', kind: 'check', props: { label: 'Compact', bind: 'compact', default: true } }) +
    line(2, { op: 'create', id: 'header', kind: 'row', props: { weights: [4, 1], style: { height: { op: 'if', args: [{ ref: 'compact' }, 28, 40] } } } }) +
    line(3, { op: 'create', id: 'title', parent: 'header', kind: 'text', props: { text: 'Request' } }) +
    line(4, { op: 'create', id: 'status', parent: 'header', kind: 'badge', props: { text: 'Approved' } }) +
    line(5, { op: 'create', id: 'amount', kind: 'heading', props: { text: '¥128,000' } });
  const view = render(<RichAnswer stateKey="wrapped-dynamic-height" source={source} complete renderMarkdown={(text) => <span>{text}</span>} />);
  const root = view.container.querySelector('[data-rich-answer]')!;
  const header = view.container.querySelector('[data-rich-node="header"]') as HTMLElement;
  expect(resizeCallbacks.has(root)).toBe(true);
  let width = 320;
  Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => width });
  act(() => {
    resizeCallbacks.get(root)?.();
    vi.advanceTimersToNextFrame();
  });
  expect(header.style.height).toBe('auto');
  expect(header.style.minHeight).toBe('28px');
  width = 720;
  act(() => {
    resizeCallbacks.get(root)?.();
    vi.advanceTimersToNextFrame();
  });
  expect(header.style.height).toBe('28px');
  expect(header.style.minHeight).toBe('');
});


it('submits visible edited values only on a click and survives remount', async () => {
  const { SessionQuickSendProvider } = await import('../SessionQuickSendContext');
  const { act, waitFor } = await import('@testing-library/react');
  let finish!: (accepted: boolean) => void;
  const send = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const source = [
    { id: 'choice', kind: 'input', props: { label: 'Destination', default: 'Park' } },
    { id: 'send', kind: 'button', props: { label: 'Plan trip', send: { op: 'concat', args: ['Plan: ', { ref: 'choice' }] }, set: { choice: 'WRONG' } } },
  ].map((op, i) => line(i + 1, { op: 'create', ...op })).join('');
  const props = { source, complete: true, stateKey: 'explicit-send', renderMarkdown: (text: string) => <span>{text}</span> };
  const element = <SessionQuickSendProvider value={{ send }}><RichAnswer {...props} /></SessionQuickSendProvider>;
  const view = render(element);
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: 'Museum' } });
  expect(screen.getByText('Plan: Museum')).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Plan trip' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledWith('Plan: Museum', { literalText: true, independent: true });
  view.unmount(); render(element);
  fireEvent.click(screen.getByRole('button', { name: 'richAnswer.sending' }));
  expect(send).toHaveBeenCalledTimes(1);
  await act(async () => { finish(true); });
  expect((screen.getByRole('button', { name: 'richAnswer.sent' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByLabelText('Destination') as HTMLInputElement).value).toBe('Museum');
});

it('disables message actions outside a writable conversation while local buttons still work', () => {
  const source = [
    { id: 'form', kind: 'form', props: { label: 'Send form', send: 'My answer' } },
    { id: 'count', kind: 'stat', props: { value: { ref: 'counter' } } },
    { id: 'counter', kind: 'input', props: { default: '0' } },
    { id: 'local', kind: 'button', props: { label: 'Calculate', set: { counter: '1' } } },
  ].map((op, i) => line(i + 1, { op: 'create', ...op })).join('');
  render(<RichAnswer source={source} complete stateKey="readonly-send" renderMarkdown={text => <span>{text}</span>} />);
  expect((screen.getByRole('button', { name: 'Send form' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  expect(screen.getByText('1')).toBeTruthy();
});

it.each(['button', 'form'] as const)('explains unavailable send text in a writable %s', async (kind) => {
  const { SessionQuickSendProvider } = await import('../SessionQuickSendContext');
  const send = vi.fn(async () => true);
  const { act } = await import('@testing-library/react');
  const args = Array.from({ length: 33 }, (_, index) => index % 2 ? { ref: 'color' } : 'Color: ');
  const source = (expr: unknown) => [
    { id: 'color', kind: 'select', props: { label: 'Color', default: 'Red', options: [
      { label: 'Red', value: 'Red' }, { label: 'Blue', value: 'Blue' },
    ] } },
    { id: 'send', kind, props: { label: 'Send selections', send: expr } },
  ].map((op, index) => line(index + 1, { op: 'create', ...op })).join('');
  const renderAction = (expr: unknown, writable = true) => (
    <SessionQuickSendProvider value={writable ? { send } : null}>
      <RichAnswer source={source(expr)} complete stateKey={`send-limit-${kind}`} renderMarkdown={text => <span>{text}</span>} />
    </SessionQuickSendProvider>
  );

  const oversized = { op: 'concat', args };
  const view = render(renderAction(oversized));
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Send selections' });
  const color = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Color' });
  fireEvent.change(color, { target: { value: 'Blue' } });
  expect(color.value).toBe('Blue');
  expect(button.disabled).toBe(true);
  expect(screen.getByRole('status').textContent).toBe('richAnswer.sendTooManyArguments');
  fireEvent.click(button);
  expect(send).not.toHaveBeenCalled();

  view.rerender(renderAction({ ref: 'missing' }));
  expect(button.disabled).toBe(true);
  expect(screen.getByRole('status').textContent).toBe('richAnswer.sendValueUnavailable');

  view.rerender(renderAction(oversized, false));
  expect(button.disabled).toBe(true);
  expect(screen.queryByRole('status')).toBeNull();

  const boundary = { op: 'concat', args: args.slice(0, 32) };
  view.rerender(renderAction(boundary, false));
  expect(button.disabled).toBe(true);
  expect(screen.getByText('Color: Blue'.repeat(16))).toBeTruthy();

  view.rerender(renderAction(boundary));
  expect(button.disabled).toBe(false);

  view.rerender(renderAction({ op: 'concat', args: [
    { op: 'concat', args: args.slice(0, 16) }, { op: 'concat', args: args.slice(16) },
  ] }));
  const preview = screen.getByText('Color: Blue'.repeat(16) + 'Color:').textContent;
  expect(send).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(button); });
  expect(send).toHaveBeenCalledExactlyOnceWith(preview, { literalText: true, independent: true });
});

it('marks model-authored buttons for wrapping while keeping icon chrome buttons separate', () => {
  const source = [
    { id: 'grid', kind: 'grid', props: { columns: 3, expand: true } },
    { id: 'opt-send', kind: 'button', parent: 'grid', props: { label: '长选项文案需要换行显示而不溢出相邻列', send: '选择方案一' } },
    { id: 'opt-call', kind: 'button', parent: 'grid', props: { label: '调用插件拉取长标签测试数据', call: { plugin: 'demo', tool: 'run', args: {} } } },
    { id: 'opt-open', kind: 'button', parent: 'grid', props: { label: '打开外部参考文档链接', open: 'https://example.com/doc' } },
    { id: 'opt-set', kind: 'button', props: { label: '本地切换选项', set: { mode: 'a' } } },
    { id: 'opt-form', kind: 'form', props: { label: '提交本地表单选项' } },
    { id: 'tabs', kind: 'tabs' },
    { id: 'tab-a', kind: 'stack', parent: 'tabs', props: { label: '较长的页签标题' } },
    { id: 'tbl', kind: 'table', props: { bind: 'rows', addLabel: '添加新行选项', columns: [{ key: 'name', label: '名称', input: 'text' }], default: [{ name: 'A' }] } },
  ].map((op, index) => line(index + 1, { op: 'create', ...op })).join('');
  render(
    <RichAnswer
      source={source}
      complete
      stateKey="wrapping-buttons"
      renderMarkdown={(text) => <span>{text}</span>}
    />,
  );
  for (const label of [
    '长选项文案需要换行显示而不溢出相邻列',
    '调用插件拉取长标签测试数据',
    '打开外部参考文档链接',
    '本地切换选项',
    '提交本地表单选项',
    '添加新行选项',
  ]) {
    expect(screen.getByRole('button', { name: label }).classList.contains('rich-answer-button')).toBe(true);
  }
  expect(screen.getByRole('tab', { name: '较长的页签标题' }).classList.contains('rich-answer-button')).toBe(true);
  expect(screen.getByRole('button', { name: 'richAnswer.expand' }).classList.contains('rich-answer-button')).toBe(false);
  expect(screen.getByRole('button', { name: 'richAnswer.removeRow' }).classList.contains('rich-answer-button')).toBe(false);
});

it('syncs once plugin call state across windows via storage events and preserves external records on leave', async () => {
  const { SessionQuickSendProvider } = await import('../SessionQuickSendContext');
  const { waitFor } = await import('@testing-library/react');
  const { RichCallController, RichInteractionMemory } = await import('@cindy/maker-shared/rich-answer');
  const storageKey = 'cindy.richAnswer.viewState.v1';
  const send = vi.fn().mockResolvedValue(true);
  const callPlugin = vi.fn().mockResolvedValue({ ok: true as const, result: { id: 'FROM-B' } });
  const source = [
    { id: 'note', kind: 'input', props: { label: 'Note', default: '' } },
    { id: 'run', kind: 'button', props: { label: 'Submit once', once: true, result: 'receipt', call: { plugin: 'demo', tool: 'submit', args: { id: '1' } } } },
    { id: 'receiptText', kind: 'text', props: { value: { ref: 'receipt.id' } } },
  ].map((op, index) => line(index + 1, { op: 'create', ...op })).join('');

  const view = render(
    <SessionQuickSendProvider value={{ send, callPlugin }}>
      <RichAnswer source={source} complete stateKey="multi-window-sync" renderMarkdown={(text) => <span>{text}</span>} />
    </SessionQuickSendProvider>,
  );
  expect((screen.getByRole('button', { name: 'Submit once' }) as HTMLButtonElement).disabled).toBe(false);

  const otherWindowMemory = new RichInteractionMemory({
    read: async () => localStorage.getItem(storageKey),
    write: async (value) => { localStorage.setItem(storageKey, value); },
  });
  const otherWindowCalls = new RichCallController(otherWindowMemory);
  await otherWindowCalls.call(
    'test-owner:multi-window-sync:call:run',
    { stateKey: 'test-owner:multi-window-sync', result: 'receipt', once: true },
    { plugin: 'demo', tool: 'submit', args: { id: '1' } },
    async () => ({ ok: true, result: { id: 'FROM-A' } }),
  );

  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: storageKey }));
  });
  await waitFor(() => {
    const doneButton = screen.getByRole('button', { name: 'richAnswer.callDone' }) as HTMLButtonElement;
    expect(doneButton.disabled).toBe(true);
  });
  expect(screen.getByText('FROM-A')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'richAnswer.callDone' }));
  expect(callPlugin).not.toHaveBeenCalled();

  const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
  fireEvent(window, new Event('pagehide'));
  view.unmount();
  await Promise.resolve();
  expect(setItemSpy).not.toHaveBeenCalled();
  setItemSpy.mockRestore();

  const persisted = JSON.parse(localStorage.getItem(storageKey)!);
  expect(persisted.entries.some(([key]: [string]) => key === 'test-owner:multi-window-sync:call:run')).toBe(true);
});

it('merges local input edits without clobbering another window once record on pagehide', async () => {
  const { SessionQuickSendProvider } = await import('../SessionQuickSendContext');
  const { RichCallController, RichInteractionMemory } = await import('@cindy/maker-shared/rich-answer');
  const storageKey = 'cindy.richAnswer.viewState.v1';
  const send = vi.fn().mockResolvedValue(true);
  const callPlugin = vi.fn().mockResolvedValue({ ok: true as const, result: { id: 'FROM-B' } });
  const source = [
    { id: 'note', kind: 'input', props: { label: 'Merge Note', default: '' } },
    { id: 'run', kind: 'button', props: { label: 'Run once', once: true, result: 'receipt', call: { plugin: 'demo', tool: 'submit', args: { id: '2' } } } },
  ].map((op, index) => line(index + 1, { op: 'create', ...op })).join('');

  const view = render(
    <SessionQuickSendProvider value={{ send, callPlugin }}>
      <RichAnswer source={source} complete stateKey="multi-window-merge" renderMarkdown={(text) => <span>{text}</span>} />
    </SessionQuickSendProvider>,
  );

  const otherWindowMemory = new RichInteractionMemory({
    read: async () => localStorage.getItem(storageKey),
    write: async (value) => { localStorage.setItem(storageKey, value); },
  });
  const otherWindowCalls = new RichCallController(otherWindowMemory);
  await otherWindowCalls.call(
    'test-owner:multi-window-merge:call:run',
    { stateKey: 'test-owner:multi-window-merge', result: 'receipt', once: true },
    { plugin: 'demo', tool: 'submit', args: { id: '2' } },
    async () => ({ ok: true, result: { id: 'FROM-A-2' } }),
  );

  fireEvent.change(screen.getByLabelText('Merge Note'), { target: { value: 'edited-in-b' } });
  fireEvent(window, new Event('pagehide'));
  view.unmount();

  const persisted = JSON.parse(localStorage.getItem(storageKey)!);
  const entryMap = new Map(persisted.entries as [string, Record<string, unknown>][]);
  expect(entryMap.has('test-owner:multi-window-merge:call:run')).toBe(true);
  expect(entryMap.get('test-owner:multi-window-merge')).toEqual({
    receipt: { id: 'FROM-A-2' },
    note: 'edited-in-b',
  });
});

it('rechecks latest storage before invoking a once button when no storage event has fired yet', async () => {
  const { SessionQuickSendProvider } = await import('../SessionQuickSendContext');
  const { waitFor } = await import('@testing-library/react');
  const { RichCallController, RichInteractionMemory } = await import('@cindy/maker-shared/rich-answer');
  const storageKey = 'cindy.richAnswer.viewState.v1';
  const send = vi.fn().mockResolvedValue(true);
  const callPlugin = vi.fn().mockResolvedValue({ ok: true as const, result: { id: 'FROM-B' } });
  const source = [
    { id: 'run', kind: 'button', props: { label: 'Execute once', once: true, result: 'receipt', call: { plugin: 'demo', tool: 'submit', args: { id: '3' } } } },
  ].map((op, index) => line(index + 1, { op: 'create', ...op })).join('');

  render(
    <SessionQuickSendProvider value={{ send, callPlugin }}>
      <RichAnswer source={source} complete stateKey="multi-window-click-recheck" renderMarkdown={(text) => <span>{text}</span>} />
    </SessionQuickSendProvider>,
  );

  const otherWindowMemory = new RichInteractionMemory({
    read: async () => localStorage.getItem(storageKey),
    write: async (value) => { localStorage.setItem(storageKey, value); },
  });
  const otherWindowCalls = new RichCallController(otherWindowMemory);
  await otherWindowCalls.call(
    'test-owner:multi-window-click-recheck:call:run',
    { stateKey: 'test-owner:multi-window-click-recheck', result: 'receipt', once: true },
    { plugin: 'demo', tool: 'submit', args: { id: '3' } },
    async () => ({ ok: true, result: { id: 'FROM-A-3' } }),
  );

  fireEvent.click(screen.getByRole('button', { name: 'Execute once' }));
  await waitFor(() => {
    const doneButton = screen.getByRole('button', { name: 'richAnswer.callDone' }) as HTMLButtonElement;
    expect(doneButton.disabled).toBe(true);
  });
  expect(callPlugin).not.toHaveBeenCalled();
});

it('clears a cached local failure on a once button when another window succeeds and syncs via storage event', async () => {
  const { SessionQuickSendProvider } = await import('../SessionQuickSendContext');
  const { waitFor } = await import('@testing-library/react');
  const { RichCallController, RichInteractionMemory } = await import('@cindy/maker-shared/rich-answer');
  const storageKey = 'cindy.richAnswer.viewState.v1';
  const send = vi.fn().mockResolvedValue(true);
  const callPlugin = vi.fn().mockResolvedValue({ ok: false as const, message: 'Over budget' });
  const source = [
    { id: 'run', kind: 'button', props: { label: 'Approve once', once: true, result: 'receipt', call: { plugin: 'demo', tool: 'approve', args: { id: '4' } } } },
    { id: 'receiptText', kind: 'text', props: { value: { ref: 'receipt.id' } } },
  ].map((op, index) => line(index + 1, { op: 'create', ...op })).join('');

  render(
    <SessionQuickSendProvider value={{ send, callPlugin }}>
      <RichAnswer source={source} complete stateKey="multi-window-clear-error" renderMarkdown={(text) => <span>{text}</span>} />
    </SessionQuickSendProvider>,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Approve once' }));
  await waitFor(() => {
    expect(screen.getByRole('alert').textContent).toBe('Over budget');
  });
  expect((screen.getByRole('button', { name: 'Approve once' }) as HTMLButtonElement).disabled).toBe(false);

  const otherWindowMemory = new RichInteractionMemory({
    read: async () => localStorage.getItem(storageKey),
    write: async (value) => { localStorage.setItem(storageKey, value); },
  });
  const otherWindowCalls = new RichCallController(otherWindowMemory);
  await otherWindowCalls.call(
    'test-owner:multi-window-clear-error:call:run',
    { stateKey: 'test-owner:multi-window-clear-error', result: 'receipt', once: true },
    { plugin: 'demo', tool: 'approve', args: { id: '4' } },
    async () => ({ ok: true, result: { id: 'FROM-A-4' } }),
  );

  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: storageKey }));
  });
  await waitFor(() => {
    const doneButton = screen.getByRole('button', { name: 'richAnswer.callDone' }) as HTMLButtonElement;
    expect(doneButton.disabled).toBe(true);
  });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('FROM-A-4')).toBeTruthy();
});
