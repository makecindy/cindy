// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TableMessageDocument as TableView, TableDocumentRowContext, useTableDocumentList } from '@/session/TableMessageDocument';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';
import { RichContentContext, useMessageRichContentLifecycle } from '@/session/richContentContext';
import { RichContentRuntime } from '@/session/richContentRuntime';
import { SelectionQuoteContext } from '@/session/selectionQuote';
import { SidebarReadingHold } from '@/session/useSidebarReadingPosition';
import { parseMobileMarkdown } from '@/session/messageMarkdown';
import { buildMessageContentLayout } from '@/session/messageContentLayout';
import { ReadingScaleContext } from '@/theme/ReadingScaleContext';
import { type ReadingScale, lightColors } from '@/theme/tokens';
import * as tableHtml from '@/session/tableMessageHtml';
import { parseTableMessageObservation, supportsTableMessageDocument, tableMessageCss,
  TABLE_MESSAGE_SHELL, tableMessageUpdateScript, type TableMessageDocument } from '@/session/tableMessageHtml';

const native = vi.hoisted(() => ({ props: null as any, layout: null as any, layouts: [] as ((event: any) => void)[],
  height: 0, edge: 0, boxWidth: 360, live: 0, mounts: 0, appState: 'active' as 'active' | 'background',
  onAppStateChange: undefined as ((state: 'active' | 'background' | 'inactive') => void) | undefined,
  fontScale: 1, inject: vi.fn(), syncLayout: vi.fn(), open: vi.fn(), pin: vi.fn(), quote: vi.fn(), side: vi.fn() }));
vi.mock('react-native', () => ({
  View: (props: any) => {
    if (props.testID === 'message.tableTextDocument') {
      native.layout = props.onLayout; native.layouts.push(props.onLayout); native.height = props.style.height;
      props.ref.current = { getBoundingClientRect: () => ({ top: 0, width: native.boxWidth, height: native.height }) };
    }
    return props.children;
  }, StyleSheet: { hairlineWidth: 1 },
  AppState: {
    get currentState() { return native.appState; },
    addEventListener: (_event: string, callback: typeof native.onAppStateChange) => {
      native.onAppStateChange = callback;
      return { remove: () => { if (native.onAppStateChange === callback) native.onAppStateChange = undefined; } };
    },
  },
}));
vi.mock('react-native-webview', async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import('react');
  return { WebView: forwardRef((props: any, ref) => {
  native.props = props;
  useImperativeHandle(ref, () => ({ injectJavaScript: native.inject }));
  useEffect(() => { native.live++; native.mounts++; return () => { native.live--; }; }, []);
  return null;
}) }; });
vi.mock('@/theme', async () => {
  const { lightColors, lineHeight } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }), lineHeight };
});
vi.mock('@legendapp/list/react-native', () => ({ useSyncLayout: () => native.syncLayout }));
vi.mock('@/session/sessionPaneMotion', () => ({ useSettledPaneEdge: () => native.edge }));
vi.mock('@/components/AppText', () => ({ MAX_FONT_SIZE_MULTIPLIER: 1.2 }));
vi.mock('@/platform/windowDimension', () => ({ useWindowFontScale: () => native.fontScale }));
vi.mock('@/session/MarkdownBlockCopyButton', () => ({ MarkdownBlockCopyButton: () => null }));
vi.mock('@/session/MailLinkSpan', () => ({ useOpenMailLink: () => native.open }));
vi.mock('@/session/ChatPathChipSpan', () => ({ useChatPathInteraction: () => ({ lit: true, onPress: native.open }) }));
vi.mock('@/session/SettingsLinkSpan', () => ({ useOpenSettingsLink: () => native.open }));
vi.mock('@/session/useMarkdownSessionLink', () => ({ useMarkdownSessionLink: () => ({ text: '任务', onPress: native.open }) }));
vi.mock('@/session/useMarkdownSessionLinkTitles', () => ({ useMarkdownSessionLinkTitles: () => ({}) }));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const markdown = '表前 中文 空格 🙂\n\n| A | B | C |\n|---|---|---|\n| 甲 | | 右端 |\n| 乙 | 两 个 | 末列 |\n\n表后 终点';
const layout = buildMessageContentLayout({ screenWidth: 390 });
const build = (text = markdown, width = 340) => {
  const content = tableHtml.buildTableMessageContent(parseMobileMarkdown(text),
    { minWidth: layout.markdownTableCellMinWidth, copyEnabled: true, streaming: false });
  return { ...content, tableStyles: content.tableStylesForWidth(width) };
};

describe('table message production content', () => {
  it('keeps spaces inside code cells when copying the complete table', () => {
    const result = build('| A | B | C |\n|---|---|---|\n| `  padded  ` | `  ` |  plain  |');
    expect(result.copies).toEqual([{ id: '0', kind: 'table', text: 'A\tB\tC\n  padded  \t  \tplain' }]);
  });

  it('keeps before/table/after and empty cells; native copy text contains no controls', () => {
    const result = build(); const root = document.createElement('div'); root.innerHTML = result.html;
    expect(root.firstElementChild?.textContent).toBe('表前 中文 空格 🙂');
    expect(root.lastElementChild?.textContent).toBe('表后 终点');
    expect([...root.querySelectorAll('tbody tr')].map(row => [...row.children].map(cell => cell.textContent)))
      .toEqual([['甲', '', '右端'], ['乙', '两 个', '末列']]);
    expect(result.copies).toEqual([{ id: '0', kind: 'table', text: 'A\tB\tC\n甲\t\t右端\n乙\t两 个\t末列' }]);
    expect(root.querySelector('[data-copy-slot]')?.textContent).toBe('');
    expect(root.querySelector('button')).toBeNull();
  });
  it('retains the native full grid when an authored row omits its last cell', () => {
    const result = build('| A | B | C |\n|---|---|---|\n| 短行 | 内容 |\n| 正常 | 两 个 | 末列 |');
    const root = document.createElement('div'); root.innerHTML = result.html;
    const rows = [...root.querySelectorAll('tr')];
    expect(rows.map(row => row.children.length)).toEqual([3, 3, 3]);
    expect(rows[1].lastElementChild?.textContent).toBe('');
    const style = document.createElement('style');
    style.textContent = result.tableStyles;
    document.head.append(style);
    try {
      const widths = (row: Element) => [...row.children].map(cell => parseFloat(getComputedStyle(cell).width));
      expect(widths(rows[0]).every(width => width > 0)).toBe(true);
      expect(widths(rows[2])).toEqual(widths(rows[0]));
    } finally { style.remove(); }
  });
  it('routes authored links and code paths by parser id without putting URLs into navigation', () => {
    const result = build('[外链](https://example.test/?q=secret) 和 [规则](/repo/AGENTS.md:2) 与 `src/a.ts`');
    const root = document.createElement('div'); root.innerHTML = result.html;
    expect(result.links.map(link => link.id)).toEqual(['0', '1', '2']);
    expect(root.querySelectorAll('[data-chat-link]')).toHaveLength(3);
    expect(root.querySelector('[href]')).toBeNull();
    expect(root.textContent).toBe('外链 和 规则 与 src/a.ts');
    expect(result.html).not.toContain('q=secret');
  });
  it('escapes author markup and preserves the original code payload for the native button', () => {
    const code = '<script>window.pwned=true</script>\n`中文`';
    const result = build('```js\n' + code + '\n```');
    const root = document.createElement('div'); root.innerHTML = result.html;
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('pre')?.textContent).toBe(code);
    expect(result.copies).toEqual([{ id: '0', kind: 'code', text: code }]);
    expect(supportsTableMessageDocument(parseMobileMarkdown(markdown))).toBe(true);
    for (const rich of ['![image](https://example.test/x.png)', '$$\nx^2\n$$', '```mermaid\ngraph TD;A-->B\n```']) {
      expect(supportsTableMessageDocument(parseMobileMarkdown(rich))).toBe(false);
    }
  });
});

describe('bounded message document protocol', () => {
  it('rejects stale callbacks, invalid height/slots and arbitrary action payloads', () => {
    const read = (value: unknown) => parseTableMessageObservation(JSON.stringify(value), 'current', 10000);
    expect(read({ kind: 'height', revision: 'old', height: 10, width: 340, slots: [] })).toBeNull();
    expect(read({ kind: 'link', revision: 'old', id: '0', action: 'open' })).toBeNull();
    expect(read({ kind: 'link', revision: 'current', id: 'https://attacker', action: 'open' })).toBeNull();
    expect(read({ kind: 'clipboard', revision: 'current', text: 'injected' })).toBeNull();
    for (const height of [0, -1, 10001, null]) {
      expect(read({ kind: 'height', revision: 'current', height, width: 340, slots: [] })).toBeNull();
    }
    expect(read({ kind: 'height', revision: 'current', height: 100, width: 340,
      slots: [{ id: '0', top: 101, height: 20 }] })).toBeNull();
    expect(read({ kind: 'height', revision: 'current', height: 100, width: 340, slots: [] }))
      .toEqual({ kind: 'height', revision: 'current', height: 100, width: 340, slots: [] });
  });
});

describe('trusted shell updates', () => {
  beforeEach(() => {
    document.documentElement.innerHTML = new DOMParser().parseFromString(TABLE_MESSAGE_SHELL, 'text/html').documentElement.innerHTML;
    Object.assign(window, { ResizeObserver: class { observe() {} disconnect() {} },
      ReactNativeWebView: { postMessage: vi.fn() }, requestAnimationFrame: (run: () => void) => { run(); return 1; } });
    for (const script of document.querySelectorAll('script')) window.eval(script.textContent ?? '');
  });
  it('reflows a wider table without replacing the DOM range during a resize', () => {
    const narrow = build(markdown, 280);
    window.eval(tableMessageUpdateScript({ revision: 'narrow', html: narrow.html,
      css: narrow.tableStyles, selectable: true, links: {} }));
    const cell = document.querySelector('tbody td')!;
    const startWidth = parseFloat(getComputedStyle(cell).width);
    const range = document.createRange();
    range.selectNodeContents(cell);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const wide = build(markdown, 680);
    window.eval(tableMessageUpdateScript({ revision: 'wide', html: wide.html,
      css: wide.tableStyles, selectable: true, links: {} }));
    expect(parseFloat(getComputedStyle(cell).width)).toBeGreaterThan(startWidth);
    expect(document.querySelector('tbody td')).toBe(cell);
    expect(String(selection)).toBe('甲');
  });
  it('preserves paragraph boundaries and spaces across inline nodes in the selectable body', () => {
    const first = '中文  spaces **粗体**  `inline  code`  [链接](https://example.test)\n同段第二行 two  spaces。';
    const result = build(`${first}\n\n${markdown}\n\n\`\`\`txt\na  b\n\`\`\``);
    window.eval(tableMessageUpdateScript({ revision: 'spaces', html: result.html,
      css: tableMessageCss(lightColors, 1, layout, 1), selectable: true, links: {} }));
    const body = document.querySelector('#xdt-content')!;
    const paragraph = body.querySelector('p')!;
    expect(paragraph.textContent).toBe('中文  spaces 粗体  inline  code  链接\n同段第二行 two  spaces。');
    expect(paragraph.querySelector('strong')?.textContent).toBe('粗体');
    expect(getComputedStyle(body).whiteSpace).toBe('pre-wrap');
    expect(getComputedStyle(body.querySelector('pre')!).whiteSpace).toBe('pre-wrap');
    const plainCss = tableMessageCss(lightColors, 1, layout, 1);
    expect(plainCss).toContain(`.doc-table th{background:${lightColors.surfaceElevated}`);
    expect(plainCss).not.toContain('.doc-table td{background:');
    const wallCss = tableMessageCss(lightColors, 1, layout, 1, { bodyFill: '#F9F9F6F4', headerFill: '#FFFFFCF4' });
    expect(wallCss).toContain('.doc-table th{background:#FFFFFCF4');
    expect(wallCss).toContain('.doc-table td{background:#F9F9F6F4}');
  });
  it('keeps a table range when a link outside it receives a new title', () => {
    const result = build('[旧任务标题](https://example.test)\n\n' + markdown);
    const payload: TableMessageDocument = { revision: 'title', css: '', html: result.html, selectable: true,
      links: { '0': { text: '旧任务标题', lit: true } } };
    window.eval(tableMessageUpdateScript(payload));
    const link = document.querySelector('[data-chat-link]')!;
    const cell = document.querySelector('tbody td')!;
    const range = document.createRange();
    range.selectNodeContents(cell);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    window.eval(tableMessageUpdateScript({ ...payload, links: { '0': { text: '新任务标题', lit: true } } }));
    expect(link.textContent).toBe('新任务标题');
    expect(selection.rangeCount).toBe(1);
    expect(selection.getRangeAt(0)).toBe(range);
    expect(String(selection)).toBe('甲');
  });
  it('preserves an existing selected text node during style/link updates and treats author JS as data', () => {
    const result = build('[中文 空格](https://example.test)\n\n' + markdown);
    const payload: TableMessageDocument = { revision: '1', css: '', html: result.html, selectable: true,
      links: { '0': { text: '中文 空格', lit: true } } };
    window.eval(tableMessageUpdateScript(payload));
    const el = document.querySelector('[data-chat-link]')!; const node = el.firstChild!;
    const range = document.createRange(); range.selectNodeContents(el);
    window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    window.eval(tableMessageUpdateScript({ ...payload, revision: '2', css: 'body{font-size:19px}' }));
    expect(el.firstChild).toBe(node);
    expect(String(window.getSelection())).toBe('中文 空格');
    window.eval(tableMessageUpdateScript({ ...payload, revision: '3', links: {
      '0': { text: '</span><script>window.pwned=true</script>', lit: true },
    } }));
    expect(el.textContent).toBe('</span><script>window.pwned=true</script>');
    expect(window.getSelection()?.rangeCount).toBe(0);
    expect((window as any).pwned).toBeUndefined();
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const messages = (window as any).ReactNativeWebView.postMessage.mock.calls.map(([value]: [string]) => JSON.parse(value));
    expect(messages.at(-1)).toEqual({ kind: 'link', revision: '3', id: '0', action: 'open' });
  });
});

describe('actual message carrier lifecycle', () => {
  let root: Root, runtime: RichContentRuntime;
  const ready = vi.fn(), fail = vi.fn();
  const source = '[外链](https://example.test)\n\n' + markdown;
  const context = { commitQuote: native.quote, askInSideChat: native.side };
  beforeEach(() => {
    vi.useFakeTimers(); native.fontScale = 1; native.edge = 0; native.boxWidth = 360; native.syncLayout.mockReset();
    native.appState = 'active'; native.onAppStateChange = undefined; native.layouts = [];
    native.mounts = 0; native.live = 0;
    native.inject.mockClear(); native.open.mockClear(); native.pin.mockClear(); native.quote.mockClear();
    ready.mockClear(); fail.mockClear();
    runtime = new RichContentRuntime(); root = createRoot(document.createElement('div'));
  });
  afterEach(() => { act(() => root.unmount()); runtime.clear(); vi.useRealTimers(); });
  const paint = (text = source, visible = true, step: ReadingScale = 'md', rowLayout = layout, after: ReactNode = null) => {
    act(() => root.render(createElement(ReadingScaleContext.Provider, { value: step },
      createElement(RichContentContext.Provider, { value: runtime },
      createElement(TableDocumentRowContext.Provider, { value: { key: 'row', visible, pin: native.pin } },
        createElement(SelectionQuoteContext.Provider, { value: context },
          createElement(TableView, { text, blocks: parseMobileMarkdown(text), layout: rowLayout,
            documentKey: 'one-message', selectable: true, initialHeight: 120,
            onReadyChange: ready, onFailure: fail }), after))))));
  };
  const draw = (text = source, visible = true, advance = 250, step: ReadingScale = 'md') => {
    paint(text, visible, step);
    act(() => native.layout({ nativeEvent: { layout: { width: 360 } } }));
    act(() => vi.advanceTimersByTime(advance));
  };
  const payload = () => {
    const script = native.inject.mock.calls.at(-1)![0] as string;
    return JSON.parse(script.slice(script.indexOf('?.(') + 3, -7)) as TableMessageDocument;
  };
  const load = () => { act(() => native.props.onLoadEnd()); return payload(); };
  type CompanionRow = { key: string; visible: boolean };
  function CompanionTableHistory({ historyActive = true, rows }: { historyActive?: boolean; rows: CompanionRow[] }) {
    useMessageRichContentLifecycle(runtime, historyActive, true);
    return createElement(MessageHistoryActive.Provider, { value: historyActive },
      createElement(ReadingScaleContext.Provider, { value: 'md' as ReadingScale },
        createElement(RichContentContext.Provider, { value: runtime },
          createElement(SelectionQuoteContext.Provider, { value: context },
            ...rows.map(row => createElement(TableDocumentRowContext.Provider, { key: row.key,
              value: { key: row.key, visible: row.visible, pin: native.pin } },
              createElement(TableView, { text: source, blocks: parseMobileMarkdown(source), layout,
                documentKey: row.key, selectable: true, initialHeight: 120, onReadyChange: ready, onFailure: fail })))))));
  }
  const renderCompanion = (rows: CompanionRow[], historyActive = true) => {
    native.layouts = [];
    act(() => root.render(createElement(CompanionTableHistory, { historyActive, rows })));
  };
  const layoutCompanion = () => {
    act(() => { for (const onLayout of [...native.layouts]) onLayout({ nativeEvent: { layout: { width: 360 } } }); });
  };
  const changeNativeAppState = (next: typeof native.appState) => {
    act(() => { native.appState = next; native.onAppStateChange?.(next); });
  };
  const send = (value: unknown, props = native.props) => act(() => props.onMessage({ nativeEvent: { data: JSON.stringify(value) } }));
  it('registers first/revised link actions, rejects stale height and quote, and applies the AppText font cap', () => {
    draw(); let current = load();
    expect(current.links['0']).toMatchObject({ text: '外链', lit: true });
    send({ kind: 'link', revision: current.revision, id: '0', action: 'open' });
    expect(native.open).toHaveBeenCalledTimes(1);
    const old = native.props, oldRevision = current.revision, oldKey = old.menuItems[0].key;
    send({ kind: 'height', revision: current.revision, height: 420, width: 360.76, slots: [] });
    expect(native.height).toBe(420);
    draw(source + '\n\n修订'); current = load();
    expect(current.links['0'].lit).toBe(true);
    send({ kind: 'height', revision: oldRevision, height: 999, width: 360, slots: [] }, old);
    expect(native.height).not.toBe(999);
    act(() => old.onCustomMenuSelection({ nativeEvent: { key: oldKey, selectedText: '旧正文' } }));
    expect(native.quote).not.toHaveBeenCalled();
    act(() => native.props.onCustomMenuSelection({ nativeEvent: { key: native.props.menuItems[0].key, selectedText: '中文 🙂' } }));
    expect(native.quote).toHaveBeenCalledWith('中文 🙂');
    native.fontScale = 1.6; draw(source + '\n\n修订'); current = payload();
    expect(native.props.textZoom).toBe(100);
    const style = document.createElement('style'); style.textContent = current.css; document.head.append(style);
    expect(getComputedStyle(document.body).fontSize).toBe('20.4px');
    style.remove();
    send({ kind: 'height', revision: oldRevision, height: 800, width: 360, slots: [] });
    expect(native.height).not.toBe(800);
  });

  it('reflows tablet and split-screen widths without rebuilding unchanged table markup', () => {
    const buildContent = vi.spyOn(tableHtml, 'buildTableMessageContent');
    const blocks = parseMobileMarkdown(source);
    const resize = (screenWidth: number, width: number) => {
      act(() => root.render(createElement(TableView, { text: source, blocks,
        layout: buildMessageContentLayout({ screenWidth }), documentKey: 'one-message', selectable: true })));
      act(() => native.layout({ nativeEvent: { layout: { width } } }));
    };
    try {
      resize(672, 608);
      const first = load();
      resize(760, 695);
      const wide = payload();
      expect(wide.revision).not.toBe(first.revision);
      expect(wide.html).toBe(first.html);
      expect(wide.links).toEqual(first.links);
      expect(wide.css).toContain('nth-child(1){width:232px;');
      expect(wide.css).toContain('nth-child(3){width:231px;');
      resize(390, 300);
      const narrow = payload();
      expect(narrow.css).toContain('nth-child(1){width:112px;');
      expect(buildContent).toHaveBeenCalledTimes(1);
      resize(340, 280);
      expect(payload().css).toContain('nth-child(1){width:96px;');
      send({ kind: 'height', revision: wide.revision, height: 650, width: 280, slots: [] });
      expect(native.height).not.toBe(650);
      send({ kind: 'height', revision: payload().revision, height: 430, width: 280, slots: [] });
      expect(native.height).toBe(430);
    } finally { buildContent.mockRestore(); }
  });

  it('reflows and remeasures the same message after a reading size change', () => {
    native.fontScale = 1.6;
    draw();
    const old = load();
    draw(source, true, 250, 'xl');
    const current = payload();
    expect(current.revision).not.toBe(old.revision);
    const css = document.createElement('style');
    css.textContent = current.css;
    document.head.append(css);
    expect(getComputedStyle(document.body).fontSize).toBe('25.5px');
    expect(getComputedStyle(document.body).lineHeight).toBe('39px');
    css.remove();
    send({ kind: 'height', revision: old.revision, height: 900, width: 360, slots: [] });
    expect(native.height).not.toBe(900);
  });

  it('waits for the repaint before shrinking but makes room before growing', () => {
    draw();
    const narrow = load();
    send({ kind: 'height', revision: narrow.revision, height: 900, width: 360, slots: [] });
    const resize = (width: number) => act(() => native.layout({ nativeEvent: { layout: { width } } }));
    native.syncLayout.mockClear();
    resize(640);
    expect(native.height).toBe(900);
    send({ kind: 'height', revision: payload().revision, height: 700, width: 360, slots: [] });
    expect(native.height).toBe(900);
    expect(native.syncLayout).not.toHaveBeenCalled();
    send({ kind: 'height', revision: payload().revision, height: 600, width: 640, slots: [] });
    expect(native.height).toBe(600);
    expect(native.syncLayout).toHaveBeenCalledTimes(1);
    resize(360);
    expect(native.height).toBe(900);
    expect(native.syncLayout).toHaveBeenCalledTimes(2);
    send({ kind: 'height', revision: payload().revision, height: 900, width: 360, slots: [] });
    resize(640);
    expect(native.height).toBe(900);
    send({ kind: 'height', revision: payload().revision, height: 600, width: 640, slots: [] });
    expect(native.height).toBe(600);
  });

  it('makes room in the commit that narrows the pane instead of waiting for the layout event', () => {
    draw();
    const narrow = load();
    send({ kind: 'height', revision: narrow.revision, height: 900, width: 360, slots: [] });
    act(() => native.layout({ nativeEvent: { layout: { width: 640 } } }));
    send({ kind: 'height', revision: payload().revision, height: 600, width: 640, slots: [] });
    expect(native.height).toBe(600);
    native.syncLayout.mockClear();
    native.edge = 350;
    paint(source, true, 'md', buildMessageContentLayout({ screenWidth: 704 }));
    expect(native.height).toBe(900);
    expect(native.syncLayout).toHaveBeenCalledTimes(1);
  });

  it('settles the reading position after the list measures the taller document', () => {
    let measured = 0, announce = () => {};
    const settled: number[] = [];
    const settle = () => { settled.push(measured); };
    function ListMeasurement() {
      const [pass, setPass] = useState(0);
      announce = () => setPass(value => value + 1);
      useLayoutEffect(() => { measured = native.height; }, [pass]);
      return null;
    }
    const after = () => [createElement(ListMeasurement, { key: 'list' }), createElement(SidebarReadingHold, { key: 'hold', settle })];
    native.syncLayout.mockImplementation(() => announce());
    draw();
    const narrow = load();
    send({ kind: 'height', revision: narrow.revision, height: 900, width: 360, slots: [] });
    act(() => native.layout({ nativeEvent: { layout: { width: 640 } } }));
    paint(source, true, 'md', layout, after());
    send({ kind: 'height', revision: payload().revision, height: 600, width: 640, slots: [] });
    expect(measured).toBe(600);
    settled.length = 0;
    native.edge = 350;
    paint(source, true, 'md', buildMessageContentLayout({ screenWidth: 704 }), after());
    expect(settled).toEqual([900]);
  });

  it('keeps the new carrier pinned when an old carrier in the same message releases its range', () => {
    let list!: ReturnType<typeof useTableDocumentList>;
    function Probe() { list = useTableDocumentList(runtime); return null; }
    act(() => root.render(createElement(Probe)));
    act(() => list.context.pin('row', true, 'first'));
    act(() => list.context.pin('row', true, 'second'));
    act(() => list.context.pin('row', false, 'first'));
    expect(list.alwaysRender?.keys).toEqual(['row']);
    act(() => list.context.pin('row', false, 'second'));
    expect(list.alwaysRender).toBeUndefined();
  });
  it('retains the selected document outside the viewport, then releases and restores its measured height', () => {
    draw(); const first = load();
    send({ kind: 'height', revision: first.revision, height: 430, width: 360, slots: [] });
    send({ kind: 'selection', revision: first.revision, active: true });
    draw(source, false);
    expect(native.live).toBe(1); expect(native.pin).toHaveBeenLastCalledWith('row', true, expect.any(String));
    expect(ready).toHaveBeenLastCalledWith(true);
    const previousMount = native.props;
    send({ kind: 'selection', revision: payload().revision, active: false });
    expect(native.live).toBe(0);
    expect(ready).toHaveBeenLastCalledWith(false);
    act(() => runtime.onScroll());
    draw(source, true, 100);
    expect(native.live).toBe(0);
    expect(ready).toHaveBeenLastCalledWith(false);
    draw(); const current = load();
    expect(native.live).toBe(1); expect(native.height).toBe(430);
    act(() => previousMount.onError());
    send({ kind: 'height', revision: current.revision, height: 500, width: 360, slots: [] }, previousMount);
    expect(fail).not.toHaveBeenCalled();
    expect(ready).toHaveBeenLastCalledWith(false);
    send({ kind: 'height', revision: current.revision, height: 431, width: 360, slots: [] });
    expect(ready).toHaveBeenLastCalledWith(true);
  });
  it('unmounts the table WebView and clears selection pin when the history becomes inactive', () => {
    const drawWithHistoryActive = (historyActive: boolean) => {
      act(() => root.render(createElement(MessageHistoryActive.Provider, { value: historyActive },
        createElement(ReadingScaleContext.Provider, { value: 'md' as ReadingScale },
          createElement(RichContentContext.Provider, { value: runtime },
            createElement(TableDocumentRowContext.Provider, { value: { key: 'row', visible: true, pin: native.pin } },
              createElement(SelectionQuoteContext.Provider, { value: context },
                createElement(TableView, { text: source, blocks: parseMobileMarkdown(source), layout,
                  documentKey: 'one-message', selectable: true, initialHeight: 120,
                  onReadyChange: ready, onFailure: fail }))))))));
      act(() => native.layout({ nativeEvent: { layout: { width: 360 } } }));
      act(() => vi.advanceTimersByTime(250));
    };
    drawWithHistoryActive(true);
    const first = load();
    send({ kind: 'selection', revision: first.revision, active: true });
    expect(native.live).toBe(1);
    expect(native.pin).toHaveBeenLastCalledWith('row', true, expect.any(String));
    drawWithHistoryActive(false);
    expect(native.live).toBe(0);
    expect(native.pin).toHaveBeenLastCalledWith('row', false, expect.any(String));
  });
  it('pauses companion table admission in background and keeps the mounted table across later background transitions', () => {
    native.appState = 'background';
    renderCompanion([{ key: 'row-a', visible: true }]);
    layoutCompanion();
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(0);
    expect(native.live).toBe(0);
    expect(native.onAppStateChange).toEqual(expect.any(Function));
    changeNativeAppState('active');
    act(() => vi.advanceTimersByTime(39));
    expect(native.mounts).toBe(0);
    act(() => vi.advanceTimersByTime(1));
    expect(native.mounts).toBe(1);
    expect(native.live).toBe(1);
    const mounted = native.props;
    changeNativeAppState('background');
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(1);
    expect(native.live).toBe(1);
    expect(native.props).toBe(mounted);
    changeNativeAppState('active');
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(1);
    expect(native.live).toBe(1);
    expect(native.props).toBe(mounted);
  });
  it('cancels waiting companion tables and promotes released slots only after returning to foreground', () => {
    const rows = (visible: string[]) => ['row-a', 'row-b', 'row-c', 'row-d']
      .map(key => ({ key, visible: visible.includes(key) }));
    renderCompanion(rows(['row-a', 'row-b', 'row-c', 'row-d']));
    layoutCompanion();
    act(() => vi.advanceTimersByTime(40));
    expect(native.mounts).toBe(1);
    expect(native.live).toBe(1);
    act(() => vi.advanceTimersByTime(100));
    expect(native.mounts).toBe(2);
    expect(native.live).toBe(2);
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(2);
    expect(native.onAppStateChange).toEqual(expect.any(Function));
    changeNativeAppState('background');
    renderCompanion(rows(['row-b', 'row-d']));
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(2);
    expect(native.live).toBe(1);
    changeNativeAppState('active');
    act(() => vi.advanceTimersByTime(39));
    expect(native.mounts).toBe(2);
    act(() => vi.advanceTimersByTime(1));
    expect(native.mounts).toBe(3);
    expect(native.live).toBe(2);
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(3);
    expect(native.live).toBe(2);
  });
  it('discards pending companion table work when history becomes inactive', () => {
    native.appState = 'background';
    renderCompanion([{ key: 'row-a', visible: true }]);
    layoutCompanion();
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(0);
    expect(native.onAppStateChange).toEqual(expect.any(Function));
    renderCompanion([{ key: 'row-a', visible: true }], false);
    expect(native.onAppStateChange).toBeUndefined();
    native.appState = 'active';
    act(() => vi.advanceTimersByTime(500));
    expect(native.mounts).toBe(0);
    renderCompanion([{ key: 'row-a', visible: true }]);
    layoutCompanion();
    act(() => vi.advanceTimersByTime(39));
    expect(native.mounts).toBe(0);
    act(() => vi.advanceTimersByTime(1));
    expect(native.mounts).toBe(1);
    expect(native.live).toBe(1);
  });
});
