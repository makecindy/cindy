// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { MODEL_GROUPS_DEFAULTS } from '../../../shared/modelGroups';
import { PluginDecisionModelPickerPopover } from '../PluginDecisionModelPicker';
import { PluginModelPickerPopover } from '../PluginModelPickerViews';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

const provider = {
  id: 'openai',
  name: 'OpenAI',
  source: 'builtin',
  logoKind: 'openai',
  auth: { method: 'oauth' },
  connected: true,
  agents: ['codex'],
  routing: {},
  models: {
    codex: [{ id: 'example-model', name: 'Example model', mode: 'chat', efforts: [], defaultEffort: null }],
  },
  access: { kind: 'subscription', product: 'OpenAI' },
};
const providers = [provider];
const providerOrder = [provider.id];

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers, providerOrder, loading: false }),
}));

let searchAvailable = true;

vi.mock('@/components/ui/search-input', async (importOriginal) => {
  const { SearchInput } = await importOriginal<typeof import('@/components/ui/search-input')>();
  return {
    SearchInput: (props: import('@/components/ui/search-input').SearchInputProps) =>
      searchAvailable ? <SearchInput {...props} /> : null,
  };
});

let guest: HTMLElement;

beforeEach(() => {
  searchAvailable = true;
  vi.stubGlobal('electronAPI', {
    maker: { listAvailableAgents: async () => ['codex'] },
    modelGroups: { get: async () => MODEL_GROUPS_DEFAULTS },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  guest = document.createElement('webview');
  Object.assign(guest, {
    getWebContentsId: () => 42,
    getBoundingClientRect: () => new DOMRect(0, 0, 800, 600),
  });
  document.body.appendChild(guest);
});

afterEach(() => {
  cleanup();
  guest.remove();
  vi.unstubAllGlobals();
});

function openPicker(kind: 'decisions' | 'agent', clearOption?: { label: string; selected: boolean }) {
  const onAnswer = vi.fn().mockResolvedValue({ handled: true, accepted: true });
  const request = {
    requestId: 'picker',
    ghostId: 'example',
    ghostName: 'Example',
    expiresAt: Date.now() + 90_000,
    pageAnchor: { guestId: 42, rect: { x: 10, y: 12, width: 180, height: 32 } },
    ...(clearOption ? { clearOption } : {}),
  };
  const view = render(<Tooltip.Provider>{null}</Tooltip.Provider>);
  fireEvent.keyDown(document.body, { key: 'Enter' });
  view.rerender(
    <Tooltip.Provider>
      {kind === 'decisions' ? (
        <PluginDecisionModelPickerPopover onAnswer={onAnswer} request={{
          ...request,
          kind,
          models: [{
            model: 'example-model',
            modelName: 'Example model',
            name: 'Example model',
            providerId: 'openai',
            groupName: 'OpenAI',
            source: 'own',
            subscription: true,
            agentKind: 'codex',
          }],
        }} />
      ) : (
        <PluginModelPickerPopover onAnswer={onAnswer} request={request} />
      )}
    </Tooltip.Provider>,
  );
  return onAnswer;
}

const scenarios = [
  { kind: 'decisions', hasClear: false },
  { kind: 'agent', hasClear: false },
  { kind: 'decisions', hasClear: true },
  { kind: 'agent', hasClear: true },
] as const;

const clearOption = { label: 'Use default model', selected: false };

it.each(scenarios)('focuses the $kind picker search and cancels on the first Escape (clear=$hasClear)', async ({ kind, hasClear }) => {
  const onAnswer = openPicker(kind, hasClear ? clearOption : undefined);
  const panel = screen.getByRole('dialog');
  const search = screen.getByRole('textbox', { name: 'newChat.modelSelector.search.placeholderAll' });
  expect(panel.querySelector('button[data-rail-item]')).not.toBeNull();
  const searchFocused = document.activeElement === search;
  const tooltipOpened = screen.queryByRole('tooltip') !== null;
  await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
  expect({
    searchFocused,
    tooltipOpened,
    answers: onAnswer.mock.calls,
  }).toEqual({
    searchFocused: true,
    tooltipOpened: false,
    answers: [[null]],
  });
});

it.each(['decisions', 'agent'] as const)('focuses the %s picker container when search has not rendered', async (kind) => {
  searchAvailable = false;
  const onAnswer = openPicker(kind, clearOption);
  const panel = screen.getByRole('dialog');

  expect(document.activeElement).toBe(panel);
  expect(screen.queryByRole('tooltip')).toBeNull();
  await userEvent.tab();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: clearOption.label }));
  await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(null);
});
