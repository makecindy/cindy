import {
  app,
  Menu,
  shell,
  BrowserWindow,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
  type WebFrameMain,
} from 'electron';

import { pickGhostPanelMediaUri } from '../shared/ghostPanelMedia.js';
import { SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL } from '../shared/selectionContextMenu.js';
import {
  buildWebSearchUrl,
  DEFAULT_WEB_SEARCH_ENGINE,
  WEB_SEARCH_PRESET_TEMPLATES,
} from '../shared/webSearchEngine.js';
import {
  resolvePreferredSystemLocale,
  resolveSystemLocale,
  type SupportedLocale,
} from '../shared/locale.js';
import {
  EDITABLE_CONTEXT_MENU_LABELS,
  type EditableContextMenuLabels,
} from './editableContextMenuLabels.js';

const LABEL_PREVIEW_CHARS = 48;
const SEARCH_QUERY_MAX_CHARS = 2000;

type SupportedPlatform = 'darwin' | 'win32' | 'linux';
let currentLocale: SupportedLocale | null = null;
const defaultSearchUrlTemplate = (): string => WEB_SEARCH_PRESET_TEMPLATES[DEFAULT_WEB_SEARCH_ENGINE];
let searchUrlTemplateProvider: () => string = defaultSearchUrlTemplate;

interface SelectionMenuActions {
  addToChat: () => void;
  lookUp: () => void;
  searchWeb: () => void;
}

const QUOTE_CONTEXT_QUERY = `(() => {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode) return false;
  const elementFor = (node) => node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  const anchorContext = elementFor(selection.anchorNode)?.closest('[data-selection-quote-context]');
  const focusContext = elementFor(selection.focusNode)?.closest('[data-selection-quote-context]');
  return Boolean(anchorContext && anchorContext === focusContext);
})()`;

function compactSelectionLabel(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > LABEL_PREVIEW_CHARS
    ? `${compact.slice(0, LABEL_PREVIEW_CHARS)}…`
    : compact;
}

function editableMenuLabels(locale: string): EditableContextMenuLabels {
  return EDITABLE_CONTEXT_MENU_LABELS[resolveSystemLocale(locale)];
}

function localizedActionLabel(
  action: 'addToChat' | 'copy' | 'lookUp' | 'searchWeb',
  locale: string,
  selectionText: string,
): string {
  const preview = compactSelectionLabel(selectionText);
  const resolvedLocale = resolveSystemLocale(locale);
  if (action === 'addToChat') {
    if (resolvedLocale === 'zh-CN') return '添加到对话';
    if (resolvedLocale === 'zh-TW') return '新增到對話';
    if (resolvedLocale === 'zh-Hant-x-lzh') return '引入言談';
    if (resolvedLocale === 'zh-Hans-x-lzh') return '引入言谈';
    if (resolvedLocale === 'ja') return 'チャットに追加';
    if (resolvedLocale === 'ko') return '대화에 추가';
    if (resolvedLocale === 'es') return "Añadir a la conversación";
    if (resolvedLocale === 'fr') return "Ajouter à la conversation";
    if (resolvedLocale === 'de') return "Zum Chat hinzufügen";
    if (resolvedLocale === 'pt-PT') return "Adicionar à conversa";
    if (resolvedLocale === 'pt-BR') return "Adicionar à conversa";
    if (resolvedLocale === 'id') return 'Tambahkan ke obrolan';
    return 'Add to chat';
  }
  if (action === 'copy') return editableMenuLabels(locale).copy;
  if (action === 'lookUp') {
    if (resolvedLocale === 'zh-CN') return `查询“${preview}”`;
    if (resolvedLocale === 'zh-TW') return `查詢「${preview}」`;
    if (resolvedLocale === 'zh-Hant-x-lzh') return `查「${preview}」`;
    if (resolvedLocale === 'zh-Hans-x-lzh') return `查「${preview}」`;
    if (resolvedLocale === 'ja') return `「${preview}」を調べる`;
    if (resolvedLocale === 'ko') return `“${preview}” 찾아보기`;
    if (resolvedLocale === 'es') return `Buscar «${preview}»`;
    if (resolvedLocale === 'fr') return `Rechercher « ${preview} »`;
    if (resolvedLocale === 'de') return `„${preview}“ nachschlagen`;
    if (resolvedLocale === 'pt-PT') return `Pesquisar «${preview}»`;
    if (resolvedLocale === 'pt-BR') return `Consultar “${preview}”`;
    if (resolvedLocale === 'id') return `Cari “${preview}”`;
    return `Look Up “${preview}”`;
  }
  if (resolvedLocale === 'zh-CN') return `在网页中搜索“${preview}”`;
  if (resolvedLocale === 'zh-TW') return `在網頁中搜尋「${preview}」`;
  if (resolvedLocale === 'zh-Hant-x-lzh') return `於網上尋「${preview}」`;
  if (resolvedLocale === 'zh-Hans-x-lzh') return `于网上寻「${preview}」`;
  if (resolvedLocale === 'ja') return `「${preview}」をウェブで検索`;
  if (resolvedLocale === 'ko') return `웹에서 “${preview}” 검색`;
  if (resolvedLocale === 'es') return `Buscar «${preview}» en la web`;
  if (resolvedLocale === 'fr') return `Rechercher « ${preview} » sur le Web`;
  if (resolvedLocale === 'de') return `Im Web nach „${preview}“ suchen`;
  if (resolvedLocale === 'pt-PT') return `Pesquisar «${preview}» na Web`;
  if (resolvedLocale === 'pt-BR') return `Pesquisar “${preview}” na Web`;
  return `Search the web for “${preview}”`;
}

export function setSelectionSearchUrlTemplateProvider(provider: (() => string) | null): void {
  searchUrlTemplateProvider = provider ?? defaultSearchUrlTemplate;
}

function currentSearchUrlTemplate(): string {
  try {
    return searchUrlTemplateProvider();
  } catch {
    return defaultSearchUrlTemplate();
  }
}

export function buildSelectionSearchUrl(
  selectionText: string,
  template: string = currentSearchUrlTemplate(),
): string {
  const query = selectionText.trim().slice(0, SEARCH_QUERY_MAX_CHARS);
  return buildWebSearchUrl(template, query);
}

export function buildSelectionContextMenuTemplate(
  platform: SupportedPlatform,
  locale: string,
  params: Pick<ContextMenuParams, 'editFlags' | 'selectionText'> & { canAddToChat: boolean },
  actions: SelectionMenuActions,
): MenuItemConstructorOptions[] {
  const copy: MenuItemConstructorOptions = {
    role: 'copy',
    label: localizedActionLabel('copy', locale, params.selectionText),
    enabled: params.editFlags.canCopy,
  };
  const productActions: MenuItemConstructorOptions[] = params.canAddToChat
    ? [
        {
          label: localizedActionLabel('addToChat', locale, params.selectionText),
          click: actions.addToChat,
        },
      ]
    : [];
  if (platform === 'darwin') {
    return [
      copy,
      ...productActions,
      { type: 'separator' },
      {
        label: localizedActionLabel('lookUp', locale, params.selectionText),
        click: actions.lookUp,
      },
    ];
  }
  return [
    copy,
    ...productActions,
    { type: 'separator' },
    {
      label: localizedActionLabel('searchWeb', locale, params.selectionText),
      click: actions.searchWeb,
    },
  ];
}

type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'pasteAndMatchStyle' | 'selectAll';

function buildEditItems(
  locale: string,
  editFlags: ContextMenuParams['editFlags'],
  editable: boolean,
  run?: (command: EditCommand) => void,
): MenuItemConstructorOptions[] {
  const labels = editableMenuLabels(locale);
  const item = (command: EditCommand, enabled: boolean): MenuItemConstructorOptions => ({
    label: command === 'pasteAndMatchStyle' ? labels.pasteAsPlainText : labels[command],
    enabled,
    ...(run ? { click: () => { if (enabled) run(command); } } : { role: command }),
  });
  const copy = item('copy', editFlags.canCopy);
  const selectAll = item('selectAll', editFlags.canSelectAll);
  if (!editable) return [copy, selectAll];
  const template: MenuItemConstructorOptions[] = [
    item('undo', editFlags.canUndo),
    item('redo', editFlags.canRedo),
    { type: 'separator' },
    item('cut', editFlags.canCut),
    copy,
    item('paste', editFlags.canPaste),
  ];
  if (editFlags.canEditRichly) {
    template.push(item('pasteAndMatchStyle', editFlags.canPaste));
  }
  template.push({ type: 'separator' }, selectAll);
  return template;
}

export function buildEditableContextMenuTemplate(
  platform: SupportedPlatform,
  locale: string,
  params: Pick<ContextMenuParams, 'editFlags' | 'selectionText'>,
  actions: Pick<SelectionMenuActions, 'lookUp' | 'searchWeb'>,
): MenuItemConstructorOptions[] {
  const template = buildEditItems(locale, params.editFlags, true);
  const selectionText = params.selectionText.trim();
  if (selectionText) {
    template.push({ type: 'separator' });
    template.push(
      platform === 'darwin'
        ? {
            label: localizedActionLabel('lookUp', locale, selectionText),
            click: actions.lookUp,
          }
        : {
            label: localizedActionLabel('searchWeb', locale, selectionText),
            click: actions.searchWeb,
          },
    );
  }
  return template;
}

export function setSelectionContextMenuLocale(locale: SupportedLocale): void {
  currentLocale = locale;
}

function getSelectionContextMenuLocale(): SupportedLocale {
  if (currentLocale) return currentLocale;
  const preferred = app.getPreferredSystemLanguages();
  return resolvePreferredSystemLocale(preferred.length > 0 ? preferred : [app.getLocale()]);
}

export async function frameSelectionSupportsAddToChat(
  frame: Pick<WebFrameMain, 'executeJavaScript' | 'isDestroyed'> | null,
): Promise<boolean> {
  if (!frame || frame.isDestroyed()) return false;
  try {
    return (await frame.executeJavaScript(QUOTE_CONTEXT_QUERY)) === true;
  } catch {
    return false;
  }
}

export function installSelectionContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_event, params) => {
    void showSelectionContextMenu(win, params);
  });
}

export function installGhostContextMenu(
  host: WebContents,
  guest: WebContents,
  ghostId: string,
  isCurrent: () => boolean,
): void {
  guest.on('context-menu', (_event, params) => {
    if (!params.isEditable && !params.selectionText.trim()) return;
    if (pickGhostPanelMediaUri(params, ghostId)) return;
    const frame = params.frame;
    const canEdit = () => !host.isDestroyed() && !guest.isDestroyed() && guest.hostWebContents === host
      && frame && !frame.isDestroyed() && !frame.detached && guest.focusedFrame === frame
      && guest.isFocused() && isCurrent();
    if (!canEdit()) return;
    const win = BrowserWindow.fromWebContents(host);
    if (!win || win.isDestroyed()) return;
    const template = buildEditItems(getSelectionContextMenuLocale(), params.editFlags, params.isEditable, command => {
      if (canEdit()) guest[command]();
    });
    Menu.buildFromTemplate(template).popup({ window: win });
  });
}

async function showSelectionContextMenu(
  win: BrowserWindow,
  params: ContextMenuParams,
): Promise<void> {
  if (
    process.platform !== 'darwin'
    && process.platform !== 'win32'
    && process.platform !== 'linux'
  ) return;
  if (params.isEditable) {
    showEditableContextMenu(win, params, process.platform);
    return;
  }
  const selectionText = params.selectionText.trim();
  if (!selectionText) return;
  const canAddToChat = await frameSelectionSupportsAddToChat(params.frame);
  if (win.isDestroyed()) return;
  const sourceFrame = params.frame;

  const template = buildSelectionContextMenuTemplate(
    process.platform,
    getSelectionContextMenuLocale(),
    { canAddToChat, editFlags: params.editFlags, selectionText },
    {
      addToChat: () => {
        if (sourceFrame && !sourceFrame.isDestroyed()) {
          sourceFrame.send(SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL);
        }
      },
      lookUp: () => {
        if (!win.isDestroyed()) win.webContents.showDefinitionForSelection();
      },
      searchWeb: () => {
        void shell.openExternal(buildSelectionSearchUrl(selectionText));
      },
    },
  );
  Menu.buildFromTemplate(template).popup({ window: win, x: params.x, y: params.y });
}

function showEditableContextMenu(
  win: BrowserWindow,
  params: ContextMenuParams,
  platform: SupportedPlatform,
): void {
  const selectionText = params.selectionText.trim();
  const template = buildEditableContextMenuTemplate(
    platform,
    getSelectionContextMenuLocale(),
    { editFlags: params.editFlags, selectionText },
    {
      lookUp: () => {
        if (!win.isDestroyed()) win.webContents.showDefinitionForSelection();
      },
      searchWeb: () => {
        void shell.openExternal(buildSelectionSearchUrl(selectionText));
      },
    },
  );
  Menu.buildFromTemplate(template).popup({ window: win, x: params.x, y: params.y });
}
