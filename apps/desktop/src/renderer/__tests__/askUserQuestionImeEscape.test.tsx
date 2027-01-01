// @vitest-environment jsdom

import { createElement } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import type { PendingAskUser } from '@/lib/makerChatStore';
import { AskUserQuestionPrompt } from '../components/new-chat/AskUserQuestionPrompt';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
});

function renderAskUser(pending: PendingAskUser) {
  const onAnswer = vi.fn();
  const view = render(
    createElement(AskUserQuestionPrompt, {
      sessionId: 'ask-ime-escape',
      pending,
      onAnswer,
      viewerState: 'expanded',
      onViewerStateChange: () => {},
      draft: null,
      onDraftChange: () => {},
    }),
  );
  return { view, onAnswer };
}

const COMPOSING_EVENTS: ReadonlyArray<readonly [string, KeyboardEventInit]> = [
  ['isComposing', { isComposing: true }],
  ['keyCode 229', { keyCode: 229 }],
];

describe('AskUserQuestionPrompt IME composition Escape guard', () => {
  it.each(COMPOSING_EVENTS)(
    'keeps free-text answer without skipping on composing Escape (%s), and skips on plain Escape',
    (_label, composing) => {
    const { view, onAnswer } = renderAskUser({
      requestId: 'req-free-text',
      questions: [{ question: 'Describe the change' }],
    });

    const textarea = view.getByPlaceholderText('Type your answer…') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Keep this draft' } });

    expect(fireEvent.keyDown(textarea, { key: 'Escape', ...composing })).toBe(true);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(textarea.value).toBe('Keep this draft');

    expect(fireEvent.keyDown(textarea, { key: 'Enter', ...composing })).toBe(true);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(textarea.value).toBe('Keep this draft');

    expect(fireEvent.keyDown(textarea, { key: 'Escape' })).toBe(false);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
      'req-free-text',
      { 'Describe the change': '' },
      { skippedKeys: ['Describe the change'] },
    );
  });

  it.each(COMPOSING_EVENTS)(
    'keeps single-select supplement input and selection on composing Escape (%s), and collapses on plain Escape',
    (_label, composing) => {
    const { view, onAnswer } = renderAskUser({
      requestId: 'req-single-select',
      questions: [
        {
          question: 'Pick a plan',
          options: [{ label: 'Plan A' }, { label: 'Plan B' }],
        },
      ],
    });

    fireEvent.click(view.getByText('Type something else…'));
    const optionA = view.getByRole('button', { name: /^Plan A/ });
    fireEvent.click(optionA);
    const textarea = view.getByPlaceholderText('Type your answer…') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Extra note' } });

    expect(optionA.getAttribute('aria-pressed')).toBe('true');
    expect(fireEvent.keyDown(textarea, { key: 'Escape', ...composing })).toBe(true);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(textarea.isConnected).toBe(true);
    expect(textarea.value).toBe('Extra note');
    expect(optionA.getAttribute('aria-pressed')).toBe('true');

    expect(fireEvent.keyDown(textarea, { key: 'Enter', ...composing })).toBe(true);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(textarea.value).toBe('Extra note');

    expect(fireEvent.keyDown(textarea, { key: 'Escape' })).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(view.queryByPlaceholderText('Type your answer…')).toBeNull();
    expect(view.getByRole('button', { name: /^Plan A/ }).getAttribute('aria-pressed')).toBeNull();

    fireEvent.click(view.getByText('Type something else…'));
    expect((view.getByPlaceholderText('Type your answer…') as HTMLTextAreaElement).value).toBe('');
    expect(view.getByRole('button', { name: /^Plan A/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it.each(COMPOSING_EVENTS)(
    'keeps multi-select supplement input and checked options on composing Escape (%s), and collapses on plain Escape',
    (_label, composing) => {
    const { view, onAnswer } = renderAskUser({
      requestId: 'req-multi-select',
      questions: [
        {
          question: 'Pick options',
          multiSelect: true,
          options: [{ label: 'Option 1' }, { label: 'Option 2' }],
        },
      ],
    });

    const checkboxes = view.getAllByRole('checkbox') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(view.getByText('Type something else…'));
    const textarea = view.getByPlaceholderText('Type your answer…') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Multi note' } });

    expect(checkboxes[0].checked).toBe(true);
    expect(fireEvent.keyDown(textarea, { key: 'Escape', ...composing })).toBe(true);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(textarea.isConnected).toBe(true);
    expect(textarea.value).toBe('Multi note');
    expect(checkboxes[0].checked).toBe(true);

    expect(fireEvent.keyDown(textarea, { key: 'Escape' })).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(view.queryByPlaceholderText('Type your answer…')).toBeNull();
    expect((view.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true);

    fireEvent.click(view.getByText('Type something else…'));
    expect((view.getByPlaceholderText('Type your answer…') as HTMLTextAreaElement).value).toBe('');
  });
});
