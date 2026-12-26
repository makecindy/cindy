// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const mocks = vi.hoisted(() => ({
  getLoaded: vi.fn<(alias: string | undefined) => Extension | null>(() => null),
  hasLanguage: vi.fn<(alias: string | undefined) => boolean>(() => false),
  loadLanguage: vi.fn<(alias: string | undefined) => Promise<Extension | null>>(async () => null),
  resolveKey: vi.fn<(alias: string | undefined) => string | null>((alias) =>
    alias ? alias.toLowerCase() : null,
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('../codemirrorLanguages', () => ({
  getLoadedCodeMirrorLanguage: (alias: string | undefined) => mocks.getLoaded(alias),
  hasCodeMirrorLanguage: (alias: string | undefined) => mocks.hasLanguage(alias),
  loadCodeMirrorLanguage: (alias: string | undefined) => mocks.loadLanguage(alias),
  resolveCodeMirrorLanguageKey: (alias: string | undefined) => mocks.resolveKey(alias),
}));

import { PlaintextEditor, type PlaintextEditorHandle } from '../PlaintextEditor';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('PlaintextEditor async language Compartment loading', () => {
  beforeEach(() => {
    mocks.getLoaded.mockReset().mockReturnValue(null);
    mocks.hasLanguage.mockReset().mockImplementation((alias) => alias === 'rust' || alias === 'python');
    mocks.resolveKey.mockReset().mockImplementation((alias) => (alias ? alias.toLowerCase() : null));
    mocks.loadLanguage.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('hot-swaps syntax highlighting into the mounted editor after async load resolves', async () => {
    const rustGate = deferred<Extension | null>();
    mocks.loadLanguage.mockReturnValueOnce(rustGate.promise);

    const { container } = render(<PlaintextEditor initialValue="fn main() {}" language="rust" />);
    const editorEl = container.querySelector('.cm-editor');
    expect(editorEl).not.toBeNull();
    expect(editorEl?.getAttribute('data-lang-loaded')).toBeNull();

    await act(async () => {
      rustGate.resolve(EditorView.editorAttributes.of({ 'data-lang-loaded': 'rust' }));
      await rustGate.promise;
    });

    await waitFor(() => {
      expect(container.querySelector('.cm-editor')?.getAttribute('data-lang-loaded')).toBe('rust');
    });
  });

  it('ignores stale language resolution after rapid language switching', async () => {
    const rustGate = deferred<Extension | null>();
    const pythonGate = deferred<Extension | null>();
    mocks.loadLanguage
      .mockReturnValueOnce(rustGate.promise)
      .mockReturnValueOnce(pythonGate.promise);

    const { container, rerender } = render(
      <PlaintextEditor initialValue="x = 1" language="rust" />,
    );

    rerender(<PlaintextEditor initialValue="x = 1" language="python" />);

    await act(async () => {
      pythonGate.resolve(EditorView.editorAttributes.of({ 'data-lang-loaded': 'python' }));
      await pythonGate.promise;
    });

    await waitFor(() => {
      expect(container.querySelector('.cm-editor')?.getAttribute('data-lang-loaded')).toBe('python');
    });

    await act(async () => {
      rustGate.resolve(EditorView.editorAttributes.of({ 'data-lang-loaded': 'rust' }));
      await rustGate.promise;
    });

    expect(container.querySelector('.cm-editor')?.getAttribute('data-lang-loaded')).toBe('python');
  });

  it('cancels cleanly when unmounted before async language resolution completes', async () => {
    const rustGate = deferred<Extension | null>();
    mocks.loadLanguage.mockReturnValueOnce(rustGate.promise);

    const { unmount } = render(<PlaintextEditor initialValue="fn main() {}" language="rust" />);
    unmount();

    await expect(
      act(async () => {
        rustGate.resolve(EditorView.editorAttributes.of({ 'data-lang-loaded': 'rust' }));
        await rustGate.promise;
      }),
    ).resolves.toBeUndefined();
  });
});

describe('PlaintextEditor plain text search case folding', () => {
  afterEach(() => {
    cleanup();
  });

  it('finds an uppercase Greek word when query and document use final sigma', () => {
    const editorRef = createRef<PlaintextEditorHandle>();
    render(<PlaintextEditor ref={editorRef} initialValue="ΟΣ" />);

    expect(editorRef.current?.search.findAll('ΟΣ')).toBe(1);
  });

  it('treats σ, ς, and Σ as equivalent', () => {
    const editorRef = createRef<PlaintextEditorHandle>();
    render(<PlaintextEditor ref={editorRef} initialValue="σ ς Σ" />);

    expect(editorRef.current?.search.findAll('Σ')).toBe(3);
  });

  it('keeps ASCII case-insensitive matches and empty-query clearing', () => {
    const editorRef = createRef<PlaintextEditorHandle>();
    render(<PlaintextEditor ref={editorRef} initialValue="Cindy" />);

    expect(editorRef.current?.search.findAll('cInDy')).toBe(1);
    expect(editorRef.current?.search.findAll('')).toBe(0);
  });
});
