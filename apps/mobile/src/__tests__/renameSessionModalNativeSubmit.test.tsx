// @vitest-environment jsdom
import { createElement, useState, type ReactNode } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { RenameSessionModal } from '@/session/RenameSessionModal';

const input = vi.hoisted(() => ({
  onChangeText: undefined as undefined | ((value: string) => void),
  onSubmitEditing: undefined as undefined | ((event: { nativeEvent: { text: string } }) => void),
  value: undefined as string | undefined,
  autoFocus: undefined as boolean | undefined,
}));
const modal = vi.hoisted(() => ({
  onRequestClose: undefined as undefined | (() => void),
  fadesOut: false,
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = ({ children, onPress, testID, accessibilityLabel }: any) =>
    createElement('div', { onClick: onPress, 'data-testid': testID, 'aria-label': accessibilityLabel }, children);
  return {
    Platform: { OS: 'android' },
    Modal: ({ children, visible, onRequestClose }: { children?: ReactNode; visible?: boolean; onRequestClose?: () => void }) => {
      modal.onRequestClose = onRequestClose;
      return visible || modal.fadesOut ? createElement('div', null, children) : null;
    },
    View: view,
    Text: view,
    Pressable: view,
    TextInput: ({ autoFocus, testID, onChangeText, onSubmitEditing, placeholder, value }: any) => {
      if (testID === 'home.renameSession.input') {
        input.onChangeText = onChangeText;
        input.onSubmitEditing = onSubmitEditing;
        input.value = value;
        input.autoFocus = autoFocus;
      }
      return createElement('input', {
        'data-testid': testID,
        placeholder,
        value,
        readOnly: true,
        onKeyDown: (event: any) => {
          const text = event.currentTarget.getAttribute('data-native-submit-text');
          if (event.key === 'Enter' && text !== null) onSubmitEditing?.({ nativeEvent: { text } });
        },
      });
    },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  };
});
vi.mock('@/components/AppText', async () => {
  const rn = await import('react-native');
  return { Text: rn.Text, TextInput: rn.TextInput };
});
vi.mock('@/components/MobilePrimitives', async () => {
  const { createElement } = await import('react');
  type Action = { onPress?: (event?: unknown) => void; testID?: string; disabled?: boolean; label?: string; accessibilityLabel?: string };
  return {
    MainWindowActionButton: ({ action }: { action: Action }) =>
      createElement('button', { 'data-testid': action.testID, disabled: action.disabled }, action.label),
    MainWindowActionGroup: ({ primaryActions = [], cancelAction }: { primaryActions?: Action[]; cancelAction?: Action }) =>
      createElement('div', null, [...primaryActions, ...(cancelAction ? [cancelAction] : [])].map((action) =>
        createElement('button', {
          key: action.testID,
          'data-testid': action.testID,
          'aria-label': action.accessibilityLabel,
          disabled: action.disabled,
          onClick: (event: unknown) => action.onPress?.(event),
        }, action.label))),
  };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});
vi.mock('@/platform/ModalContentArea', () => ({
  ModalContentArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
vi.mock('@/session/nativeModalPresentation', () => ({
  useNativeSheetPresentation: () => ({ markShown: () => {}, markDismissed: () => {}, markCloseRequested: () => {} }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

type ModalControl = {
  close(): void;
  open(title: string, id?: string): void;
  setDraft(value: string): void;
};

function Harness({ onSave, onCancel, initialDraft = 'Old title', control }: {
  onSave: (title: string) => void;
  onCancel?: () => void;
  initialDraft?: string;
  control?: ModalControl;
}) {
  const [, setTask] = useState({ id: 'task-a', title: initialDraft });
  const [draft, setDraft] = useState(initialDraft);
  const [visible, setVisible] = useState(true);
  if (control) {
    control.close = () => setVisible(false);
    control.open = (title, id = title) => {
      setTask({ id, title });
      setDraft(title);
      setVisible(true);
    };
    control.setDraft = setDraft;
  }
  const confirm = (titleOverride?: unknown) => {
    const raw = typeof titleOverride === 'string' ? titleOverride : draft;
    const title = raw.trim();
    if (!title) return;
    onSave(title);
  };
  return createElement(RenameSessionModal, {
    draft,
    onChangeDraft: setDraft,
    onCancel: () => {
      onCancel?.();
      setVisible(false);
    },
    onConfirm: confirm as (title?: string) => void,
    saving: false,
    visible,
  });
}

async function renderModal(onSave: (title: string) => void, options: {
  initialDraft?: string;
  onCancel?: () => void;
  control?: ModalControl;
} = {}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(createElement(Harness, { onSave, ...options })));
  const save = () => host.querySelector<HTMLButtonElement>('[data-testid="home.renameSession.save"]')!;
  return { host, root, save };
}

beforeEach(() => {
  input.onChangeText = undefined;
  input.onSubmitEditing = undefined;
  input.value = undefined;
  input.autoFocus = undefined;
  modal.onRequestClose = undefined;
  modal.fadesOut = false;
});

it.each([
  ['a task', {}, 'devices.list.renameSession.title', 'devices.list.renameSession.placeholder', 'devices.list.renameSession.saveA11y'],
  ['a topic', { title: 'Rename topic', placeholder: 'Enter topic name', saveLabel: 'Save' }, 'Rename topic', 'Enter topic name', 'Save'],
])('names %s in the dialog', async (_kind, copy, title, placeholder, saveLabel) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(createElement(RenameSessionModal, {
    draft: '', onCancel: vi.fn(), onChangeDraft: vi.fn(), onConfirm: vi.fn(), saving: false, visible: true, ...copy,
  })));
  try {
    expect(host.querySelector('[data-testid="home.renameSession.modal"]')!.textContent).toContain(title);
    expect(host.querySelector('input')!.placeholder).toBe(placeholder);
    expect(host.querySelector('[data-testid="home.renameSession.save"]')!.getAttribute('aria-label')).toBe(saveLabel);
  } finally {
    await act(async () => root.unmount());
  }
});

it('saves the final native keyboard edit before the changed draft is rendered', async () => {
  const onSave = vi.fn();
  const { root } = await renderModal(onSave);
  try {
    expect(input.value).toBe('Old title');
    await act(async () => {
      input.onChangeText?.('中文草');
      input.onSubmitEditing?.({ nativeEvent: { text: '  中文终稿 📝  ' } });
    });
    expect(onSave).toHaveBeenCalledExactlyOnceWith('中文终稿 📝');
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps the last emitted native edit when tapping save in the same batch', async () => {
  const onSave = vi.fn();
  const { root, save } = await renderModal(onSave);
  try {
    await act(async () => {
      input.onChangeText?.('最后一笔');
      save().click();
    });
    expect(onSave).toHaveBeenCalledExactlyOnceWith('最后一笔');
  } finally {
    await act(async () => root.unmount());
  }
});

it('does not save the stale draft when native Done sends an empty final name', async () => {
  const onSave = vi.fn();
  const { root } = await renderModal(onSave);
  try {
    await act(async () => {
      input.onChangeText?.('Discarded edit');
      input.onSubmitEditing?.({ nativeEvent: { text: '  ' } });
    });
    expect(onSave).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('does not reopen the keyboard while the dialog closes after saving', async () => {
  modal.fadesOut = true;
  const control = {} as ModalControl;
  const { root, save } = await renderModal(() => control.close(), { control });
  try {
    expect(input.autoFocus).toBe(true);
    await act(async () => save().click());
    expect(input.autoFocus).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it('saves a rendered manual edit through the save button', async () => {
  const onSave = vi.fn();
  const { root, save } = await renderModal(onSave);
  try {
    await act(async () => input.onChangeText?.('Typed title'));
    expect(input.value).toBe('Typed title');
    await act(async () => save().click());
    expect(onSave).toHaveBeenCalledExactlyOnceWith('Typed title');
  } finally {
    await act(async () => root.unmount());
  }
});

it('retires a captured native submit when the rename is cancelled in the same batch', async () => {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const { host, root } = await renderModal(onSave, { onCancel });
  try {
    const retiredSubmit = input.onSubmitEditing!;
    const cancel = host.querySelector<HTMLButtonElement>('[data-testid="home.renameSession.cancel"]')!;
    await act(async () => {
      cancel.click();
      retiredSubmit({ nativeEvent: { text: 'Old pane immediate' } });
    });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('retires a captured native submit on request close and after another task opens', async () => {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const control = {} as ModalControl;
  const { root } = await renderModal(onSave, { onCancel, control });
  try {
    const retiredSubmit = input.onSubmitEditing!;
    await act(async () => {
      modal.onRequestClose?.();
      retiredSubmit({ nativeEvent: { text: 'Old pane immediate' } });
    });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => control.open('New task', 'task-b'));
    expect(input.value).toBe('New task');
    await act(async () => retiredSubmit({ nativeEvent: { text: 'Old pane late' } }));
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => input.onSubmitEditing?.({ nativeEvent: { text: 'Valid new task rename' } }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith('Valid new task rename');
  } finally {
    await act(async () => root.unmount());
  }
});

it('submits only once when native Done and save arrive together', async () => {
  const onSave = vi.fn();
  const { root, save } = await renderModal(onSave);
  try {
    const saveButton = save();
    await act(async () => {
      input.onChangeText?.('Final');
      input.onSubmitEditing?.({ nativeEvent: { text: 'Final title' } });
      saveButton.click();
    });
    expect(onSave).toHaveBeenCalledExactlyOnceWith('Final title');
  } finally {
    await act(async () => root.unmount());
  }
});

it('does not keep a dirty draft when the same title is reopened in one batch', async () => {
  const onSave = vi.fn();
  const control = {} as ModalControl;
  const { root, save } = await renderModal(onSave, { initialDraft: 'Same title', control });
  try {
    expect(input.value).toBe('Same title');
    await act(async () => {
      input.onChangeText?.('Dirty A');
      control.close();
      control.setDraft('Same title');
      control.open('Same title', 'task-b');
    });
    expect(input.value).toBe('Same title');
    await act(async () => save().click());
    expect(onSave).toHaveBeenCalledExactlyOnceWith('Same title');
  } finally {
    await act(async () => root.unmount());
  }
});
