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

  it('keeps save disabled and does not revert remote title when opened without editing', () => {
    const onOpenChange = vi.fn();
    const onConfirm = vi.fn(() => true);

    const view = render(
      <RenameTopicDialog
        open
        initialTitle="标题 A"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    view.rerender(
      <RenameTopicDialog
        open
        initialTitle="标题 B"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    const saveButton = screen.getByTestId('bot-group-rename-topic-save') as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    const form = screen.getByTestId('bot-group-rename-topic-input').closest('form')!;
    fireEvent.submit(form);
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('bot-group-rename-topic-input'), { target: { value: '标题 C' } });
    expect((screen.getByTestId('bot-group-rename-topic-save') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.submit(form);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('标题 C');
  });
});
