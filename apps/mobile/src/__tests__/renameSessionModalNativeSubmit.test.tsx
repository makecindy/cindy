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
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = ({ children, onPress, testID, accessibilityLabel }: any) =>
    createElement('div', { onClick: onPress, 'data-testid': testID, 'aria-label': accessibilityLabel }, children);
  return {
    Platform: { OS: 'android' },
    Modal: ({ children, visible }: { children?: ReactNode; visible?: boolean }) =>
      visible ? createElement('div', null, children) : null,
    View: view,
    Text: view,
    Pressable: view,
    TextInput: ({ testID, onChangeText, onSubmitEditing, value }: any) => {
      if (testID === 'home.renameSession.input') {
        input.onChangeText = onChangeText;
        input.onSubmitEditing = onSubmitEditing;
        input.value = value;
      }
      return createElement('input', {
        'data-testid': testID,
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
  type Action = { onPress?: (event?: unknown) => void; testID?: string; disabled?: boolean; label?: string };
  return {
    MainWindowActionButton: ({ action }: { action: Action }) =>
      createElement('button', { 'data-testid': action.testID, disabled: action.disabled }, action.label),
    MainWindowActionGroup: ({ primaryActions = [], cancelAction }: { primaryActions?: Action[]; cancelAction?: Action }) =>
      createElement('div', null, [...primaryActions, ...(cancelAction ? [cancelAction] : [])].map((action) =>
        createElement('button', {
          key: action.testID,
          'data-testid': action.testID,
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

function Harness({ onSave, initialDraft = 'Old title' }: { onSave: (title: string) => void; initialDraft?: string }) {
  const [draft, setDraft] = useState(initialDraft);
  const confirm = (titleOverride?: unknown) => {
    const raw = typeof titleOverride === 'string' ? titleOverride : draft;
    const title = raw.trim();
    if (!title) return;
    onSave(title);
  };
  return createElement(RenameSessionModal, {
    draft,
    onChangeDraft: setDraft,
    onCancel: () => {},
    onConfirm: confirm as (title?: string) => void,
    saving: false,
    visible: true,
  });
}

async function renderModal(onSave: (title: string) => void) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(createElement(Harness, { onSave })));
  const save = () => host.querySelector<HTMLButtonElement>('[data-testid="home.renameSession.save"]')!;
  return { host, root, save };
}

beforeEach(() => {
  input.onChangeText = undefined;
  input.onSubmitEditing = undefined;
  input.value = undefined;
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
