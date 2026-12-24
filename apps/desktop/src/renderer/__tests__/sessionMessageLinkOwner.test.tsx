// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { AuthState } from '@/lib/authService';

const mocks = vi.hoisted(() => ({
  local: vi.fn(),
  service: {
    initialize: vi.fn(),
    onAuthStateChange: vi.fn(),
    dispose: vi.fn(),
    switchAccount: vi.fn(),
  },
}));
vi.mock('@/lib/messageService', async (original) => ({ ...await original<object>(), aroundClientId: mocks.local }));
vi.mock('@/lib/authService', () => ({ createAuthService: () => mocks.service }));
vi.mock('@/lib/makerChatStore', () => ({
  cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
  setCurrentUserName: vi.fn(),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => {}) }),
}));
vi.mock('react-router-dom', async (original) => ({ ...await original<object>(), useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { SessionLinkChip } from '../components/chat/SessionLinkChip';
import { AuthProvider, useAuth } from '../contexts/AuthContext';
import { __testing as ownerTesting } from '../contexts/dataOwnerGeneration';
import { setCurrentAuthDeviceId } from '../lib/authDeviceIdStore';
import { buildSessionMessageDeepLink } from '../lib/deepLink';

const MESSAGE = 'client-message-12345678';
const PLACEHOLDER = 'chat.userMessage.messageLinkFallback';
const href = buildSessionMessageDeepLink('ee59672a-5591-48a7-a44d-aa97e3808c64', MESSAGE, { deviceId: 'self' });
const state = (dataOwnerId: string, ownerGeneration: number): AuthState => ({
  user: null, mode: 'local', dataOwnerId, ownerGeneration, ownerBoundaryPending: false,
  canEnterApp: true, isAuthenticated: false, isCanary: false, deviceId: 'self',
  hasAccountDeletionReceipt: false, accountDeletionRestored: false, credentialStoreUnavailable: false,
});

let push: (next: AuthState) => void;
let auth: ReturnType<typeof useAuth>;
let requests: ((content: string) => void)[];

function OwnerKeyedChip() {
  auth = useAuth();
  return <SessionLinkChip key={`${auth.dataOwnerId ?? 'signed-out'}:${auth.dataOwnerRecoveryEpoch}`} href={href} />;
}

async function settle(run: () => void = () => {}): Promise<void> {
  await act(async () => { run(); });
  await act(async () => { await vi.dynamicImportSettled(); });
}

async function open() {
  const view = render(<AuthProvider><OwnerKeyedChip /></AuthProvider>);
  await settle();
  const button = view.container.querySelector('button');
  expect(requests.length).toBeGreaterThan(0);
  return { view, button, first: requests.length - 1 };
}

beforeEach(() => {
  requests = [];
  mocks.local.mockReset().mockImplementation(() => new Promise((resolve) => {
    requests.push((content) => resolve([{ clientId: MESSAGE, role: 'assistant', content }]));
  }));
  mocks.service.onAuthStateChange.mockImplementation((listener: typeof push) => {
    push = listener;
    return () => {};
  });
  mocks.service.initialize.mockResolvedValue(state('owner', 1));
  mocks.service.switchAccount.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('electronAPI', { onAuthSessionExpired: () => () => {} });
});

afterEach(() => {
  cleanup();
  setCurrentAuthDeviceId(null);
  ownerTesting.reset();
  vi.unstubAllGlobals();
});

it('recovers a pending body when auth republishes the same account with a new generation', async () => {
  const { view, button, first } = await open();
  await settle(() => push(state('owner', 2)));
  await settle(() => requests[first]!('Previous body'));
  expect(view.container.textContent).toBe(PLACEHOLDER);
  expect(requests).toHaveLength(first + 2);
  await settle(() => requests[first + 1]!('Current body'));
  expect(view.container.textContent).toBe('Current body');
  expect(view.container.querySelector('button')).toBe(button);
});

it('recovers a pending body when an account boundary returns to the same account', async () => {
  const { view, button, first } = await open();
  await settle(() => { void auth.switchAccount('owner'); });
  await settle(() => requests[first]!('Previous body'));
  expect(requests).toHaveLength(first + 1);
  await settle(() => push(state('owner', 3)));
  expect(requests).toHaveLength(first + 2);
  await settle(() => requests[first + 1]!('Current body'));
  expect(view.container.textContent).toBe('Current body');
  expect(view.container.querySelector('button')).toBe(button);
});

it('drops the previous body and starts over when auth publishes another account', async () => {
  const { view, button, first } = await open();
  await settle(() => requests[first]!('Owner body'));
  expect(view.container.textContent).toBe('Owner body');
  await settle(() => push(state('another-owner', 2)));
  expect(view.container.textContent).toBe(PLACEHOLDER);
  expect(view.container.querySelector('button')).not.toBe(button);
  await settle(() => requests.at(-1)!('Another body'));
  expect(view.container.textContent).toBe('Another body');
});
