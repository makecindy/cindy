import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import { pluginViewControllerWindow } from './pluginWindowContext.desktop.js';
import { MCP_APP_COMPOSER_ATTACHMENT_EVENT } from '../../shared/mcpApps.js';
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { createPluginUiActions, createPluginUiBinder } from './hostUiCore.js';
import { getSafeDataOwnerPushStamp } from '../device-link/broadcast-tap.js';
import { getDeepLinkMainWindow } from '../deepLink.js';
import { isRsbWindowWebContentsId } from '../right-sidebar-window/registry.js';
import { readPluginUiRegions, setPluginUiRegions } from './visibility.js';
import { configurePluginAppearanceApply, editPluginAppearance, getPluginAppearanceService } from './appearance.js';
import { manageAppSettings } from '../app-settings/sections.js';

const actions = createPluginUiActions();
export const finishPluginUiAction = actions.finish;

function callerWindow(caller: string) {
  const window = pluginViewControllerWindow(caller);
  if (!window) throw new Error('MCP_APP_OWNER_ONLY');
  return window;
}

async function rendererAction(caller: string, input: Record<string, unknown>, signal: AbortSignal,
  assertCurrent: () => void | Promise<void>, observe?: (value: unknown) => void): Promise<unknown> {
  await assertCurrent();
  signal.throwIfAborted();
  const source = callerWindow(caller);
  const composerQuery = input.kind === 'contains';
  const window = !composerQuery && (input.kind === 'open' || isRsbWindowWebContentsId(source.webContents.id))
    ? getDeepLinkMainWindow() : source;
  if (!window || window.isDestroyed()) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
  const contents = window.webContents;
  const ownerStamp = getSafeDataOwnerPushStamp();
  const result = await actions.request({
    caller: `renderer:${contents.id}`,
    send: message => {
      if (message.kind === 'draft-unwatch' && (window.isDestroyed() || contents.isDestroyed())) return;
      contents.send(composerQuery ? MCP_APP_COMPOSER_ATTACHMENT_EVENT : 'plugin-ui:action', { ...message, ownerStamp });
    },
    onClosed: closed => onceWebContentsEvent(contents, 'destroyed', closed),
  }, input, signal, observe);
  await assertCurrent();
  return result;
}

export async function hasComposerAttachmentInWindow({ caller, sessionId, viewId, resourceKey, signal, assertCurrent }:
  Parameters<NonNullable<import('./host.js').McpAppsHostDeps['hasComposerAttachment']>>[0]): Promise<boolean> {
  return await rendererAction(caller, { kind: 'contains', sessionId, viewId, resourceKey }, signal, assertCurrent) === true;
}

configurePluginAppearanceApply(async settings => {
  const window = getDeepLinkMainWindow();
  if (!window || window.isDestroyed()) return { status: 'saved', reason: 'NO_VIEWING_WINDOW' };
  return await rendererAction(`renderer:${window.webContents.id}`, { kind: 'appearance', settings },
    AbortSignal.timeout(30000), () => {}) as { status: 'applied' | 'saved' | 'failed' };
});

export const bindPluginUiResource = createPluginUiBinder({
  readHostUi: instance => readPluginHostUi(instance) ?? undefined,
  assertWindow: caller => { callerWindow(caller); },
  isSideWindow: caller => isRsbWindowWebContentsId(callerWindow(caller).webContents.id),
  action: rendererAction,
  settings: (instance, args, assertOperation) => manageAppSettings({ operation: args.operation as 'get' | 'update' | 'reset',
    section: `plugins.${instance}`, patch: args.patch as Record<string, unknown> | undefined }, assertOperation),
  async appearance({ instance, entry, args, signal, assertCurrent }) {
    const { readAppearanceSettings } = await import('../appearance-settings-store.js');
    const { updateAppearanceFromSettings } = await import('../appearance-settings-ipc.js');
    assertCurrent(); signal.throwIfAborted();
    if (args.patch !== undefined && args.reset !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
    if (args.reset !== undefined) return await editPluginAppearance(instance,
      { kind: 'reset', fields: args.reset, ifRevision: args.ifRevision }, assertCurrent);
    if (!args.patch) {
      const { uiFontResource: _ui, codeFontResource: _code, bodyFontResource: _body, ...settings } = readAppearanceSettings();
      return { ...settings, ...(await getPluginAppearanceService()).read(instance, assertCurrent) };
    }
    if (typeof args.patch === 'object' && !Array.isArray(args.patch) &&
        Object.keys(args.patch).some(key => ['uiFont', 'codeFont', 'bodyFont', 'wallpaper', 'theme', 'reading', 'contentStyle'].includes(key)))
      return await editPluginAppearance(instance, { kind: 'set', patch: args.patch, ifRevision: args.ifRevision }, assertCurrent);
    if (typeof args.patch !== 'object' || Array.isArray(args.patch) || 'appIcon' in args.patch) throw new Error('MCP_APP_INVALID_REQUEST');
    if (entry.host.appearance) {
      const fields: Record<string, string> = { uiFamily: 'uiFont', uiSize: 'uiFont', codeFamily: 'codeFont', codeSize: 'codeFont',
        wallpaperId: 'wallpaper', wallpaperOverlay: 'wallpaper', wallpaperMotion: 'wallpaper', wallpaperVisibility: 'wallpaper',
        desktopVisibility: 'wallpaper', wallpaperBlur: 'wallpaper' };
      if (Object.keys(args.patch).some(key => !entry.host.appearance!.fields.includes(fields[key]))) throw new Error('FIELD_NOT_DECLARED');
    }
    return await updateAppearanceFromSettings(args.patch, { ifRevision: args.ifRevision, assertCurrent });
  },
  async visibility({ caller, instance, entry, args, signal, assertOperation }) {
    const window = callerWindow(caller);
    if (args.visible !== undefined && typeof args.visible !== 'boolean') throw new Error('MCP_APP_INVALID_REQUEST');
    const layoutWindow = isRsbWindowWebContentsId(window.webContents.id) ? getDeepLinkMainWindow() : window;
    if (!layoutWindow || layoutWindow.isDestroyed()) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
    const regions = args.regions === undefined ? readPluginUiRegions(layoutWindow)
      : setPluginUiRegions(layoutWindow, instance, `${entry.owner}:${entry.fingerprint}`, args.regions);
    if (args.regions !== undefined) await rendererAction(caller, { kind: 'regions', values: regions }, signal, assertOperation);
    if (args.visible === true) window.show();
    if (args.visible === false) window.hide();
    return { visible: window.isVisible(), regions };
  },
});
