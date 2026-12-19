// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_VOICE_RENDERER_INSERT_CHANNEL, type GlobalVoiceRendererInsert } from '../../shared/voiceInputData';
import { registerWindowsGlobalVoiceTarget } from '../windowsGlobalVoiceTarget';

const ipc = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
}));
vi.mock('electron', () => ({
  ipcRenderer: {
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      ipc.listeners.set(channel, listener);
    },
  },
}));

const insertTaskDraft = vi.fn(() => true);
const insertText = vi.fn(() => true);
const text = 'Dictated name';
const shortcutId = 'shortcut-1';
const taskPath = '#/cc-agent/task-a';

function capture(path = taskPath): void {
  history.replaceState(null, '', path);
  ipc.listeners.get('voice-input:global-shortcut-trigger')?.({}, { id: shortcutId });
}

function confirm(sessionId: string | undefined, overrides: Partial<GlobalVoiceRendererInsert> = {}) {
  const port = { postMessage: vi.fn(), close: vi.fn() };
  ipc.listeners.get(GLOBAL_VOICE_RENDERER_INSERT_CHANNEL)?.({ ports: [port] }, {
    url: location.href,
    sessionId,
    shortcutId,
    text,
    expiresAt: Date.now() + 1000,
    ...overrides,
  });
  expect(port.close).toHaveBeenCalledOnce();
  return port.postMessage.mock.calls[0]?.[0];
}

function focusNameField(): HTMLInputElement {
  const field = document.createElement('input');
  document.body.append(field);
  field.focus();
  return field;
}

beforeEach(() => {
  ipc.listeners.clear();
  insertTaskDraft.mockClear();
  insertText.mockClear();
  Object.defineProperty(document, 'execCommand', { configurable: true, value: insertText });
  registerWindowsGlobalVoiceTarget(insertTaskDraft);
});

afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(document, 'execCommand');
});

describe('Windows global voice target', () => {
  it.each([
    { fieldName: 'task rename', path: taskPath, sessionId: 'task-a' },
    { fieldName: 'schedule name', path: '#/cc-agent/scheduled', sessionId: undefined },
  ])('inserts into the originally focused $fieldName field', ({ path, sessionId }) => {
    const field = focusNameField();
    capture(path);

    expect(confirm(sessionId)).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(insertText).toHaveBeenCalledExactlyOnceWith('insertText', false, text);
    expect(insertTaskDraft).not.toHaveBeenCalled();
  });

  it('refuses to redirect to a different field on the same page', () => {
    focusNameField();
    capture();
    focusNameField();

    expect(confirm('task-a')).toBe(false);
    expect(insertText).not.toHaveBeenCalled();
    expect(insertTaskDraft).not.toHaveBeenCalled();
  });

  it('refuses to redirect after the original field closes', () => {
    const field = focusNameField();
    capture();
    field.remove();

    expect(confirm('task-a')).toBe(false);
    expect(insertText).not.toHaveBeenCalled();
    expect(insertTaskDraft).not.toHaveBeenCalled();
  });

  it.each(['webview', 'iframe'])('refuses to paste when %s has focus at capture or confirmation', (tagName) => {
    const guest = document.createElement(tagName);
    guest.tabIndex = 0;
    document.body.append(guest);
    guest.focus();
    expect(document.activeElement).toBe(guest);
    capture();

    expect(confirm('task-a')).toBe(false);
    guest.blur();
    expect(confirm('task-a')).toBe(false);

    capture();
    guest.focus();
    expect(confirm('task-a')).toBe(false);
    expect(insertText).not.toHaveBeenCalled();
    expect(insertTaskDraft).not.toHaveBeenCalled();
  });

  it('keeps a task draft target when starting on the task page without another field focused', () => {
    capture();

    expect(confirm('task-a')).toBe(true);
    expect(insertTaskDraft).toHaveBeenCalledExactlyOnceWith(
      { sessionId: 'task-a', url: location.href, text, expiresAt: expect.any(Number) },
    );
    expect(insertText).not.toHaveBeenCalled();
  });

  it('allows native paste on a non-task page without an editable field', () => {
    capture('#/cc-agent/scheduled');
    expect(confirm(undefined)).toBe('native');
    expect(insertTaskDraft).not.toHaveBeenCalled();
  });

  it('keeps the native paste path for a new task composer', () => {
    const composer = document.createElement('div');
    composer.tabIndex = 0;
    composer.setAttribute('data-voice-task-composer', '');
    Object.defineProperty(composer, 'isContentEditable', { value: true });
    document.body.append(composer);
    composer.focus();
    capture('#/cc-agent/new');

    expect(confirm(undefined)).toBe('native');
    expect(insertText).not.toHaveBeenCalled();
  });

  it('rejects a different shortcut or page and an expired confirmation', () => {
    focusNameField();
    capture();

    expect(confirm('task-a', { shortcutId: 'stale' })).toBe(false);
    expect(confirm('task-a', { expiresAt: Date.now() - 1 })).toBe(false);
    history.replaceState(null, '', '#/cc-agent/task-b');
    expect(confirm('task-b')).toBe(false);
    expect(insertText).not.toHaveBeenCalled();
    expect(insertTaskDraft).not.toHaveBeenCalled();
  });
});
