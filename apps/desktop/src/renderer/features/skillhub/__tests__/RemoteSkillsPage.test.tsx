// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { RemoteActionInvokeRequest } from '@cindy/device-link';
import { RemoteSkillsManagement, type RemoteSkillsDeps } from '../../../../main/skillhub/remoteManagement';
import type { RemoteSkillReceipt } from '../../../../shared/remoteSkills';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  confirm: vi.fn(),
  localScan: vi.fn(),
  localInstall: vi.fn(),
  localRead: vi.fn(),
  t: (key: string) => key,
  user: { id: 'owner', membershipKind: 'org' },
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mocks.t, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user, dataOwnerId: 'owner', mode: 'cloud' }),
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: [], isLoading: false }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/features/cc-agent/NewMakerDraftRoute', () => ({ NEW_MAKER_DRAFT_KEY: 'draft' }));
vi.mock('@/lib/composerDraftStore', () => ({ plainTextToTiptapDoc: vi.fn(), saveDraft: vi.fn() }));
vi.mock('@/state/newMakerDraft', () => ({ resetDraftWorkspaceTargets: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('../SkillhubDetailView', async () => {
  const { useEffect, useState } = await import('react');
  const { useSkillhubTarget } = await import('../SkillhubTargetContext');
  const { LocalSkillControls } = await import('../components/LocalSkillControls');
  return {
    SkillhubDetailView: ({
      entryOverride: skill,
      renderNavigation,
      onUninstalled,
    }: {
      entryOverride: SkillhubSkill;
      renderNavigation: () => React.ReactNode;
      onUninstalled: () => void;
    }) => {
      const target = useSkillhubTarget()!;
      const [text, setText] = useState('');
      useEffect(() => {
        void target.api
          .readSkill({ mdPath: skill.mdPath })
          .then((result) => setText(result.content ?? ''));
      }, [target.api, skill.mdPath]);
      return (
        <div>
          {renderNavigation()}
          <p>{text}</p>
          <LocalSkillControls skill={skill} onUninstalled={onUninstalled} />
        </div>
      );
    },
  };
});
import { toast } from '@/lib/toast';
import { RemoteSkillsPage } from '../RemoteSkillsPage';

const market = (name = 'public-skill', scope = 'market') => ({
  name,
  displayName: name === 'public-skill' ? 'Public skill' : name,
  description: name + ' description',
  authorId: 'author',
  authorName: 'Target author',
  isMine: false,
  canManage: false,
  latestVersion: '1.0.0',
  visibility: 'PUBLIC',
  visibleDeptIds: [],
  categories: ['knowledge'],
  tags: [{ slug: 'research', name: 'Research' }],
  githubUrl: null,
  publishedAt: '2026-10-01T00:00:00Z',
  downloads: 321,
  catalogScope: scope,
});
const snapshot = (device: string) => ({
  version: 1,
  items: [
    {
      id: 'physical-instance',
      revision: 'r1',
      name: device + ' installed',
      description: 'Target-only local skill',
      kind: 'skill',
      scope: 'global',
      engines: ['Codex'],
      enabled: true,
      canUninstall: true,
      managedByPlugin: false,
      builtIn: false,
      market: { name: 'public-skill', catalogScope: 'market' },
      version: '1.0.0',
    },
  ],
  market: [],
  nextCursor: null,
  marketUnavailable: false,
  projects: [{ id: 'project-b', revision: 'p1', name: 'Target project' }],
});
const requests = (action: string) =>
  mocks.invoke.mock.calls.filter((call) => call[2]?.[0]?.actionId === 'management:' + action);
const page = (id = 'B', online = true, active = true, hideManagingNotice = false) => (
  <MemoryRouter initialEntries={['/skillhub/local']}>
    <RemoteSkillsPage
      key={id}
      device={{ deviceId: id, name: 'Computer ' + id }}
      online={online}
      active={active}
      hideManagingNotice={hideManagingNotice}
    />
  </MemoryRouter>
);
beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner');
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  mocks.confirm.mockImplementation(async (_device, operationId) => ({
    operationId,
    phase: 'succeeded',
  }));
  window.electronAPI = {
    skillhub: { scan: mocks.localScan, install: mocks.localInstall, readSkill: mocks.localRead },
    deviceLink: {
      invoke: mocks.invoke,
      confirmSkillMutation: mocks.confirm,
      onRemotePush: () => () => {},
    },
  } as never;
  mocks.invoke.mockImplementation(async (device, channel, [request]) => {
    if (channel.endsWith(':manifest'))
      return {
        collections: [
          { id: 'skills', actions: [{ id: 'management:snapshot' }, { id: 'management:catalog' }] },
        ],
      };
    const input = request.input;
    let result;
    switch (request.actionId) {
      case 'management:snapshot':
        result = snapshot(device);
        break;
      case 'management:catalog': {
        const scope = input.scope;
        if (input.method === 'list')
          result = {
            success: true,
            items: [
              market(
                input.cursor ? 'next-page' : scope === 'team' ? 'Team skill' : 'public-skill',
                scope,
              ),
            ],
            nextCursor: input.cursor ? null : '2',
          };
        if (input.method === 'categories')
          result = {
            success: true,
            categories: [{ slug: 'knowledge', name: 'Knowledge', count: 40 }],
          };
        if (input.method === 'info') result = { success: true, info: market(input.name, scope) };
        if (input.method === 'files')
          result = {
            success: true,
            files: [{ path: 'SKILL.md', size: 18, language: 'markdown', truncated: false }],
          };
        if (input.method === 'file')
          result = {
            success: true,
            file: { path: 'SKILL.md', content: '# Published target content', language: 'markdown' },
          };
        break;
      }
      case 'management:read-file':
      case 'management:detail':
        result = {
          success: true,
          content: '# Target local content',
          markdown: '# Target local content',
        };
        break;
      case 'management:children':
        result = { success: true, entries: [] };
        break;
      case 'management:begin':
        result = {
          operationId: input.operationId,
          phase: ['enable', 'disable'].includes(input.kind) ? 'succeeded' : 'confirmation',
          ...(['enable', 'disable'].includes(input.kind)
            ? {}
            : {
                confirmation: {
                  requestId: 'confirm',
                  kind: input.kind,
                  name: input.name ?? 'Target local',
                },
              }),
        };
        break;
      default:
        result = { operationId: input.operationId, phase: 'running' };
    }
    return { result, effects: [] };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('full Skill Hub bound to the selected computer', () => {
  it('keeps remote read failures in the remote notice without a local scan error', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:snapshot') throw new Error('remote unavailable');
      return original(device, channel, args);
    });
    render(page());
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    await screen.findByText('skillhub.remote.readFailed');
    expect(screen.queryByText('skillhub.home.scanFailed')).toBeNull();
    expect(mocks.localScan).not.toHaveBeenCalled();
  });

  it('shows original market cards/categories and target installed state together', async () => {
    render(page());
    await screen.findByText('Public skill');
    expect(screen.getByText('Target author')).toBeTruthy();
    expect(screen.getByText('321')).toBeTruthy();
    expect(await screen.findByRole('radio', { name: 'Knowledge' })).toBeTruthy();
    expect(screen.getByText('skillhub.home.installed')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.remote.managingDescription')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.remote.retry' })).toBeNull();
    expect(screen.queryByText('B installed')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    await screen.findByText('B installed');
    expect(screen.queryByText('Public skill')).toBeNull();
    expect(screen.getByText('settings.ghosts.remote.managingDescription')).toBeTruthy();
    expect(requests('snapshot')[0][2][0].input).toEqual({ installedOnly: true });
    expect(mocks.localScan).not.toHaveBeenCalled();
  });
  it('leaves the plain managing notice to the hosting page and keeps offline', async () => {
    const ui = render(page('B', true, true, true));
    await screen.findByText('Public skill');
    expect(screen.queryByText('settings.ghosts.remote.managingDescription')).toBeNull();
    ui.rerender(page('B', false, true, true));
    expect(screen.getByText('settings.ghosts.remote.offlineNotice')).toBeTruthy();
  });
  it('paginates and sends category/search/organization filters to the selected Host', async () => {
    render(page());
    await screen.findByText('Public skill');
    fireEvent.click(screen.getByText('skillhub.home.loadMore'));
    await screen.findByText('next-page');
    expect(
      requests('catalog').some((call) => call[0] === 'B' && call[2][0].input.cursor === '2'),
    ).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Knowledge' }));
    await waitFor(() =>
      expect(requests('catalog').some((call) => call[2][0].input.category === 'knowledge')).toBe(
        true,
      ),
    );
    fireEvent.click(
      screen.getByRole('radio', { name: 'skillhub.home.catalogFilter.organization' }),
    );
    await screen.findByText('Team skill');
    expect(screen.queryByText('Public skill')).toBeNull();
    expect(screen.queryByText('B installed')).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'skillhub.home.search' }), {
      target: { value: 'Team' },
    });
    await waitFor(() =>
      expect(
        requests('catalog').some(
          (call) => call[2][0].input.q === 'Team' && call[2][0].input.scope === 'team',
        ),
      ).toBe(true),
    );
  });
  it('keeps the complete installed list when an older Host reports a built-in user scope', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      const response = await original(device, channel, args);
      if (args[0].actionId === 'management:snapshot') {
        response.result.items.push({
          ...snapshot(device).items[0],
          id: 'built-in',
          name: 'Built-in user skill',
          scope: 'user',
          builtIn: true,
          canUninstall: false,
        });
      }
      return response;
    });
    render(page());
    await screen.findByText('Public skill');
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    await screen.findByText('B installed');
    expect(screen.getByText('Built-in user skill')).toBeTruthy();
    expect(mocks.localScan).not.toHaveBeenCalled();
  });
  it('associates the target author’s published copy with its visible market record', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      const response = await original(device, channel, args);
      if (args[0].actionId === 'management:snapshot') {
        response.result.items[0].market = {
          name: 'public-skill',
          origin: 'published',
          authorId: 'author',
        };
      }
      if (args[0].actionId === 'management:catalog' && args[0].input.method === 'list') {
        Object.assign(response.result.items[0], { isMine: true, isCreator: true, canManage: true });
      }
      return response;
    });
    render(page());
    await screen.findByText('Public skill');
    await screen.findByText('skillhub.home.installed');
    expect(mocks.localScan).not.toHaveBeenCalled();
  });
  it.each(['learned', 'imported'])('keeps %s target copies readable', async (origin) => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      const response = await original(device, channel, args);
      if (args[0].actionId === 'management:snapshot') {
        response.result.items[0].market.origin = origin;
      }
      return response;
    });
    render(page());
    await screen.findByText('Public skill');
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    await screen.findByText('B installed');
    expect(mocks.localScan).not.toHaveBeenCalled();
  });
  it('opens full market details and published content using the target Hub', async () => {
    render(page());
    fireEvent.click(await screen.findByText('Public skill'));
    await screen.findByText('# Published target content');
    expect(
      requests('catalog')
        .filter((call) => ['info', 'files', 'file'].includes(call[2][0].input.method))
        .every((call) => call[0] === 'B'),
    ).toBe(true);
    expect(mocks.localRead).not.toHaveBeenCalled();
  });
  it('uses the original picker and installs to the target project with native confirmation', async () => {
    render(page());
    fireEvent.click(await screen.findByText('Public skill'));
    await screen.findByText('# Published target content');
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.marketCard.clone' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Target project/ }),
    );
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests('begin')).toHaveLength(1);
    expect(requests('begin')[0][0]).toBe('B');
    expect(requests('begin')[0][2][0].input).toMatchObject({
      kind: 'install',
      name: 'public-skill',
      catalogScope: 'market',
      version: '1.0.0',
      projectId: 'project-b',
      projectRevision: 'p1',
    });
    expect(JSON.stringify(requests('begin')[0])).not.toContain('installPath');
    expect(mocks.localInstall).not.toHaveBeenCalled();
  });
  it('can confirm the original operation after a lost native confirmation response and reconnect', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:operation')
        return {
          result: {
            operationId: args[0].input.operationId,
            phase: 'confirmation',
            confirmation: { requestId: 'confirm', kind: 'install', name: 'Public skill' },
          },
          effects: [],
        };
      return original(device, channel, args);
    });
    mocks.confirm.mockRejectedValueOnce(new Error('CONNECTION_LOST'));
    const ui = render(page());
    fireEvent.click(await screen.findByText('Public skill'));
    await screen.findByText('# Published target content');
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.marketCard.clone' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Target project/ }),
    );
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    ui.rerender(page('B', false));
    ui.rerender(page());
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2));
    expect(requests('begin')).toHaveLength(1);
    expect(mocks.confirm.mock.calls[1]).toEqual(mocks.confirm.mock.calls[0]);
    expect(mocks.localInstall).not.toHaveBeenCalled();
  });
  it('toggles/uninstalls the displayed physical instance without local mutation IPC', async () => {
    render(page());
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    fireEvent.click(await screen.findByText('B installed'));
    await screen.findByText('# Target local content');
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(requests('begin')).toHaveLength(1));
    expect(requests('begin')[0][2][0]).toMatchObject({
      resourceRef: { id: 'physical-instance' },
      input: { kind: 'disable', expectedRevision: 'r1' },
    });
    await userEvent.click(screen.getByRole('button', { name: 'skillhub.management.moreLabel' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'skillhub.detail.uninstall' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith('B', expect.any(String)));
    expect(requests('begin')[1][2][0].input.kind).toBe('uninstall');
    expect(requests('answer')).toHaveLength(0);
  });
  it.each(['NOT_FOUND', 'INVALID_PARAMS', 'UNSUPPORTED_CAPABILITY', 'PERMISSION_DENIED'])(
    'unlocks and refreshes after begin is explicitly rejected with %s',
    async (code) => {
      const original = mocks.invoke.getMockImplementation()!;
      let rejected = false;
      mocks.invoke.mockImplementation(async (device, channel, args) => {
        if (args[0].actionId === 'management:begin' && !rejected) {
          rejected = true;
          throw new Error(`[${code}] Request rejected`);
        }
        return original(device, channel, args);
      });
      render(page());
      fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
      fireEvent.click(await screen.findByText('B installed'));
      await screen.findByText('# Target local content');
      const reads = requests('snapshot').length;
      fireEvent.click(screen.getByRole('switch'));
      await waitFor(() => {
        expect(requests('begin')).toHaveLength(1);
        expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false);
        expect(requests('snapshot').length).toBeGreaterThan(reads);
      });
      fireEvent.click(screen.getByRole('switch'));
      await waitFor(() => expect(requests('begin')).toHaveLength(2));
      expect(requests('begin')[1][2][0].input.operationId).not.toBe(
        requests('begin')[0][2][0].input.operationId,
      );
    },
  );
  it('queries the same receipt after a lost begin response without replaying begin', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:begin') throw new Error('[TIMEOUT] Response lost');
      if (args[0].actionId === 'management:operation')
        return { result: { operationId: args[0].input.operationId, phase: 'succeeded' } };
      return original(device, channel, args);
    });
    const ui = render(page());
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    fireEvent.click(await screen.findByText('B installed'));
    await screen.findByText('# Target local content');
    fireEvent.click(screen.getByRole('switch'));
    await screen.findByText('settings.ghosts.remote.unknown');
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    ui.rerender(page('B', false));
    ui.rerender(page());
    await waitFor(() =>
      expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false),
    );
    expect(requests('begin')).toHaveLength(1);
    expect(requests('operation')[0][2][0].input.operationId).toBe(
      requests('begin')[0][2][0].input.operationId,
    );
  });
  it('keeps offline content visible, disables writes and does not replay', async () => {
    const ui = render(page());
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    fireEvent.click(await screen.findByText('B installed'));
    await screen.findByText('# Target local content');
    ui.rerender(page('B', false));
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('# Target local content')).toBeTruthy();
    expect(requests('begin')).toHaveLength(0);
  });
  it('discards old computer responses and does not read hidden targets', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    mocks.invoke.mockImplementation((device, channel, args) =>
      device === 'B' && args[0].actionId === 'management:snapshot'
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(device, channel, args),
    );
    const ui = render(page('B', true, false));
    expect(mocks.invoke).not.toHaveBeenCalled();
    ui.rerender(page());
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    ui.rerender(page('C'));
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    await screen.findByText('C installed');
    await act(async () => finish({ result: snapshot('Late B'), effects: [] }));
    expect(screen.queryByText('Late B installed')).toBeNull();
  });
  it('keeps older Hosts readable without falling back to this computer', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((device, channel, args) =>
      channel.endsWith(':manifest')
        ? { collections: [{ id: 'skills', actions: [{ id: 'management:snapshot' }] }] }
        : original(device, channel, args),
    );
    render(page());
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    await screen.findByText('B installed');
    expect(screen.getByText('skillhub.remote.unsupported')).toBeTruthy();
    expect(requests('catalog')).toHaveLength(0);
    expect(mocks.localScan).not.toHaveBeenCalled();
    expect(mocks.localInstall).not.toHaveBeenCalled();
  });
});

describe('remote market update retries', () => {
  const updateButton = () => screen.getByRole('button', { name: 'skillhub.marketCard.updateAvailable' });
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  async function setup() {
    const state = {
      version: '1.0.0',
      latest: '2.0.0',
      revision: 'r1',
      readSnapshot: async () => {},
      loseQueries: false,
    };
    const finish = Promise.withResolvers<void>();
    const apply = vi.fn<RemoteSkillsDeps<string>['mutate']>(async (_kind, _record, item) => {
      if (apply.mock.calls.length === 1) await finish.promise;
      state.version = item!.version;
      state.revision = 'r' + (apply.mock.calls.length + 1);
    });
    const original = mocks.invoke.getMockImplementation()!;
    const manager = new RemoteSkillsManagement<string>({
      capture: () => ({ current: () => true, visible: () => true }),
      scan: async () => [{
        target: 'fixture',
        view: {
          ...snapshot('B').items[0],
          kind: 'skill',
          scope: 'global',
          market: { name: 'public-skill', catalogScope: 'market' },
          version: state.version,
          revision: state.revision,
        },
      }],
      market: async () => ({ items: [], nextCursor: null }),
      latest: async (name, catalogScope) => ({
        name, catalogScope, version: state.latest, displayName: name, description: '',
      }),
      detail: async () => '# Target local content',
      mutate: apply,
    }).provider();
    const invoke = (device: string, request: RemoteActionInvokeRequest) =>
      manager.invoke!({ controllerDeviceId: device }, request);
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      const request: RemoteActionInvokeRequest = args[0];
      if (request.actionId === 'management:snapshot') await state.readSnapshot();
      if (request.actionId === 'management:operation' && state.loseQueries)
        throw new Error('[DEVICE_LINK_TIMEOUT] Response lost');
      if (request.actionId === 'management:catalog') {
        const response = await original(device, channel, args);
        if (request.input?.method === 'info')
          response.result.info.latestVersion = state.latest;
        return response;
      }
      if (['management:snapshot', 'management:begin', 'management:operation', 'management:cancel'].includes(request.actionId))
        return JSON.parse(JSON.stringify(await invoke(device, request)));
      return original(device, channel, args);
    });
    mocks.confirm.mockImplementation(async (device, operationId) => {
      const begin = requests('begin').find((call) => call[2][0].input.operationId === operationId);
      const request = begin![2][0] as RemoteActionInvokeRequest;
      const answer = (action: string, input: Record<string, unknown>) =>
        invoke(device, { ...request, actionId: 'management:' + action, input });
      const receipt = (await answer('operation', { operationId })).result as RemoteSkillReceipt;
      return (await answer('answer', {
        operationId, requestId: receipt.confirmation!.requestId, accepted: true,
      })).result;
    });

    const ui = render(page());
    fireEvent.click(await screen.findByText('Public skill'));
    await screen.findByRole('button', { name: 'skillhub.marketCard.updateAvailable' });
    vi.useFakeTimers();
    fireEvent.click(updateButton());
    await advance(0);
    expect(requests('begin')).toHaveLength(1);
    const firstBegin = mocks.invoke.mock.calls.indexOf(requests('begin')[0]);
    await expect(mocks.invoke.mock.results[firstBegin].value).resolves.toMatchObject({ result: { phase: 'confirmation' } });
    await advance(0);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    return { state, finish, apply, ui };
  }

  const unreadable = async () => { throw new Error('[DEVICE_LINK_TIMEOUT] Cannot read installed skills'); };

  it.each(['late', 'normal'])(
    'does not repeat a %s successful update when the retry refresh recovers',
    async (completion) => {
      const { state, finish, apply } = await setup();
      if (completion === 'late') {
        state.loseQueries = true;
        await advance(160_000);
        expect(screen.getByText('skillhub.remote.unconfirmed')).toBeTruthy();
      }
      state.readSnapshot = unreadable;
      state.loseQueries = false;
      finish.resolve();
      await advance(completion === 'late' ? 16_000 : 4_000);
      expect(state.version).toBe('2.0.0');
      expect(screen.getByText('skillhub.remote.readFailed')).toBeTruthy();
      expect(toast.success).toHaveBeenCalledTimes(1);

      state.readSnapshot = async () => {};
      fireEvent.click(updateButton());
      await advance(0);
      expect(screen.queryByText('skillhub.remote.readFailed')).toBeNull();
      expect(screen.queryByRole('button', { name: 'skillhub.marketCard.updateAvailable' })).toBeNull();
      expect({
        begins: requests('begin').length,
        confirmations: mocks.confirm.mock.calls.length,
        installs: apply.mock.calls.length,
      }).toEqual({ begins: 1, confirmations: 1, installs: 1 });
      expect(toast.success).toHaveBeenCalledTimes(1);
    },
  );

  async function settleWhileUnreadable(state: Awaited<ReturnType<typeof setup>>['state'], finish: Awaited<ReturnType<typeof setup>>['finish']) {
    state.loseQueries = true;
    await advance(160_000);
    state.readSnapshot = unreadable;
    state.loseQueries = false;
    finish.resolve();
    await advance(16_000);
    expect(screen.getByText('skillhub.remote.readFailed')).toBeTruthy();
  }

  async function reopenMarketDetail() {
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.backToSkillhub' }));
    await advance(0);
    fireEvent.click(screen.getByText('Public skill'));
    await advance(0);
  }

  it('sends the newer market version instead of reconciling it as the earlier update', async () => {
    const { state, finish, apply } = await setup();
    await settleWhileUnreadable(state, finish);
    state.latest = '3.0.0';
    await reopenMarketDetail();
    state.readSnapshot = async () => {};
    fireEvent.click(updateButton());
    await advance(0);
    expect(requests('begin')).toHaveLength(2);
    expect(requests('begin').at(-1)?.[2][0].input).toMatchObject({ version: '3.0.0', expectedRevision: 'r2' });
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(state.version).toBe('3.0.0');
  });

  it('allows updating again after the reconciled copy is rolled back', async () => {
    const { state, finish, apply } = await setup();
    await settleWhileUnreadable(state, finish);
    state.readSnapshot = async () => {};
    await advance(16_000);
    expect(screen.queryByRole('button', { name: 'skillhub.marketCard.updateAvailable' })).toBeNull();

    state.version = '1.0.0';
    state.revision = 'rolled-back';
    fireEvent(window, new Event('focus'));
    await advance(0);
    fireEvent.click(updateButton());
    await advance(0);
    expect(requests('begin')).toHaveLength(2);
    expect(requests('begin').at(-1)?.[2][0].input).toMatchObject({ version: '2.0.0', expectedRevision: 'rolled-back' });
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it.each(['account', 'device'])('updates the new %s without reusing the previous completion', async (boundary) => {
    const { state, finish, apply, ui } = await setup();
    await settleWhileUnreadable(state, finish);
    const oldRead = Promise.withResolvers<void>();
    state.readSnapshot = () => oldRead.promise;
    fireEvent.click(updateButton());
    await advance(0);

    state.readSnapshot = async () => {};
    state.version = '1.0.0';
    state.revision = 'new-target';
    if (boundary === 'account') await act(async () => setDataOwnerGeneration('other'));
    else ui.rerender(page('C'));
    await advance(0);
    fireEvent.click(screen.getByText('Public skill'));
    await advance(0);
    oldRead.resolve();
    await advance(0);
    expect(requests('begin')).toHaveLength(1);

    fireEvent.click(updateButton());
    await advance(0);
    expect(requests('begin')).toHaveLength(2);
    expect(requests('begin').at(-1)?.[0]).toBe(boundary === 'account' ? 'B' : 'C');
    expect(requests('begin').at(-1)?.[2][0].input.expectedRevision).toBe('new-target');
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(2);
  });
});

describe('remote skill operations without a final result', () => {
  type Reply = 'running' | 'succeeded' | 'failed' | Error;
  const lost = () => new Error('[DEVICE_LINK_TIMEOUT] Response lost');
  const missing = () => new Error('[NOT_FOUND] Skill management request is unavailable');
  let reply: Reply;
  let installed: boolean | 'version' | 'scope';

  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const pickProject = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.marketCard.clone' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Target project/ }),
    );
    await advance(0);
  };
  const startInstall = async () => {
    const ui = render(page());
    fireEvent.click(await screen.findByText('Public skill'));
    await screen.findByText('# Published target content');
    vi.useFakeTimers();
    await pickProject();
    expect(requests('begin')).toHaveLength(1);
    return ui;
  };

  beforeEach(() => {
    reply = 'running';
    installed = false;
    mocks.confirm.mockImplementation(async (_device, operationId) => ({
      operationId,
      phase: 'running',
    }));
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      const { actionId, input } = args[0];
      if (actionId === 'management:operation') {
        if (reply instanceof Error) throw reply;
        return { result: { operationId: input.operationId, phase: reply } };
      }
      const response = await original(device, channel, args);
      if (actionId === 'management:snapshot' && installed)
        response.result.items.push({
          ...snapshot(device).items[0],
          id: 'project-copy',
          name: 'public-skill',
          scope: 'project',
          projectId: 'project-b',
          version: installed === 'version' ? '2.0.0' : '1.0.0',
          market: { name: 'public-skill', catalogScope: installed === 'scope' ? 'team' : 'market' },
        });
      return response;
    });
  });

  const releaseAndSucceed = async () => {
    await startInstall();
    reply = lost();
    await advance(160_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    vi.mocked(toast.warning).mockClear();
    installed = true;
    reply = 'succeeded';
  };
  const holdSnapshot = (mode: () => Promise<unknown> | undefined) => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:snapshot') await mode();
      return original(device, channel, args);
    });
  };

  it.each(['visible', 'closed', 'device', 'hidden'])(
    'checks the repeated install when the list returns with the page %s',
    async (pageState) => {
      const ui = await startInstall();
      reply = lost();
      await advance(160_000);
      installed = true;
      reply = 'succeeded';
      const gate = Promise.withResolvers<void>();
      let readable = false;
      holdSnapshot(() => (readable ? gate.promise : Promise.reject(lost())));
      await advance(16_000);
      expect(toast.success).toHaveBeenCalledOnce();
      expect(screen.getByText('skillhub.remote.readFailed')).toBeTruthy();

      installed = false;
      readable = true;
      vi.mocked(toast.warning).mockClear();
      const snapshotsBeforeClick = requests('snapshot').length;
      await pickProject();
      expect(requests('snapshot')).toHaveLength(snapshotsBeforeClick + 1);
      expect(requests('begin')).toHaveLength(1);
      expect(toast.warning).not.toHaveBeenCalled();

      if (pageState === 'closed') ui.unmount();
      if (pageState === 'device') ui.rerender(page('C'));
      if (pageState === 'hidden') ui.rerender(page('B', true, false));
      gate.resolve();
      await advance(0);

      expect(requests('begin')).toHaveLength(1);
      if (pageState === 'visible') {
        expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmedInstall');
      } else {
        expect(toast.warning).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['click', 'poll'])('checks a missing copy after a late success when the list recovers on %s', async (first) => {
    await releaseAndSucceed();
    let readable = false;
    holdSnapshot(() => (readable ? undefined : Promise.reject(lost())));
    await advance(16_000);
    expect(toast.success).toHaveBeenCalledOnce();
    expect(screen.getByText('skillhub.remote.readFailed')).toBeTruthy();
    installed = false;
    readable = true;
    reply = 'running';
    if (first === 'poll') await advance(16_000);
    await pickProject();
    expect(screen.queryByText('skillhub.remote.readFailed')).toBeNull();
    expect(requests('begin')).toHaveLength(1);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmedInstall');
    await pickProject();
    expect(requests('begin')).toHaveLength(2);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('does not send the install again while the list after a late success is unreadable', async () => {
    await releaseAndSucceed();
    let readable = false;
    holdSnapshot(() => (readable ? undefined : Promise.reject(lost())));
    await advance(16_000);
    expect(toast.success).toHaveBeenCalledOnce();
    expect(screen.queryByText('skillhub.remote.unconfirmedUnread')).toBeNull();
    await pickProject();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.readFailed');
    expect(requests('begin')).toHaveLength(1);
    readable = true;
    await advance(16_000);
    const reads = requests('snapshot').length;
    const queries = requests('operation').length;
    await advance(60_000);
    expect(requests('snapshot')).toHaveLength(reads);
    expect(requests('operation')).toHaveLength(queries);
    expect(toast.success).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.marketCard.clone' }));
    await advance(0);
    const project = within(screen.getByRole('dialog')).getByRole('button', {
      name: /Target project/,
    });
    expect(project.hasAttribute('disabled')).toBe(true);
    expect(requests('begin')).toHaveLength(1);
  });

  it('does not send the install again while the list after a late success is loading', async () => {
    await releaseAndSucceed();
    const gate = Promise.withResolvers<void>();
    holdSnapshot(() => gate.promise);
    await advance(16_000);
    await pickProject();
    gate.resolve();
    await advance(0);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.success).toHaveBeenCalledOnce();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(requests('begin')).toHaveLength(1);
  });

  it.each(['readable', 'unreadable'])(
    'does not report an unconfirmed result after a late success: %s',
    async (list) => {
      await startInstall();
      const gate = Promise.withResolvers<void>();
      holdSnapshot(() => gate.promise);
      reply = lost();
      await advance(130_000);
      expect(screen.queryByRole('dialog')).toBeNull();
      installed = true;
      reply = 'succeeded';
      await advance(16_000);
      if (list === 'readable') gate.resolve();
      else gate.reject(lost());
      await advance(0);
      expect(toast.success).toHaveBeenCalledOnce();
      expect(toast.warning).not.toHaveBeenCalled();
      expect(screen.queryByText('skillhub.remote.unconfirmedInstall')).toBeNull();
      expect(screen.queryByText('settings.ghosts.remote.unknown')).toBeNull();
    },
  );

  it.each(['succeeded', 'missing', 'network'])(
    'checks the released operation on a repeat click when it is %s',
    async (state) => {
      await startInstall();
      reply = lost();
      await advance(160_000);
      const firstId = requests('begin')[0]![2][0].input.operationId;
      reply = state === 'succeeded' ? 'succeeded' : state === 'missing' ? missing() : lost();
      const original = mocks.invoke.getMockImplementation()!;
      mocks.invoke.mockImplementation(async (device, channel, args) => {
        if (args[0].actionId === 'management:operation') installed = true;
        return original(device, channel, args);
      });
      await pickProject();
      expect(requests('operation').at(-1)![2][0].input.operationId).toBe(firstId);
      expect(requests('begin')).toHaveLength(1);
    },
  );

  it('keeps a lost begin request pending for two minutes despite missing records', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:begin') throw lost();
      return original(device, channel, args);
    });
    await startInstall();
    reply = missing();
    await advance(120_000);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await advance(20_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(requests('begin')).toHaveLength(1);
  });

  it('keeps waiting through a short failure and reports the recovered result', async () => {
    await startInstall();
    reply = lost();
    await advance(5_000);
    expect(screen.getByRole('dialog')).toBeTruthy();
    reply = 'running';
    await advance(10_000);
    reply = missing();
    await advance(1_300);
    reply = 'running';
    await advance(10_000);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(toast.warning).not.toHaveBeenCalled();
    reply = 'succeeded';
    await advance(1_300);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.success).toHaveBeenCalledOnce();
    expect(requests('begin')).toHaveLength(1);
  });

  it('releases the install after lasting failures and stops polling', async () => {
    await startInstall();
    reply = lost();
    await advance(100_000);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await advance(60_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmedInstall');
    expect(screen.getByText('skillhub.remote.unconfirmedInstall')).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    await advance(16 * 60_000);
    const polls = requests('operation').length;
    expect(polls).toBeLessThan(90);
    await advance(10 * 60_000);
    expect(requests('operation')).toHaveLength(polls);
    expect(requests('begin')).toHaveLength(1);
  });

  it('refreshes and releases once the computer repeatedly no longer knows the operation', async () => {
    await startInstall();
    const reads = requests('snapshot').length;
    installed = true;
    reply = missing();
    await advance(10_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests('snapshot').length).toBeGreaterThan(reads);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmedInstall');
    const polls = requests('operation').length;
    await advance(5 * 60_000);
    expect(requests('operation')).toHaveLength(polls);
    fireEvent.click(screen.getByText('settings.ghosts.remote.retry'));
    await advance(0);
    expect(screen.queryByText('skillhub.remote.unconfirmedInstall')).toBeNull();
  });

  it('says the list is unread when it cannot be refreshed either', async () => {
    await startInstall();
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:snapshot') throw lost();
      return original(device, channel, args);
    });
    reply = lost();
    await advance(160_000);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmedUnread');
  });

  it('shows a result that arrives after the install was released', async () => {
    await startInstall();
    reply = lost();
    await advance(160_000);
    expect(screen.getByText('skillhub.remote.unconfirmedInstall')).toBeTruthy();
    installed = true;
    reply = 'succeeded';
    await advance(16_000);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('skillhub.installPicker.installSuccess');
    expect(screen.queryByText('skillhub.remote.unconfirmedInstall')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.marketCard.clone' }));
    expect(
      within(screen.getByRole('dialog'))
        .getByRole('button', { name: /Target project/ })
        .hasAttribute('disabled'),
    ).toBe(true);
    expect(requests('begin')).toHaveLength(1);
  });

  it('reattaches to the released install instead of starting it twice', async () => {
    await startInstall();
    reply = lost();
    await advance(160_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    await pickProject();
    expect(requests('begin')).toHaveLength(1);
    expect(toast.warning).toHaveBeenLastCalledWith('skillhub.remote.unconfirmedUnread');
    expect(screen.queryByRole('dialog')).toBeNull();
    reply = 'running';
    await pickProject();
    expect(requests('begin')).toHaveLength(1);
    reply = 'succeeded';
    await advance(1_300);
    expect(toast.success).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests('begin')).toHaveLength(1);
  });

  it('starts a new install only after the earlier one is known to be gone', async () => {
    await startInstall();
    reply = lost();
    await advance(160_000);
    reply = missing();
    await pickProject();
    expect(requests('begin')).toHaveLength(2);
  });

  it('does not take an unconfirmed request for a rejected one', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:begin') throw lost();
      return original(device, channel, args);
    });
    render(page());
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    fireEvent.click(await screen.findByText('B installed'));
    await screen.findByText('# Target local content');
    vi.useFakeTimers();
    reply = missing();
    fireEvent.click(screen.getByRole('switch'));
    await advance(30_000);
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    await advance(130_000);
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmed');
    expect(toast.error).not.toHaveBeenCalled();
    expect(requests('begin')).toHaveLength(1);
  });

  it('keeps waiting while the other computer is only offline', async () => {
    const ui = await startInstall();
    reply = new Error('[DEVICE_LINK_DEVICE_OFFLINE] Device offline');
    await advance(5 * 60_000);
    expect(screen.getByRole('dialog')).toBeTruthy();
    ui.rerender(page('B', false));
    const polls = requests('operation').length;
    await advance(5 * 60_000);
    expect(requests('operation')).toHaveLength(polls);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(toast.warning).not.toHaveBeenCalled();
    reply = 'succeeded';
    ui.rerender(page());
    await advance(1_300);
    expect(toast.success).toHaveBeenCalledOnce();
    expect(requests('begin')).toHaveLength(1);
  });

  it('closes the install sixteen minutes after it started even while the computer stays offline', async () => {
    const ui = await startInstall();
    reply = new Error('[DEVICE_LINK_DEVICE_OFFLINE] Device offline');
    await advance(5 * 60_000);
    ui.rerender(page('B', false));
    const polls = requests('operation').length;
    const snapshots = requests('snapshot').length;
    await advance(10 * 60_000);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await advance(61_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmedUnread');
    expect(toast.error).not.toHaveBeenCalled();
    expect(requests('operation')).toHaveLength(polls);
    expect(requests('snapshot')).toHaveLength(snapshots);
    reply = 'succeeded';
    ui.rerender(page());
    await advance(60_000);
    expect(requests('snapshot').length).toBeGreaterThan(snapshots);
    expect(screen.getByText('skillhub.remote.unconfirmedInstall')).toBeTruthy();
    expect(requests('operation')).toHaveLength(polls);
    expect(requests('begin')).toHaveLength(1);
  });

  const goOffline = (ui: ReturnType<typeof render>) => {
    const armed = vi.spyOn(globalThis, 'setTimeout');
    ui.rerender(page('B', false));
    const index = armed.mock.calls.findIndex(([, delay]) => Number(delay) > 10 * 60_000);
    const deadline = armed.mock.results[index]?.value;
    armed.mockRestore();
    expect(deadline).toBeDefined();
    return deadline;
  };

  it.each([
    ['online', 'skillhub.remote.unconfirmedInstall'],
    ['offline', 'skillhub.remote.unconfirmedUnread'],
  ])(
    'keeps the original sixteen-minute limit after a reconnect and ends while %s',
    async (ending, warning) => {
      const ui = await startInstall();
      reply = new Error('[DEVICE_LINK_DEVICE_OFFLINE] Device offline');
      await advance(2 * 60_000);
      const deadline = goOffline(ui);
      await advance(3 * 60_000);
      const polls = requests('operation').length;
      reply = 'running';
      const cleared = vi.spyOn(globalThis, 'clearTimeout');
      ui.rerender(page());
      expect(cleared).toHaveBeenCalledWith(deadline);
      cleared.mockRestore();
      await advance(60_000);
      expect(requests('operation').length).toBeGreaterThan(polls);
      if (ending === 'offline') ui.rerender(page('B', false));
      await advance(9 * 60_000);
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(toast.warning).not.toHaveBeenCalled();
      await advance(62_000);
      expect(screen.queryByRole('dialog')).toBeNull();
      await advance(10 * 60_000);
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(warning);
      expect(toast.error).not.toHaveBeenCalled();
      expect(requests('begin')).toHaveLength(1);
    },
  );

  it.each(['succeeded', 'closed'])(
    'cancels the offline deadline once the install has %s',
    async (ending) => {
      const ui = await startInstall();
      const deadline = goOffline(ui);
      const cleared = vi.spyOn(globalThis, 'clearTimeout');
      if (ending === 'closed') ui.unmount();
      else {
        reply = 'succeeded';
        ui.rerender(page());
        await advance(2_000);
        expect(toast.success).toHaveBeenCalledOnce();
      }
      expect(cleared).toHaveBeenCalledWith(deadline);
      cleared.mockRestore();
      await advance(20 * 60_000);
      expect(toast.warning).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it('stays quiet when a reply already on its way reports success after going offline', async () => {
    const ui = await startInstall();
    let answer: (() => void) | undefined;
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      if (args[0].actionId === 'management:operation')
        await new Promise<void>((resolve) => (answer = resolve));
      return original(device, channel, args);
    });
    await advance(1_300);
    expect(answer).toBeDefined();
    ui.rerender(page('B', false));
    reply = 'succeeded';
    await act(async () => answer!());
    await advance(20 * 60_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast.success).toHaveBeenCalledOnce();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  const holdFirstSnapshot = () => {
    const gate = Promise.withResolvers<void>();
    let held = false;
    holdSnapshot(() => {
      if (held) return undefined;
      held = true;
      return gate.promise;
    });
    return gate;
  };
  const openUninstallDetail = async () => {
    const list = { removed: false, revision: 'r1' };
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (device, channel, args) => {
      const response = await original(device, channel, args);
      if (args[0].actionId === 'management:snapshot') {
        const { market: _market, version: _version, ...local } = snapshot(device).items[0];
        response.result.items = [
          ...(list.removed ? [] : [{ ...local, revision: list.revision }]),
          { ...local, id: 'other-instance', name: 'B other' },
        ];
      }
      return response;
    });
    const ui = render(page());
    fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
    fireEvent.click(await screen.findByText('B installed'));
    await screen.findByText('# Target local content');
    vi.useFakeTimers();
    return { list, ui };
  };
  const clickUninstall = async () => {
    fireEvent.keyDown(screen.getByRole('button', { name: 'skillhub.management.moreLabel' }), {
      key: 'Enter',
    });
    await advance(0);
    fireEvent.click(screen.getByRole('menuitem', { name: 'skillhub.detail.uninstall' }));
    await advance(0);
  };
  const startUninstall = async () => {
    const result = await openUninstallDetail();
    await clickUninstall();
    expect(requests('begin')).toHaveLength(1);
    return result;
  };
  const listShown = () => !!screen.queryByRole('radio', { name: 'skillhub.home.local' });

  it('clears the unknown notice when a repeat click confirms during the first refresh', async () => {
    await startInstall();
    const gate = holdFirstSnapshot();
    reply = lost();
    await advance(130_000);
    expect(screen.getByText('settings.ghosts.remote.unknown')).toBeTruthy();
    installed = true;
    reply = 'succeeded';
    await pickProject();
    expect(screen.queryByText('settings.ghosts.remote.unknown')).toBeNull();
    gate.resolve();
    await advance(0);
    expect(screen.queryByText('settings.ghosts.remote.unknown')).toBeNull();
    expect(screen.queryByText('settings.ghosts.remote.retry')).toBeNull();
    expect(requests('begin')).toHaveLength(1);
  });

  it('clears the unknown notice when the operation is forgotten during the first refresh', async () => {
    await startInstall();
    const gate = holdFirstSnapshot();
    reply = lost();
    await advance(130_000);
    reply = missing();
    for (let click = 0; click < 3; click++) {
      fireEvent.click(screen.getByText('settings.ghosts.remote.retry'));
      await advance(0);
    }
    gate.resolve();
    await advance(0);
    expect(screen.queryByText('settings.ghosts.remote.unknown')).toBeNull();
  });

  it.each(['waiting', 'released'])(
    'returns to the list when a %s uninstall succeeds',
    async (state) => {
      const { list } = await startUninstall();
      if (state === 'released') {
        reply = lost();
        await advance(160_000);
        expect(listShown()).toBe(false);
      }
      list.removed = true;
      reply = 'succeeded';
      await advance(16_000);
      expect(toast.success).toHaveBeenCalledOnce();
      expect(listShown()).toBe(true);
      expect(screen.queryByText('skillhub.detail.backToSkillhub')).toBeNull();
    },
  );

  it('returns to the list once it can be read again after a late uninstall', async () => {
    const { list } = await startUninstall();
    reply = lost();
    await advance(160_000);
    let readable = false;
    holdSnapshot(() => (readable ? undefined : Promise.reject(lost())));
    list.removed = true;
    reply = 'succeeded';
    await advance(16_000);
    expect(listShown()).toBe(false);
    readable = true;
    await advance(16_000);
    expect(listShown()).toBe(true);
  });

  it.each(['waiting', 'released'])(
    'leaves another open item alone when a %s uninstall succeeds',
    async (state) => {
      const { list } = await startUninstall();
      if (state === 'released') {
        reply = lost();
        await advance(160_000);
      }
      fireEvent.click(screen.getByText('B other'));
      await advance(0);
      list.removed = true;
      reply = 'succeeded';
      await advance(16_000);
      expect(toast.success).toHaveBeenCalledOnce();
      expect(listShown()).toBe(false);
      expect(screen.getByText('# Target local content')).toBeTruthy();
    },
  );

  it('keeps a local detail and freezes its actions during a partial read without an uninstall', async () => {
    const { list } = await openUninstallDetail();
    list.removed = true;
    fireEvent(window, new Event('focus'));
    await advance(0);
    expect(listShown()).toBe(false);
    expect(screen.getByText('# Target local content')).toBeTruthy();
    expect(screen.getByRole('switch')).toHaveProperty('disabled', true);
    expect(requests('begin')).toHaveLength(0);

    list.removed = false;
    list.revision = 'r2';
    fireEvent(window, new Event('focus'));
    await advance(0);
    expect(screen.getByText('# Target local content')).toBeTruthy();
    expect(screen.getByRole('switch')).toHaveProperty('disabled', false);
    expect(requests('read-file').at(-1)?.[2][0].input.expectedRevision).toBe('r2');
  });

  it('keeps the detail while a running uninstall is missing from one snapshot and then returns', async () => {
    const { list } = await startUninstall();
    list.removed = true;
    fireEvent(window, new Event('focus'));
    await advance(0);
    expect(listShown()).toBe(false);
    expect(screen.getByText('# Target local content')).toBeTruthy();
    expect(screen.getByRole('switch')).toHaveProperty('disabled', true);

    list.removed = false;
    fireEvent(window, new Event('focus'));
    await advance(0);
    expect(listShown()).toBe(false);
    expect(screen.getByText('# Target local content')).toBeTruthy();
    expect(requests('begin')).toHaveLength(1);
  });

  it.each(['receipt first', 'snapshot first'])(
    'closes only after both the uninstall receipt and the missing item arrive: %s',
    async (order) => {
      const { list } = await startUninstall();
      if (order === 'receipt first') {
        reply = 'succeeded';
        await advance(2_000);
        expect(toast.success).toHaveBeenCalledOnce();
      } else {
        list.removed = true;
        fireEvent(window, new Event('focus'));
        await advance(0);
        expect(toast.success).not.toHaveBeenCalled();
      }
      expect(listShown()).toBe(false);
      expect(screen.getByText('# Target local content')).toBeTruthy();
      if (order === 'receipt first') {
        list.removed = true;
        fireEvent(window, new Event('focus'));
      } else {
        reply = 'succeeded';
      }
      await advance(2_000);
      expect(listShown()).toBe(true);
      expect(toast.success).toHaveBeenCalledOnce();
    },
  );

  it('keeps the detail until a post-confirmation read can distinguish a new revision', async () => {
    const { list } = await startUninstall();
    list.removed = true;
    fireEvent(window, new Event('focus'));
    await advance(0);

    let readable = false;
    holdSnapshot(() => (readable ? undefined : Promise.reject(lost())));
    reply = 'succeeded';
    await advance(2_000);
    expect(toast.success).toHaveBeenCalledOnce();
    expect(listShown()).toBe(false);
    expect(screen.getByText('# Target local content')).toBeTruthy();

    list.removed = false;
    list.revision = 'r2';
    readable = true;
    await advance(16_000);
    expect(listShown()).toBe(false);
    expect(screen.getByRole('switch')).toHaveProperty('disabled', false);
    expect(requests('read-file').at(-1)?.[2][0].input.expectedRevision).toBe('r2');

    list.removed = true;
    fireEvent(window, new Event('focus'));
    await advance(0);
    expect(listShown()).toBe(false);
    expect(screen.getByText('# Target local content')).toBeTruthy();
    expect(screen.getByRole('switch')).toHaveProperty('disabled', true);
  });

  it.each(['device', 'account'])(
    'ignores an uninstall confirmation from the previous %s',
    async (changed) => {
      const { list, ui } = await startUninstall();
      const oldId = requests('begin')[0]![2][0].input.operationId;
      const gate = Promise.withResolvers<void>();
      const original = mocks.invoke.getMockImplementation()!;
      mocks.invoke.mockImplementation(async (device, channel, args) => {
        if (args[0].actionId === 'management:operation' && args[0].input.operationId === oldId)
          await gate.promise;
        return original(device, channel, args);
      });
      await advance(1_300);
      expect(requests('operation')).toHaveLength(1);
      list.removed = true;
      if (changed === 'account') act(() => setDataOwnerGeneration('another-owner'));
      else ui.rerender(page('C'));
      expect(listShown()).toBe(true);
      await advance(0);
      fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.local' }));
      fireEvent.click(screen.getByText('B other'));
      await advance(0);
      reply = 'succeeded';
      gate.resolve();
      await advance(0);
      expect(listShown()).toBe(false);
      expect(screen.getByText('# Target local content')).toBeTruthy();
      expect(toast.success).not.toHaveBeenCalled();
      expect(requests('begin')).toHaveLength(1);
    },
  );

  it('shows the new revision before allowing another uninstall of the same item', async () => {
    const { list } = await startUninstall();
    reply = lost();
    await advance(160_000);
    vi.mocked(toast.warning).mockClear();
    list.revision = 'r2';
    reply = 'succeeded';
    await clickUninstall();
    expect(requests('begin')).toHaveLength(1);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(listShown()).toBe(false);
    expect(requests('read-file').at(-1)?.[2][0].input.expectedRevision).toBe('r2');

    reply = 'running';
    await clickUninstall();
    expect(requests('begin')).toHaveLength(2);
    expect(requests('begin').at(-1)?.[2][0].input.expectedRevision).toBe('r2');
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
  });

  it.each([false, 'version', 'scope'] as const)(
    'consumes earlier install success on the click with a mismatched copy: %s',
    async (copy) => {
      await startInstall();
      reply = lost();
      await advance(160_000);
      vi.mocked(toast.warning).mockClear();
      installed = copy;
      reply = 'succeeded';
      await pickProject();
      expect(requests('begin')).toHaveLength(1);
      expect(mocks.confirm).toHaveBeenCalledTimes(1);
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith('skillhub.remote.unconfirmedInstall');
      expect(toast.success).not.toHaveBeenCalled();

      if (copy === 'version') {
        fireEvent.click(screen.getByRole('button', { name: 'skillhub.marketCard.clone' }));
        await advance(0);
        expect(within(screen.getByRole('dialog')).getByRole('button', { name: /Target project/ }))
          .toHaveProperty('disabled', true);
        installed = false;
        fireEvent(window, new Event('focus'));
        await advance(0);
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Target project/ }));
        await advance(0);
      } else {
        await pickProject();
      }
      expect(requests('begin')).toHaveLength(2);
      expect(mocks.confirm).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['waiting', 'released'])('stops polling after closing a %s install', async (state) => {
    const ui = await startInstall();
    reply = lost();
    await advance(state === 'released' ? 160_000 : 5_000);
    const polls = requests('operation').length;
    ui.unmount();
    reply = 'succeeded';
    await advance(5 * 60_000);
    expect(requests('operation')).toHaveLength(polls);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
