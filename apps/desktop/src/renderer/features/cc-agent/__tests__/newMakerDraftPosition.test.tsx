// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { ChatLayoutSettings } from '@/components/settings/ChatLayoutSettings';
import { setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';

const owner = 'draft-position';
let onboarding = false;

vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: 1 }),
}));
vi.mock('@/hooks/useProviderOnboarding', () => ({
  useProviderOnboarding: () => ({ visible: onboarding, authMode: 'cloud' }),
}));

beforeEach(async () => {
  const subscribe = () => () => {};
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'linux',
    deviceLink: {
      getState: async () => ({ linkStatus: 'offline' }), listDevices: async () => ({ devices: [] }),
      onPresenceChanged: subscribe, onStatusChanged: subscribe, onRemotePush: subscribe,
    },
    maker: {
      listProviders: async () => ({ providers: [] }), onProvidersChanged: subscribe,
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => null,
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      crossAgent: { onStep: subscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: subscribe, onPiPackagesChanged: subscribe,
    },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: subscribe },
    localDb: {
      sessions: { list: async () => [] },
      projectAliases: {
        list: async () => [], onChanged: subscribe,
        snapshot: async () => ({
          aliases: [], icons: {}, directories: {}, settingsSupported: true, settingsVersion: 12, platform: 'linux',
          ownerStamp: { dataOwnerId: owner, ownerGeneration: 1 },
        }),
      },
      recentWorkdirs: { list: async () => [], onChanged: subscribe },
    },
    onNewMakerWorktreeBranchChanged: subscribe,
    getNewMakerWorktreeBranchPreference: async () => null,
    worktreeListAll: async () => [],
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: subscribe },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscribe },
    modelGroups: { get: async () => ({ routes: [] }) },
  });
  setDataOwnerGeneration(owner, 1);
  setNewMakerDraftOwner(owner);
  onboarding = false;
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  setNewMakerDraftOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openDraft() {
  const router = createMemoryRouter([{ path: '/', element: <NewMakerDraftRoute /> }]);
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /><ChatLayoutSettings /></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await screen.findByTestId('create-agent-mode-pill');
  await act(async () => {});
}

const positionKey = 'chat.draftInputPosition';

function composer() {
  return screen.getByTestId('create-agent-main').querySelector<HTMLElement>('[data-split-group-composer-drop-target]')!;
}

it('changes the open draft from centered to bottom and back without replacing its editor', async () => {
  await openDraft();
  const input = composer();
  const suggestions = await screen.findByTestId('home-suggestions');
  expect(input.classList.contains('min-h-[140px]')).toBe(true);
  const options = within(screen.getByRole('radiogroup', { name: 'New chat input position' }));
  const center = options.getByRole('radio', { name: 'Center' });
  expect(center.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(options.getByRole('radio', { name: 'Bottom' }));
  expect(localStorage.getItem(positionKey)).toBe('bottom');
  expect(composer()).toBe(input);
  expect(screen.getByTestId('home-suggestions')).toBe(suggestions);
  expect(input.classList.contains('min-h-[86px]')).toBe(true);
  fireEvent.click(center);
  expect(localStorage.getItem(positionKey)).toBeNull();
  expect(composer()).toBe(input);
  expect(screen.getByTestId('home-suggestions')).toBe(suggestions);
  expect(input.classList.contains('min-h-[140px]')).toBe(true);
});

it.each(['home-suggestions', 'home-zero-model'])('keeps %s scrollable above a session-sized bottom input', async (id) => {
  onboarding = id === 'home-zero-model';
  localStorage.setItem(positionKey, 'bottom');
  await openDraft();
  const content = await screen.findByTestId(id);
  const input = composer();
  const scroll = content.closest('.overflow-y-auto');
  expect(scroll).toBeTruthy();
  expect(scroll!.contains(input)).toBe(false);
  expect(content.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(input.closest('.pb-5')).toBeTruthy();
  expect(input.closest('.shrink-0')?.nextElementSibling?.classList).toContain('h-6');
  expect(input.classList.contains('min-h-[86px]')).toBe(true);
  act(() => {
    localStorage.setItem(positionKey, 'unknown');
    window.dispatchEvent(new StorageEvent('storage', { key: positionKey }));
  });
  expect(composer().classList.contains('min-h-[140px]')).toBe(true);
  expect(composer().compareDocumentPosition(screen.getByTestId(id)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('anchors the centered input to the wrapping header below the viewport-dependent padding', async () => {
  await openDraft();
  const row = screen.getByTestId('create-agent-brand-lockup').parentElement!;
  expect(row.classList).toContain('relative');
  expect(row.classList).toContain('flex-wrap');
  expect(row.contains(composer())).toBe(true);
  expect(row).not.toBe(screen.getByTestId('create-agent-main'));
});

it('lets the header scroll with suggestions when the bottom editor grows in a short window', async () => {
  localStorage.setItem(positionKey, 'bottom');
  await openDraft();
  const scroll = (await screen.findByTestId('home-suggestions')).closest('.overflow-y-auto')!;
  expect(scroll.contains(screen.getByTestId('create-agent-brand-lockup'))).toBe(true);
  expect(scroll.contains(composer())).toBe(false);
  const shell = screen.getByTestId('create-agent-shell');
  expect(composer().closest('.overflow-y-auto')).toBe(shell);
  expect(shell.classList).toContain('flex-col-reverse');
  expect(screen.getByTestId('create-agent-main').classList).toContain('justify-end');
});

it('keeps an open project dialog and its edits when the position changes from another window', async () => {
  localStorage.setItem('featureIntro.project.seen', '1');
  await openDraft();
  fireEvent.click(screen.getByTestId('create-agent-mode-pill'));
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }));
  const dialog = await screen.findByRole('dialog');
  const name = within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Display name' });
  fireEvent.change(name, { target: { value: 'Unsaved project' } });
  act(() => {
    localStorage.setItem(positionKey, 'bottom');
    window.dispatchEvent(new StorageEvent('storage', { key: positionKey }));
  });
  expect(composer().classList.contains('min-h-[86px]')).toBe(true);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(within(dialog).getByRole('textbox', { name: 'Display name' })).toBe(name);
  expect(name.value).toBe('Unsaved project');
});
