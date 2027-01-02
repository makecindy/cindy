// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RenameTopicDialog } from '../RenameTopicDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => cleanup());

describe('RenameTopicDialog', () => {
  it('preserves user draft when initialTitle updates while open and resets on reopen', () => {
    const onOpenChange = vi.fn();
    const onConfirm = vi.fn(() => true);

    const view = render(
      <RenameTopicDialog
        open
        initialTitle="旧标题"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    const input = screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement;
    expect(input.value).toBe('旧标题');

    fireEvent.change(input, { target: { value: '我正在输入的新标题' } });
    expect(input.value).toBe('我正在输入的新标题');

    view.rerender(
      <RenameTopicDialog
        open
        initialTitle="别人刚改的标题"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    expect((screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement).value).toBe('我正在输入的新标题');

    view.rerender(
      <RenameTopicDialog
        open={false}
        initialTitle="别人刚改的标题"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );
    view.rerender(
      <RenameTopicDialog
        open
        initialTitle="别人刚改的标题"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    expect((screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement).value).toBe('别人刚改的标题');
  });
});
