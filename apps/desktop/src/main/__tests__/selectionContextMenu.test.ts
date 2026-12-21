import { EventEmitter } from 'node:events';
import {
  Menu,
  shell,
  BrowserWindow,
  type ContextMenuParams,
  type WebContents,
} from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildEditableContextMenuTemplate,
  buildSelectionContextMenuTemplate,
  buildSelectionSearchUrl,
  frameSelectionSupportsAddToChat,
  installGhostContextMenu,
  installSelectionContextMenu,
  setSelectionSearchUrlTemplateProvider,
} from '../selection-context-menu';
import { SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL } from '../../shared/selectionContextMenu';

vi.mock('electron', () => ({
  app: { getPreferredSystemLanguages: () => ['en-US'] },
  BrowserWindow: { fromWebContents: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  shell: { openExternal: vi.fn(async () => undefined) },
}));

const params = {
  canAddToChat: true,
  editFlags: { canCopy: true },
  selectionText: 'selected words',
} as Parameters<typeof buildSelectionContextMenuTemplate>[2];

describe('selection context menu platform shape', () => {
  it('uses macOS native semantics without browser developer actions', () => {
    const template = buildSelectionContextMenuTemplate('darwin', 'en-US', params, {
      addToChat: vi.fn(),
      lookUp: vi.fn(),
      searchWeb: vi.fn(),
    });

    expect(template.map((item) => item.role ?? item.label ?? item.type)).toEqual([
      'copy',
      'Add to chat',
      'separator',
      'Look Up “selected words”',
    ]);
    expect(template[0]?.label).toBe('Copy');
    expect(template).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'reload' }),
      expect.objectContaining({ role: 'toggleDevTools' }),
    ]));
  });

  it('uses Copy and web search on Windows', () => {
    const template = buildSelectionContextMenuTemplate('win32', 'zh-CN', params, {
      addToChat: vi.fn(),
      lookUp: vi.fn(),
      searchWeb: vi.fn(),
    });

    expect(template.map((item) => item.role ?? item.label ?? item.type)).toEqual([
      'copy',
      '添加到对话',
      'separator',
      '在网页中搜索“selected words”',
    ]);
    expect(template[0]?.label).toBe('复制');
  });

  it('uses Traditional Chinese labels for zh-TW', () => {
    const template = buildSelectionContextMenuTemplate('win32', 'zh-TW', params, {
      addToChat: vi.fn(),
      lookUp: vi.fn(),
      searchWeb: vi.fn(),
    });

    expect(template.map((item) => item.role ?? item.label ?? item.type)).toEqual([
      'copy',
      '新增到對話',
      'separator',
      '在網頁中搜尋「selected words」',
    ]);
    expect(template[0]?.label).toBe('拷貝');
  });

  it('truncates long single-line labels', () => {
    const template = buildSelectionContextMenuTemplate(
      'win32',
      'en-US',
      { ...params, selectionText: `first\n${'x'.repeat(80)}` },
      { addToChat: vi.fn(), lookUp: vi.fn(), searchWeb: vi.fn() },
    );

    expect(String(template[3]?.label)).toMatch(/^Search the web for “first x+…”$/);
    expect(String(template[3]?.label).length).toBeLessThan(80);
  });

  it('omits Add to chat outside chat/file selection contexts', () => {
    const template = buildSelectionContextMenuTemplate(
      'darwin',
      'en-US',
      { ...params, canAddToChat: false },
      { addToChat: vi.fn(), lookUp: vi.fn(), searchWeb: vi.fn() },
    );
    expect(template.map((item) => item.role ?? item.label ?? item.type)).toEqual([
      'copy',
      'separator',
      'Look Up “selected words”',
    ]);
  });

  it('fails closed when the renderer frame cannot confirm quote context', async () => {
    await expect(frameSelectionSupportsAddToChat(null)).resolves.toBe(false);
    await expect(frameSelectionSupportsAddToChat({
      isDestroyed: () => false,
      executeJavaScript: vi.fn(async () => true),
    })).resolves.toBe(true);
    await expect(frameSelectionSupportsAddToChat({
      isDestroyed: () => false,
      executeJavaScript: vi.fn(async () => Promise.reject(new Error('gone'))),
    })).resolves.toBe(false);
  });

  it('encodes and bounds the Windows web-search query', () => {
    expect(buildSelectionSearchUrl(' a & b ')).toBe('https://www.bing.com/search?q=a%20%26%20b');
    expect(decodeURIComponent(buildSelectionSearchUrl('x'.repeat(2500)).split('?q=')[1] ?? '')).toHaveLength(2000);
  });
});

describe('selection web-search engine', () => {
  afterEach(() => setSelectionSearchUrlTemplateProvider(null));

  it('searches with the engine the provider returns, read on every search', () => {
    let template = 'https://www.google.com/search?q=%s';
    setSelectionSearchUrlTemplateProvider(() => template);
    expect(buildSelectionSearchUrl(' a & b ')).toBe('https://www.google.com/search?q=a%20%26%20b');
    template = 'https://duckduckgo.com/?q=%s';
    expect(buildSelectionSearchUrl('x')).toBe('https://duckduckgo.com/?q=x');
  });

  it('fills every %s in a custom template', () => {
    expect(buildSelectionSearchUrl('cat', 'https://search.example/find?q=%s&echo=%s'))
      .toBe('https://search.example/find?q=cat&echo=cat');
  });

  it.each([
    'javascript:alert(1)//%s',
    'file:///C:/Windows/System32/cmd.exe?%s',
    'cindy://open?q=%s',
    'https://user:pass@example.com/?q=%s',
    'https://example.com/search',
  ])('never opens an unsafe template (%s); falls back to Bing', (template) => {
    setSelectionSearchUrlTemplateProvider(() => template);
    expect(buildSelectionSearchUrl('hi')).toBe('https://www.bing.com/search?q=hi');
  });

  it('keeps searching with Bing when reading the setting fails', () => {
    setSelectionSearchUrlTemplateProvider(() => { throw new Error('unreadable'); });
    expect(buildSelectionSearchUrl('hi')).toBe('https://www.bing.com/search?q=hi');
  });

  it('restores the Bing default when the provider is cleared', () => {
    setSelectionSearchUrlTemplateProvider(() => 'https://www.baidu.com/s?wd=%s');
    setSelectionSearchUrlTemplateProvider(null);
    expect(buildSelectionSearchUrl('hi')).toBe('https://www.bing.com/search?q=hi');
  });
});

type EditableParams = Parameters<typeof buildEditableContextMenuTemplate>[2];
type EditFlags = EditableParams['editFlags'];

const RICH_EDIT_FLAGS = {
  canUndo: true,
  canRedo: true,
  canCut: true,
  canCopy: true,
  canPaste: true,
  canSelectAll: true,
  canEditRichly: true,
} as EditFlags;

function editableParams(
  overrides: Partial<EditFlags> = {},
  selectionText = '',
): EditableParams {
  return {
    editFlags: { ...RICH_EDIT_FLAGS, ...overrides } as EditFlags,
    selectionText,
  } as EditableParams;
}

const editableActions = () => ({ lookUp: vi.fn(), searchWeb: vi.fn() });

describe('plugin guest context menu', () => {
  afterEach(() => vi.clearAllMocks());

  function setup() {
    const host = { isDestroyed: vi.fn(() => false), paste: vi.fn(), copy: vi.fn() };
    const win = { isDestroyed: () => false } as BrowserWindow;
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(win);
    const popup = vi.fn();
    const build = vi.fn((_template: Parameters<typeof Menu.buildFromTemplate>[0]) => ({ popup } as unknown as Menu));
    vi.mocked(Menu.buildFromTemplate).mockImplementation(build);
    const frame = { isDestroyed: vi.fn(() => false), detached: false };
    const guest = Object.assign(new EventEmitter(), {
      hostWebContents: host, isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true),
      focusedFrame: frame, copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn(),
      pasteAndMatchStyle: vi.fn(), cut: vi.fn(), undo: vi.fn(), redo: vi.fn(),
    });
    const current = vi.fn(() => true);
    installGhostContextMenu(host as unknown as WebContents, guest as unknown as WebContents, 'helper', current);
    const emit = (params: Partial<ContextMenuParams>) => guest.emit('context-menu', {}, {
      isEditable: false, frame, ...editableParams(), ...params,
    });
    const items = () => build.mock.lastCall![0];
    const click = (label: string) => (items().find(item => item.label === label)!.click as () => void)();
    return { host, win, frame, guest, current, emit, items, click, popup };
  }

  it('copies a selection only in its originating guest without host actions', () => {
    const first = setup();
    first.emit({ selectionText: 'selected' });
    expect(first.popup).toHaveBeenCalledExactlyOnceWith({ window: first.win });
    expect(first.items().map(item => item.label)).toEqual(['Copy', 'Select All']);
    expect(first.items().every(item => !item.role)).toBe(true);
    const second = setup();
    second.emit({ isEditable: true });
    first.click('Copy');
    first.click('Select All');
    expect(first.guest.copy).toHaveBeenCalledOnce();
    expect(first.guest.selectAll).toHaveBeenCalledOnce();
    expect(first.host.copy).not.toHaveBeenCalled();
    expect(second.guest.copy).not.toHaveBeenCalled();
  });

  it('pastes without a selection and honors the editor flags', () => {
    const menu = setup();
    menu.emit({ isEditable: true, ...editableParams({ canCut: false, canCopy: false, canEditRichly: false }) });
    expect(menu.items().map(item => item.label ?? item.type)).toEqual([
      'Undo', 'Redo', 'separator', 'Cut', 'Copy', 'Paste', 'separator', 'Select All',
    ]);
    expect(menu.items().filter(item => item.enabled === false).map(item => item.label)).toEqual(['Cut', 'Copy']);
    menu.click('Paste');
    expect(menu.guest.paste).toHaveBeenCalledOnce();
    expect(menu.host.paste).not.toHaveBeenCalled();
    menu.emit({ isEditable: true, ...editableParams({ canPaste: false }, 'text') });
    expect(menu.items().filter(item => item.enabled === false).map(item => item.label)).toEqual([
      'Paste', 'Paste as Plain Text',
    ]);
    menu.click('Paste as Plain Text');
    expect(menu.guest.pasteAndMatchStyle).not.toHaveBeenCalled();
    expect(menu.items().at(-1)?.label).toBe('Select All');
  });

  it('leaves blank areas and plugin media to the renderer even with selected link text', () => {
    const menu = setup();
    menu.emit({});
    menu.emit({ selectionText: 'link', linkURL: 'cindy-ghost://helper/preview/file.png' });
    menu.emit({ isEditable: true, srcURL: 'cindy-ghost://helper/media/file.mp4' });
    expect(menu.popup).not.toHaveBeenCalled();
  });

  it.each(['owner', 'host', 'guest', 'frame', 'focus', 'replaced'] as const)(
    'ignores stale actions and further requests after losing the %s', reason => {
      const menu = setup();
      menu.emit({ isEditable: true });
      if (reason === 'owner') menu.current.mockReturnValue(false);
      if (reason === 'host') menu.host.isDestroyed.mockReturnValue(true);
      if (reason === 'guest') menu.guest.isDestroyed.mockReturnValue(true);
      if (reason === 'frame') menu.frame.detached = true;
      if (reason === 'focus') menu.guest.isFocused.mockReturnValue(false);
      if (reason === 'replaced') menu.guest.focusedFrame = { ...menu.frame };
      menu.click('Paste');
      menu.emit({ isEditable: true });
      expect(menu.guest.paste).not.toHaveBeenCalled();
      expect(menu.popup).toHaveBeenCalledOnce();
    },
  );
});

describe('installed context menu', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    vi.clearAllMocks();
  });

  function install(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform });
    const popup = vi.fn();
    vi.mocked(Menu.buildFromTemplate).mockReturnValue({ popup } as unknown as Menu);
    const webContents = Object.assign(new EventEmitter(), { showDefinitionForSelection: vi.fn() });
    const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
    installSelectionContextMenu(win);
    const frame = {
      isDestroyed: () => false,
      executeJavaScript: vi.fn(async () => true),
      send: vi.fn(),
    };
    return {
      popup,
      win,
      webContents,
      frame,
      emit(overrides: Partial<ContextMenuParams>) {
        webContents.emit('context-menu', {}, {
          editFlags: RICH_EDIT_FLAGS,
          frame,
          isEditable: false,
          selectionText: '',
          x: 40,
          y: 25,
          ...overrides,
        });
      },
      template: () => vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0],
    };
  }

  it.each(['darwin', 'win32', 'linux'] as const)('opens the selected-message menu on %s', async (platform) => {
    const menu = install(platform);
    menu.emit({ selectionText: ' selected words ' });

    await vi.waitFor(() => {
      expect(menu.popup).toHaveBeenCalledWith({ window: menu.win, x: 40, y: 25 });
    }, { interval: 1 });
    const template = menu.template();
    expect(template[0]).toMatchObject({ role: 'copy', enabled: true });
    const click = (item: (typeof template)[number]) => (item.click as () => void)();
    click(template.find((item) => item.label === 'Add to chat')!);
    expect(menu.frame.send).toHaveBeenCalledWith(SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL);
    expect(shell.openExternal).not.toHaveBeenCalled();
    click(template.at(-1)!);
    if (platform === 'darwin') {
      expect(menu.webContents.showDefinitionForSelection).toHaveBeenCalledOnce();
      expect(shell.openExternal).not.toHaveBeenCalled();
    } else {
      expect(shell.openExternal).toHaveBeenCalledWith('https://www.bing.com/search?q=selected%20words');
      expect(menu.webContents.showDefinitionForSelection).not.toHaveBeenCalled();
    }
  });

  it('opens the chosen search engine from the installed menu', async () => {
    setSelectionSearchUrlTemplateProvider(() => 'https://www.google.com/search?q=%s');
    try {
      const menu = install('win32');
      menu.emit({ selectionText: ' selected words ' });
      await vi.waitFor(() => expect(menu.popup).toHaveBeenCalled(), { interval: 1 });
      (menu.template().at(-1)!.click as () => void)();
      expect(shell.openExternal).toHaveBeenCalledWith('https://www.google.com/search?q=selected%20words');
    } finally {
      setSelectionSearchUrlTemplateProvider(null);
    }
  });

  it.each(['darwin', 'win32', 'linux'] as const)('opens an empty plain input menu with Paste on %s', (platform) => {
    const menu = install(platform);
    menu.emit({
      isEditable: true,
      editFlags: { ...RICH_EDIT_FLAGS, canEditRichly: false, canCopy: false, canCut: false },
    });

    expect(menu.popup).toHaveBeenCalledWith({ window: menu.win, x: 40, y: 25 });
    expect(menu.template()).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'paste', enabled: true }),
      expect.objectContaining({ role: 'copy', enabled: false }),
      expect.objectContaining({ role: 'cut', enabled: false }),
    ]));
    expect(menu.template().some((item) => item.role === 'pasteAndMatchStyle')).toBe(false);
    expect(menu.frame.executeJavaScript).not.toHaveBeenCalled();
  });

  it.each([true, false])('honors rich editor paste availability on Linux: %s', (canPaste) => {
    const menu = install('linux');
    menu.emit({ isEditable: true, editFlags: { ...RICH_EDIT_FLAGS, canPaste } });

    expect(menu.popup).toHaveBeenCalledOnce();
    expect(menu.template()).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'paste', enabled: canPaste }),
      expect.objectContaining({ role: 'pasteAndMatchStyle', enabled: canPaste }),
    ]));
  });

  it('keeps unselected read-only areas silent on Linux', () => {
    const menu = install('linux');
    menu.emit({ selectionText: '  ' });
    expect(Menu.buildFromTemplate).not.toHaveBeenCalled();
    expect(menu.popup).not.toHaveBeenCalled();
  });
});

describe('editable context menu shape', () => {
  it('offers the standard edit commands in the user locale', () => {
    const template = buildEditableContextMenuTemplate(
      'darwin',
      'zh-CN',
      editableParams(),
      editableActions(),
    );

    expect(template.map((item) => item.role ?? item.type)).toEqual([
      'undo',
      'redo',
      'separator',
      'cut',
      'copy',
      'paste',
      'pasteAndMatchStyle',
      'separator',
      'selectAll',
    ]);
    expect(template.map((item) => item.label).filter(Boolean)).toEqual([
      '撤销',
      '重做',
      '剪切',
      '复制',
      '粘贴',
      '粘贴为纯文本',
      '全选',
    ]);
    expect(template.every((item) => item.enabled !== false)).toBe(true);
  });

  it('never exposes browser developer actions', () => {
    const template = buildEditableContextMenuTemplate(
      'win32',
      'en-US',
      editableParams({}, 'word'),
      editableActions(),
    );

    for (const role of ['reload', 'toggleDevTools', 'forceReload'] as const) {
      expect(template.some((item) => item.role === role)).toBe(false);
    }
  });

  it('mirrors Chromium editFlags instead of re-deriving enablement', () => {
    const template = buildEditableContextMenuTemplate(
      'win32',
      'en',
      editableParams({ canUndo: false, canRedo: false, canPaste: false, canCopy: false }),
      editableActions(),
    );
    const enabledByRole = new Map(template.map((item) => [item.role, item.enabled]));

    expect(enabledByRole.get('undo')).toBe(false);
    expect(enabledByRole.get('redo')).toBe(false);
    expect(enabledByRole.get('paste')).toBe(false);
    expect(enabledByRole.get('pasteAndMatchStyle')).toBe(false);
    expect(enabledByRole.get('copy')).toBe(false);
    expect(enabledByRole.get('cut')).toBe(true);
    expect(enabledByRole.get('selectAll')).toBe(true);
  });

  it('drops paste-as-plain-text for plain inputs where it duplicates paste', () => {
    const template = buildEditableContextMenuTemplate(
      'darwin',
      'en',
      editableParams({ canEditRichly: false }),
      editableActions(),
    );

    expect(template.some((item) => item.role === 'pasteAndMatchStyle')).toBe(false);
    expect(template.some((item) => item.role === 'paste')).toBe(true);
  });

  it('adds the platform lookup action only when text is selected', () => {
    const withoutSelection = buildEditableContextMenuTemplate(
      'darwin',
      'en',
      editableParams(),
      editableActions(),
    );
    expect(withoutSelection.at(-1)?.role).toBe('selectAll');

    const macActions = editableActions();
    const mac = buildEditableContextMenuTemplate(
      'darwin',
      'en',
      editableParams({}, ' typo '),
      macActions,
    );
    expect(mac.at(-1)?.label).toBe('Look Up “typo”');
    (mac.at(-1)?.click as () => void)();
    expect(macActions.lookUp).toHaveBeenCalledTimes(1);

    const winActions = editableActions();
    const win = buildEditableContextMenuTemplate(
      'win32',
      'zh-CN',
      editableParams({}, 'typo'),
      winActions,
    );
    expect(win.at(-1)?.label).toBe('在网页中搜索“typo”');
    (win.at(-1)?.click as () => void)();
    expect(winActions.searchWeb).toHaveBeenCalledTimes(1);
  });

  it('keeps the read-only selection menu label in sync with the edit catalog', () => {
    const selection = buildSelectionContextMenuTemplate('darwin', 'ja', params, {
      addToChat: vi.fn(),
      lookUp: vi.fn(),
      searchWeb: vi.fn(),
    });
    const editable = buildEditableContextMenuTemplate(
      'darwin',
      'ja',
      editableParams(),
      editableActions(),
    );

    expect(selection[0]?.label).toBe('コピー');
    expect(editable.find((item) => item.role === 'copy')?.label).toBe('コピー');
  });
});
