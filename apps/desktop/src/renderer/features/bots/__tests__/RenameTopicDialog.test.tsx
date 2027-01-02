// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RenameTopicDialog } from '../RenameTopicDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => cleanup());

describe('RenameTopicDialog', () => {
  it('preserves user draft when the title updates while open and resets on reopen', () => {
    const onOpenChange = vi.fn();
    const onConfirm = vi.fn(() => true);

    const view = render(
      <RenameTopicDialog
        open
        currentTitle="旧标题"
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
        currentTitle="别人刚改的标题"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    expect((screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement).value).toBe('我正在输入的新标题');

    view.rerender(
      <RenameTopicDialog
        open={false}
        currentTitle="别人刚改的标题"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );
    view.rerender(
      <RenameTopicDialog
        open
        currentTitle="别人刚改的标题"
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
        currentTitle="标题 A"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    view.rerender(
      <RenameTopicDialog
        open
        currentTitle="标题 B"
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

  it('saves an explicitly restored original title only when it differs from the current title', () => {
    const onOpenChange = vi.fn();
    const onConfirm = vi.fn(() => true);
    const dialog = (title: string) => (
      <RenameTopicDialog open currentTitle={title} onOpenChange={onOpenChange} onConfirm={onConfirm} />
    );
    const view = render(dialog('项目讨论'));
    const input = screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement;
    const saveButton = screen.getByTestId('bot-group-rename-topic-save') as HTMLButtonElement;

    view.rerender(dialog('项目进度'));
    fireEvent.change(input, { target: { value: '临时标题' } });
    fireEvent.change(input, { target: { value: '项目讨论' } });
    expect(saveButton.disabled).toBe(false);

    view.rerender(dialog('项目讨论'));
    expect(input.value).toBe('项目讨论');
    expect(saveButton.disabled).toBe(true);

    view.rerender(dialog('项目进度'));
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('项目讨论');
  });
});
