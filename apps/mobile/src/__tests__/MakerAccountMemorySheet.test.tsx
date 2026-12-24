// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import {
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
} from '@cindy/maker-shared/maker-memory-remote';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(async () => {}),
  entry: null as any,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string) => key,
  }),
}));

vi.mock('react-native', () => ({
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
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
  CompanionSheet: ({ visible, title, children, onClose, onClosed }: any) =>
    visible ? (
      <div role="dialog" aria-label={title}>
        <button onClick={onClose}>Close</button>
        {onClosed ? <button data-testid="afterClose" onClick={onClosed}>after</button> : null}
        {children}
      </div>
    ) : null,
}));

vi.mock('@/session/CompanionSettingsRow', () => ({
  CompanionSettingsRow: ({ label, detail, onPress, testID }: any) => (
    <button data-testid={testID} onClick={onPress}>
      {label}
      {detail ? <span>{detail}</span> : null}
    </button>
  ),
}));

vi.mock('@/session/MakerMemoryEntrySheet', () => ({
  MakerMemoryEntrySheet: (props: any) => {
    h.entry = props;
    return props.visible ? (
      <button data-testid="entrySheet" onClick={() => props.onClose()}>
        entry
      </button>
    ) : null;
  },
}));

import { MakerAccountMemorySheet } from '@/session/MakerAccountMemorySheet';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const settle = () =>
  act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

const hostMemories = [
  {
    filename: 'user_city.md',
    type: 'user',
    title: 'City',
    preview: 'Lives in Hangzhou',
    updatedAt: '2026-12-24T02:58:14.205Z',
  },
  {
    filename: 'feedback_reply.md',
    type: 'feedback',
    title: 'Replies',
    preview: 'Keep it short',
    updatedAt: '2026-12-23T08:00:00.000Z',
  },
];

let host: HTMLDivElement;
let root: Root;

function hostOk(actionId: string, input: Record<string, unknown>) {
  if (actionId === MAKER_MEMORY_REMOTE_ACTION.SCOPES) {
    return {
      result: {
        ok: true,
        value: {
          scopes: [{ scopeKey: 'user:account', kind: 'user', count: hostMemories.length }],
          taskScopeKey: null,
        },
      },
    };
  }
  if (actionId === MAKER_MEMORY_REMOTE_ACTION.LIST) {
    const query = typeof input.query === 'string' ? input.query : '';
    return {
      result: {
        ok: true,
        value: hostMemories.filter((item) => !query || item.title.includes(query)),
      },
    };
  }
  throw new Error(`unexpected action ${actionId}`);
}

const listCalls = () =>
  h.invoke.mock.calls.filter((call) => call[2]?.[0]?.actionId === MAKER_MEMORY_REMOTE_ACTION.LIST);

async function render() {
  await act(async () => {
    root.render(<MakerAccountMemorySheet visible onClose={() => {}} deviceId="host" online />);
  });
  await settle();
}

beforeEach(() => {
  h.invoke.mockReset();
  h.openLink.mockReset();
  h.openLink.mockResolvedValue(undefined);
  h.entry = null;
  h.invoke.mockImplementation(async (_device: string, channel: string, args: any[]) => {
    expect(channel).toBe(REMOTE_RESOURCE_INVOKE_CHANNEL);
    expect(args[0].collectionId).toBe(MAKER_MEMORY_REMOTE_COLLECTION_ID);
    return hostOk(args[0].actionId, args[0].input ?? {});
  });
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
});

describe('MakerAccountMemorySheet', () => {
  it('lists account-level memories for the user scope', async () => {
    await render();
    expect(listCalls()[0][2][0]).toMatchObject({
      actionId: MAKER_MEMORY_REMOTE_ACTION.LIST,
      input: { scopeKey: 'user:account' },
    });
    expect(host.textContent).toContain('City');
    expect(host.textContent).toContain('Lives in Hangzhou');
    expect(host.textContent).toContain('Replies');
    expect(host.textContent).toContain('message.learning.memoryScopeUser');
    expect(host.textContent).toContain('message.learning.memoryTypeFeedback');
  });

  it('shows the empty state when the account has no memories', async () => {
    const saved = hostMemories.splice(0);
    try {
      await render();
      expect(host.textContent).toContain('devices.companionProfile.memoryEmpty');
    } finally {
      hostMemories.push(...saved);
    }
  });

  it('opens an entry as account memory and refreshes the list after closing it', async () => {
    await render();
    const before = listCalls().length;
    const row = host.querySelector<HTMLButtonElement>('[data-testid="makerAccountMemory.user_city.md"]')!;
    await act(async () => row.click());
    expect(h.entry?.visible).toBe(true);
    expect(h.entry?.target).toEqual({ filename: 'user_city.md', title: 'City', scope: 'user' });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="entrySheet"]')!.click());
    await settle();
    expect(listCalls().length).toBe(before + 1);
    expect(host.querySelector('[data-testid="entrySheet"]')).toBeNull();
  });

  it('explains an unsupported host instead of failing', async () => {
    h.invoke.mockRejectedValue(new Error('[UNSUPPORTED_CAPABILITY] unknown collection'));
    await render();
    expect(host.textContent).toContain('message.learning.memoryHostUnsupported');
  });

  it('queries the host after the search input settles', async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="devices.companionProfile.memorySearch"]')!;
    await act(async () => {
      input.value = 'City';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      // real-wait: waits for the 300ms search debounce before the host query fires
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await settle();
    expect(listCalls().at(-1)![2][0].input).toMatchObject({ scopeKey: 'user:account', query: 'City' });
  });

  it('reports dismissal completion to the caller', async () => {
    const onClosed = vi.fn();
    await act(async () => {
      root.render(<MakerAccountMemorySheet visible onClose={() => {}} onClosed={onClosed} deviceId="host" online />);
    });
    await settle();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="afterClose"]')!.click());
    expect(onClosed).toHaveBeenCalledOnce();
  });
});
