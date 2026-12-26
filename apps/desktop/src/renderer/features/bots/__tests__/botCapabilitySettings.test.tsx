// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../botStore';

const h = vi.hoisted(() => ({
  offLocal: vi.fn(),
  offPush: vi.fn(),
  offMcp: vi.fn(),
  list: vi.fn(async () => ({ agentKind: 'pi', servers: [] })),
  session: vi.fn(async (): Promise<{ agentKind: string; workingDir?: string }> => ({ agentKind: 'pi' })),
  setEnabled: vi.fn(async () => {}),
  confirm: vi.fn(async () => true),
  skillPage: null as null | { view: { type: string; editing?: boolean }; onView: (view: unknown) => void;
    editorDirtyRef?: { current: (() => boolean) | null } },
}));
vi.mock('../botPronounContext', () => ({ useBotTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }) }));
vi.mock('../botStore', () => ({
  getEffectiveBotModelChain: () => [],
  subscribeBotGlobalModel: () => () => {},
}));
vi.mock('@/lib/sessionService', () => ({ get: h.session }));
vi.mock('../BotSkillPage', () => ({ BotSkillPage: (props: NonNullable<typeof h.skillPage>) => { h.skillPage = props; return null; } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: h.confirm }) }));
vi.mock('@/components/ui/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/sessionsBus', () => ({ onPatch: () => h.offLocal }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  subscribeDataOwnerGeneration: () => () => {},
  getDataOwnerGeneration: () => 1,
  isDataOwnerGenerationCurrent: () => true,
  isDataOwnerPushCurrent: () => true,
}));
import { BotCapabilitySettings } from '../BotCapabilitySettings';
import { BotSettingsTargetContext, type BotSettingsTarget } from '../botSettingsTarget';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('controlled capability page lifetime', () => {
  it('unsubscribes when hidden and loads afresh when reopened', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: {
          listSkills: async () => [{ slug: 'weekly-report', name: '整理工作周报', enabled: true }],
          skills: { setEnabled: h.setEnabled },
        } },
        maker: {
          onMcpChanged: () => h.offMcp,
          listCustomMcpServers: h.list,
          listAgentSkills: async () => ({ success: true, skills: [] }),
          plugins: { list: async () => [] },
        },
      },
    });
    const bot = { id: 'bot-1', canonicalSessionId: 's1' } as BotProfile;
    const capabilities = {
      modelChain: [],
      modelChainOverride: null,
      mcpServers: [],
      toolsets: [],
    } as unknown as BotProfile['capabilities'];
    const props = { bot, capabilities, skills: [], onChange: vi.fn() };
    const view = render(<BotCapabilitySettings {...props} expanded />);
    await waitFor(() => expect(h.list).toHaveBeenCalledOnce());
    await waitFor(() => expect(view.getByText('整理工作周报')).toBeTruthy());
    const checkbox = view.getByRole('switch', { name: '整理工作周报' }) as HTMLButtonElement;
    expect(checkbox.getAttribute('aria-checked') === 'true').toBe(true);
    fireEvent.click(checkbox);
    await waitFor(() => expect(h.setEnabled).toHaveBeenCalledExactlyOnceWith('bot-1', 'weekly-report', false));
    view.rerender(<BotCapabilitySettings {...props} expanded={false} />);
    expect(h.offLocal).toHaveBeenCalledOnce();
    expect(h.offPush).toHaveBeenCalledOnce();
    expect(h.offMcp).toHaveBeenCalledOnce();
    expect(view.getByTestId('bot-capability-editor').hasAttribute('open')).toBe(false);
    view.rerender(<BotCapabilitySettings {...props} expanded />);
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
  });
});

it('shows the name, not the internal id, of a kept reference this computer does not have', async () => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
      maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list, listAgentSkills: async () => ({ success: true, skills: [] }), plugins: { list: async () => [] } },
    },
  });
  const bot = { id: 'bot-1', canonicalSessionId: 's1' } as BotProfile;
  const capabilities = { modelChain: [], modelChainOverride: null, mcpMode: 'allowlist', mcpServers: ['mcp_9f3a', 'mcp_unnamed'],
    mcpServerNames: { mcp_9f3a: '公司知识库' }, toolsets: [] } as unknown as BotProfile['capabilities'];
  const view = render(<BotCapabilitySettings bot={bot} capabilities={capabilities} skills={[]} onChange={vi.fn()} expanded />);
  expect(await view.findByText('公司知识库')).toBeTruthy();
  expect(view.queryByText('mcp_9f3a')).toBeNull();
  expect(view.getByText('mcp_unnamed')).toBeTruthy();
  expect(view.getAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(2);
});

it.each([
  { enabled: true, runtimeStatus: 'discovered', firstEnabled: false, firstStatus: 'discovered' },
  { enabled: false, runtimeStatus: 'discovered', firstEnabled: true, firstStatus: 'discovered' },
  { enabled: true, runtimeStatus: 'discovered', firstEnabled: true, firstStatus: 'failed' },
  { enabled: true, runtimeStatus: 'failed', firstEnabled: true, firstStatus: 'discovered' },
])('uses the runtime winner for duplicate skill state: $enabled/$runtimeStatus', async ({ enabled, runtimeStatus, firstEnabled, firstStatus }) => {
  const discovered = [
    { name: 'agent-ops', path: '/home/.agents/skills/agent-ops/SKILL.md', scope: 'repo',
      description: 'First source description', enabled: firstEnabled, runtimeStatus: firstStatus },
    { name: 'agent-ops', path: '/home/.agents/skills/agent-ops/SKILL.md', scope: 'user',
      description: 'Runtime winner description', enabled, runtimeStatus },
    { name: 'unique-skill', path: '/project/.pi/skills/unique-skill/SKILL.md', enabled: true },
  ];
  const listAgentSkills = vi.fn(async () => ({ success: true, skills: discovered }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list,
      listAgentSkills, plugins: { list: async () => [] } },
  } });
  const onChange = vi.fn();
  const view = render(<BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={onChange} />);

  await waitFor(() => expect(view.getAllByRole('switch', { name: 'agent-ops' })).toHaveLength(1));
  const checkbox = view.getByRole('switch', { name: 'agent-ops' }) as HTMLButtonElement;
  const available = enabled && runtimeStatus !== 'failed';
  expect(checkbox.disabled).toBe(!available);
  expect(view.getByText('Runtime winner description')).toBeTruthy();
  expect(view.queryByText('First source description')).toBeNull();
  expect(view.getByRole('switch', { name: 'unique-skill' })).toBeTruthy();
  if (available) {
    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('skill', ['agent-ops']);
  }
  expect(discovered).toHaveLength(3);
  expect(listAgentSkills).toHaveBeenCalledOnce();
});


it('shows inherited tools as selected and preserves the others when one is explicitly removed', async () => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list,
      listAgentSkills: async () => ({ success: true, skills: [] }),
      plugins: { list: async () => [
        { id: 'docs', name: 'Documents', available: true },
        { id: 'collab', name: 'Orca', available: true },
      ] },
    },
  } });
  const onChange = vi.fn();
  const view = render(<BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [],
      toolsetMode: 'inherit', mcpMode: 'inherit' } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={onChange} />);
  await waitFor(() => expect(view.getByText('Documents')).toBeTruthy());
  const checkbox = (name: string) => view.getByRole('switch', { name }) as HTMLButtonElement;
  expect(checkbox('Documents').getAttribute('aria-checked') === 'true').toBe(true);
  expect(checkbox('Orca').getAttribute('aria-checked') === 'true').toBe(true);
  fireEvent.click(checkbox('Documents'));
  expect(onChange).toHaveBeenCalledWith('toolset', ['collab']);
});

it.each(['mcp', 'toolset'] as const)('preserves inherited %s tools until its failed catalog is retried', async (kind) => {
  let recovered = false;
  const entries = [
    { id: 'saved', name: 'Saved capability', available: true },
    { id: 'inherited', name: 'Other inherited capability', available: true },
  ];
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: {
      onMcpChanged: () => h.offMcp,
      listCustomMcpServers: async () => {
        if (kind === 'mcp' && !recovered) throw new Error('MCP catalog unavailable');
        return { agentKind: 'pi', servers: kind === 'mcp' ? entries : [] };
      },
      listAgentSkills: async () => ({ success: true, skills: [] }),
      plugins: { list: async () => {
        if (kind === 'toolset' && !recovered) throw new Error('Tool catalog unavailable');
        return kind === 'toolset' ? entries : [];
      } },
    },
  } });
  const onChange = vi.fn();
  const view = render(<BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null,
      mcpServers: kind === 'mcp' ? ['saved'] : [], toolsets: kind === 'toolset' ? ['saved'] : [],
      toolsetMode: 'inherit', mcpMode: 'inherit' } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={onChange} />);
  const saved = () => view.getByRole('switch', { name: /saved/ }) as HTMLInputElement;
  expect(saved().disabled).toBe(true);
  await waitFor(() => expect(view.getByRole('button', { name: 'bots.retry' })).toBeTruthy());
  expect(saved().getAttribute('aria-checked') === 'true').toBe(true);
  expect(saved().disabled).toBe(true);
  fireEvent.click(saved());
  expect(onChange).not.toHaveBeenCalled();

  recovered = true;
  fireEvent.click(view.getByRole('button', { name: 'bots.retry' }));
  await waitFor(() => expect(view.getByText('Other inherited capability')).toBeTruthy());
  const loaded = view.getByRole('switch', { name: 'Saved capability' }) as HTMLInputElement;
  expect(loaded.disabled).toBe(false);
  expect((view.getByRole('switch', { name: 'Other inherited capability' }) as HTMLButtonElement).getAttribute('aria-checked') === 'true').toBe(true);
  fireEvent.click(loaded);
  expect(onChange).toHaveBeenCalledExactlyOnceWith(kind, ['inherited']);
});

it.each([
  ['docs', false, 'builtin-tools&section=builtinTools.tool.docs'],
  ['collab', false, 'builtin-tools&section=builtinTools.tool.collab'],
  ['feishu_bot', false, 'builtin-tools&section=builtinTools.tool.feishu_bot'],
  ['feishu_bot', true, 'im-bot&section=imBot.feishu'],
  ['wechat', false, 'builtin-tools&section=builtinTools.tool.wechat'],
  ['wechat', true, 'im-bot&section=imBot.wechat'],
] as const)('opens the unavailable %s tool in its project when enabled=%s', async (id, effectiveEnabled, path) => {
  h.session.mockResolvedValueOnce({ agentKind: 'pi', workingDir: '/example/project' });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list,
      listAgentSkills: async () => ({ success: true, skills: [] }),
      plugins: { list: async () => [{ id, name: id, effectiveEnabled, available: false }] },
    },
  } });
  const onConfigure = vi.fn();
  const onChange = vi.fn();
  const view = render(<BotCapabilitySettings expanded onConfigure={onConfigure}
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [],
      toolsetMode: 'inherit', mcpMode: 'inherit' } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={onChange} />);
  fireEvent.click(await view.findByRole('button', { name: 'bots.capabilities.turnOn' }));
  expect(onConfigure).toHaveBeenCalledExactlyOnceWith('toolset', '/settings?tab=' + path, '/example/project');
  expect(onChange).not.toHaveBeenCalled();
});

it('offers turning on an unavailable tool and keeps tool settings in the group heading', async () => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list,
      listAgentSkills: async () => ({ success: true, skills: [] }),
      plugins: { list: async () => [
        { id: 'browser', name: 'Browser', description: 'Read and operate web pages', available: true },
        { id: 'computer', name: 'Computer', description: 'Use local apps', available: false },
      ] },
    },
  } });
  const onConfigure = vi.fn();
  const view = render(<BotCapabilitySettings expanded onConfigure={onConfigure}
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [],
      toolsetMode: 'inherit', mcpMode: 'inherit' } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={vi.fn()} />);
  await waitFor(() => expect(view.getByRole('switch', { name: 'Browser' })).toBeTruthy());
  const field = view.getByRole('switch', { name: 'Browser' }).closest('fieldset')!;
  expect(field.textContent).toContain('Read and operate web pages');
  fireEvent.click(view.getByRole('button', { name: 'bots.capabilities.turnOn' }));
  expect(onConfigure).toHaveBeenLastCalledWith('toolset', '/settings?tab=computer-use&section=settings.computerUse.directControl.title', null);
  fireEvent.click(view.getByRole('button', { name: 'bots.capabilities.toolSettings' }));
  expect(onConfigure).toHaveBeenLastCalledWith('toolset');
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'web pages' } });
  expect(view.getByRole('switch', { name: 'Browser' })).toBeTruthy();
  expect(view.queryByRole('switch', { name: 'Computer' })).toBeNull();
});

it('invalidates inherited MCP controls when retrying another catalog and the whole reload fails', async () => {
  h.session.mockResolvedValueOnce({ agentKind: 'pi' }).mockRejectedValueOnce(new Error('Session unavailable'));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: async () => ({
      agentKind: 'pi', servers: [{ id: 'saved', name: 'Saved MCP', available: true }],
    }), listAgentSkills: async () => ({ success: true, skills: [] }),
    plugins: { list: async () => { throw new Error('Tool catalog unavailable'); } } },
  } });
  const onChange = vi.fn();
  const view = render(<BotCapabilitySettings expanded bot={{ id: 'bot', canonicalSessionId: 'session' } as BotProfile}
    capabilities={{ modelChain: [], mcpMode: 'inherit', mcpServers: ['saved'], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={onChange} />);
  expect((await view.findByRole('switch', { name: 'Saved MCP' }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(view.getByRole('button', { name: 'bots.retry' }));
  await view.findByRole('button', { name: 'bots.retry' });
  const saved = view.getByRole('switch', { name: 'saved' }) as HTMLButtonElement;
  expect(saved.disabled).toBe(true);
  fireEvent.click(saved);
  expect(onChange).not.toHaveBeenCalled();
});

it('offers no capability selection for a V2 teammate', async () => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: {
      listSkills: async () => [{ slug: 'hand-off', name: 'hand-off', enabled: true }],
    } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list,
      listAgentSkills: async () => ({ success: true, skills: [{ name: 'agent-ops', enabled: true }] }),
      plugins: { list: async () => [{ id: 'browser', name: 'Browser', available: true }] } },
  } });
  const editor = (projectMode?: boolean) => <BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [], projectMode } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={vi.fn()} />;
  const view = render(editor());
  expect(view.getByText('bots.capabilities.intro')).toBeTruthy();
  view.rerender(editor(true));
  expect(view.getByText('bots.capabilities.projectIntro')).toBeTruthy();
  expect(view.queryByText('bots.capabilities.intro')).toBeNull();
  expect(await view.findByRole('switch', { name: 'hand-off' })).toBeTruthy();
  await waitFor(() => expect(h.list).toHaveBeenCalled());
  expect(view.queryByRole('switch', { name: 'Browser' })).toBeNull();
  expect(view.queryByRole('switch', { name: 'agent-ops' })).toBeNull();
  expect(view.queryByText('bots.capabilities.core.name')).toBeNull();
  view.rerender(editor(false));
  expect(view.getByText('bots.capabilities.intro')).toBeTruthy();
  expect(view.queryByText('bots.capabilities.projectIntro')).toBeNull();
});

it('loads learned and local skills for ACP while omitting an unavailable default model chain', async () => {
  h.session.mockResolvedValue({ agentKind: 'acp' });
  const list = vi.fn(async () => ({ agentKind: 'pi', engineKind: 'acp', servers: [] }));
  const listAgentSkills = vi.fn(async (kind: string) => ({ success: true, skills: [{ name: `local-${kind}`, enabled: true }] }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [
      { slug: 'weekly', name: 'Weekly notes', enabled: true },
    ] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: list,
      listAgentSkills, plugins: { list: async () => [] } },
  } });
  const view = render(<BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={vi.fn()} />);

  await waitFor(() => expect(list).toHaveBeenCalledWith({ agentKind: 'acp', botSessionId: 's1' }));
  expect(await view.findByRole('switch', { name: 'local-acp' })).toBeTruthy();
  expect(view.getByRole('switch', { name: 'local-pi' })).toBeTruthy();
  expect(view.queryByRole('alert')).toBeNull();
  expect(view.queryByRole('button', { name: 'bots.retry' })).toBeNull();
  expect(view.getByRole('switch', { name: 'Weekly notes' }).getAttribute('aria-checked')).toBe('true');
});

it('keeps learned skills searchable through a rejected ACP catalog and its retry in project mode', async () => {
  h.session.mockResolvedValueOnce({ agentKind: 'acp' }).mockResolvedValueOnce({ agentKind: 'acp' });
  const recovered = Promise.withResolvers<{ agentKind: string; engineKind: string; servers: never[] }>();
  const list = vi.fn().mockRejectedValueOnce(new Error('[INVALID_PARAMS] Invalid MCP catalog context'))
    .mockReturnValueOnce(recovered.promise);
  const listAgentSkills = vi.fn(async (_kind: string) => ({ success: true, skills: [] }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [
      { slug: 'weekly', name: 'Weekly notes', enabled: true }, { slug: 'daily', name: 'Daily notes', enabled: false },
    ] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: list, listAgentSkills, plugins: { list: async () => [] } },
  } });
  const modelChain = [{ harness: 'acp', model: 'test-model', providerId: 'acp-plugin:example:engine', effort: '', fastMode: false }];
  const view = render(<BotCapabilitySettings expanded bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain, projectMode: true, mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={vi.fn()} />);
  const alert = await view.findByRole('alert');
  expect(alert.textContent).toBe('bots.capabilities.mcpLoadFailed');
  expect(alert.closest('fieldset')?.textContent).toContain('bots.capabilities.mcp');
  expect(list).toHaveBeenCalledWith({ agentKind: 'acp', botSessionId: 's1', modelChain });
  expect(listAgentSkills).not.toHaveBeenCalled();
  expect(view.getByRole('switch', { name: 'Weekly notes' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'daily' } });
  const daily = () => view.getByRole('switch', { name: 'Daily notes' }).getAttribute('aria-checked');
  expect(view.queryByRole('switch', { name: 'Weekly notes' })).toBeNull();
  expect(daily()).toBe('false');
  fireEvent.click(view.getByRole('button', { name: 'bots.retry' }));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(daily()).toBe('false');
  await act(async () => recovered.resolve({ agentKind: 'pi', engineKind: 'acp', servers: [] }));
  expect(view.queryByRole('alert')).toBeNull();
  expect(view.queryByRole('button', { name: 'bots.retry' })).toBeNull();
  expect(listAgentSkills.mock.calls.map(([kind]) => kind)).toEqual(['acp', 'pi']);
  expect(daily()).toBe('false');
  fireEvent.change(view.getByRole('textbox'), { target: { value: '' } });
  expect(view.getByRole('switch', { name: 'Weekly notes' }).getAttribute('aria-checked')).toBe('true');
});

it.each(['teammate', 'route'])('ignores a late catalog failure after switching %s', async (change) => {
  const previous = Promise.withResolvers<never>();
  const list = vi.fn().mockReturnValueOnce(previous.promise).mockResolvedValue({ agentKind: 'pi', servers: [] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: {
      listSkills: vi.fn().mockResolvedValueOnce([{ slug: 'previous', name: 'previous', enabled: true }])
        .mockResolvedValue([{ slug: 'current', name: 'current', enabled: true }]),
    } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: list, listAgentSkills: async () => ({ success: true, skills: [] }),
      plugins: { list: async () => [] } },
  } });
  const page = (key: string) => <BotCapabilitySettings expanded
    bot={{ id: change === 'teammate' ? key : 'bot', canonicalSessionId: change === 'teammate' ? key : 'session' } as BotProfile}
    capabilities={{ modelChain: [{ harness: 'pi', model: change === 'route' ? key : 'model' }],
      projectMode: true, mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={vi.fn()} />;
  const view = render(page('previous'));
  await waitFor(() => expect(list).toHaveBeenCalledOnce());
  view.rerender(page('current'));
  expect(await view.findByRole('switch', { name: 'current' })).toBeTruthy();
  await act(async () => previous.reject(new Error('Old MCP failure')));
  expect(view.queryByRole('alert')).toBeNull();
  expect(view.queryByRole('switch', { name: 'previous' })).toBeNull();
  expect(view.getByRole('switch', { name: 'current' })).toBeTruthy();
});

it('asks before leaving a learned Skill editor with unsaved changes', async () => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: {
      listSkills: async () => [{ slug: 'weekly-report', name: '整理工作周报', enabled: true }],
      skills: { setEnabled: h.setEnabled, read: vi.fn() },
    } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list,
      listAgentSkills: async () => ({ success: true, skills: [] }), plugins: { list: async () => [] } },
  } });
  const backRef: { current: (() => Promise<boolean>) | null } = { current: null };
  const leaveRef: { current: (() => Promise<boolean>) | null } = { current: null };
  const view = render(<BotCapabilitySettings expanded backRef={backRef} leaveRef={leaveRef}
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={vi.fn()} />);
  fireEvent.click(await view.findByText('整理工作周报'));
  await waitFor(() => expect(h.skillPage?.view).toEqual({ type: 'learned', slug: 'weekly-report' }));
  expect(leaveRef.current).toBeNull();
  h.skillPage!.onView({ type: 'learned', slug: 'weekly-report', editing: true });
  await waitFor(() => expect(leaveRef.current).not.toBeNull());
  h.skillPage!.editorDirtyRef!.current = () => true;
  h.confirm.mockResolvedValueOnce(false);
  expect(await backRef.current!()).toBe(true);
  expect(h.skillPage?.view.editing).toBe(true);
  h.confirm.mockResolvedValueOnce(false);
  expect(await leaveRef.current!()).toBe(false);
  expect(await backRef.current!()).toBe(true);
  await waitFor(() => expect(h.skillPage?.view.editing).toBe(false));
  expect(h.confirm).toHaveBeenCalledTimes(3);
});

 it('shows official skills as inherited and keeps personal skills selectable', async () => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: h.list,
      listAgentSkills: async () => ({ success: true, skills: [
        { name: 'PR', cindyOfficial: true, enabled: true },
        { name: 'Disabled official', cindyOfficial: true, enabled: false },
        { name: 'Personal', enabled: true },
        { name: 'PR', enabled: true },
      ] }), plugins: { list: async () => [] },
    },
  } });
  const onChange = vi.fn();
  const view = render(<BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={[]} onChange={onChange} />);
  await waitFor(() => expect(view.getByRole('switch', { name: 'PR' })).toBeTruthy());
  const official = view.getByRole('switch', { name: 'PR' }) as HTMLButtonElement;
  expect(official.disabled).toBe(true);
  expect(official.getAttribute('aria-checked')).toBe('true');
  expect(view.getAllByRole('switch', { name: 'PR' })).toHaveLength(1);
  expect(view.getAllByText('bots.capabilities.officialInherited')).toHaveLength(2);
  expect(view.getByRole('switch', { name: 'Disabled official' }).getAttribute('aria-checked')).toBe('false');
  const personal = view.getByRole('switch', { name: 'Personal' }) as HTMLButtonElement;
  expect(personal.disabled).toBe(false);
  fireEvent.click(personal);
  expect(onChange).toHaveBeenCalledExactlyOnceWith('skill', ['Personal']);
});

it('does not call selected capabilities missing while the remote catalog request fails', async () => {
  let fail = true;
  const load = vi.fn(async () => {
    if (fail) throw new Error('offline');
    return { skill: [], mcp: [], toolset: [] };
  });
  const target = {
    kind: 'remote',
    skills: null,
    useModelDefaults: () => ({ modelChain: [] }),
    capabilities: { load, watch: () => () => {} },
  } as unknown as BotSettingsTarget;
  const onChange = vi.fn();
  const onConfigure = vi.fn();
  const view = render(<BotSettingsTargetContext.Provider value={target}>
    <BotCapabilitySettings expanded onChange={onChange} onConfigure={onConfigure}
      bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
      capabilities={{ modelChain: [], modelChainOverride: null, mcpMode: 'allowlist', toolsetMode: 'allowlist',
        mcpServers: ['saved-mcp'], toolsets: ['saved-tool'] } as unknown as BotProfile['capabilities']}
      skills={['saved-skill']} />
  </BotSettingsTargetContext.Provider>);
  const retry = await view.findByRole('button', { name: 'bots.retry' });
  for (const name of [/saved-skill/, /saved-mcp/, /saved-tool/]) {
    const control = view.getByRole('switch', { name }) as HTMLButtonElement;
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(control.disabled).toBe(false);
  }
  expect(view.queryByText('bots.capabilities.notOnThisComputer')).toBeNull();
  expect(view.queryByText('bots.capabilities.unavailableHint')).toBeNull();
  expect(view.queryByRole('button', { name: 'bots.capabilities.turnOn' })).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledOnce();

  fail = false;
  fireEvent.click(retry);
  await waitFor(() => expect(view.getAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(3));
  expect(load).toHaveBeenCalledTimes(2);
});

it('does not call selected capabilities missing while a remote catalog request is pending', async () => {
  type Catalog = Awaited<ReturnType<BotSettingsTarget['capabilities']['load']>>;
  let request = Promise.withResolvers<Catalog>();
  let refresh = () => {};
  const load = vi.fn(() => request.promise);
  const target = {
    kind: 'remote',
    skills: null,
    useModelDefaults: () => ({ modelChain: [] }),
    capabilities: { load, watch: (_bot: BotProfile, next: () => void) => { refresh = next; return () => {}; } },
  } as unknown as BotSettingsTarget;
  const onChange = vi.fn();
  const view = render(<BotSettingsTargetContext.Provider value={target}>
    <BotCapabilitySettings expanded onChange={onChange}
      bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
      capabilities={{ modelChain: [], modelChainOverride: null, mcpMode: 'allowlist', toolsetMode: 'allowlist',
        mcpServers: ['saved-mcp'], toolsets: ['saved-tool'] } as unknown as BotProfile['capabilities']}
      skills={['saved-skill']} />
  </BotSettingsTargetContext.Provider>);
  const missing = () => view.queryAllByText('bots.capabilities.notOnThisComputer');
  const expectPending = (phase: string, calls: number) => {
    expect(view.getByText('bots.capabilities.loading')).toBeTruthy();
    expect.soft(missing(), phase).toHaveLength(0);
    for (const name of [/saved-skill/, /saved-mcp/, /saved-tool/]) {
      const control = view.getByRole('switch', { name }) as HTMLButtonElement;
      expect(control.getAttribute('aria-checked')).toBe('true');
      expect(control.disabled).toBe(false);
    }
    expect(load).toHaveBeenCalledTimes(calls);
  };

  expectPending('initial load', 1);
  await act(async () => request.reject(new Error('offline')));

  request = Promise.withResolvers<Catalog>();
  fireEvent.click(view.getByRole('button', { name: 'bots.retry' }));
  expectPending('retry', 2);
  await act(async () => request.resolve({ skill: [], mcp: [], toolset: [] }));
  expect(missing()).toHaveLength(3);

  request = Promise.withResolvers<Catalog>();
  act(() => refresh());
  expectPending('pushed refresh', 3);
  await act(async () => request.resolve({ skill: [], mcp: [], toolset: [] }));
  expect(missing()).toHaveLength(3);
  expect(onChange).not.toHaveBeenCalled();
});

it('does not call selected capabilities missing while the local catalog request is pending', async () => {
  h.session.mockResolvedValue({ agentKind: 'pi' });
  const pending = Promise.withResolvers<{ agentKind: string; servers: never[] }>();
  const list = vi.fn(() => pending.promise);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: list,
      listAgentSkills: async () => ({ success: true, skills: [] }), plugins: { list: async () => [] } },
  } });
  const view = render(<BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpMode: 'allowlist', toolsetMode: 'allowlist',
      mcpServers: ['saved-mcp'], toolsets: ['saved-tool'] } as unknown as BotProfile['capabilities']}
    skills={['saved-skill']} onChange={vi.fn()} />);
  expect(view.getByText('bots.capabilities.loading')).toBeTruthy();
  expect(view.queryAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(0);
  await act(async () => pending.resolve({ agentKind: 'pi', servers: [] }));
  await waitFor(() => expect(view.getAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(3));
});

it('does not call selected skills missing while the local shared skill catalog is unknown', async () => {
  h.session.mockResolvedValue({ agentKind: 'pi' });
  const listAgentSkills = vi.fn()
    .mockRejectedValueOnce(new Error('Skill catalog unavailable'))
    .mockResolvedValue({ success: true, skills: [] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [
      { slug: 'weekly', name: 'Weekly notes', enabled: true },
    ] } },
    maker: { onMcpChanged: () => h.offMcp, listCustomMcpServers: async () => ({ agentKind: 'pi', servers: [] }),
      listAgentSkills, plugins: { list: async () => [] } },
  } });
  const view = render(<BotCapabilitySettings expanded
    bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
    capabilities={{ modelChain: [], modelChainOverride: null, mcpMode: 'allowlist', toolsetMode: 'allowlist',
      mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
    skills={['saved-skill']} onChange={vi.fn()} />);
  expect(await view.findByRole('switch', { name: 'Weekly notes' })).toBeTruthy();
  expect(view.queryAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(0);
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'bots.retry' })); });
  await waitFor(() => expect(view.getAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(1));
  expect(listAgentSkills).toHaveBeenCalledTimes(2);
});

it.each(['reject', 'failure'] as const)(
  'does not call selected skills missing when one local skill engine fails and another succeeds (%s)',
  async (mode) => {
    h.session.mockResolvedValue({ agentKind: 'pi' });
    const listAgentSkills = vi.fn(async (kind: string) => {
      if (kind === 'acp') {
        if (mode === 'reject') throw new Error('ACP skill catalog unavailable');
        return { success: false, skills: [] };
      }
      return { success: true, skills: [] };
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      localDb: { sessionsPush: { onPatched: () => h.offPush }, bots: { listSkills: async () => [] } },
      maker: { onMcpChanged: () => h.offMcp,
        listCustomMcpServers: async () => ({ agentKind: 'pi', engineKind: 'acp', servers: [] }),
        listAgentSkills, plugins: { list: async () => [] } },
    } });
    const view = render(<BotCapabilitySettings expanded
      bot={{ id: 'bot-1', canonicalSessionId: 's1' } as BotProfile}
      capabilities={{ modelChain: [], modelChainOverride: null, mcpMode: 'allowlist', toolsetMode: 'allowlist',
        mcpServers: [], toolsets: [] } as unknown as BotProfile['capabilities']}
      skills={['acp-only-skill']} onChange={vi.fn()} />);
    const retry = await view.findByRole('button', { name: 'bots.retry' });
    expect(view.queryAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(0);
    expect(listAgentSkills.mock.calls.map(([kind]) => kind).sort()).toEqual(['acp', 'pi']);
    listAgentSkills.mockResolvedValue({ success: true, skills: [] });
    await act(async () => { fireEvent.click(retry); });
    await waitFor(() => expect(view.getAllByText('bots.capabilities.notOnThisComputer')).toHaveLength(1));
    expect(listAgentSkills).toHaveBeenCalledTimes(4);
  },
);
