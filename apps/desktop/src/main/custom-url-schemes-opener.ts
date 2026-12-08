import { BrowserWindow, dialog, shell } from 'electron';
import { parseCustomExternalUrl } from '@cindy/maker-shared/custom-url-scheme';
import { t } from './i18n.desktop.js';
import {
  addAllowedCustomUrlScheme,
  isCustomUrlSchemeAllowed,
} from './custom-url-schemes-settings-store.js';

export type CustomExternalUrlOpenStatus = 'opened' | 'cancelled' | 'expired' | 'blocked' | 'failed';

export interface CustomExternalUrlOpenResult {
  ok: boolean;
  status: CustomExternalUrlOpenStatus;
  scheme?: string;
}

export interface OpenCustomExternalUrlDeps {
  parentWindow?: BrowserWindow | null;
  timeoutMs?: number;
  isAllowed?: (scheme: string) => boolean;
  allowScheme?: (scheme: string) => void;
  openExternal?: (url: string) => Promise<void>;
  showMessageBox?: (
    parent: BrowserWindow | null,
    options: Electron.MessageBoxOptions,
  ) => Promise<Electron.MessageBoxReturnValue>;
  translate?: (key: string, params?: Record<string, string>) => string;
}

const GRANT_COMPLETION_BUFFER_MS = 500;

function defaultTranslate(key: string, params?: Record<string, string>): string {
  const raw = t(key);
  if (!params) return raw;
  return raw.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => params[name] ?? '');
}

async function defaultShowMessageBox(
  parent: BrowserWindow | null,
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  if (parent && !parent.isDestroyed()) {
    return dialog.showMessageBox(parent, options);
  }
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) {
    return dialog.showMessageBox(focused, options);
  }
  const fallbackWindow =
    BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.isVisible()) ??
    BrowserWindow.getAllWindows().find((win) => !win.isDestroyed());
  if (fallbackWindow) {
    return dialog.showMessageBox(fallbackWindow, options);
  }
  return dialog.showMessageBox(options);
}

export async function openCustomExternalUrl(
  url: string,
  deps: OpenCustomExternalUrlDeps = {},
): Promise<CustomExternalUrlOpenResult> {
  const parsed = parseCustomExternalUrl(url);
  if (!parsed) {
    return { ok: false, status: 'blocked' };
  }

  const isAllowed = deps.isAllowed ?? isCustomUrlSchemeAllowed;
  const allowScheme = deps.allowScheme ?? ((scheme: string) => { addAllowedCustomUrlScheme(scheme); });
  const openExternal = deps.openExternal ?? ((target: string) => shell.openExternal(target));
  const showMessageBox = deps.showMessageBox ?? defaultShowMessageBox;
  const translate = deps.translate ?? defaultTranslate;

  if (!isAllowed(parsed.scheme)) {
    const schemeDisplay = `${parsed.scheme}://`;
    const hasTimeout = typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs);
    const promptBudgetMs = hasTimeout
      ? (deps.timeoutMs! > GRANT_COMPLETION_BUFFER_MS
        ? deps.timeoutMs! - GRANT_COMPLETION_BUFFER_MS
        : deps.timeoutMs!)
      : undefined;
    if (promptBudgetMs !== undefined && promptBudgetMs <= 0) {
      return { ok: false, status: 'expired', scheme: parsed.scheme };
    }

    const controller = promptBudgetMs !== undefined ? new AbortController() : undefined;
    const deadline = promptBudgetMs !== undefined ? Date.now() + promptBudgetMs : undefined;
    const timer = controller
      ? setTimeout(() => controller.abort(), promptBudgetMs)
      : undefined;

    let response: number;
    try {
      const dialogPromise = showMessageBox(deps.parentWindow ?? null, {
        type: 'question',
        title: translate('customUrlScheme.confirmTitle'),
        message: translate('customUrlScheme.confirmMessage', { scheme: schemeDisplay }),
        detail: translate('customUrlScheme.confirmDetail', { url: parsed.href }),
        buttons: [
          translate('customUrlScheme.cancel'),
          translate('customUrlScheme.openOnce'),
          translate('customUrlScheme.alwaysAllow', { scheme: schemeDisplay }),
        ],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (controller) {
        dialogPromise.catch(() => undefined);
        const raced = await new Promise<
          | { expired: true }
          | { expired: false; result: Electron.MessageBoxReturnValue }
        >((resolve, reject) => {
          const onAbort = () => resolve({ expired: true });
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener('abort', onAbort, { once: true });
          dialogPromise.then(
            (result) => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve({ expired: false, result });
            },
            (err) => {
              controller.signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
        });
        if (raced.expired) {
          return { ok: false, status: 'expired', scheme: parsed.scheme };
        }
        response = raced.result.response;
      } else {
        const dialogResult = await dialogPromise;
        response = dialogResult.response;
      }
    } catch {
      if (controller?.signal.aborted) {
        return { ok: false, status: 'expired', scheme: parsed.scheme };
      }
      return { ok: false, status: 'cancelled', scheme: parsed.scheme };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (controller?.signal.aborted || (deadline !== undefined && Date.now() >= deadline)) {
      return { ok: false, status: 'expired', scheme: parsed.scheme };
    }
    if (response !== 1 && response !== 2) {
      return { ok: false, status: 'cancelled', scheme: parsed.scheme };
    }
    if (response === 2) {
      allowScheme(parsed.scheme);
    }
  }

  try {
    await openExternal(parsed.href);
    return { ok: true, status: 'opened', scheme: parsed.scheme };
  } catch {
    return { ok: false, status: 'failed', scheme: parsed.scheme };
  }
}

export async function openMcpAppExternalLink(
  url: string,
  deps: OpenCustomExternalUrlDeps = {},
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('MCP_APP_INVALID_LINK');
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.username || parsed.password) {
      throw new Error('MCP_APP_INVALID_LINK');
    }
    const openExternal = deps.openExternal ?? ((target: string) => shell.openExternal(target));
    await openExternal(parsed.href);
    return;
  }

  const result = await openCustomExternalUrl(url, deps);
  if (result.ok) return;
  if (result.status === 'expired') throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
  if (result.status === 'cancelled') throw new Error('MCP_APP_LINK_CANCELLED');
  if (result.status === 'blocked') throw new Error('MCP_APP_INVALID_LINK');
  throw new Error('MCP_APP_OPEN_LINK_FAILED');
}
