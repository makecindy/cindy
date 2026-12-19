import { ipcRenderer } from 'electron';
import {
  GLOBAL_VOICE_RENDERER_INSERT_CHANNEL,
  type GlobalVoiceRendererInsert,
  type GlobalVoiceRendererInsertResult,
  type GlobalVoiceTaskDraft,
} from '../shared/voiceInputData';

const TEXT_INPUT_TYPES = new Set(['email', 'number', 'password', 'search', 'tel', 'text', 'url']);
const EMBEDDED_VIEW_SELECTOR = 'webview, iframe';

function focusedTextField(): HTMLElement | null {
  const element = document.activeElement;
  if (!(element instanceof HTMLElement)) return null;
  if (element instanceof HTMLTextAreaElement || element.isContentEditable ||
    (element instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(element.type))) {
    return element;
  }
  return null;
}

export function registerWindowsGlobalVoiceTarget(insertTaskDraft: (draft: GlobalVoiceTaskDraft) => boolean): void {
  let origin: { shortcutId: string; url: string; field: HTMLElement | null } | undefined;

  ipcRenderer.on('voice-input:global-shortcut-trigger', (_event, payload: { id?: string } | undefined) => {
    if (typeof payload?.id === 'string') {
      origin = document.activeElement?.matches(EMBEDDED_VIEW_SELECTOR)
        ? undefined
        : { shortcutId: payload.id, url: location.href, field: focusedTextField() };
    }
  });

  function insert(request: GlobalVoiceRendererInsert): GlobalVoiceRendererInsertResult {
    if (!origin || request.shortcutId !== origin.shortcutId || request.url !== origin.url ||
      request.url !== location.href || Date.now() >= request.expiresAt ||
      document.activeElement?.matches(EMBEDDED_VIEW_SELECTOR)) return false;

    const field = origin.field;
    const focused = focusedTextField();
    if (field && !field.hasAttribute('data-voice-task-composer')) {
      return field === focused && !field.matches(':disabled, [readonly]') &&
        document.execCommand('insertText', false, request.text);
    }
    if (focused && !focused.hasAttribute('data-voice-task-composer')) return false;
    if (request.sessionId === undefined) return 'native';
    const { url, sessionId, text, expiresAt } = request;
    return insertTaskDraft({ url, sessionId, text, expiresAt });
  }

  ipcRenderer.on(GLOBAL_VOICE_RENDERER_INSERT_CHANNEL, (event, request: GlobalVoiceRendererInsert) => {
    const port = event.ports[0];
    if (!port) return;
    try {
      port.postMessage(insert(request));
    } finally {
      port.close();
    }
  });
}
