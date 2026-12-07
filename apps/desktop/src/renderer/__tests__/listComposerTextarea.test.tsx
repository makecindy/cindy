// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ListComposerTextarea } from '../components/new-chat/ListComposerTextarea';

afterEach(cleanup);

function setup(opts: { value: string; caret: number; maxLength?: number }) {
  const onKeyDown = vi.fn();
  render(
    <ListComposerTextarea
      aria-label="t"
      defaultValue={opts.value}
      onKeyDown={onKeyDown}
      maxLength={opts.maxLength}
    />,
  );
  const el = screen.getByLabelText('t') as HTMLTextAreaElement;
  el.setSelectionRange(opts.caret, opts.caret);
  return { el, onKeyDown };
}

describe('ListComposerTextarea 键盘契约', () => {
  it('Alt+Enter 在非列表行:插换行并消费,不下沉到消费方(不误发送)', () => {
    const { el, onKeyDown } = setup({ value: 'hello', caret: 5 });
    fireEvent.keyDown(el, { key: 'Enter', altKey: true });
    expect(el.value).toBe('hello\n');
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('Shift+Enter 在非列表行:放行给消费方(维持原发送/换行语义)', () => {
    const { el, onKeyDown } = setup({ value: 'hello', caret: 5 });
    fireEvent.keyDown(el, { key: 'Enter', shiftKey: true });
    expect(el.value).toBe('hello');
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it('列表接续在限额内:接续并消费', () => {
    const { el, onKeyDown } = setup({ value: '1. a', caret: 4, maxLength: 100 });
    fireEvent.keyDown(el, { key: 'Enter', shiftKey: true });
    expect(el.value).toBe('1. a\n2. ');
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('列表接续会超过 maxLength:跳过接续、放行默认(不撑过共享上限)', () => {
    const { el, onKeyDown } = setup({ value: '1. 12345', caret: 8, maxLength: 10 });
    fireEvent.keyDown(el, { key: 'Enter', shiftKey: true });
    expect(el.value).toBe('1. 12345');
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it('Alt+Enter 超过 maxLength:消费(不发送)但也不插换行', () => {
    const { el, onKeyDown } = setup({ value: '0123456789', caret: 10, maxLength: 10 });
    fireEvent.keyDown(el, { key: 'Enter', altKey: true });
    expect(el.value).toBe('0123456789');
    expect(onKeyDown).not.toHaveBeenCalled();
  });
});
