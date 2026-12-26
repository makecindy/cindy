// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { MailLinkSpan } from '@/session/MailLinkSpan';
import { ChatFilePathContext, MarkdownLinkActivationContext, useMarkdownLinkActivation } from '@/session/chatFilePathContext';

const mocks = vi.hoisted(() => ({ get: vi.fn(), push: vi.fn(), open: vi.fn(), invoke: vi.fn() }));
vi.mock('react-native', () => ({ Linking: { openURL: mocks.open } }));
const navigation = {
  focused: true,
  blur: new Set<() => void>(),
  isFocused: () => navigation.focused,
  addListener(event: string, listener: () => void) {
    if (event !== 'blur') throw new Error(event);
    navigation.blur.add(listener);
    return () => { navigation.blur.delete(listener); };
  },
};
vi.mock('expo-router', () => ({ useRouter: () => ({ push: mocks.push }), useNavigation: () => navigation }));
vi.mock('@/components/AppText', () => ({ Text: ({ children, onPress }: { children: string; onPress: () => void }) =>
  createElement('button', { onClick: onPress }, children),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: mocks.invoke }) }));
vi.mock('@/device-link/remoteResources', () => ({ getRemoteResource: mocks.get }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const url = 'https://mail.example.test/message';
const task = { deviceId: 'device', sessionId: 'task', workdir: '/repo',
  statPath: vi.fn(), onOpenPath: vi.fn() };

function Message({ revision, carrier }: { revision: string; carrier: string }) {
  const activation = useMarkdownLinkActivation(true, revision);
  return <MarkdownLinkActivationContext.Provider value={activation}>
    <MailLinkSpan key={carrier} url={url} SpanText={Text} style={undefined}>{carrier}</MailLinkSpan>
  </MarkdownLinkActivationContext.Provider>;
}

it.each(['carrier change', 'content revision', 'account change'] as const)(
  'checks delayed mail recognition after a %s', async change => {
    vi.clearAllMocks();
    setMobileAuthOwner('owner');
    let complete!: (value: { blocks: { data: { supported: boolean } }[] }) => void;
    mocks.get.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = (revision: string, carrier: string) => act(() => root.render(
      <ChatFilePathContext.Provider value={task}><Message revision={revision} carrier={carrier} /></ChatFilePathContext.Provider>,
    ));
    try {
      render('first', 'native');
      act(() => host.querySelector('button')!.click());
      expect(mocks.get).toHaveBeenCalledTimes(1);
      if (change === 'account change') setMobileAuthOwner('other-owner');
      render(change === 'content revision' ? 'next' : 'first', 'document');
      if (change === 'carrier change') {
        act(() => host.querySelector('button')!.click());
        expect(mocks.get).toHaveBeenCalledTimes(1);
      }
      await act(async () => complete({ blocks: [{ data: { supported: true } }] }));
      if (change === 'carrier change') {
        expect(mocks.push).toHaveBeenCalledExactlyOnceWith({
          pathname: '/mail-preview', params: { deviceId: 'device', sessionId: 'task', url },
        });
      } else expect(mocks.push).not.toHaveBeenCalled();
      expect(mocks.open).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      setMobileAuthOwner(null);
    }
  },
);

function pendingRecognition() {
  let complete!: (supported: boolean) => void;
  mocks.get.mockReturnValueOnce(new Promise(resolve => {
    complete = supported => resolve({ blocks: [{ data: { supported } }] });
  }));
  return complete;
}

function mountLink(table: boolean) {
  vi.clearAllMocks();
  setMobileAuthOwner('owner');
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(<ChatFilePathContext.Provider value={task}>
    {table ? <Message revision="first" carrier="table" />
      : <MailLinkSpan url={url} SpanText={Text} style={undefined}>inline</MailLinkSpan>}
  </ChatFilePathContext.Provider>));
  return {
    press: () => act(() => host.querySelector('button')!.click()),
    leave() {
      navigation.focused = false;
      for (const listener of [...navigation.blur]) listener();
    },
    cleanup() {
      act(() => root.unmount());
      navigation.focused = true;
      navigation.blur.clear();
      setMobileAuthOwner(null);
    },
  };
}

it.each([true, false])('drops both delayed mail destinations after leaving the task (supported=%s)', async supported => {
  const link = mountLink(supported);
  try {
    const complete = pendingRecognition();
    link.press();
    link.leave();
    await act(async () => complete(supported));
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
    expect(navigation.blur.size).toBe(0);
  } finally { link.cleanup(); }
});

it.each([true, false])('allows a fresh tap on return without the old request unlocking it (table=%s)', async table => {
  const link = mountLink(table);
  try {
    const first = pendingRecognition();
    link.press();
    link.leave();
    navigation.focused = true;
    const second = pendingRecognition();
    link.press();
    expect(mocks.get).toHaveBeenCalledTimes(2);
    await act(async () => first(!table));
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
    link.press();
    expect(mocks.get).toHaveBeenCalledTimes(2);
    await act(async () => second(table));
    expect(mocks.push).toHaveBeenCalledTimes(table ? 1 : 0);
    expect(mocks.open).toHaveBeenCalledTimes(table ? 0 : 1);
    expect(navigation.blur.size).toBe(0);
  } finally { link.cleanup(); }
});
