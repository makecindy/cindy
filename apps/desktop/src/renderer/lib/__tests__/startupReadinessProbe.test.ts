// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeEditableComposer } from '../startupReadinessProbe';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('startup editor readiness probe', () => {
  it('waits for a connected editable composer and reports only once', async () => {
    vi.useFakeTimers();
    const ready = vi.fn();
    const stop = observeEditableComposer(ready);
    const unrelated = document.createElement('div');
    unrelated.setAttribute('contenteditable', 'true');
    document.body.append(unrelated);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();

    const root = document.createElement('div');
    root.dataset.chatInputRoot = '';
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'false');
    editor.getClientRects = () => ({ length: 1 } as DOMRectList);
    root.append(editor);
    document.body.append(root);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();

    editor.setAttribute('contenteditable', 'true');
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledOnce();
    editor.setAttribute('contenteditable', 'false');
    editor.setAttribute('contenteditable', 'true');
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledOnce();
    stop();
  });

  it('drops a candidate with no layout box', async () => {
    vi.useFakeTimers();
    const ready = vi.fn();
    const root = document.createElement('div');
    root.dataset.chatInputRoot = '';
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    root.append(editor);
    document.body.append(root);
    const stop = observeEditableComposer(ready);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();
    stop();
  });
  it('keeps the new interactive endpoint pending while hidden or covered', async () => {
    vi.useFakeTimers();
    const ready = vi.fn();
    const root = document.createElement('div');
    root.dataset.chatInputRoot = '';
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.getClientRects = () => ({ length: 1 } as DOMRectList);
    editor.getBoundingClientRect = () => ({ width: 100, height: 30, left: 10, top: 10, bottom: 40, right: 110 } as DOMRect);
    root.append(editor);document.body.append(root);
    root.hidden = true;
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => document.body) });
    const stop = observeEditableComposer(ready, true);
    await vi.advanceTimersByTimeAsync(250);
    expect(ready).not.toHaveBeenCalled();
    root.hidden = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(ready).not.toHaveBeenCalled();
    vi.mocked(document.elementFromPoint).mockReturnValue(editor);
    await vi.advanceTimersByTimeAsync(250);
    expect(ready).toHaveBeenCalledOnce();
    stop();delete (document as unknown as Record<string, unknown>).elementFromPoint;
  });

});
