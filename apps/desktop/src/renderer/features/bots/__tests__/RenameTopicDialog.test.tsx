// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RenameTopicDialog } from '../RenameTopicDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => cleanup());

describe('RenameTopicDialog', () => {
  it('allows an explicit restore after a remote rename, keeps the draft on failure and blocks duplicate submits', async () => {
    const onOpenChange = vi.fn();
    const attempt = Promise.withResolvers<boolean>();
    const onConfirm = vi.fn().mockReturnValueOnce(attempt.promise).mockResolvedValue(true);
    const props = { open: true, onOpenChange, onConfirm };
    const view = render(<RenameTopicDialog {...props} initialTitle="标题 A" />);
    view.rerender(<RenameTopicDialog {...props} initialTitle="标题 B" />);

    const input = screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement;
    const save = screen.getByTestId('bot-group-rename-topic-save') as HTMLButtonElement;
    fireEvent.compositionStart(input);
    fireEvent.compositionEnd(input);
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '标题 C' } });
    expect(save.disabled).toBe(false);
    fireEvent.change(input, { target: { value: '标题 A' } });
    expect(save.disabled).toBe(false);
    fireEvent.submit(input.form!);
    expect(input.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    fireEvent.submit(input.form!);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('标题 A');
    attempt.resolve(false);
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(input.value).toBe('标题 A');
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('compares a draft with the latest normalized title and forgets edits on reopen', () => {
    const props = { onOpenChange: vi.fn(), onConfirm: vi.fn() };
    const dialog = (initialTitle: string, open = true) => (
      <RenameTopicDialog {...props} open={open} initialTitle={initialTitle} />
    );
    const view = render(dialog('标题 A'));
    const input = screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '  标题   B  ' } });
    view.rerender(dialog('标题 B'));
    expect(input.value).toBe('  标题   B  ');
    expect((screen.getByTestId('bot-group-rename-topic-save') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(input.form!);
    expect(props.onConfirm).not.toHaveBeenCalled();

    view.rerender(dialog('标题 B', false));
    view.rerender(dialog('标题 B'));
    view.rerender(dialog('标题 C'));
    const reopened = screen.getByTestId('bot-group-rename-topic-input') as HTMLInputElement;
    expect(reopened.value).toBe('标题 B');
    expect((screen.getByTestId('bot-group-rename-topic-save') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(reopened.form!);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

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

  it('keeps save disabled and does not revert remote title when opened without editing', async () => {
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
    await waitFor(() => expect(saveButton.disabled).toBe(false));
  });
});
