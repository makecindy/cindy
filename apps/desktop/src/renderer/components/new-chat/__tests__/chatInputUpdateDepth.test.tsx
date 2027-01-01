// @vitest-environment jsdom
import { useLayoutEffect, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { ChatInput } from '../ChatInput';
import type { AtMentionPanel } from '../AtMentionPanel';
import type { SlashCommandPalette } from '../SlashCommandPalette';
import type { AtResourceItem } from '@/lib/atResourceService';
import type { UnifiedCommand } from '@/lib/slashCommands';
import { clearDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';

type PaletteProps = ComponentProps<typeof SlashCommandPalette>;
type PanelProps = ComponentProps<typeof AtMentionPanel>;
type ScanResult = { success: boolean; items: AtResourceItem[]; truncated: boolean };

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  commands: [] as UnifiedCommand[],
  palette: null as PaletteProps | null,
  at: null as PanelProps | null,
  cachedBase: null as ScanResult | null,
  scans: [] as Array<{ query: string; finish: (result: ScanResult) => void }>,
}));

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: h.t }),
}));
vi.mock('react-router-dom', async (original) => ({
  ...await original<typeof import('react-router-dom')>(), useNavigate: () => vi.fn(),
}));
vi.mock('@/components/ui/confirm-dialog-provider', async (original) => ({
  ...await original<typeof import('@/components/ui/confirm-dialog-provider')>(),
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/lib/slashCommands', async (original) => ({
  ...await original<typeof import('@/lib/slashCommands')>(),
  peekCachedCommands: () => ({ commands: h.commands }),
  loadAllCommands: async () => h.commands,
}));
vi.mock('@/lib/atResourceService', async (original) => ({
  ...await original<typeof import('@/lib/atResourceService')>(),
  peekCachedAtBaseScan: () => h.cachedBase,
  scanAtResources: (_dir: string, _agent: string, _cap: number, query?: string) =>
    new Promise<ScanResult>((finish) => { h.scans.push({ query: query ?? '', finish }); }),
}));
vi.mock('../SlashCommandPalette', async (original) => {
  const { SlashCommandPalette: Real } = await original<{ SlashCommandPalette: typeof SlashCommandPalette }>();
  return { SlashCommandPalette: (props: PaletteProps) => { h.palette = props; return <Real {...props} />; } };
});
vi.mock('../AtMentionPanel', async (original) => {
  const { AtMentionPanel: Real } = await original<{ AtMentionPanel: typeof AtMentionPanel }>();
  return { AtMentionPanel: (props: PanelProps) => { h.at = props; return <Real {...props} />; } };
});
vi.mock('../ExtraDirsButton', () => ({ ExtraDirsButton: () => null }));

const DRAFT_KEY = 'composer-update-depth';
const EVENTS = 60;
const SPARE_EVENTS = 5;
const SHARED_PEER = sharedTaskHostPeer('11111111-1111-4111-8111-111111111111', 'device-1');
const noOp = () => {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api: any = new Proxy({}, { get: (_obj, key) => {
  if (key === 'platform') return 'darwin';
  if (key === 'then' || key === 'modelAccess') return undefined;
  if (key === 'listSync') return () => ({ ghosts: [] });
  if (key === 'peekPendingInstall') return async () => null;
  if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
  if (key === 'getMicrophonePermissionCached') return () => ({ ok: true, status: 'granted' });
  if (String(key).startsWith('on')) return () => noOp;
  return new Proxy(() => Promise.resolve(undefined), { get: (_fn, nested) => api[nested] });
} });

const originalApi = window.electronAPI;
const originalScrollIntoView = Element.prototype.scrollIntoView;
let root: Root | undefined;
let container: HTMLElement;
let errors: string[];
const onError = (event: ErrorEvent) => {
  errors.push(String(event.error?.message ?? event.message));
  event.preventDefault();
};

beforeEach(() => {
  errors = [];
  Object.assign(h, { commands: [], palette: null, at: null, cachedBase: null, scans: [] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = noOp;
  window.electronAPI = api;
  window.addEventListener('error', onError);
  container = document.body.appendChild(document.createElement('div'));
});
afterEach(() => {
  root?.unmount();
  root = undefined;
  container.remove();
  clearDraft(DRAFT_KEY);
  window.removeEventListener('error', onError);
  window.electronAPI = originalApi;
  Element.prototype.scrollIntoView = originalScrollIntoView;
  vi.unstubAllGlobals();
});

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function mountComposer(text: string, deviceLinkDeviceId: string | null = null): Promise<Editor> {
  saveDraft(DRAFT_KEY, { text: plainTextToTiptapDoc(text), attachments: [] });
  const attachmentState = {
    attachments: [], hasAttachments: false, addFiles: noOp, addClipboardImage: noOp,
    rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
    pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
    pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
    removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles: noOp, restoreFiles: () => [],
  } as unknown as ComponentProps<typeof ChatInput>['attachmentState'];
  root = createRoot(container, { onUncaughtError: (error) => errors.push(String((error as Error).message)) });
  root.render(<ChatInput draftKey={DRAFT_KEY} deviceLinkDeviceId={deviceLinkDeviceId} attachmentState={attachmentState}
    hideRuntimeControls showFolderPicker={false} disableAutofocus onSend={async () => true} />);
  const editor = await vi.waitFor(() => {
    const dom = container.querySelector<HTMLElement & { editor?: Editor }>('.ProseMirror');
    expect(dom?.editor?.getText()).toBe(text);
    return dom!.editor!;
  }, { timeout: 4_000 });
  editor.view.dom.focus();
  return editor;
}

function moveCaret(editor: Editor, pos: number) {
  const { node, offset } = editor.view.domAtPos(pos);
  document.getSelection()!.collapse(node, offset);
  document.dispatchEvent(new Event('selectionchange'));
}

function typeText(editor: Editor, text: string) {
  document.addEventListener('input', () => {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp('handleTextInput', (handle) => handle(editor.view, from, to, text, () => editor.state.tr));
    if (!handled) editor.view.dispatch(editor.state.tr.insertText(text, from, to));
  }, { once: true });
  document.dispatchEvent(new Event('input'));
}

function press(editor: Editor, key: string) {
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

const skill = (name: string, available = true): UnifiedCommand => ({
  kind: 'agent-skill', name, source: 'skill', scope: available ? 'user' : 'repo', path: `/skills/${name}/SKILL.md`,
  ...(available ? {} : { runtimeStatus: 'failed' }),
} as UnifiedCommand);
const file = (name: string): AtResourceItem => ({ type: 'file', name, relPath: name } as AtResourceItem);
const focusedCommand = () => h.palette!.commands
  .filter((command) => command.name.startsWith(h.palette!.query))[h.palette!.focusedIndex]?.name;

const menuOpen = (sigil: string) =>
  container.querySelector(sigil === '@' ? '[data-composer-suggestion-panel]' : '.w-\\[320px\\]') !== null;

describe('a burst of input events that leaves no idle time', () => {
  it('is long enough to hit the nested update limit of React with events to spare', async () => {
    function UpdatesAfterEveryCommit() {
      const [count, setCount] = useState(0);
      useLayoutEffect(() => {
        if (count < EVENTS - SPARE_EVENTS) setCount(count + 1);
      }, [count]);
      return null;
    }
    root = createRoot(container, { onUncaughtError: (error) => errors.push(String((error as Error).message)) });
    root.render(<UpdatesAfterEveryCommit />);
    await vi.waitFor(() => expect(errors).toEqual([expect.stringContaining('Maximum update depth exceeded')]));
  });

  async function alternateCaret(editor: Editor, positions: [number, number], onMove: (index: number) => void) {
    for (let i = 0; i < EVENTS; i++) {
      moveCaret(editor, positions[i % 2]);
      await flushMicrotasks();
      expect(errors).toEqual([]);
      onMove(i % 2);
    }
  }

  it('keeps following the caret in a / query', async () => {
    h.commands = [skill('hello')];
    const editor = await mountComposer('/hello');
    await alternateCaret(editor, [3, 5], (i) => expect(h.palette?.query).toBe(['h', 'hel'][i]));
  });

  it('keeps following the caret in a / skill query inside text', async () => {
    h.commands = [skill('hello')];
    const editor = await mountComposer('look');
    editor.commands.setTextSelection(5);
    for (const char of '/hello') typeText(editor, char);
    await vi.waitFor(() => expect(h.palette?.query).toBe('hello'));
    await alternateCaret(editor, [7, 9], (i) => expect(h.palette?.query).toBe(['h', 'hel'][i]));
  });

  it('moves the highlight off unavailable commands as the list changes back and forth', async () => {
    h.commands = [skill('ha', false), skill('hello')];
    const editor = await mountComposer('/hello');
    await alternateCaret(editor, [3, 5], () => expect(focusedCommand()).toBe('hello'));
  });

  it('keeps following the caret after the menu is dismissed while the first available command keeps changing', async () => {
    h.commands = [skill('ha', false), skill('hello')];
    const editor = await mountComposer('/hello');
    moveCaret(editor, 4);
    await vi.waitFor(() => expect(menuOpen('/')).toBe(true));
    press(editor, 'Escape');
    await vi.waitFor(() => expect(menuOpen('/')).toBe(false));
    await alternateCaret(editor, [3, 5], () => expect(menuOpen('/')).toBe(false));
  });

  it('keeps following the caret in an @ query', async () => {
    const editor = await mountComposer('@hello');
    await alternateCaret(editor, [3, 5], (i) => expect(h.at?.query).toBe(['h', 'hel'][i]));
  });

  it.each([
    ['@a @a', 'no cache'],
    ['@a @b', 'no cache'],
    ['@ @', 'no cache'],
    ['@ @', 'a cached list'],
    ['@a @a', 'a shared task'],
    ['@a @b', 'a shared task'],
  ])('keeps following the caret between two mentions in %s with %s', async (text, source) => {
    if (source === 'a cached list') h.cachedBase = { success: true, items: [file('cached')], truncated: false };
    const editor = await mountComposer(text, source === 'a shared task' ? SHARED_PEER : null);
    const first = text.indexOf(' ') + 1;
    await alternateCaret(editor, [first, text.length + 1], (i) => expect(h.at?.query).toBe(text.split(' ')[i].slice(1)));
  });

  it.each<[string, string, [number, number], [string, string]]>([
    ['in one @ query', '@hello', [3, 5], ['h', 'hel']],
    ['between two mentions', '@a @b', [3, 6], ['a', 'b']],
  ])('keeps following the caret %s once the first scan has finished', async (_where, text, positions, queries) => {
    const editor = await mountComposer(text);
    moveCaret(editor, positions[1]);
    await vi.waitFor(() => expect(h.scans.at(-1)?.query).toBe(queries[1]), { timeout: 4_000 });
    h.scans.at(-1)!.finish({ success: true, items: [file('found')], truncated: false });
    await vi.waitFor(() => expect(h.at?.state).toEqual({
      kind: 'ready', items: [file('found')], warning: undefined, truncated: false,
    }), { timeout: 4_000 });
    await alternateCaret(editor, positions, (i) => {
      expect(h.at?.query).toBe(queries[i]);
      expect(h.at?.state).toMatchObject({ kind: 'ready', items: [file('found')] });
    });
    await vi.waitFor(() => expect(h.at?.state).toMatchObject({ kind: 'ready', items: [file('found')], searching: true }));
  });

  it.each([['/', false], ['@', false], ['/', true], ['@', true]])('keeps following text typed into a %s query (composing: %s)', async (sigil, composing) => {
    h.commands = [skill('a'.repeat(EVENTS))];
    const editor = await mountComposer('');
    typeText(editor, sigil);
    if (composing) editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(editor.view.composing).toBe(composing);
    for (let i = 1; i <= EVENTS; i++) {
      typeText(editor, 'a');
      await flushMicrotasks();
      expect(errors).toEqual([]);
      expect((sigil === '/' ? h.palette : h.at)?.query).toBe('a'.repeat(i));
    }
  });
});

describe('suggestion highlight', () => {
  it('skips unavailable commands with the arrow keys and stays put when the list grows again', async () => {
    h.commands = [skill('ha', false), skill('hb'), skill('hc', false), skill('hello')];
    const editor = await mountComposer('/hello');
    moveCaret(editor, 3);
    await vi.waitFor(() => expect(focusedCommand()).toBe('hb'));
    press(editor, 'ArrowDown');
    await vi.waitFor(() => expect(focusedCommand()).toBe('hello'));
    press(editor, 'ArrowDown');
    await vi.waitFor(() => expect(focusedCommand()).toBe('hb'));
    press(editor, 'ArrowUp');
    await vi.waitFor(() => expect(focusedCommand()).toBe('hello'));
    moveCaret(editor, 5);
    await vi.waitFor(() => expect(h.palette?.focusedIndex).toBe(0));
    moveCaret(editor, 3);
    await vi.waitFor(() => expect(focusedCommand()).toBe('hb'));
  });

  it.each([
    ['every command is unavailable', [skill('ha', false), skill('hello', false)]],
    ['nothing matches', [skill('other')]],
  ])('rests on the first row when %s', async (_name, commands) => {
    h.commands = commands;
    const editor = await mountComposer('/hello');
    moveCaret(editor, 3);
    await vi.waitFor(() => expect(h.palette?.query).toBe('h'));
    expect(h.palette?.focusedIndex).toBe(0);
    expect(errors).toEqual([]);
  });
});

it.each(['/', '@'])('keeps a dismissed %s menu closed until the caret reaches another one', async (sigil) => {
  h.commands = [skill('aa')];
  const editor = await mountComposer(`${sigil}aa ${sigil}aa`);
  moveCaret(editor, 4);
  await vi.waitFor(() => expect(menuOpen(sigil)).toBe(true));
  press(editor, 'Escape');
  await vi.waitFor(() => expect(menuOpen(sigil)).toBe(false));
  moveCaret(editor, 3);
  await flushMicrotasks();
  await new Promise((resolve) => { setImmediate(resolve); });
  expect(editor.state.selection.from).toBe(3);
  expect(menuOpen(sigil)).toBe(false);
  moveCaret(editor, 7);
  await vi.waitFor(() => expect(menuOpen(sigil)).toBe(true));
});

it('marks a changed @ query as searching at once and ignores the results of the previous one', async () => {
  const editor = await mountComposer('@hello');
  moveCaret(editor, 3);
  await vi.waitFor(() => expect(h.scans.at(-1)?.query).toBe('h'));
  h.scans.at(-1)!.finish({ success: true, items: [file('h-first')], truncated: false });
  await vi.waitFor(() => expect(h.at?.state).toMatchObject({ kind: 'ready', items: [{ name: 'h-first' }] }));
  expect(h.at?.state).not.toMatchObject({ searching: true });

  const heldScans: Array<() => void> = [];
  const realSetTimeout = window.setTimeout;
  const timer = vi.spyOn(window, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== 200) return realSetTimeout(run, ms, ...args);
    heldScans.push(run);
    return 0;
  }) as typeof window.setTimeout);
  try {
    moveCaret(editor, 5);
    await vi.waitFor(() => expect(h.at?.query).toBe('hel'));
    await vi.waitFor(() => expect(h.at?.state).toMatchObject({ searching: true }));
    expect(h.scans.at(-1)?.query).toBe('h');
  } finally {
    timer.mockRestore();
  }
  heldScans.forEach((run) => run());
  await vi.waitFor(() => expect(h.scans.at(-1)?.query).toBe('hel'));
  const stale = h.scans.at(-1)!;

  moveCaret(editor, 4);
  await vi.waitFor(() => expect(h.scans.at(-1)?.query).toBe('he'));
  stale.finish({ success: true, items: [file('hel-stale')], truncated: false });
  h.scans.at(-1)!.finish({ success: true, items: [file('he-latest')], truncated: false });
  await vi.waitFor(() => expect(h.at?.state).toEqual({
    kind: 'ready', items: [file('he-latest')], warning: undefined, truncated: false,
  }));
});
