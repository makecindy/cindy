// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../botStore';

const h = vi.hoisted(() => ({ generation: 1, mcpChanged: null as null | (() => void) }));
vi.mock('../botPronounContext', () => ({ useBotTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }) }));
vi.mock('../botStore', () => ({ getEffectiveBotModelChain: () => [], subscribeBotGlobalModel: () => () => {} }));
vi.mock('@/lib/sessionService', () => ({ get: async () => ({ agentKind: 'pi' }) }));
vi.mock('../BotSkillPage', () => ({ BotSkillPage: () => null }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: async () => true }) }));
vi.mock('@/components/ui/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/sessionsBus', () => ({ onPatch: () => () => {} }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  subscribeDataOwnerGeneration: () => () => {},
  getDataOwnerGeneration: () => h.generation,
  isDataOwnerGenerationCurrent: (generation: number) => generation === h.generation,
  isDataOwnerPushCurrent: () => true,
}));
import { BotCapabilitySettings } from '../BotCapabilitySettings';

afterEach(() => {
  cleanup();
  h.generation = 1;
});

const failed = 'bots.capabilities.learned.loadFailed';
const empty = 'bots.capabilities.learned.empty';
const shared = ['Loaded MCP', 'Loaded tool', 'Shared skill'];
const skill = (slug: string, enabled = true) => ({ slug, name: slug, enabled });

function setup() {
  const api = {
    listSkills: vi.fn(async (_botId: string): Promise<ReturnType<typeof skill>[]> => []),
    mcp: vi.fn(async () => ({ agentKind: 'pi', servers: [{ id: 'm', name: 'Loaded MCP', available: true }] })),
    skills: vi.fn(async () => ({ success: true, skills: [{ name: 'Shared skill', enabled: true }] })),
    plugins: vi.fn(async () => [{ id: 'p', name: 'Loaded tool', available: true }]),
    setEnabled: vi.fn(),
  };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => () => {} }, bots: { listSkills: api.listSkills, skills: { setEnabled: api.setEnabled } } },
    maker: { onMcpChanged: (listener: () => void) => { h.mcpChanged = listener; return () => {}; },
      listCustomMcpServers: api.mcp, listAgentSkills: api.skills, plugins: { list: api.plugins } },
  } });
  return api;
}

const page = (id = 'bot', extra: { expanded?: boolean; projectMode?: boolean } = {}) => (
  <BotCapabilitySettings expanded={extra.expanded ?? true}
    bot={{ id, canonicalSessionId: id } as BotProfile}
    capabilities={{ modelChain: [], mcpServers: [], toolsets: [], projectMode: extra.projectMode } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={vi.fn()} />
);
async function settle() {
  vi.useFakeTimers();
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(30); });
  } finally {
    vi.useRealTimers();
  }
}
const counts = (api: ReturnType<typeof setup>) =>
  [api.listSkills, api.mcp, api.skills, api.plugins, api.setEnabled].map((mock) => mock.mock.calls.length);
const retryIn = (view: ReturnType<typeof render>) =>
  within(view.getByText(failed).closest('fieldset')!).getByRole('button', { name: 'bots.retry' }) as HTMLButtonElement;
const expectShared = (view: ReturnType<typeof render>) => shared.forEach((name) => expect(view.getByText(name)).toBeTruthy());

async function failedPage(id = 'bot') {
  const api = setup();
  api.listSkills.mockRejectedValueOnce(new Error('MIGRATION_BUSY'));
  const view = render(page(id));
  await view.findByText(failed);
  await waitFor(() => expect(retryIn(view).disabled).toBe(false));
  return { api, view };
}

describe('learned skills read failure', () => {
  it('keeps the empty state for a successful empty list', async () => {
    setup();
    const view = render(page());
    expect(await view.findByText(empty)).toBeTruthy();
    expect(view.queryByText(failed)).toBeNull();
    expect(view.queryByRole('button', { name: 'bots.retry' })).toBeNull();
  });

  it('reports the failure and rereads only the personal list once per click', async () => {
    const { api, view } = await failedPage();
    expect(view.queryByText(empty)).toBeNull();
    expectShared(view);
    const before = counts(api);
    await settle();
    expect(counts(api)).toEqual(before);
    const pending = Promise.withResolvers<ReturnType<typeof skill>[]>();
    api.listSkills.mockReturnValueOnce(pending.promise);
    fireEvent.click(retryIn(view));
    expect(retryIn(view).disabled).toBe(true);
    fireEvent.click(retryIn(view));
    expectShared(view);
    await act(async () => pending.resolve([skill('weekly'), skill('paused', false)]));
    expect(view.getByRole('switch', { name: 'weekly' }).getAttribute('aria-checked')).toBe('true');
    expect(view.getByRole('switch', { name: 'paused' }).getAttribute('aria-checked')).toBe('false');
    expect(view.queryByText(failed)).toBeNull();
    expectShared(view);
    expect(counts(api)).toEqual([before[0]! + 1, ...before.slice(1)]);
  });

  it('shows the successful empty state after a retry', async () => {
    const { view } = await failedPage();
    fireEvent.click(retryIn(view));
    expect(await view.findByText(empty)).toBeTruthy();
    expect(view.queryByText(failed)).toBeNull();
  });

  it('stays failed without retrying on its own', async () => {
    const { api, view } = await failedPage();
    api.listSkills.mockRejectedValueOnce(new Error('again'));
    const before = counts(api);
    fireEvent.click(retryIn(view));
    await settle();
    expect(retryIn(view).disabled).toBe(false);
    expect(view.queryByText(empty)).toBeNull();
    expectShared(view);
    expect(counts(api)).toEqual([before[0]! + 1, ...before.slice(1)]);
  });

  it('leaves an unknown shared skill catalog unchanged', async () => {
    const api = setup();
    api.listSkills.mockRejectedValueOnce(new Error('personal'));
    api.skills.mockRejectedValueOnce(new Error('shared'));
    const view = render(page());
    await view.findByText(failed);
    await waitFor(() => expect(retryIn(view).disabled).toBe(false));
    api.listSkills.mockResolvedValueOnce([skill('weekly')]);
    fireEvent.click(retryIn(view));
    expect(await view.findByText('weekly')).toBeTruthy();
    expect(view.queryByText('bots.capabilities.local.group')).toBeNull();
    expect(view.getAllByRole('button', { name: 'bots.retry' })).toHaveLength(1);
    expect(api.skills).toHaveBeenCalledOnce();
  });

  it('stays visible in project mode and while searching', async () => {
    const api = setup();
    api.listSkills.mockRejectedValueOnce(new Error('personal'));
    const view = render(page('bot', { projectMode: true }));
    await view.findByText(failed);
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'nothing' } });
    expect(view.getByText(failed)).toBeTruthy();
    expect(view.queryByText('bots.capabilities.empty')).toBeNull();
  });

  it.each(['resolve', 'reject'])('ignores a late retry %s after a newer full reload', async (mode) => {
    const { api, view } = await failedPage();
    const old = Promise.withResolvers<ReturnType<typeof skill>[]>();
    api.listSkills.mockReturnValueOnce(old.promise).mockResolvedValue([skill('newer')]);
    fireEvent.click(retryIn(view));
    act(() => h.mcpChanged!());
    await view.findByText('newer');
    await act(async () => {
      if (mode === 'resolve') old.resolve([skill('stale')]);
      else old.reject(new Error('late'));
    });
    expect(view.getByText('newer')).toBeTruthy();
    expect(view.queryByText('stale')).toBeNull();
    expect(view.queryByText(failed)).toBeNull();
  });

  it('blocks the retry while another catalog is reloading and drops the overtaken reply', async () => {
    const api = setup();
    api.listSkills.mockRejectedValueOnce(new Error('personal'));
    api.mcp.mockRejectedValueOnce(new Error('mcp'));
    const view = render(page());
    await view.findByText(failed);
    await waitFor(() => expect(retryIn(view).disabled).toBe(false));
    const old = Promise.withResolvers<ReturnType<typeof skill>[]>();
    const full = Promise.withResolvers<ReturnType<typeof skill>[]>();
    api.listSkills.mockReturnValueOnce(old.promise).mockReturnValueOnce(full.promise);
    fireEvent.click(retryIn(view));
    const mcpRetry = within(view.getByText('bots.capabilities.mcpLoadFailed').closest('fieldset')!)
      .getByRole('button', { name: 'bots.retry' });
    fireEvent.click(mcpRetry);
    expect(retryIn(view).disabled).toBe(true);
    await act(async () => old.resolve([skill('stale')]));
    expect(view.queryByText('stale')).toBeNull();
    expect(retryIn(view).disabled).toBe(true);
    await act(async () => full.resolve([skill('full')]));
    await view.findByText('full');
    expect(view.queryByText('stale')).toBeNull();
  });

  it('enables the retry again when a reload fails while an old retry is still pending', async () => {
    const api = setup();
    api.listSkills.mockRejectedValueOnce(new Error('personal'));
    api.mcp.mockRejectedValueOnce(new Error('mcp'));
    const view = render(page());
    await view.findByText(failed);
    await waitFor(() => expect(retryIn(view).disabled).toBe(false));
    api.listSkills.mockReturnValueOnce(new Promise(() => {})).mockRejectedValueOnce(new Error('still'));
    fireEvent.click(retryIn(view));
    fireEvent.click(within(view.getByText('bots.capabilities.mcpLoadFailed').closest('fieldset')!)
      .getByRole('button', { name: 'bots.retry' }));
    await waitFor(() => expect(retryIn(view).disabled).toBe(false));
  });

  it('ignores the previous teammate reply and leaves the next retry usable', async () => {
    const { api, view } = await failedPage('a');
    const old = Promise.withResolvers<ReturnType<typeof skill>[]>();
    api.listSkills.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('b'));
    fireEvent.click(retryIn(view));
    view.rerender(page('b'));
    await view.findByText(failed);
    await waitFor(() => expect(retryIn(view).disabled).toBe(false));
    await act(async () => old.resolve([skill('of-a')]));
    expect(view.queryByText('of-a')).toBeNull();
    expect(view.getByText(failed)).toBeTruthy();
  });

  it('drops a reply that arrives after the page was hidden and reopened', async () => {
    const { api, view } = await failedPage();
    const old = Promise.withResolvers<ReturnType<typeof skill>[]>();
    api.listSkills.mockReturnValueOnce(old.promise).mockResolvedValue([skill('reopened')]);
    fireEvent.click(retryIn(view));
    view.rerender(page('bot', { expanded: false }));
    view.rerender(page());
    await view.findByText('reopened');
    await act(async () => old.resolve([skill('stale')]));
    expect(view.queryByText('stale')).toBeNull();
  });

  it('drops a reply that arrives after the account changed', async () => {
    const { api, view } = await failedPage();
    const old = Promise.withResolvers<ReturnType<typeof skill>[]>();
    api.listSkills.mockReturnValueOnce(old.promise);
    fireEvent.click(retryIn(view));
    h.generation = 2;
    await act(async () => old.resolve([skill('old-owner')]));
    expect(view.queryByText('old-owner')).toBeNull();
  });

  it('does not read for a page loaded by a previous account', async () => {
    const { api, view } = await failedPage();
    const before = counts(api);
    h.generation = 2;
    fireEvent.click(retryIn(view));
    await settle();
    expect(counts(api)).toEqual(before);
  });
});
