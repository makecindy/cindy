// @vitest-environment jsdom

import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { useEffect, useRef, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  extra: null as ReactNode,
  t: (key: string) => key,
  i18n: { language: 'en' },
  snapshot: { messages: [{ clientId: 'root', role: 'user', content: 'root message' }] },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: h.t, i18n: h.i18n }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/lib/messageService', () => ({ aroundClientId: vi.fn(async () => []) }));
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: unknown[]) => rows,
  makerChatStore: {
    getSnapshot: () => h.snapshot,
    subscribe: () => () => {},
  },
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: () => <div>
    <p tabIndex={-1}>reply body</p>
    <button type="button">Reply action</button>
    <textarea aria-label="Reply draft" />
    {h.extra}
  </div>,
}));
vi.mock('../BotGroupTimelineItem', () => ({ BotGroupTimelineItem: () => null }));

import { ComposerEscapePassthrough } from '@/components/new-chat/composerEscape';
import { BotDmThreadPanel } from '../BotDmThreadViews';

function openTopic(extra: ReactNode = null) {
  h.extra = extra;
  const onClose = vi.fn();
  render(<>
    <button type="button">Main chat</button>
    <BotDmThreadPanel embedded visible bot={{ id: 'bot', name: 'Cindy' }}
      rootSessionId="chat" rootClientId="root" state={{ kind: 'ready', sessionId: 'topic' }}
      mentions={[]} onRetry={vi.fn()} onClose={onClose} />
  </>);
  return onClose;
}

function pressEscape(target: HTMLElement, init: KeyboardEventInit = {}) {
  target.focus();
  const event = createEvent.keyDown(target, { key: 'Escape', code: 'Escape', keyCode: 27, ...init });
  fireEvent(target, event);
  return event;
}

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { localDb: {} } });
});

afterEach(cleanup);

describe('Escape in a companion topic', () => {
  it.each(['Reply action', 'reply body'])('closes the topic once from %s', label => {
    const onClose = openTopic();
    pressEscape(screen.getByText(label));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the topic open when focus is in the main chat', () => {
    const onClose = openTopic();
    pressEscape(screen.getByText('Main chat'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['an active IME composition', { isComposing: true }],
    ['an IME process key', { keyCode: 229 }],
    ['a held key', { repeat: true }],
    ['a modified key', { shiftKey: true }],
  ] as const)('ignores %s and still closes on the next plain press', (_label, init) => {
    const onClose = openTopic();
    const button = screen.getByText('Reply action');
    pressEscape(button, init);
    expect(onClose).not.toHaveBeenCalled();
    pressEscape(button);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the topic while typing and closes after focus leaves the draft', () => {
    const onClose = openTopic();
    pressEscape(screen.getByRole('textbox', { name: 'Reply draft' }));
    expect(onClose).not.toHaveBeenCalled();
    pressEscape(screen.getByText('Reply action'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the topic if focus moved into the draft during the keydown', () => {
    const onClose = openTopic();
    const action = screen.getByText('Reply action');
    const draft = screen.getByRole('textbox', { name: 'Reply draft' });
    action.addEventListener('keydown', () => draft.focus(), { once: true });
    pressEscape(action);
    expect(document.activeElement).toBe(draft);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(['composition', 'idle'])('keeps the topic for Escape in the real composer editor (%s)', phase => {
    function Composer() {
      const root = useRef<HTMLDivElement>(null);
      useEffect(() => {
        const editor = new Editor({ element: root.current!, extensions: [Document, Paragraph, Text, ComposerEscapePassthrough] });
        return () => editor.destroy();
      }, []);
      return <div ref={root} data-chat-input-root="" data-testid="composer" />;
    }
    const onClose = openTopic(<Composer />);
    const editor = screen.getByTestId('composer').querySelector<HTMLElement>('.ProseMirror')!;
    if (phase === 'composition') fireEvent.compositionStart(editor);
    pressEscape(editor, phase === 'composition' ? { isComposing: true, keyCode: 229 } : {});
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['a message being edited', <div data-user-message-edit=""><textarea aria-label="Edit" /><button type="button">Inner action</button></div>],
    ['an open suggestion list', <div data-composer-suggestion-panel=""><button type="button">Inner action</button></div>],
    ['an open menu', <div role="menu" data-state="open"><button type="button">Inner action</button></div>],
    ['an open popover', <div role="dialog" data-state="open"><button type="button">Inner action</button></div>],
  ])('does not close the topic under %s', (_label, extra) => {
    const onClose = openTopic(extra);
    pressEscape(screen.getByText('Inner action'));
    pressEscape(screen.getByText('Reply action'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lets a preview opened after the topic consume Escape first', () => {
    const onClose = openTopic();
    const preview = document.createElement('div');
    preview.dataset.lightboxLayer = '';
    document.body.append(preview);
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      preview.remove();
    };
    window.addEventListener('keydown', dismiss);
    try {
      pressEscape(screen.getByText('Reply action'));
      expect(preview.isConnected).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', dismiss);
      preview.remove();
    }
    pressEscape(screen.getByText('Reply action'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('yields when a control inside the topic already handled Escape', () => {
    const onClose = openTopic(<button type="button" onKeyDown={event => event.preventDefault()}>Handled</button>);
    expect(pressEscape(screen.getByText('Handled')).defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });
});
