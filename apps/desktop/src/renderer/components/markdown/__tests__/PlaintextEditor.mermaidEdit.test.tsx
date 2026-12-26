// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/lib/mermaidDiagram', () => ({ renderMermaidDiagram: async () => null }));
vi.mock('../codemirrorLanguages', () => ({
  getLoadedCodeMirrorLanguage: () => null,
  hasCodeMirrorLanguage: () => false,
  loadCodeMirrorLanguage: async () => null,
  resolveCodeMirrorLanguageKey: () => null,
}));

import { MermaidSourceEditorHost } from '../MermaidSourceEditor';
import { PlaintextEditor, type PlaintextEditorHandle } from '../PlaintextEditor';

const BLOCK = '```mermaid\ngraph TD\n```';
const DOC = `# first\n\n${BLOCK}\n\n# second\n\n${BLOCK}\n\nend`;

function renderEditor() {
  const ref = createRef<PlaintextEditorHandle>();
  const onChange = vi.fn();
  const ui = ({ mounted = true, readOnly = false } = {}) => (
    <>
      {mounted && (
        <PlaintextEditor
          ref={ref}
          initialValue={DOC}
          language="markdown"
          readOnly={readOnly}
          onChange={onChange}
        />
      )}
      <MermaidSourceEditorHost />
    </>
  );
  const { container, rerender } = render(ui());
  return {
    container,
    onChange,
    editor: () => ref.current!,
    update: (options: { mounted?: boolean; readOnly?: boolean }) => rerender(ui(options)),
  };
}

function openSecondDiagram(container: HTMLElement) {
  const editButtons = container.querySelectorAll('.cm-md-mermaid-toolbar-btn');
  expect(editButtons).toHaveLength(2);
  fireEvent.click(editButtons[1]);
  fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), {
    target: { value: 'graph LR' },
  });
}

async function toggleTheme(container: HTMLElement) {
  const previous = container.querySelector('.cm-editor');
  await act(async () => {
    document.documentElement.classList.toggle('dark');
  });
  await waitFor(() => {
    const current = container.querySelector('.cm-editor');
    expect(current).not.toBeNull();
    expect(current).not.toBe(previous);
  });
}

function clickSave() {
  fireEvent.click(
    screen.getByRole('button', { name: 'ccAgent.workdirBrowse.mermaidEditor.save' }),
  );
}

async function save() {
  clickSave();
  await waitFor(() => expect(document.body.dataset.mermaidEditorOpen).toBeUndefined());
}

async function expectUnsavedDraft() {
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
    'ccAgent.workdirBrowse.mermaidEditor.targetMissing',
  ));
  const input = within(await screen.findByRole('dialog')).getByRole('textbox') as HTMLTextAreaElement;
  expect(input.value).toBe('graph LR');
}

describe('PlaintextEditor mermaid source editing across theme changes', () => {
  beforeEach(() => {
    mocks.toastError.mockReset();
    document.documentElement.classList.remove('dark');
  });

  afterEach(() => {
    cleanup();
    document.documentElement.classList.remove('dark');
  });

  it.each([1, 2])(
    'saves into the opened duplicate block after %i theme change(s)',
    async (themeChanges) => {
      const { container, editor, onChange } = renderEditor();
      openSecondDiagram(container);
      for (let i = 0; i < themeChanges; i += 1) await toggleTheme(container);

      await save();

      const expected = DOC.replace(/graph TD(?![\s\S]*graph TD)/, 'graph LR');
      expect(editor().getValue()).toBe(expected);
      expect(onChange).toHaveBeenCalledExactlyOnceWith(expected);
      expect(mocks.toastError).not.toHaveBeenCalled();
    },
  );

  it('keeps the draft when matching diagrams swap sections and retries after the document is restored', async () => {
    const { container, editor, onChange } = renderEditor();
    openSecondDiagram(container);
    await toggleTheme(container);
    const reordered = `# second\n\n${BLOCK}\n\n# first\n\n${BLOCK}\n\nend`;
    act(() => editor().setValue(reordered));
    onChange.mockClear();

    clickSave();
    await expectUnsavedDraft();
    expect(editor().getValue()).toBe(reordered);
    expect(onChange).not.toHaveBeenCalled();

    act(() => editor().setValue(DOC));
    onChange.mockClear();
    await save();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(DOC.replace(/graph TD(?![\s\S]*graph TD)/, 'graph LR'));
  });

  it.each(['duplicate removed', 'read-only', 'unmounted'] as const)(
    'reports a failed save when the rebuilt editor is no longer a safe target: %s',
    async (scenario) => {
      const { container, editor, onChange, update } = renderEditor();
      openSecondDiagram(container);
      await toggleTheme(container);
      if (scenario === 'duplicate removed') act(() => editor().setValue(BLOCK));
      else update(scenario === 'read-only' ? { readOnly: true } : { mounted: false });
      onChange.mockClear();

      clickSave();
      await expectUnsavedDraft();
      expect(onChange).not.toHaveBeenCalled();
      if (scenario !== 'unmounted') {
        expect(editor().getValue()).toBe(scenario === 'duplicate removed' ? BLOCK : DOC);
      }
    },
  );
});
