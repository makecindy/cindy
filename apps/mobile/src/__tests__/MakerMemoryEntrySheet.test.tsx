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
  TextInput: (props: any) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      disabled={props.editable === false}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
      onChange={() => {}}
    />
  ),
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

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearMakerMemoryEntryCache, MakerMemoryEntrySheet } from '@/session/MakerMemoryEntrySheet';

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
  clearMakerMemoryEntryCache();
  setMobileAuthOwner(null);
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

  it('surfaces a conflict instead of advancing the base when a refresh lands during an edit', async () => {
    const v1 = { filename: 'edit.md', title: 'Entry', body: 'Original body', type: 'feedback', updatedAt: '2026-04-01T10:00:00.000Z' };
    const v2 = { ...v1, body: 'Changed elsewhere', updatedAt: '2026-04-01T11:00:00.000Z' };
    const updates: string[] = [];
    let reads = 0;
    h.invoke.mockImplementation(async (_device: string, _channel: string, [req]: any[]) => {
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
        reads += 1;
        return { effects: [], result: { ok: true, value: { scopeKey: '__user__', scope: null, detail: reads === 1 ? v1 : v2 } } };
      }
      updates.push(req.input.expectedUpdatedAt);
      return { effects: [], result: { ok: true, value: { ...v2, body: req.input.body, updatedAt: '2026-04-01T12:00:00.000Z' } } };
    });
    const render = () => act(async () => root.render(
      <MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={v1} />,
    ));
    await render();
    await settle();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
    const body = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(body, 'My edit');
      body.dispatchEvent(new Event('input', { bubbles: true }));
    });
    h.openLink = vi.fn(async () => {});
    await render();
    await settle();
    expect(reads).toBe(2);
    expect(updates).toEqual([]);
    expect(host.querySelector('[data-testid="makerMemory.keepMine"]')).not.toBeNull();
    expect(host.textContent).toContain('Changed elsewhere');
    expect(host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!.value).toBe('My edit');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.keepMine"]')!.click());
    await settle();
    expect(updates).toEqual([v2.updatedAt]);
  });

  it('does not let a slow read that started before a save roll the saved entry back', async () => {
    const v1 = { filename: 'slow.md', title: 'Entry', body: 'Original body', type: 'feedback', updatedAt: '2026-04-01T10:00:00.000Z' };
    let resolveSlow!: (value: unknown) => void;
    let reads = 0;
    h.invoke.mockImplementation(async (_device: string, _channel: string, [req]: any[]) => {
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
        reads += 1;
        if (reads === 1) return { effects: [], result: { ok: true, value: { scopeKey: '__user__', scope: null, detail: v1 } } };
        return new Promise((resolve) => { resolveSlow = resolve; });
      }
      return { effects: [], result: { ok: true, value: { ...v1, body: req.input.body, updatedAt: '2026-04-01T12:00:00.000Z' } } };
    });
    const render = () => act(async () => root.render(
      <MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={v1} />,
    ));
    await render();
    await settle();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
    h.openLink = vi.fn(async () => {});
    await render();
    await settle();
    expect(reads).toBe(2);
    const body = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(body, 'Saved body');
      body.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.done"]')!.click());
    await settle();
    expect(host.textContent).toContain('Saved body');
    await act(async () => resolveSlow({ effects: [], result: { ok: true, value: { scopeKey: '__user__', scope: null, detail: v1 } } }));
    await settle();
    expect(host.textContent).toContain('Saved body');
    expect(host.textContent).not.toContain('Original body');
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

  it('preserves a draft started on a cached memory before the initial revalidation resolves', async () => {
    setMobileAuthOwner('acct-memory-cache', 'global');
    const v1 = {
      filename: 'cached_pref.md',
      type: 'feedback' as const,
      title: 'Cached Title',
      description: 'Cached desc',
      body: 'Cached original body',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };
    const target = { filename: v1.filename, title: v1.title, scope: 'user' as const };
    let resolveRevalidate!: (value: unknown) => void;
    let reads = 0;
    const updates: Array<{ body: string; expectedUpdatedAt?: string }> = [];

    h.invoke.mockImplementation(async (_device: string, _channel: string, [req]: any[]) => {
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
        reads += 1;
        if (reads === 1) {
          return {
            effects: [],
            result: { ok: true, value: { scopeKey: '__user__', scope: { scopeKey: '__user__', kind: 'user', count: 1 }, detail: v1 } },
          };
        }
        return new Promise((resolve) => {
          resolveRevalidate = resolve;
        });
      }
      updates.push({ body: req.input.body, expectedUpdatedAt: req.input.expectedUpdatedAt });
      return {
        effects: [],
        result: { ok: true, value: { ...v1, body: req.input.body, updatedAt: '2026-04-01T12:00:00.000Z' } },
      };
    });

    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    await settle();
    expect(host.textContent).toContain('Cached original body');

    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible={false} onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    expect(reads).toBe(2);
    expect(host.textContent).toContain('Cached original body');

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
    const body = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(body, 'Draft while revalidating');
      body.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      resolveRevalidate({
        effects: [],
        result: { ok: true, value: { scopeKey: '__user__', scope: { scopeKey: '__user__', kind: 'user', count: 1 }, detail: v1 } },
      });
    });
    await settle();

    const bodyAfter = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]');
    expect(bodyAfter?.value).toBe('Draft while revalidating');
    expect(host.querySelector('[data-testid="makerMemory.keepMine"]')).toBeNull();

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.done"]')!.click());
    await settle();
    expect(updates).toEqual([{ body: 'Draft while revalidating', expectedUpdatedAt: v1.updatedAt }]);
    expect(host.textContent).toContain('Draft while revalidating');
  });

  it('surfaces a conflict without discarding a draft started during cached revalidation when remote changed', async () => {
    setMobileAuthOwner('acct-memory-conflict', 'global');
    const v1 = {
      filename: 'cached_conflict.md',
      type: 'feedback' as const,
      title: 'Cached Title',
      description: 'Cached desc',
      body: 'Cached v1 body',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };
    const v2 = {
      ...v1,
      body: 'Desktop updated v2 body',
      updatedAt: '2026-04-01T11:00:00.000Z',
    };
    const target = { filename: v1.filename, title: v1.title, scope: 'user' as const };
    let resolveRevalidate!: (value: unknown) => void;
    let reads = 0;
    const updates: Array<{ body: string; expectedUpdatedAt?: string }> = [];

    h.invoke.mockImplementation(async (_device: string, _channel: string, [req]: any[]) => {
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
        reads += 1;
        if (reads === 1) {
          return { effects: [], result: { ok: true, value: { scopeKey: '__user__', scope: null, detail: v1 } } };
        }
        return new Promise((resolve) => {
          resolveRevalidate = resolve;
        });
      }
      updates.push({ body: req.input.body, expectedUpdatedAt: req.input.expectedUpdatedAt });
      return {
        effects: [],
        result: { ok: true, value: { ...v2, body: req.input.body, updatedAt: '2026-04-01T12:00:00.000Z' } },
      };
    });

    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    await settle();
    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible={false} onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    expect(reads).toBe(2);

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
    const body = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(body, 'Local draft on cached');
      body.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      resolveRevalidate({ effects: [], result: { ok: true, value: { scopeKey: '__user__', scope: null, detail: v2 } } });
    });
    await settle();

    expect(host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!.value).toBe('Local draft on cached');
    expect(host.textContent).toContain('Desktop updated v2 body');
    expect(host.querySelector('[data-testid="makerMemory.keepMine"]')).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.done"]')?.disabled).toBe(true);

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.keepMine"]')!.click());
    await settle();
    expect(updates).toEqual([{ body: 'Local draft on cached', expectedUpdatedAt: v2.updatedAt }]);
  });

  it('keeps an edit draft on transient revalidation failure and surfaces error on retry failure', async () => {
    setMobileAuthOwner('acct-memory-error', 'global');
    const v1 = {
      filename: 'cached_error.md',
      type: 'feedback' as const,
      title: 'Cached Title',
      description: 'Cached desc',
      body: 'Cached body',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };
    const target = { filename: v1.filename, title: v1.title, scope: 'user' as const };
    let rejectRevalidate!: (error: Error) => void;
    let reads = 0;

    h.invoke.mockImplementation(async (_device: string, _channel: string, [req]: any[]) => {
      if (req.actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
        reads += 1;
        if (reads === 1) {
          return { effects: [], result: { ok: true, value: { scopeKey: '__user__', scope: null, detail: v1 } } };
        }
        if (reads === 2) {
          return new Promise((_resolve, reject) => {
            rejectRevalidate = reject;
          });
        }
        throw new Error('Network offline');
      }
      return { effects: [], result: { ok: false, code: 'PRECONDITION_FAILED', message: MAKER_MEMORY_CHANGED } };
    });

    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    await settle();
    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible={false} onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });
    await act(async () => {
      root.render(<MakerMemoryEntrySheet visible onClose={vi.fn()} deviceId="mac-studio" online target={target} />);
    });

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.edit"]')!.click());
    const body = host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(body, 'Draft survives error');
      body.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => rejectRevalidate(new Error('Transient timeout')));
    await settle();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="message.learning.memoryBodyLabel"]')!.value).toBe('Draft survives error');

    const back = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Back')!;
    await act(async () => back.click());
    await act(async () => h.alert.mock.calls.at(-1)![2]![1]!.onPress());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="makerMemory.delete"]')!.click());
    await act(async () => h.alert.mock.calls.at(-1)![2]![1]!.onPress());
    await settle();
    expect(host.textContent).toContain('devices.companionProfile.memoryLoadFailed');
  });
});
