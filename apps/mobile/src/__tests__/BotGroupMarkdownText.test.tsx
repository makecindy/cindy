// @vitest-environment jsdom
import { act, createElement, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { palettes, type ThemeMode } from '@/theme/tokens';
import { ReadingScaleContext } from '@/theme/ReadingScaleContext';

const viewport = vi.hoisted(() => ({ os: 'ios', size: { width: 360, height: 800, fontScale: 1, scale: 3 }, listeners: new Set<() => void>(), layouts: [] as (number | undefined)[] }));

const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark' }));

const actions = vi.hoisted(() => ({ textRenders: 0, open: vi.fn(async (_url: string) => undefined), copy: vi.fn(async (_text: string) => undefined) }));

vi.mock('react-native', async () => {
  const React = await import('react');
  const flat = (style: unknown): Record<string, unknown> =>
    Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
  const host = (tag: string) => ({ children, style, horizontal, onLayout, testID, selectable, onPress, onTouchStart, accessibilityRole }: any) => {
    React.useEffect(() => { onLayout?.({ nativeEvent: { layout: { width: 280 } } }); }, [onLayout]);
    return React.createElement(tag, { 'data-style': JSON.stringify(flat(style)),
      'data-horizontal': horizontal, 'data-testid': testID, 'data-selectable': selectable, 'data-role': accessibilityRole, onClick: onPress, onTouchStart }, children);
  };
  return {
    View: host('div'),
    ScrollView: host('section'),
    Text: host('span'),
    Pressable: ({ children, onPress, onLongPress, disabled, testID, style, accessibilityRole }: any) => React.createElement('button', {
      onClick: onPress, onContextMenu: onLongPress, disabled, 'data-testid': testID,
      'data-role': accessibilityRole, 'data-style': JSON.stringify(flat(typeof style === 'function' ? style({ pressed: false }) : style)),
    }, children),
    Switch: () => null,
    Modal: ({ children }: any) => React.createElement('div', {}, children),
    Alert: { alert: () => undefined },
    AppState: { addEventListener: () => ({ remove() {} }) },
    ActivityIndicator: () => null,
    Linking: { openURL: actions.open },
    Dimensions: { get: () => viewport.size, addEventListener: (_: string, listener: () => void) => { viewport.listeners.add(listener); return { remove: () => viewport.listeners.delete(listener) }; } },
    useWindowDimensions: () => React.useSyncExternalStore(listener => { viewport.listeners.add(listener); return () => viewport.listeners.delete(listener); }, () => viewport.size),
    StyleSheet: { create: (s: any) => s, flatten: flat, hairlineWidth: 1 },
    Platform: { get OS() { return viewport.os; }, set OS(os: string) { viewport.os = os; }, select: (s: any) => s[viewport.os] ?? s.default },
  };
});
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text, MAX_FONT_SIZE_MULTIPLIER: 1.5, TextInput: ({ value, onChangeText, accessibilityLabel }: any) => createElement('input', { value, 'aria-label': accessibilityLabel, onChange: (event: any) => onChangeText(event.target.value) }) }));
vi.mock('react-native-uitextview', async () => {
  const React = await import('react');
  const { StyleSheet } = await import('react-native');
  return { UITextView: ({ children, uiTextView, selectable, style, onPress, onTouchStart, accessibilityRole }: any) => { actions.textRenders++; return React.createElement('span', {
    'data-uitextview': uiTextView ? 'root' : 'span', 'data-selectable': selectable,
    'data-style': JSON.stringify(StyleSheet.flatten(style) ?? {}), 'data-role': accessibilityRole, onClick: onPress, onTouchStart,
  }, children); } };
});
vi.mock('@/session/SelectionMenuText', async () => ({ SelectionMenuText: (await import('react-native')).Text }));
vi.mock('@/session/ShareMessageCheckbox', () => ({ useCancelShareSelectionRowTap: () => null }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock('lucide-react-native', () => Object.fromEntries(['Copy', 'CircleAlert', 'Mail', 'CalendarDays', 'Folder', 'ChartColumn', 'Check', 'Info', 'Clock', 'MapPin', 'Coffee', 'Image', 'Users', 'Star', 'Download', 'Grid2x2', 'Moon', 'Scan', 'Sun'].map(name => [name, () => null])));
vi.mock('react-native-svg', () => Object.fromEntries(['default', 'Path', 'Rect', 'Ellipse', 'Polygon', 'Polyline', 'Line', 'Circle', 'Text'].map(name => [name, () => null])));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/PreviewChrome', () => ({ PreviewHeader: () => null, PreviewFooter: ({ children }: any) => createElement('footer', {}, children), PreviewIconButton: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'group-rich-test' } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/session/messageContentLayout', async (original) => {
  const actual = await original<typeof import('@/session/messageContentLayout')>();
  return { ...actual, buildMessageContentLayout: (input: Parameters<typeof actual.buildMessageContentLayout>[0]) => {
    viewport.layouts.push(input.screenWidth);
    return actual.buildMessageContentLayout(input);
  } };
});
vi.mock('@/session/MessageRenderer', async () => {
  const { RichAnswer } = await import('@/session/RichAnswer');
  const { splitRichAnswer } = await import('@cindy/maker-shared/rich-answer');
  const { createContext } = await import('react');
  return { MessageHeavyContentVisibilityContext: createContext(true), MarkdownBody: ({ text, richStateKey, publicMediaOnly, codeCopyEnabled, layout }: any) => createElement('div', { 'data-public-media-only': publicMediaOnly, 'data-rich-compact': layout?.compact, 'data-rich-table-width': layout?.markdownTableCellMinWidth },
    splitRichAnswer(text).map(part => part.kind === 'rich'
      ? createElement(RichAnswer, { key: part.key, source: part.source, complete: true, stateKey: `${richStateKey}:${part.key}`,
        renderMedia: (node: any) => createElement('span', {}, /^https?:/.test(node.props.src) ? node.props.src : node.props.alt),
        renderMarkdown: (source: string) => createElement(BotGroupMarkdownText, { content: source, richContent: true, interactive: codeCopyEnabled }) }) : part.source)) };
});
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'), monoFont: 'Menlo',
  useThemedStyles: (make: (colors: any) => any) => useMemo(() => make(palettes[theme.mode]), [make, theme.mode]),
  useTheme: () => ({ colors: palettes[theme.mode], mode: theme.mode }),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('@/session/messageActions', () => ({ writeClipboardText: actions.copy }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: { cache: 'mock-cache' } }));
vi.mock('react-native-webview', async () => {
  const React = await import('react');
  return { WebView: React.forwardRef(({ source, ...props }: any, ref) => {
    React.useImperativeHandle(ref, () => ({ injectJavaScript() {} }));
    return React.createElement('div', { 'data-webview': source?.html?.includes('katex') ? 'math' : 'mermaid', 'data-testid': props.testID });
  }) };
});

import { BotGroupMarkdownText, BotGroupUserText } from '@/session/BotGroupMessageText';
import { botGroupMentionMember, splitMobileBotGroupMentionSegments } from '@/session/botGroupMentions';

let root: Root;
let node: HTMLDivElement;
beforeEach(() => {
  viewport.os = 'ios';
  viewport.size = { width: 360, height: 800, fontScale: 1, scale: 3 };
  viewport.layouts.length = 0;
  actions.textRenders = 0;
  theme.mode = 'light';
  actions.open.mockClear();
  actions.copy.mockClear();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
});

it('preserves the authored line spacing in a human group message', async () => {
  const content = '一、甲\n二、乙\n\n三、丙\n\n\n**四、丁**';
  await act(async () => root.render(createElement(BotGroupMarkdownText, { content, authorKind: 'user' })));
  expect(node.textContent).toBe(content.replaceAll('**', ''));
});

it('opens HTTP(S) links in rich group bodies while local and task links stay inert', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    richContent: true,
    content: '[网页](https://example.com/a) http://example.com/b [文件](/private/report.md) [任务](cindy://session/private)',
  })));
  for (const label of ['网页', 'example.com/b']) {
    const span = [...node.querySelectorAll('span')].filter(el => el.textContent === label).at(-1)!;
    await act(async () => span.click());
    expect(styleOf(label).textDecorationLine).toBe('underline');
  }
  expect(actions.open.mock.calls.map(call => call[0])).toEqual(['https://example.com/a', 'http://example.com/b']);
  for (const label of ['文件', '任务']) {
    const span = [...node.querySelectorAll('span')].filter(el => el.textContent === label).at(-1)!;
    await act(async () => span.click());
    expect(styleOf(label).textDecorationLine).toBeUndefined();
  }
  expect(actions.open).toHaveBeenCalledTimes(2);
});

it('shows bare GitHub links as chip-filled short references in rich group bodies', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    richContent: true,
    content: '看 https://github.com/makecindy/cindy/pull/13638 和 https://example.com/a',
  })));
  expect(styleOf('makecindy/cindy#13638')).toMatchObject({ textDecorationLine: 'underline', backgroundColor: palettes.light.surfaceChip });
  expect(styleOf('example.com/a').backgroundColor).toBeUndefined();
  const span = [...node.querySelectorAll('span')].filter(el => el.textContent === 'makecindy/cindy#13638').at(-1)!;
  await act(async () => span.click());
  expect(actions.open.mock.calls.map(call => call[0])).toEqual(['https://github.com/makecindy/cindy/pull/13638']);
});

it('reuses code coloring and block copy, diagram opening and formula rendering in complete group bodies', async () => {
  const openDiagram = vi.fn();
  const code = 'const answer = 42;';
  const diagram = 'flowchart LR\nA --> B';
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    richContent: true, onOpenDiagram: openDiagram,
    content: '```typescript\n' + code + '\n```\n\n```mermaid\n' + diagram + '\n```\n\n$$\n\\frac{1}{2}\n$$\n\n$x^2$',
  })));
  expect(styleOf('const').color).toBe(palettes.light.syntaxKeyword);
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="message.markdownCodeCopyButton"]')!.click());
  expect(actions.copy).toHaveBeenCalledWith(code);
  expect(node.querySelector('[data-testid="botGroup.mermaidDiagram"]')).not.toBeNull();
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="botGroup.openDiagram"]')!.click());
  expect(openDiagram).toHaveBeenCalledWith(diagram);
  expect(node.querySelector('[data-testid="botGroup.mathFormula"]')).not.toBeNull();
  expect(node.textContent).toContain('x²');
});

const GROUP_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="8" height="8" fill="#1976d2"/></svg>';
const svgReply = '看图：\n\n```svg\n' + GROUP_SVG + '\n```';
const byTestId = (id: string) => node.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

it('draws a closed svg fence in a rich group body and switches to its source', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, { authorKind: 'bot', richContent: true, content: svgReply })));
  expect(byTestId('message.svgBlock')).not.toBeNull();
  expect(byTestId('message.svgDrawing')).not.toBeNull();
  expect(node.textContent).not.toContain('<rect');
  await act(async () => byTestId('message.svgToggle')!.click());
  expect(byTestId('message.svgDrawing')).toBeNull();
  expect(node.textContent).toContain('<rect');
});

it('keeps a group svg drawing but offers no svg actions when the body is not interactive', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, { authorKind: 'bot', richContent: true, interactive: false, content: svgReply })));
  expect(byTestId('message.svgDrawing')!.disabled).toBe(true);
  expect(byTestId('message.svgToggle')).toBeNull();
  expect(byTestId('message.svgCopy')).toBeNull();
  expect(byTestId('message.svgViewOriginal')).toBeNull();
});

it('shows a group svg fence as plain source when rich content is off', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, { authorKind: 'bot', content: svgReply })));
  expect(byTestId('message.svgBlock')).toBeNull();
  expect(node.textContent).toContain('<rect');
});

it('keeps group image selection free of link, code-copy and diagram actions', async () => {
  const openDiagram = vi.fn();
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    richContent: true, interactive: false, onOpenDiagram: openDiagram,
    content: '[网页](https://example.com) https://github.com/makecindy/cindy/pull/13638\n\n```js\nconst a = 1;\n```\n\n```mermaid\ngraph LR\nA --> B\n```',
  })));
  await act(async () => [...node.querySelectorAll('span')].filter(el => el.textContent === '网页').at(-1)!.click());
  await act(async () => [...node.querySelectorAll('span')].filter(el => el.textContent === 'makecindy/cindy#13638').at(-1)!.click());
  expect(actions.open).not.toHaveBeenCalled();
  expect(styleOf('makecindy/cindy#13638').backgroundColor).toBe(palettes.light.surfaceChip);
  expect(styleOf('makecindy/cindy#13638').textDecorationLine).toBeUndefined();
  expect(node.querySelector('[data-testid="message.markdownCodeCopyButton"]')).toBeNull();
  expect(node.querySelector('[data-testid="botGroup.openDiagram"]')).toBeNull();
  expect(styleOf('const').color).toBe(palettes.light.syntaxKeyword);
});

it('keeps table columns aligned across short, long and empty cells, with horizontal overflow', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    content: '| 项目 | 说明 | 状态 |\n| --- | --- | --- |\n| A | **很长的说明内容需要在所属单元格内换行，不能串到下一列** | 完成 |\n| B | | 进行中 |',
  })));
  const scroll = node.querySelector('section[data-horizontal="true"]');
  expect(scroll).not.toBeNull();
  const rows = [...scroll!.firstElementChild!.children];
  expect(rows).toHaveLength(3);
  const widths = rows.map(row => [...row.children].map(cell => JSON.parse(cell.getAttribute('data-style')!).width));
  expect(widths[0]).toHaveLength(3);
  expect(widths[1]).toEqual(widths[0]);
  expect(widths[2]).toEqual(widths[0]);
  expect(widths[0].reduce((a, b) => a + b, 0)).toBeGreaterThan(280);
  expect([...rows[2].children].map(cell => cell.textContent)).toEqual(['B', '', '进行中']);
  expect(styleOf('很长的说明内容需要在所属单元格内换行，不能串到下一列').fontWeight).toBe('600');
  expect(node.textContent).not.toContain(' | ');
});

it.each(['markdown', 'rich-answer'])('copies an entire %s group table and hides the action in noninteractive bodies', async kind => {
  const table = '| A | B |\n| --- | --- |\n| **1** | 2 |\n| 3 | |';
  const content = kind === 'markdown' ? table : '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'm', kind: 'markdown', props: { text: table } }) + '\n```';
  const props = { content, richContent: true, authorKind: 'bot' as const };
  await act(async () => root.render(createElement(BotGroupMarkdownText, props)));
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="message.markdownTableCopyButton"]')!.click());
  expect(actions.copy).toHaveBeenCalledExactlyOnceWith('A\tB\n1\t2\n3\t');
  await act(async () => root.render(createElement(BotGroupMarkdownText, { ...props, interactive: false })));
  expect(node.querySelector('[data-testid="message.markdownTableCopyButton"]')).toBeNull();
});

it('expands a short table to the measured message width without changing code blocks', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    content: '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n~~~text\na | b\n~~~',
  })));
  const row = node.querySelector('section')!.firstElementChild!.firstElementChild!;
  const widths = [...row.children].map(cell => JSON.parse(cell.getAttribute('data-style')!).width);
  expect(widths.reduce((a, b) => a + b, 0)).toBe(280);
  expect(styleOf('a | b').fontFamily).toBe('Menlo');
});

it('fits a group table to the visible link labels, including in image selection', async () => {
  const repo = 'https://github.com/a/b';
  const url = `${repo}/blob/main/${'folder/'.repeat(12)}`;
  const content = `| PR | 文件 |\n| --- | --- |\n| ${repo}/pull/42 | ${url}a.md |`;
  const props = { content, richContent: true };
  for (const interactive of [true, false]) {
    await act(async () => root.render(createElement(BotGroupMarkdownText, { ...props, interactive })));
    const table = node.querySelector('section')!.firstElementChild!;
    const cells = [...table.lastElementChild!.children];
    expect(cells.map(cell => cell.textContent)).toEqual(['a/b#42', 'a/b/a.md']);
    expect(cells.reduce((sum, cell) => sum + JSON.parse(cell.getAttribute('data-style')!).width, 0)).toBe(280);
  }
});
afterEach(() => {
  act(() => root.unmount());
  node.remove();
  expect(viewport.listeners.size).toBe(0);
});

const styleOf = (text: string): Record<string, unknown> => {
  const span = [...node.querySelectorAll('span')].filter((el) => el.textContent === text).at(-1);
  expect(span, `未找到文本 ${text}`).toBeDefined();
  return JSON.parse(span!.getAttribute('data-style')!);
};

it.each([false, true])('rescales user text and Markdown in the same group conversation (rich=%s)', async richContent => {
  const prose = ['GroupUser', 'GroupHeading', 'GroupReply', 'GroupQuote', 'GroupItem'];
  const content = ['# GroupHeading', 'GroupReply', '> GroupQuote', '- GroupItem',
    'Use `inlineSample`', '~~~txt\nBlockSample\n~~~', '| GroupCell | Other |\n| --- | --- |\n| More | Text |'].join('\n\n');
  const metrics = (text: string) => {
    let span = [...node.querySelectorAll('span')].filter(el => el.textContent === text).at(-1);
    while (span) {
      const style = JSON.parse(span.getAttribute('data-style') ?? '{}');
      if (style.fontSize !== undefined) return [style.fontSize, style.lineHeight];
      span = span.parentElement?.closest('span') ?? undefined;
    }
    throw new Error('Missing text metrics for ' + text);
  };
  for (const [choice, scale] of [['md', 1], ['xl', 1.25], ['md', 1]] as const) {
    await act(async () => root.render(createElement(ReadingScaleContext.Provider, { value: choice },
      createElement(BotGroupUserText, { content: 'GroupUser', mentionLabels: [] }),
      createElement(BotGroupMarkdownText, { content, authorKind: 'bot', richContent }),
    )));
    for (const text of prose) expect(metrics(text), text).toEqual([17 * scale, 26 * scale]);
    for (const text of ['BlockSample', 'GroupCell']) expect(metrics(text), text).toEqual([15 * scale, 20 * scale]);
    expect(metrics('inlineSample')).toEqual([15 * scale, 26 * scale]);
  }
});

it('群聊不打开链接:段落和表格链接不加下划线,强调样式仍保留', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    content: '**https://a.example/x** ~~https://b.example/y~~ **`a.ts`** [段落链接](https://c.example)\n\n| 链接 | 地址 |\n| --- | --- |\n| [表格链接](https://d.example) | https://e.example |',
  })));
  expect(styleOf('https://a.example/x')).toMatchObject({ fontWeight: '600' });
  expect(styleOf('https://a.example/x').textDecorationLine).toBeUndefined();
  expect(styleOf('https://b.example/y').textDecorationLine).toBe('line-through');
  expect(styleOf('a.ts')).toMatchObject({ fontFamily: 'Menlo' });
  for (const label of ['段落链接', '表格链接', 'https://e.example']) {
    expect(styleOf(label).textDecorationLine).toBeUndefined();
  }
});

it('keeps component literal punctuation and Markdown formatting distinct', async () => {
  const content = '```cindy-ui\n' + [
    { seq: 1, version: 1, op: 'create', id: 'literal', kind: 'text', props: { text: '<name> *literal* & \n    indented' } },
    { seq: 2, op: 'create', id: 'md', kind: 'markdown', props: { text: '**authored bold**' } },
  ].map(item => JSON.stringify(item)).join('\n') + '\n```';
  await act(async () => root.render(createElement(BotGroupMarkdownText, { content, authorKind: 'bot' })));
  expect(node.textContent).toContain('<name> *literal* & \n    indented');
  expect(styleOf('authored bold')).toMatchObject({ fontWeight: '600' });
  expect(node.textContent).not.toContain('"op":"create"');
});

it('keeps public component media URLs readable without exposing internal sources', async () => {
  const sources = ['https://example.test/image.png', 'https://example.test/video.mp4', 'https://example.test/audio.mp3'];
  const content = '```cindy-ui\n' + [
    ...sources.map((src, i) => ({ seq: i + 1, version: 1, op: 'create', id: `public${i}`, kind: ['image', 'video', 'audio'][i], props: { src } })),
    { seq: 4, op: 'create', id: 'local', kind: 'image', props: { src: 'cindy-media://blobs/private.png', alt: 'Local description' } },
  ].map(item => JSON.stringify(item)).join('\n') + '\n```';
  await act(async () => root.render(createElement(BotGroupMarkdownText, { content, authorKind: 'bot' })));
  for (const src of sources) expect(node.textContent).toContain(src);
  expect(node.textContent).toContain('Local description');
  expect(node.textContent).not.toContain('cindy-media://');
});

it.each([['x', ''], ['a long image description that wraps inside its column', 'y']])(
  'measures image cells like their visible fallback text (%s / %s)', async (alt, otherAlt) => {
    const renderTable = async (first: string, second: string) => {
      await act(async () => root.render(createElement(BotGroupMarkdownText, {
        content: `| ${first} | ${second} |\n| --- | --- |\n| ${second} | ${first} |`, authorKind: 'bot',
      })));
      const row = node.querySelector('section')!.firstElementChild!.firstElementChild!;
      return [...row.children].map(cell => JSON.parse(cell.getAttribute('data-style')!).width);
    };
    const imageWidths = await renderTable(`![${alt}](https://example.com/a.png)`, `![${otherAlt}](https://example.com/b.png)`);
    expect(node.textContent).toBe([alt, otherAlt, otherAlt, alt].map(text => text ? `[${text}]` : '').join(''));
    const textWidths = await renderTable(alt ? `[${alt}]` : '', otherAlt ? `[${otherAlt}]` : '');
    expect(imageWidths).toEqual(textWidths);
    if (!otherAlt) expect(imageWidths.reduce((a, b) => a + b, 0)).toBe(280);
  },
);

it.each(['ios', 'android'])('uses system partial-selection text for formatted group bodies and own mentions on %s', async (platform) => {
  const { Platform } = await import('react-native');
  Platform.OS = platform as typeof Platform.OS;
  try {
    await act(async () => root.render(createElement('div', null,
      createElement(BotGroupMarkdownText, { content: 'Select **part** of this paragraph.\n\n> quote\n\n- item\n\n~~~text\ncode\n~~~\n\n| Cell | Other |\n| --- | --- |\n| value | next |' }),
      createElement(BotGroupUserText, { content: '@Cindy keep my words', mentionLabels: ['Cindy'] }),
    )));
    const roots = [...node.querySelectorAll('[data-selectable="true"]')];
    expect(roots.map(el => el.textContent)).toEqual([
      'Select part of this paragraph.', 'quote', 'item', 'code', 'Cell', 'Other', 'value', 'next', '@Cindy keep my words',
    ]);
    for (const text of roots) {
      if (platform === 'ios') {
        expect(text.getAttribute('data-uitextview')).toBe('root');
        expect(text.querySelector('span:not([data-uitextview="span"])')).toBeNull();
      } else {
        expect(text.hasAttribute('data-uitextview')).toBe(false);
        expect(text.querySelector('[data-uitextview]')).toBeNull();
      }
    }
    expect(styleOf('part').fontWeight).toBe('600');
  } finally {
    Platform.OS = 'ios';
  }
});

it.each([['ios', 'light'], ['ios', 'dark'], ['android', 'light'], ['android', 'dark']])('keeps PC mention styling, identity and text boundaries on %s / %s', async (platform, mode) => {
  theme.mode = mode as ThemeMode;
  const { Platform } = await import('react-native');
  Platform.OS = platform as typeof Platform.OS;
  const member = (botId: string, name: string) => ({ botId, name, avatar: '', avatarColor: '', status: 'active' as const });
  const ann = member('ann-1', 'Ann');
  const other = member('ann-2', 'Ann');
  const reserved = member('all', '所有人');
  const onPress = vi.fn();
  const context = { members: [ann, other, reserved], mentions: { all: false, botIds: ['ann-1'] },
    serverBacked: false, allLabels: ['所有人'], allBotsLabels: ['所有伙伴'], labels: ['Ann', '所有人', '所有伙伴'], onPress };
  const renderBody = async (content: string, changes = {}) => {
    const nextContext = { ...context, ...changes };
    await act(async () => root.render(createElement(BotGroupUserText, {
      content, mentionLabels: nextContext.labels, mentionContext: nextContext,
    })));
  };
  const links = () => [...node.querySelectorAll('span')].filter(span => span.getAttribute('data-role') === 'link');
  try {
    await renderBody('@Ann mail@Ann.test @Anna @Unknown 正文');
    expect(links().map(span => span.textContent)).toEqual(['@Ann']);
    const mentionStyle = JSON.parse(links()[0]!.getAttribute('data-style')!);
    expect(mentionStyle).toMatchObject({ color: palettes[theme.mode].groupMentionText });
    expect(mentionStyle.textDecorationLine).toBeUndefined();
    expect(mentionStyle.fontWeight).toBeUndefined();
    expect(mentionStyle.backgroundColor).toBeUndefined();
    const touch = new Event('touchstart', { bubbles: true });
    Object.defineProperties(touch, { pageX: { value: 108 }, pageY: { value: 246 } });
    await act(async () => { links()[0]!.dispatchEvent(touch); links()[0]!.click(); });
    expect(onPress).toHaveBeenLastCalledWith(ann, { x: 108, y: 246 });
    expect(node.textContent).toBe('@Ann mail@Ann.test @Anna @Unknown 正文');
    await renderBody('@Ann 你好 @Ann', { members: [ann] });
    expect(links().map(span => span.textContent)).toEqual(['@Ann', '@Ann']);
    await renderBody('@Ann 你好 @Team @Ann', {
      members: [ann, member('team', 'Team @Ann')], labels: ['Ann', 'Team @Ann'],
      mentions: { all: false, botIds: ['ann-1', 'team'] },
    });
    expect(links().map(span => span.textContent)).toEqual(['@Ann']);
    expect(node.textContent).toBe('@Ann 你好 @Team @Ann');
    await renderBody('@Ann @Bob 你好', {
      members: [ann, member('bob', 'Robert')], labels: ['Ann', 'Robert'],
      mentions: { all: false, botIds: ['ann-1', 'bob'] },
    });
    expect(links().map(span => span.textContent)).toEqual(['@Ann']);
    expect(node.textContent).toBe('@Ann @Bob 你好');
    await renderBody('@Ann @Bob 你好', {
      members: [ann], labels: ['Ann'], mentions: { all: false, botIds: ['ann-1', 'bob'] },
    });
    expect(links().map(span => span.textContent)).toEqual(['@Ann']);
    expect(node.textContent).toBe('@Ann @Bob 你好');
    await renderBody('@Ann 你好', {
      members: [ann, member('bob', 'Bob')], labels: ['Ann', 'Bob'],
      mentions: { all: false, botIds: ['ann-1', 'bob'] },
    });
    expect(links().map(span => span.textContent)).toEqual(['@Ann']);
    for (const second of ['@所有人', '@all']) {
      await renderBody(`@Ann @所有人 再说 ${second}`, {
        members: [ann], labels: ['Ann', '所有人', 'all'], allLabels: ['所有人', 'all'],
        mentions: { all: true, botIds: ['ann-1'] },
      });
      const painted = [...node.querySelectorAll('span[data-style]')].filter(span =>
        JSON.parse(span.getAttribute('data-style')!).color === palettes[theme.mode].groupMentionText);
      expect(painted.map(span => span.textContent)).toEqual(['@Ann', '@所有人', second]);
      expect(links().map(span => span.textContent)).toEqual(['@Ann']);
    }
    await renderBody('@Ann', { mentions: { all: false, botIds: ['ann-1', 'ann-2'] } });
    expect(links()).toHaveLength(0);
    await renderBody('@Ann', { serverBacked: true, mentions: { all: false, botIds: [] } });
    expect(links()).toHaveLength(0);
    await renderBody('@Ann', { members: [ann], serverBacked: true, mentions: { all: false, botIds: [] } });
    expect(links()).toHaveLength(1);
    await renderBody('@Ann', { members: [] });
    expect(links()).toHaveLength(0);
    await renderBody('@所有人 @所有伙伴', { mentions: { all: true, allBots: true, botIds: [] } });
    expect(links()).toHaveLength(0);
    const broadcasts = [...node.querySelectorAll('span')].filter(span => ['@所有人', '@所有伙伴'].includes(span.textContent ?? ''));
    expect(broadcasts).toHaveLength(2);
    for (const span of broadcasts) expect(JSON.parse(span.getAttribute('data-style')!)).toMatchObject({ color: palettes[theme.mode].groupMentionText });
    await renderBody('@所有人', { mentions: { all: false, botIds: ['all'] } });
    expect(links()).toHaveLength(1);
    const spanish = { members: [member('todos', 'Todos los compañeros')], allBotsLabels: ['Todos los compañeros'],
      labels: ['Todos los compañeros'], mentions: { all: false, allBots: true, botIds: ['todos'] } };
    await renderBody('@Todos los compañeros', spanish);
    expect(links()).toHaveLength(0);
    await renderBody('@Todos los compañeros', { ...spanish, mentions: { all: false, botIds: ['todos'] } });
    expect(links()).toHaveLength(1);
    const markdown = '**@Ann** `@Ann` [website](https://example.test)\n\n~~~text\n@Ann\n~~~';
    await act(async () => root.render(createElement(BotGroupMarkdownText, {
      content: markdown, mentionContext: context,
    })));
    expect(links()).toHaveLength(0);
    await act(async () => root.render(createElement(BotGroupMarkdownText, {
      content: markdown, mentionContext: { ...context, members: [ann], serverBacked: true, mentions: { all: false, botIds: [] } },
    })));
    expect(links().map(span => span.textContent)).toEqual(['@Ann']);
    expect(JSON.parse(links()[0]!.getAttribute('data-style')!)).toMatchObject({ fontWeight: '600', color: palettes[theme.mode].groupMentionText });
    expect(styleOf('website').textDecorationLine).toBeUndefined();
  } finally { Platform.OS = 'ios'; }
});

it.each(['light', 'dark'] as const)('layers mixed mention runs without changing %s text selection', async mode => {
  theme.mode = mode;
  const self = { botId: 'self', name: '林知远 · 星河团队', avatar: '', avatarColor: '', status: 'active' as const };
  const mention = '@' + self.name;
  const mentionLabels = ['所有人', '所有伙伴', self.name];
  const mentions = { all: true, allBots: true, botIds: ['self'] };
  const context = { members: [self], mentions, serverBacked: true,
    allLabels: ['所有人'], allBotsLabels: ['所有伙伴'], labels: mentionLabels, selfMemberId: 'self', onPress: vi.fn() };
  const content = '@所有人 ' + mention + ' @所有伙伴';
  const colors = palettes[mode];
  const coloredRuns = () => Array.from(node.querySelectorAll('span[data-style]'), span => ({
    text: span.textContent,
    style: JSON.parse(span.getAttribute('data-style')!),
  })).filter(run => run.style.backgroundColor);

  await act(async () => root.render(createElement(BotGroupUserText, { content, mentionLabels, mentionContext: context })));
  expect(node.textContent).toBe(content);
  expect(node.querySelector('[data-uitextview="root"]')?.getAttribute('data-selectable')).toBe('true');
  expect(coloredRuns()).toEqual([
    { text: '@所有人', style: { color: colors.groupMentionText, backgroundColor: colors.groupMentionText + '24', fontWeight: '500' } },
    { text: mention, style: { color: colors.groupMentionSelfForeground, backgroundColor: colors.groupMentionSelfBackground, fontWeight: '500' } },
  ]);

  await act(async () => root.render(createElement(BotGroupUserText, { content, mentionLabels, mentionContext: {
    ...context, selfMemberId: undefined,
  } })));
  expect(coloredRuns().map(run => run.text)).toEqual(['@所有人']);

  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    authorKind: 'user',
    content: [content, '@**' + self.name + '**', '> ' + mention, '`' + mention + '`', '[' + mention + '](https://example.test)'].join('\n\n'),
    mentionContext: context,
    selectable: false,
  })));
  const coloredBadges = Array.from(node.querySelectorAll('div[data-style], button[data-style]'), el => ({
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('data-role'),
    text: el.textContent,
    style: JSON.parse(el.getAttribute('data-style')!),
  })).filter(run => run.style.backgroundColor);
  expect(coloredBadges.map(run => ({
    tag: run.tag,
    role: run.role,
    text: run.text,
    backgroundColor: run.style.backgroundColor,
    borderRadius: run.style.borderRadius,
    paddingHorizontal: run.style.paddingHorizontal,
  }))).toEqual([
    { tag: 'div', role: null, text: '@所有人', backgroundColor: colors.groupMentionText + '24', borderRadius: 4, paddingHorizontal: 5 },
    { tag: 'button', role: 'link', text: mention, backgroundColor: colors.groupMentionSelfBackground, borderRadius: 4, paddingHorizontal: 5 },
  ]);
  expect(coloredRuns().filter(run => run.style.backgroundColor !== 'transparent')).toEqual([]);
  expect(node.querySelector('[data-uitextview]')).toBeNull();

  const spanishLabels = ['Todos', 'Todos los amigos', self.name];
  await act(async () => root.render(createElement(BotGroupUserText, {
    content: '@Todos @Todos los amigos ' + mention,
    mentionLabels: spanishLabels,
    mentionContext: { ...context, allLabels: ['Todos'], allBotsLabels: ['Todos los amigos'], labels: spanishLabels },
  })));
  expect(coloredRuns().map(run => run.text)).toEqual(['@Todos', mention]);

  await act(async () => root.render(createElement(BotGroupUserText, { content: mention, mentionLabels, mentionContext: {
    ...context, mentions: { all: false, botIds: [] },
  } })));
  expect(coloredRuns()).toEqual([]);
  expect(node.querySelector('[data-role="link"]')?.textContent).toBe(mention);
});

it('reads 「@伙伴名 (所属用户)」 in a sent message as my own companion', () => {
  const mine = { botId: 'mine', actorKind: 'bot' as const, isOwned: true, ownerName: 'Me', name: 'Cindy', avatar: '', avatarColor: '', status: 'active' as const };
  const groupCindy = { botId: 'cindy', actorKind: 'bot' as const, assistant: true, name: 'Cindy', avatar: '', avatarColor: '', status: 'active' as const };
  const context = { members: [mine, groupCindy], mentions: { all: false, botIds: ['mine'] }, serverBacked: true,
    allLabels: ['所有人'], allBotsLabels: ['所有伙伴'], labels: ['Cindy', 'Cindy (Me)'], onPress: vi.fn() };
  expect(splitMobileBotGroupMentionSegments('@Cindy (Me) 先看', context.labels, context).filter(part => part.mention)
    .map(part => part.text)).toEqual(['@Cindy (Me)']);
  expect(botGroupMentionMember('@Cindy (Me)', { ...context, mentions: { all: false, botIds: ['mine', 'cindy'] } })?.botId).toBe('mine');
});

it.each(['ios', 'android'])('matches complete rendered words across formatting on %s', async platform => {
  const { Platform } = await import('react-native');
  Platform.OS = platform as typeof Platform.OS;
  const ann = { botId: 'ann', name: 'Ann', avatar: '', avatarColor: '', status: 'active' as const };
  const context = { members: [ann], mentions: { all: false, botIds: [] }, serverBacked: true,
    allLabels: ['所有人'], allBotsLabels: ['所有伙伴'], labels: ['Ann'], onPress: vi.fn() };
  try {
    await act(async () => root.render(createElement(BotGroupMarkdownText, {
      richContent: true,
      content: '**@Ann**a mail**@Ann**.test @**Ann** [网页](https://example.com)', mentionContext: context,
    })));
    expect(node.textContent).toBe('@Anna mail@Ann.test @Ann 网页');
    const links = [...node.querySelectorAll('[data-role="link"]')];
    expect(links.map(span => span.textContent)).toEqual(['@', 'Ann']);
    const highlighted = [...node.querySelectorAll('[data-style]')].filter(span =>
      JSON.parse(span.getAttribute('data-style')!).color === palettes.light.groupMentionText);
    expect(highlighted.map(span => span.textContent)).toEqual(['@', 'Ann']);
    expect(styleOf('网页').textDecorationLine).toBe('underline');
    await act(async () => [...node.querySelectorAll('span')].find(span => span.textContent === '网页')!.click());
    expect(actions.open).toHaveBeenCalledWith('https://example.com');
  } finally { Platform.OS = 'ios'; }
});

it('retains a group control value after remount and sends only on explicit click', async () => {
  const { SessionQuickSendProvider } = await import('@/session/SessionQuickSendContext');
  const send = vi.fn().mockResolvedValue(true);
  const content = '```cindy-ui\n' + [
    { seq: 1, version: 1, op: 'create', id: 'destination', kind: 'input', props: { label: 'Destination', default: 'Hangzhou' } },
    { seq: 2, op: 'create', id: 'submit', kind: 'button', props: { label: 'Submit', send: { ref: 'destination' } } },
  ].map(op => JSON.stringify(op)).join('\n') + '\n```';
  const show = () => root.render(createElement(SessionQuickSendProvider, { value: send },
    createElement(BotGroupMarkdownText, { content, authorKind: 'bot', messageKey: 'group:one:message-one' })));
  await act(async () => show());
  const input = node.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Shanghai');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(send).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await act(async () => show());
  expect(node.querySelector('input')!.value).toBe('Shanghai');
  expect(node.querySelector('[data-public-media-only="true"]')).not.toBeNull();
  await act(async () => node.querySelector('button')!.click());
  expect(send).toHaveBeenCalledWith('Shanghai');
});

it('retains static native text through focus changes and invalidates it on edits', async () => {
  const render = (active: boolean, content = 'A **stable** message\n\n~~~js\nconst a = 1;\n~~~') =>
    act(async () => root.render(createElement(BotGroupMarkdownText, {
      content, richContent: true, active, onOpenDiagram: () => undefined,
    })));
  await render(true);
  const count = actions.textRenders;
  await render(false);
  await render(true);
  expect(actions.textRenders).toBe(count);
  await render(true, 'Edited **message**');
  expect(node.textContent).toContain('Edited message');
  expect(actions.textRenders).toBeGreaterThan(count);
});

it('keeps rendered group text untouched for height-only changes and follows live font scaling', async () => {
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    richContent: true, authorKind: 'bot', content: '## Title\n\nText with **bold** and [link](https://example.com).\n\n- List item\n\n| One | Two |\n|---|---|\n| cell | value |',
  })));
  const before = actions.textRenders;
  const text = node.textContent;
  const resize = (next: Partial<typeof viewport.size>) => act(() => {
    viewport.size = { ...viewport.size, ...next };
    viewport.listeners.forEach(listener => listener());
  });
  resize({ height: 480 });
  expect(node.textContent).toBe(text);
  expect(actions.textRenders - before).toBe(0);
  const originalStyle = node.querySelector('[data-uitextview="root"]')?.getAttribute('data-style');
  resize({ fontScale: 1.15 });
  expect(node.querySelector('[data-uitextview="root"]')?.getAttribute('data-style')).not.toBe(originalStyle);
  expect(node.textContent).toBe(text);
  resize({ width: 640 });
  expect(node.textContent).toBe(text);
});

it.each([5, 60])('does not rebuild width layouts for %s plain messages on Android tablet resize', async (count) => {
  viewport.os = 'android';
  viewport.size = { ...viewport.size, width: 1024 };
  const content = (index: number) => 'Row ' + index + ' with **formatted text** and a [link](https://example.com).';
  await act(async () => root.render(createElement('section', {}, Array.from({ length: count }, (_, index) =>
    createElement(BotGroupMarkdownText, { key: index, authorKind: 'bot', content: content(index) })))));
  const initialText = node.textContent;
  const selectable = () => node.querySelectorAll('[data-selectable="true"]').length;
  expect(selectable()).toBe(count);
  expect(initialText).toContain('Row ' + (count - 1) + ' with formatted text');
  viewport.layouts.length = 0;
  for (const width of [942, 810, 697, 558, 424, 348, 332, 904]) {
    act(() => {
      viewport.size = { ...viewport.size, width };
      viewport.listeners.forEach(listener => listener());
    });
    expect(node.textContent).toBe(initialText);
    expect(selectable()).toBe(count);
  }
  const repeatedLayouts = viewport.layouts.length;
  act(() => {
    viewport.size = { ...viewport.size, fontScale: 1.2 };
    viewport.listeners.forEach(listener => listener());
  });
  expect(node.textContent).toBe(initialText);
  expect(selectable()).toBe(count);
  expect(repeatedLayouts).toBe(0);
});

it('keeps live width geometry for Android rich answers and ordinary group tables', async () => {
  viewport.os = 'android';
  viewport.size = { ...viewport.size, width: 1000 };
  const table = '| A | B | C |\n| --- | --- | --- |\n| a | b | c |';
  const rich = '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'inside', kind: 'markdown', props: { text: 'Responsive rich body' } }) + '\n```';
  await act(async () => root.render(createElement('article', {},
    createElement(BotGroupMarkdownText, { content: table, authorKind: 'bot' }),
    createElement(BotGroupMarkdownText, { content: rich, authorKind: 'bot', messageKey: 'resize-fixture:rich' }),
  )));
  const cellWidths = () => [...node.querySelector('section[data-horizontal="true"]')!.firstElementChild!.firstElementChild!.children]
    .map(cell => JSON.parse(cell.getAttribute('data-style')!).width);
  const richFlags = () => {
    const render = node.querySelector('[data-public-media-only="true"]')!;
    return [render.getAttribute('data-rich-compact'), render.getAttribute('data-rich-table-width')];
  };
  expect(richFlags()).toEqual(['false', '112']);
  const wideCells = cellWidths();
  viewport.layouts.length = 0;
  act(() => {
    viewport.size = { ...viewport.size, width: 344 };
    viewport.listeners.forEach(listener => listener());
  });
  expect(richFlags()).toEqual(['true', '96']);
  expect(cellWidths()).toEqual([96, 96, 96]);
  expect(cellWidths()).not.toEqual(wideCells);
  expect(node.textContent).toContain('Responsive rich body');
  expect(viewport.layouts).toEqual([344, 344]);
});

it('keeps nested plain group lists indented in both themes', async () => {
  for (const mode of ['light', 'dark'] as const) {
    theme.mode = mode;
    await act(async () => root.render(createElement(BotGroupMarkdownText, { content: '- A\n  - B\n    - C' })));
    const markers = [...node.querySelectorAll('span')].filter(e => ['•', '◦', '▪'].includes(e.textContent ?? ''));
    expect(markers.map(e => e.textContent)).toEqual(['•', '◦', '▪']);
    expect(markers.map(e => JSON.parse(e.parentElement!.dataset.style!).paddingLeft)).toEqual([0, 17, 34]);
  }
});

it.each([
  ['two paragraphs', '@Ann 你好\n\n第二段', ['ann'], ['@Ann']],
  ['code block', '@Ann 帮我看下：\n\n~~~js\nx()\n~~~', ['ann'], ['@Ann']],
  ['inline bold', '@Ann 请看 **这里**', ['ann'], ['@Ann']],
  ['inline code', '@Ann 请看 `foo()` 这里', ['ann'], ['@Ann']],
  ['link label', '@Ann 看 [文档](https://example.com)', ['ann'], ['@Ann']],
  ['bare URL', '@Ann 看这个 https://example.com/a_b', ['ann'], ['@Ann']],
  ['quote', '> @Ann 引用里点名', ['ann'], ['@Ann']],
  ['ordered list', '1. @Ann 做甲\n2. @Ann 做乙', ['ann'], ['@Ann', '@Ann']],
  ['mixed bot reply', '## 分工\n- @Ann 看 `tool()` 和 [指南](https://example.com)\n\n~~~js\nx()\n~~~\n\n- @Ann 第二项', ['ann'], ['@Ann', '@Ann'], 'bot'],
  ['list', '- @Ann 做甲\n- 第二项', ['ann'], ['@Ann']],
  ['soft line break', '@Ann\n帮我看下', ['ann'], ['@Ann']],
  ['recipients in different paragraphs', '@Ann 段一\n\n@Bob 段二', ['ann', 'bob'], ['@Ann', '@Bob']],
  ['overlap in second paragraph', '第一段\n\n@Team @Ann @Team @Ann', ['ann', 'team'], []],
  ['visible Markdown spelling', '@A**nn**\n\n@Ann', ['ann'], ['@A', 'nn', '@Ann']],
] as const)('matches unambiguous recipient links in visible Markdown for %s', async (_case, content, botIds, expected, authorKind: 'user' | 'bot' = 'user') => {
  const members = [
    { botId: 'ann', name: 'Ann' }, { botId: 'bob', name: 'Bob' }, { botId: 'team', name: 'Team @Ann' },
  ].map(member => ({ ...member, avatar: '', avatarColor: '', status: 'active' as const }));
  await act(async () => root.render(createElement(BotGroupMarkdownText, {
    content, authorKind,
    mentionContext: { members, mentions: { all: false, botIds: [...botIds] }, allLabels: [], allBotsLabels: [],
      labels: members.map(member => member.name), serverBacked: true, onPress: vi.fn() },
  })));
  expect([...node.querySelectorAll('[data-role="link"]')].map(link => link.textContent)).toEqual(expected);
});
