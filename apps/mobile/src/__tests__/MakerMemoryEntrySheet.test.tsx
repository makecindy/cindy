// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import {
  MAKER_MEMORY_CHANGED,
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
} from '@cindy/maker-shared/maker-memory-remote';
import zhCNCommon from '@/i18n/locales/zh-CN';

const h = vi.hoisted(() => ({
  alert: vi.fn(),
  change: {} as Record<string, (value: string) => void>,
  invoke: vi.fn(),
  openLink: vi.fn(async () => {}),
  language: 'en',
  translate: null as ((key: string, values?: Record<string, string>) => string) | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: h.language },
    t: (key: string, values?: Record<string, string>) =>
      h.translate
        ? h.translate(key, values)
        : values?.title
          ? `${key}:${values.title}`
          : key,
  }),
}));

vi.mock('react-native', () => ({
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  Alert: { alert: h.alert },
  View: ({ children }: any) => <div>{children}</div>,
  ActivityIndicator: ({ accessibilityLabel }: any) => (
    <span role="progressbar" aria-label={accessibilityLabel} />
  ),
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: (props: any) => {
    h.change[props.accessibilityLabel] = props.onChangeText;
    return <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      disabled={props.editable === false}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
      onChange={() => {}}
    />;
  },
}));

vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: any) => (
    <button disabled={!!action.disabled} onClick={action.onPress}>
      {action.label}
    </button>
  ),
}));

vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({
    invoke: h.invoke,
    openLink: h.openLink,
  }),
}));

vi.mock('@/theme', async () => {
  const tokens = await vi.importActual<any>('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.lightColors),
  };
});

vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, title, children, onClose, onBack }: any) =>
    visible ? (
      <div role="dialog" aria-label={title}>
        {onBack ? <button onClick={onBack}>Back</button> : null}
        <button onClick={onClose}>Close</button>
        {children}
      </div>
    ) : null,
}));

vi.mock('@/session/CompanionSettingsRow', () => ({
  CompanionSettingsRow: ({ label, onPress, disabled, busy, testID }: any) => (
    <button data-testid={testID} disabled={disabled || busy} onClick={onPress}>
      {label}
    </button>
  ),
}));

import { MakerMemoryEntrySheet } from '@/session/MakerMemoryEntrySheet';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const settle = () =>
  act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  h.alert.mockReset();
  h.change = {};
  h.invoke.mockReset();
  h.openLink.mockReset();
  h.openLink.mockResolvedValue(undefined);
  h.language = 'en';
  h.translate = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('MakerMemoryEntrySheet', () => {
  it('loads a remote memory, edits it with conflict recovery, and deletes it', async () => {
    const onClose = vi.fn();
    const initial = {
      filename: 'feedback_pr-pref.md',
      type: 'feedback' as const,
      title: 'PR Follow-up Preference',
      description: 'Prefer concise updates',
      body: 'Keep PR updates brief.',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };
    const remoteLatest = {
      ...initial,
      body: 'Updated on desktop while mobile was editing.',
      updatedAt: '2026-04-01T11:00:00.000Z',
    };
    let updateCalls = 0;

    h.invoke.mockImplementation(async (_deviceId: string, channel: string, [req]: any[]) => {
      expect(channel).toBe(REMOTE_RESOURCE_INVOKE_CHANNEL);
      expect(req.collectionId).toBe(MAKER_MEMORY_REMOTE_COLLECTION_ID);
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              scopeKey: '__user__',
              scope: { scopeKey: '__user__', kind: 'user', count: 1 },
              detail: updateCalls === 0 ? initial : remoteLatest,
            },
          },
        };
      }
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.UPDATE) {
        updateCalls += 1;
        if (updateCalls === 1) {
          return {
            effects: [],
            result: {
              ok: false,
              code: 'PRECONDITION_FAILED',
              message: MAKER_MEMORY_CHANGED,
            },
          };
        }
        expect(req.input.expectedUpdatedAt).toBe(remoteLatest.updatedAt);
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              ...remoteLatest,
              title: req.input.title,
              body: req.input.body,
              updatedAt: '2026-04-01T12:00:00.000Z',
            },
          },
        };
      }
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.DELETE) {
        expect(req.input.expectedUpdatedAt).toBe('2026-04-01T12:00:00.000Z');
        return { effects: [], result: { ok: true, value: { deleted: true } } };
      }
      throw new Error(`unexpected action ${req.actionId}`);
    });

    await act(async () => {
      root.render(
        <MakerMemoryEntrySheet
          visible
          onClose={onClose}
          deviceId="mac-studio"
          online
          target={{ filename: 'feedback_pr-pref.md', title: 'PR Follow-up Preference', scope: 'user' }}
        />,
      );
    });
    await settle();

    expect(host.textContent).toContain('Keep PR updates brief.');

    const editButton = host.querySelector('[data-testid="makerMemory.edit"]') as HTMLButtonElement;
    await act(async () => editButton.click());

    const bodyInput = host.querySelector(
      'input[aria-label="message.learning.memoryBodyLabel"]',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(bodyInput, 'Keep PR updates crisp from mobile.');
      bodyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const doneButton = host.querySelector('[data-testid="makerMemory.done"]') as HTMLButtonElement;
    await act(async () => doneButton.click());
    await settle();

    expect(host.textContent).toContain('Updated on desktop while mobile was editing.');

    const keepMine = host.querySelector('[data-testid="makerMemory.keepMine"]') as HTMLButtonElement;
    await act(async () => keepMine.click());
    await settle();

    expect(host.textContent).toContain('Keep PR updates crisp from mobile.');

    const deleteButton = host.querySelector('[data-testid="makerMemory.delete"]') as HTMLButtonElement;
    await act(async () => deleteButton.click());
    expect(h.alert).toHaveBeenCalledTimes(1);
    const confirmAction = h.alert.mock.calls[0]![2]![1]!;
    await act(async () => confirmAction.onPress());
    await settle();

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([MAKER_MEMORY_REMOTE_ACTION.UPDATE, MAKER_MEMORY_REMOTE_ACTION.DELETE])(
    'ignores a delayed %s after the target changes',
    async (action) => {
      const onClose = vi.fn();
      const first = { filename: 'first.md', title: 'First', body: 'First body', type: 'feedback' };
      const second = { ...first, filename: 'second.md', title: 'Second', body: 'Second body' };
      let completeMutation!: (value: unknown) => void;
      const mutation = new Promise((resolve) => { completeMutation = resolve; });
      h.invoke.mockImplementation(async (_device, _channel, [req]) => {
        if (req.actionId !== MAKER_MEMORY_REMOTE_ACTION.READ) return mutation;
        const detail = req.input.filename === first.filename ? first : second;
        return { result: { ok: true, value: { scopeKey: '__user__', scope: null, detail } } };
      });
      const render = async (entry: typeof first) => act(async () => root.render(
        <MakerMemoryEntrySheet visible onClose={onClose} deviceId="mac-studio" online target={entry} />,
      ));
      await render(first);
      if (action === MAKER_MEMORY_REMOTE_ACTION.UPDATE) {
        await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
        const body = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(body, 'Edited body');
          body.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.done"]')!.click());
      } else {
        await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.delete"]')!.click());
        await act(async () => h.alert.mock.calls[0]![2]![1]!.onPress());
      }
      expect(h.invoke.mock.calls.at(-1)?.[2][0].actionId).toBe(action);
      await render(second);
      await act(async () => completeMutation({ result: { ok: true, value: first } }));
      expect(host.textContent).toContain(second.body);
      expect(host.textContent).not.toContain(first.body);
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  async function editMemory() {
    const detail = {
      filename: 'entry.md', title: 'Entry', body: 'Original', type: 'feedback', updatedAt: '2026-04-01T10:00:00.000Z',
    };
    const onClose = vi.fn();
    h.invoke.mockResolvedValueOnce({ result: { ok: true, value: { scopeKey: '__user__', scope: null, detail } } });
    h.invoke.mockImplementation(async (_device, _channel, [req]) =>
      ({ result: { ok: true, value: { ...detail, ...req.input } } }));
    await act(async () => root.render(
      <MakerMemoryEntrySheet visible onClose={onClose} deviceId="mac-studio" online target={detail} />,
    ));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
    const type = (field: 'Title' | 'Body', value: string) => h.change[`message.learning.memory${field}Label`]!(value);
    const done = host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.done"]')!;
    const back = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === 'Back')!;
    const close = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === 'Close')!;
    return { detail, type, done, back, close, onClose };
  }

  it.each(['done', 'back', 'close'] as const)('saves input delivered in the same batch as %s', async (exit) => {
    const editor = await editMemory();
    if (exit === 'done') await act(async () => editor.type('Body', 'Partial'));
    await act(async () => {
      editor.type('Title', 'Revised');
      editor.type('Body', 'Final');
      editor[exit].click();
    });
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(h.invoke.mock.calls[1]![2][0]).toMatchObject({
      actionId: MAKER_MEMORY_REMOTE_ACTION.UPDATE,
      input: { title: 'Revised', body: 'Final', filename: editor.detail.filename, expectedUpdatedAt: editor.detail.updatedAt },
    });
    expect(editor.onClose).toHaveBeenCalledTimes(exit === 'close' ? 1 : 0);
  });

  it('checks the final input before saving or discarding the draft', async () => {
    const { type, done, back } = await editMemory();
    await act(async () => type('Body', 'Partial'));
    await act(async () => {
      type('Body', '   ');
      done.click();
    });
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(done.disabled).toBe(true);
    await act(async () => back.click());
    expect(h.alert).toHaveBeenCalledOnce();
    await act(async () => h.alert.mock.calls[0]![2]![0]!.onPress());
    await act(async () => {
      type('Body', 'Original');
      back.click();
    });
    expect(h.alert).toHaveBeenCalledOnce();
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Original');
  });

  it('keeps an unsaved draft when leaving fails and discard is canceled', async () => {
    const detail = { filename: 'draft.md', title: 'Entry', body: 'Original body', type: 'feedback' };
    const onClose = vi.fn();
    h.invoke.mockResolvedValueOnce({ result: { ok: true, value: { scopeKey: '__user__', scope: null, detail } } });
    h.invoke.mockRejectedValueOnce(new Error('Disconnected'));
    await act(async () => root.render(
      <MakerMemoryEntrySheet visible onClose={onClose} deviceId="mac-studio" online target={detail} />,
    ));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
    const body = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(body, 'Unsaved body');
      body.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const back = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Back')!;
    await act(async () => back.click());
    expect(h.invoke.mock.calls.at(-1)?.[2][0].actionId).toBe(MAKER_MEMORY_REMOTE_ACTION.UPDATE);
    expect(h.alert).toHaveBeenCalledOnce();
    await act(async () => h.alert.mock.calls[0]![2]![0]!.onPress());
    expect(body.value).toBe('Unsaved body');
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => back.click());
    await act(async () => h.alert.mock.calls[1]![2]![1]!.onPress());
    expect(host.textContent).toContain('Original body');
  });

  it('shows an upgrade notice when the remote host does not support maker-memory', async () => {
    h.invoke.mockRejectedValue(new Error('[NOT_FOUND] remote resource collection maker-memory not found'));

    await act(async () => {
      root.render(
        <MakerMemoryEntrySheet
          visible
          onClose={vi.fn()}
          deviceId="old-mac"
          online
          target={{ filename: 'feedback_pr-pref.md', title: 'PR Follow-up Preference', scope: 'user' }}
        />,
      );
    });
    await settle();

    expect(host.textContent).toContain('message.learning.memoryHostUnsupported');
  });

  it('shows a missing notice when the memory entry was deleted on the host', async () => {
    h.invoke.mockResolvedValue({
      effects: [],
      result: { ok: false, code: 'NOT_FOUND', message: 'Memory entry not found' },
    });

    await act(async () => {
      root.render(
        <MakerMemoryEntrySheet
          visible
          onClose={vi.fn()}
          deviceId="mac-studio"
          online
          target={{ filename: 'feedback_missing.md', title: 'Deleted entry', scope: 'user' }}
        />,
      );
    });
    await settle();

    expect(host.textContent).toContain('devices.companionProfile.memoryMissing');
  });

  it('renders localized delete row and confirmation button labels from zh-CN resources', async () => {
    const zhI18n = i18next.createInstance();
    await zhI18n.init({
      lng: 'zh-CN',
      defaultNS: 'common',
      ns: ['common'],
      resources: { 'zh-CN': { common: zhCNCommon } },
      interpolation: { escapeValue: false },
      returnNull: false,
    });
    h.language = 'zh-CN';
    h.translate = (key, values) => zhI18n.t(key, values);

    const detail = {
      filename: 'user_reply-style.md',
      type: 'user' as const,
      title: '回复风格偏好',
      description: '回复风格偏好说明',
      body: '保持简明直接。',
      updatedAt: '2026-12-10T10:00:00.000Z',
    };
    const onClose = vi.fn();

    h.invoke.mockResolvedValueOnce({
      effects: [],
      result: {
        ok: true,
        value: {
          scopeKey: '__user__',
          scope: { scopeKey: '__user__', kind: 'user', count: 1 },
          detail,
        },
      },
    });

    await act(async () => {
      root.render(
        <MakerMemoryEntrySheet
          visible
          onClose={onClose}
          deviceId="mac-studio"
          online
          target={{ filename: detail.filename, title: detail.title, scope: 'user' }}
        />,
      );
    });
    await settle();

    const deleteButton = host.querySelector('[data-testid="makerMemory.delete"]') as HTMLButtonElement;
    expect(deleteButton.textContent).toBe('删除');

    await act(async () => deleteButton.click());
    expect(h.alert).toHaveBeenCalledTimes(1);
    const [alertTitle, alertMessage, buttons] = h.alert.mock.calls[0]!;
    expect(alertTitle).toBe('删除这条记忆？');
    expect(alertMessage).toBe('Cindy 之后不会再参考「回复风格偏好」。');
    expect(buttons).toMatchObject([
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive' },
    ]);
    expect(onClose).not.toHaveBeenCalled();
  });
});
