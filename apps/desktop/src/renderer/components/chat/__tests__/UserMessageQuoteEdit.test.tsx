// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const failFenceParser = vi.hoisted(() => vi.fn<(source: string) => void>());

vi.mock('remark-parse', async importOriginal => {
  const { default: parse } = await importOriginal<typeof import('remark-parse')>();
  const wrapped: typeof parse = function (options) {
    parse.call(this, options);
    const parser = this.parser!;
    this.parser = (source, file) => {
      failFenceParser(source);
      return parser(source, file);
    };
  };
  return { default: wrapped };
});

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  useInstalledGhostByInstance: () => undefined,
}));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));
vi.mock('@/lib/sessionService', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/sessionService')>(),
  rewindPreview: vi.fn(async () => ({ canRewind: false })),
}));
vi.mock('@/lib/editLastUserMessage', () => ({
  commitEditAndResendWithRunningRetry: vi.fn(async () => true),
}));

import {
  formatQuoteForSend,
  formatQuotesForSend,
  stripChatQuoteMarkerLines,
} from '@cindy/maker-shared/chat-quotes';
import {
  EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
  PluginUiProvider,
} from '@/cindy-brain/PluginUiContributions';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { commitEditAndResendWithRunningRetry } from '@/lib/editLastUserMessage';

function renderQuotedUserMessage(props: {
  content: string;
  quotesEncoded?: boolean;
  isLastUserMessage?: boolean;
}) {
  return (
    <MemoryRouter>
      <PluginUiProvider>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content={props.content}
              quotesEncoded={props.quotesEncoded}
              workingDir=""
              sessionId="session-quote-edit"
              messageClientId="msg-quote-1"
              isLastUserMessage={props.isLastUserMessage ?? true}
              sessionRunning={false}
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </PluginUiProvider>
    </MemoryRouter>
  );
}

describe('UserMessage quoted edit preservation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    failFenceParser.mockReset();
    setDataOwnerGeneration('owner-a');
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps quote chips and quotesEncoded when fixing a typo in the message body', async () => {
    const originalContent = formatQuotesForSend(
      [{ text: 'const x = 1;', sourcePath: 'src/app.ts', startLine: 10 }],
      'Please fix teh bug',
    );
    expect(originalContent).toContain('> <!-- cindy-composer-quote -->');

    const view = render(
      renderQuotedUserMessage({ content: originalContent, quotesEncoded: true }),
    );
    expect(view.container.querySelector('[data-inline-reference-chip]')).not.toBeNull();
    expect(view.container.textContent ?? '').not.toContain('— source: src/app.ts#L10');

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea.value).toBe('> const x = 1;\n> — source: src/app.ts#L10\n\nPlease fix teh bug');

    fireEvent.change(textarea, {
      target: { value: textarea.value.replace('teh bug', 'the bug') },
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));

    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.quotesEncoded).toBe(true);
    expect(submitted.text).toContain('> <!-- cindy-composer-quote -->');

    view.rerender(
      renderQuotedUserMessage({
        content: submitted.text,
        quotesEncoded: submitted.quotesEncoded,
      }),
    );

    expect(view.container.querySelector('[data-inline-reference-chip]')).not.toBeNull();
    expect(view.container.textContent ?? '').not.toContain('> — source: src/app.ts#L10');
  });

  it('keeps the quote when a CRLF message is edited and saved', async () => {
    const quote = { text: 'const x = 1;', sourcePath: 'src/app.ts', startLine: 10 };
    const content = formatQuotesForSend([quote], 'Please fix teh bug').replace(/\n/g, '\r\n');
    const view = render(renderQuotedUserMessage({ content, quotesEncoded: true }));

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
    fireEvent.change(textarea, {
      target: { value: '> const x = 1;\n> — source: src/app.ts#L10\n\nPlease fix the bug' },
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.quotesEncoded).toBe(true);
    expect(submitted.text).toBe(formatQuotesForSend([quote], 'Please fix the bug'));

    view.rerender(renderQuotedUserMessage({ content: submitted.text, quotesEncoded: submitted.quotesEncoded }));
    expect(view.container.querySelectorAll('[data-inline-reference-chip]')).toHaveLength(1);
    expect(view.container.textContent ?? '').not.toContain('cindy-composer-quote');
  });

  it('sends a quote the user wraps in a code fence as code', async () => {
    const content = formatQuotesForSend([{ text: 'selected', sourcePath: 'a.ts', startLine: 3 }], '');
    const view = render(renderQuotedUserMessage({ content, quotesEncoded: true }));

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
    const edited = ['```md', textarea.value, '```'].join('\n');
    fireEvent.change(textarea, { target: { value: edited } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.text).toBe(edited);
    expect(submitted.quotesEncoded).toBeUndefined();

    view.rerender(renderQuotedUserMessage({ content: submitted.text, quotesEncoded: submitted.quotesEncoded }));
    expect(view.container.querySelector('[data-inline-reference-chip]')).toBeNull();
    expect(view.container.textContent).toContain('> — source: a.ts#L3');
  });

  it.each([
    { label: 'three spaces under 1.', list: ['1. item'], indent: '   ', fence: '~~~', close: true },
    { label: 'four spaces under 10.', list: ['10. item'], indent: '    ', fence: '~~~', close: true },
    { label: 'a nested list', list: ['10. item', '    - nested'], indent: '      ', fence: '```', close: true },
    { label: 'an unclosed fence', list: ['10. item'], indent: '    ', fence: '```', close: false },
    { label: 'a CRLF original', list: ['10. item'], indent: '    ', fence: '~~~', close: true, crlf: true },
  ])('keeps a quote moved into a fence as text with $label', async ({ list, indent, fence, close, crlf }) => {
    const quote = formatQuoteForSend({ text: 'selected' });
    const indentedQuote = quote.split('\n').map(line => indent + line).join('\n');
    const wire = [...list, indentedQuote, '', 'typo'].join('\n');
    const view = render(renderQuotedUserMessage({
      content: crlf ? wire.replaceAll('\n', '\r\n') : wire,
      quotesEncoded: true,
    }));
    expect(view.container.querySelectorAll('[data-inline-reference-chip]')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const edited = [...list, `${indent}${fence}md`, `${indent}> selected`,
      ...(close ? [`${indent}${fence}`] : []), '', 'fixed'].join('\n');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: edited } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.text).toBe(edited);
    expect(submitted.quotesEncoded).toBeUndefined();

    view.rerender(renderQuotedUserMessage({ content: submitted.text, quotesEncoded: submitted.quotesEncoded }));
    expect(view.container.querySelectorAll('[data-inline-reference-chip]')).toHaveLength(0);
    expect(view.container.textContent).toContain('> selected');
  });

  it.each([
    { label: 'a quote that was already fenced', list: '10. item', before: '    ~~~md', after: '    ~~~' },
    { label: 'a four-space indent outside a list', list: 'Paragraph', before: '    ~~~md', after: '    ~~~' },
    { label: 'a fence within the quote text', list: '10. item', quoteText: '~~~md\nselected\n~~~' },
  ])('keeps the quote marker for $label', async ({ list, before, after, quoteText }) => {
    const quote = formatQuoteForSend({ text: quoteText ?? 'selected' });
    const indentedQuote = quote.split('\n').map(line => `    ${line}`).join('\n');
    const wire = [list, '', before, indentedQuote, after, '', 'typo']
      .filter((line): line is string => line !== undefined).join('\n');
    const view = render(renderQuotedUserMessage({ content: wire, quotesEncoded: true }));
    expect(view.container.querySelectorAll('[data-inline-reference-chip]')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = view.container.querySelector('textarea')!;
    fireEvent.change(textarea, { target: { value: textarea.value.replace('typo', 'fixed') } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.text).toBe(wire.replace('typo', 'fixed'));
    expect(submitted.quotesEncoded).toBe(true);
  });

  it('leaves an identical fenced copy as text and keeps the quote outside the fence', async () => {
    const marked = formatQuoteForSend({ text: 'selected' }).split('\n').map(line => `    ${line}`).join('\n');
    const literal = '    > selected';
    const wire = ['10. item', marked, '', 'typo'].join('\n');
    const view = render(renderQuotedUserMessage({ content: wire, quotesEncoded: true }));

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const fenced = ['    ~~~md', literal, '    ~~~'].join('\n');
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: ['10. item', fenced, '', literal, '', 'fixed'].join('\n') },
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.text).toBe(['10. item', fenced, '', marked, '', 'fixed'].join('\n'));
    expect(submitted.quotesEncoded).toBe(true);
    view.rerender(renderQuotedUserMessage({ content: submitted.text, quotesEncoded: submitted.quotesEncoded }));
    expect(view.container.querySelectorAll('[data-inline-reference-chip]')).toHaveLength(1);
    expect(view.container.textContent).toContain('> selected');
  });

  it('parses only when saving and preserves the previous commit behavior when parsing fails', async () => {
    const content = formatQuotesForSend([{ text: 'selected' }], 'typo');
    render(renderQuotedUserMessage({ content, quotesEncoded: true }));
    failFenceParser.mockImplementation(() => { throw new Error('fixture parse failure'); });

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const edited = ['~~~md', '> selected', '~~~', '', 'fixed'].join('\n');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: edited } });
    expect(failFenceParser).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(failFenceParser).toHaveBeenCalledExactlyOnceWith(edited);
    expect(submitted.text).toBe(edited);
    expect(submitted.quotesEncoded).toBeUndefined();
  });

  it('keeps a pasted marker line verbatim without rendering any quote chips', async () => {
    const content = formatQuotesForSend([{ text: 'original quote' }], 'body');
    const view = render(renderQuotedUserMessage({ content, quotesEncoded: true }));
    expect(view.container.querySelectorAll('[data-inline-reference-chip]')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
    const edited = textarea.value + '\n\n  > <!-- cindy-composer-quote -->\n  > plain text';
    fireEvent.change(textarea, { target: { value: edited } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.text).toBe(edited);
    expect(submitted.quotesEncoded).toBeUndefined();

    view.rerender(renderQuotedUserMessage({ content: submitted.text, quotesEncoded: submitted.quotesEncoded }));
    expect(view.container.querySelector('[data-inline-reference-chip]')).toBeNull();
    expect(view.container.textContent).toContain('> <!-- cindy-composer-quote -->');
  });

  it('does not re-add a quote after the user deletes it during edit', async () => {
    const originalContent = formatQuotesForSend(
      [{ text: 'const x = 1;', sourcePath: 'src/app.ts', startLine: 10 }],
      'Please fix teh bug',
    );
    const view = render(
      renderQuotedUserMessage({ content: originalContent, quotesEncoded: true }),
    );

    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
    fireEvent.change(textarea, { target: { value: 'Please fix the bug' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));

    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.quotesEncoded).toBeUndefined();
    expect(submitted.text).toBe('Please fix the bug');
    expect(submitted.text).not.toContain('cindy-composer-quote');

    view.rerender(
      renderQuotedUserMessage({
        content: submitted.text,
        quotesEncoded: submitted.quotesEncoded,
      }),
    );
    expect(view.container.querySelector('[data-inline-reference-chip]')).toBeNull();
  });

  it.each([
    'edit-body',
    'delete-real',
    'rewrite-real',
  ] as const)(
    'never promotes an identical hand-typed blockquote ahead of a real quote (%s)',
    async (mode) => {
      const realA = formatQuoteForSend({ text: 'alpha', sourcePath: 'a.ts', startLine: 3 });
      const plainA = stripChatQuoteMarkerLines(realA);
      const originalContent = `${plainA}\n\nbetween\n\n${realA}\n\nteh`;

      const view = render(
        renderQuotedUserMessage({ content: originalContent, quotesEncoded: true }),
      );
      expect(view.container.querySelectorAll('[data-inline-reference-chip]')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
      const nextValue =
        mode === 'edit-body'
          ? textarea.value.replace('teh', 'the')
          : mode === 'delete-real'
            ? `${plainA}\n\nbetween\n\nthe`
            : `${plainA}\n\nbetween\n\n${plainA.replace('alpha', 'other')}\n\nthe`;
      fireEvent.change(textarea, { target: { value: nextValue } });
      fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

      await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));

      const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
      expect(submitted.quotesEncoded).toBeUndefined();
      expect(submitted.text).toBe(nextValue);
      expect(submitted.text).not.toContain('cindy-composer-quote');
    },
  );

  it('keeps other unambiguous quotes when a hand-typed duplicate blocks one quote', async () => {
    const realA = formatQuoteForSend({ text: 'alpha', sourcePath: 'a.ts', startLine: 3 });
    const plainA = stripChatQuoteMarkerLines(realA);
    const realB = formatQuoteForSend({ text: 'beta', sourcePath: 'b.ts', startLine: 4 });
    const originalContent = `${plainA}\n\nbetween\n\n${realA}\n\n${realB}\n\nteh`;

    render(renderQuotedUserMessage({ content: originalContent, quotesEncoded: true }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
    fireEvent.change(textarea, { target: { value: textarea.value.replace('teh', 'the') } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));

    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.quotesEncoded).toBe(true);
    expect(submitted.text).toBe(`${plainA}\n\nbetween\n\n${plainA}\n\n${realB}\n\nthe`);
  });

  it('preserves list-indented quotes and keeps different hand-typed blockquotes plain', async () => {
    const realA = formatQuoteForSend({ text: 'alpha', sourcePath: 'a.ts', startLine: 3 });
    const indentedA = realA.split('\n').map((line) => `  ${line}`).join('\n');
    const originalContent = `> typed\n\n- item\n${indentedA}\n\nteh`;

    render(renderQuotedUserMessage({ content: originalContent, quotesEncoded: true }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
    fireEvent.change(textarea, { target: { value: textarea.value.replace('teh', 'the') } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));

    await waitFor(() => expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledTimes(1));

    const submitted = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls[0]![0];
    expect(submitted.quotesEncoded).toBe(true);
    expect(submitted.text).toBe(`> typed\n\n- item\n${indentedA}\n\nthe`);
  });
});
