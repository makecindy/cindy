// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { TaskComposerPet, TaskPetInput } from '../ComposerPetSlot';
import { webcrypto } from 'node:crypto';
import { composerPetApproval, messageActionApproval, type GhostHostUiContribution } from '@cindy/plugin-protocol';
import { MessageActionContext, MessageLayoutContext, MessageSpan, PluginMessageBody, PluginMessageSurface } from '../PluginMessageSurface';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { getApprovedGhostHostUi, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { checkDraftAppend } from '../../../main/mcp-apps/draftAppend';
import { NativePluginUiState } from '../../../main/mcp-apps/nativeState';
import { parsePluginUiUpdates } from '../../../main/mcp-apps/pluginUiInterests';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge';
import type { PluginMessageItem, PluginUiControlState, PluginUiStateChange } from '../../../shared/pluginUi';
import { createComposerDraftSaveScheduler } from '@/lib/composerDraftSaveScheduler';
import { getDraft, plainTextToTiptapDoc, registerDraftFlush, saveDraft } from '@/lib/composerDraftStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { registerPluginUiDraftEditor, pluginUiDraftSnapshot, subscribePluginUiDraft, startPluginUiComposerAction, finishPluginUiComposerAction } from '../pluginUiContext';
import { PluginUiHost } from '../PluginUiHost';
const installed = vi.hoisted(() => ({ ghosts: [] as InstalledGhost[] }));
const translation = vi.hoisted(() => ({ read: vi.fn(() => ({ t: (key: string) => key })) }));
const page = vi.hoisted(() => ({ mounted: vi.fn(), released: vi.fn(),
  bindings: [] as { id: string; contributionId: string }[], inputs: [] as unknown[],
  targets: [] as { deviceId?: string; sessionId?: string | null; viewId?: string }[] }));
vi.mock('../useInstalledGhosts', () => ({ useInstalledGhosts: (enabled = true) => enabled ? installed.ghosts : [],
  readInstalledGhostsSnapshot: () => installed.ghosts }));
vi.mock('react-i18next', () => ({ useTranslation: translation.read }));
vi.mock('../PluginUiView', async () => {
  const { useEffect } = await import('react');
  return { PluginUiView: ({ context, input, composerAction, petSurface, onUnavailable, deviceId, sessionId, viewId }: {
    context?: unknown; input?: unknown; composerAction?: (typeof page.bindings)[number];
    petSurface?: unknown; onUnavailable?(): void; deviceId?: string; sessionId?: string | null; viewId?: string;
  }) => {
    useEffect(() => {
      page.mounted(context);
      page.inputs.push(input);
      page.targets.push({ deviceId, sessionId, viewId });
      if (composerAction) page.bindings.push(composerAction);
      return () => { page.released(); };
    }, []);
    return <div>Local page{petSurface !== undefined && <button onClick={onUnavailable}>Fail</button>}</div>;
  } };
});
import { createRef, memo, useContext } from 'react';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, PluginUiBody, PluginUiComposerActionScope, PluginUiComposerActionStatus, PluginUiProvider, PluginUiSlot, PluginUiSlotControls, PluginUiWorkdirButton, PluginUiSidebarSections, readPluginUiEntries, renderPluginUiBody, usePluginUiMessageCandidates, type PluginUiMessageCandidates } from '../PluginUiContributions';

let receive: ((update: { epoch: string; updates: PluginUiStateChange[] }) => void) | undefined;
let receiveAction: (input: unknown) => void;
let host: NativePluginUiState;
let invoke: ReturnType<typeof vi.fn>;
beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
  translation.read.mockClear();
  page.mounted.mockClear(); page.released.mockClear();
  page.bindings.length = 0;
  page.inputs.length = 0;
  page.targets.length = 0;
  installed.ghosts = [];
  const authority = {
    get ghost() { return installed.ghosts[0]; },
    readCurrentHost: () => getApprovedGhostHostUi(installed.ghosts[0]),
  };
  host = new NativePluginUiState({ owner: () => 'owner', authority: () => authority, demand: () => {},
    staticDraftAppend: interest => !!installed.ghosts[0] && authority.readCurrentHost()?.contributions?.some(c =>
      c.id === interest.id && c.composerAction === 'append-text' && !c.dynamicItems) === true,
    messageHost: () => getApprovedGhostHostUi(installed.ghosts[0]),
    send: (_caller, epoch, updates) => receive?.({ epoch, updates }) });
  invoke = vi.fn(async (_session: unknown, input: { op: string; epoch: string; entries: [] }) =>
    input.op === 'native-interest' ? { updates: host.subscribe('renderer:1', input.epoch, input.entries) } : {});
  window.electronAPI = { ghosts: { checkDraftAppendSync: (input: unknown) => {
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    return checkDraftAppend([input], 'renderer:1', { dataOwnerId, ownerGeneration: generation }, () => authority, host);
  } }, maker: { mcpApps: invoke, onPluginUiState: (listener: NonNullable<typeof receive>) => {
    receive = listener; return () => { receive = undefined; };
  }, onPluginUiAction: (listener: typeof receiveAction) => {
    receiveAction = listener; return () => {};
  } } } as unknown as typeof window.electronAPI;
});

it.each(['composer.toolbar', 'composer.header', 'statusbar', 'statusbar.trailing'] as const)('opens a %s page only on demand and releases it on close', async position => {
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }],
          contributions: [{ id: 'open', title: 'Open here', position, view: 'view', presentation: 'popover' }] },
      } } };
  installed.ghosts = [ghost];
  render(<PluginUiProvider><PluginUiSlot position={position} sessionId="task-a" /></PluginUiProvider>);
  expect(page.mounted).not.toHaveBeenCalled();
  const trigger = screen.getByRole('button', { name: 'Open here' });
  if (position === 'statusbar' || position === 'statusbar.trailing') {
    expect([...trigger.classList]).toEqual(expect.arrayContaining([
      'h-6', 'rounded-lg', 'border-0', 'px-1.5', 'first:-ms-1.5', 'last:-me-1.5', 'font-normal',
    ]));
  }
  fireEvent.click(trigger);
  expect(await screen.findByText('Local page')).toBeTruthy();
  const popup = screen.getByRole('dialog', { name: 'Open here' });
  expect(popup.dataset.side).toBe('top');
  expect(popup.dataset.align).toBe(position === 'statusbar.trailing' ? 'end' : 'start');
  await waitFor(() => expect(page.mounted).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Open here' }));
  await waitFor(() => {
    expect(screen.queryByText('Local page')).toBeNull();
    expect(page.released).toHaveBeenCalledTimes(1);
  });
});

it('renders an icon only on assistant replies and reads the chosen reply only on click, in any order', async () => {
  vi.stubGlobal('crypto', webcrypto);
  setDataOwnerGeneration('owner');
  const contributions: GhostHostUiContribution[] = [{ id: 'lookup', title: 'Look up', icon: 'languages', iconOnly: true,
    tool: 'inspect', position: 'message.actions', messageAccess: 'append' }];
  installed.ghosts = [{ enabled: true, dir: '/fixture', approvedMessageActions: messageActionApproval({ contributions }),
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'notes', name: 'Notes',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'inspect', description: 'Read' }], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: { inspect: { visibility: ['app'] } } }, host: { contributions },
      } } }];
  const read = vi.fn((id: string) => [{ id: '0.0', text: id, kind: 'paragraph' as const }]);
  const actions = () => invoke.mock.calls.filter(([, input]) => input.op === 'plugin-action').map(([, input]) => input.input);
  const surfaces = (suffix: string) => ['a', 'b', 'c'].map(id =>
    new PluginMessageSurface('task', id, id + suffix, () => read(id), true));
  const replies = (targets: PluginMessageSurface[]) => <PluginUiProvider>{targets.map(target =>
    <MessageActionContext.Provider key={target.clientId} value={target}>
      <PluginUiSlot position="message.actions" sessionId="task" role="assistant" clientId={target.clientId} />
      <PluginUiSlot position="message.actions" sessionId="task" role="user" clientId={target.clientId} />
    </MessageActionContext.Provider>)}</PluginUiProvider>;
  const { rerender } = render(replies(surfaces('')));
  const buttons = screen.getAllByRole('button', { name: 'Look up' });
  expect(buttons).toHaveLength(3);
  expect(buttons[0].textContent).toBe('');
  expect(buttons[0].querySelector('svg')).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(buttons[2]);
  await waitFor(() => expect(actions()).toHaveLength(1));
  fireEvent.click(buttons[0]);
  await waitFor(() => expect(actions()).toHaveLength(2));
  expect(actions()).toMatchObject([{ clientId: 'c', blocks: [{ text: 'c' }] }, { clientId: 'a', blocks: [{ text: 'a' }] }]);
  expect(read.mock.calls).toEqual([['c'], ['a']]);
  expect(page.mounted).not.toHaveBeenCalled();
  const instance = invoke.mock.calls.find(([, input]) => input.op === 'plugin-action')![1].instanceId;
  const { api } = createGhostPageBridge({
    ping: async () => ({ ok: true, id: instance, nativeUiConsumers: host.consumers(instance) }),
    send: async payload => ({ observed: parsePluginUiUpdates(instance, payload)
      .map(update => host.publish(instance, update.id, update.target, () => update.state)) }),
  });
  await api.ping();
  await act(async () => {
    expect(await api.ui.updateContribution('lookup', () => ({
      title: 'Looking up', message: { version: actions()[0].version, busy: true, items: [] },
    }), { sessionId: 'task', clientId: 'c' })).toEqual({ ok: true, observed: true });
  });
  expect((await screen.findByRole('button', { name: 'Looking up' }) as HTMLButtonElement).disabled).toBe(true);
  const edited = surfaces(' edited');
  rerender(replies(edited));
  expect(screen.getAllByRole('button', { name: 'Look up' })).toHaveLength(3);
  expect((buttons[2] as HTMLButtonElement).disabled).toBe(false);
  expect(read).toHaveBeenCalledTimes(2);
  fireEvent.click(buttons[2]);
  await waitFor(() => expect(actions()).toHaveLength(3));
  const target = { sessionId: 'task', clientId: 'c' };
  await act(async () => {
    await api.ui.updateContribution('lookup', () => ({ title: 'New lookup',
      message: { version: actions()[2].version, busy: true, items: [] } }), target);
  });
  await screen.findByRole('button', { name: 'New lookup' });
  await act(async () => {
    await api.ui.updateContribution('lookup', () => ({ title: 'Stale',
      message: { version: actions()[0].version, items: [] } }), target);
  });
  expect((buttons[2] as HTMLButtonElement).disabled).toBe(true);
  expect(buttons[2].getAttribute('aria-label')).toBe('New lookup');
  expect(buttons[2].getAttribute('aria-busy')).toBe('true');
  await act(async () => {
    await api.ui.updateContribution('lookup', () => ({ title: 'Reading more',
      message: { version: actions()[2].version, busy: true,
        items: [{ block: '0.0', position: 'after', text: 'First note' }] } }), target);
  });
  const progress = await screen.findByRole('button', { name: 'Reading more' });
  expect(progress.getAttribute('aria-busy')).toBe('true');
  expect(progress.getAttribute('aria-expanded')).toBe('true');
  expect((progress as HTMLButtonElement).disabled).toBe(false);
  expect(buttons[0].hasAttribute('aria-expanded')).toBe(false);
  await act(async () => {
    await api.ui.updateContribution('lookup', () => ({ message: { version: actions()[2].version,
      items: [{ block: '0.0', position: 'after', text: 'New note' }] } }), target);
  });
  await waitFor(() => expect(buttons[2].getAttribute('aria-busy')).toBe('false'));
  expect(buttons[2].getAttribute('aria-expanded')).toBe('true');
  await waitFor(() => expect(edited[2].snapshot().size).toBe(1));
  await act(async () => {
    await api.ui.updateContribution('lookup', () => ({ visible: false,
      message: { version: actions()[0].version, items: [] } }), target);
  });
  expect(edited[2].snapshot().size).toBe(1);
  await act(async () => {
    await api.ui.updateContribution('lookup', () => ({ message: { version: actions()[2].version, items: [] } }), target);
  });
  await waitFor(() => expect(buttons[2].getAttribute('aria-expanded')).toBe('false'));
  expect(edited[2].snapshot().size).toBe(0);
  expect(read).toHaveBeenCalledTimes(3);
});

it('appends only approved static and live dynamic text without opening a page', async () => {
  const sessionId = 'phrase-task';
  const editor = new Editor({ extensions: [Document, Paragraph, Text], content: '<p>X</p>' });
  let locked = false;
  const release = registerPluginUiDraftEditor(sessionId, editor, () => locked);
  const base = { position: 'composer.header', composerAction: 'append-text' };
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    approvedDraftAppends: ['["plain","<b>A</b>"]', '["phrases",true]'],
    manifest: { schemaVersion: 3, id: 'append', name: 'Append', kind: 'chip', entry: 'main.js', version: '1',
      mcpApps: { host: { capabilities: ['draft'], contributions: [
        { ...base, id: 'plain', title: 'Plain', appendText: '<b>A</b>' },
        { ...base, id: 'bad', title: 'Unapproved', appendText: 'X' },
        { ...base, id: 'phrases', title: 'Collection', dynamicItems: true },
      ] } } } }];
  const view = render(<PluginUiProvider><PluginUiComposerActionScope sessionId={sessionId} editor={editor} disabled={false}>
    <PluginUiSlot position="composer.header" sessionId={sessionId} />
  </PluginUiComposerActionScope></PluginUiProvider>);
  try {
    await waitFor(() => expect(host.consumers('append')).toHaveLength(2));
    expect(screen.queryByText('Unapproved')).toBeNull();
    await act(async () => { host.publish('append', 'phrases', { sessionId }, () => ({
      visible: true, items: [{ id: 'item', title: 'Dynamic', appendText: 'B' }] })); });
    const plain = screen.getByRole('button', { name: 'Plain' });
    fireEvent.click(plain);
    fireEvent.click(screen.getByRole('button', { name: 'Dynamic' }));
    fireEvent.click(plain);
    locked = true;
    fireEvent.click(plain);
    expect(editor.getText({ blockSeparator: '|' })).toBe('X|<b>A</b>|B|<b>A</b>');
    expect(page.mounted).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([, input]) => ['plugin-action', 'open-resource'].includes(input.op))).toBe(false);
  } finally { view.unmount(); release(); editor.destroy(); }
});

it('rejects a late inline replacement after a synchronous phrase click while its draft save is pending', async () => {
  setDataOwnerGeneration('owner', 1);
  const sessionId = 'mixed-draft';
  const editor = new Editor({ extensions: [Document, Paragraph, Text], content: '<p>Original</p>' });
  const attachment = { id: 'keep', name: 'keep.txt', path: '/fixture/keep.txt', ext: '.txt',
    size: 5, category: 'text' as const, mimeType: 'text/plain' };
  const save = () => saveDraft(sessionId, { text: editor.getJSON(), attachments: [attachment] }, { silent: true });
  save();
  const scheduler = createComposerDraftSaveScheduler();
  const stopFlush = registerDraftFlush(sessionId, () => scheduler.flush());
  editor.on('update', () => scheduler.schedule(save));
  const release = registerPluginUiDraftEditor(sessionId, editor, () => false);
  const stop = subscribePluginUiDraft(sessionId, () => {});
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    approvedDraftAppends: ['["plain","A"]'],
    manifest: { schemaVersion: 3, id: 'mixed', name: 'Mixed', kind: 'chip', entry: 'main.js', version: '1',
      mcpApps: { ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { capabilities: ['draft'], views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }],
          contributions: [
            { id: 'plain', title: 'Append', position: 'composer.header', composerAction: 'append-text', appendText: 'A' },
            { id: 'replace', title: 'Rewrite', position: 'composer.header', composerAction: 'inline', view: 'view', visible: true },
          ] } } } }];
  const view = render(<PluginUiProvider host={<PluginUiHost />}>
    <PluginUiComposerActionScope sessionId={sessionId} editor={editor} disabled={false}>
      <PluginUiSlot position="composer.header" sessionId={sessionId} /><PluginUiComposerActionStatus />
    </PluginUiComposerActionScope>
  </PluginUiProvider>);
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Rewrite' }));
    await waitFor(() => expect(page.bindings).toHaveLength(1));
    const talk = (kind: string, fields = {}) => act(async () => receiveAction({ kind, sessionId, requestId: kind,
      ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 },
      composerAction: { ...page.bindings[0], openId: 'view', instanceId: 'mixed' }, ...fields }));
    await talk('composer-action-start');
    const { revision } = pluginUiDraftSnapshot(sessionId);
    fireEvent.click(screen.getByRole('button', { name: 'Append' }));
    await talk('draft', { mode: 'replace', revision, text: 'Late' });
    expect(invoke).toHaveBeenCalledWith(null, expect.objectContaining({ error: 'MCP_APP_DRAFT_CHANGED', requestId: 'draft' }));
    expect(editor.getText({ blockSeparator: '|' })).toBe('Original|A');
    expect(getDraft(sessionId)?.attachments).toEqual([attachment]);
    expect(page.bindings).toHaveLength(1);
  } finally { view.unmount(); stop(); stopFlush(); release(); editor.destroy(); }
});

it('blocks detached, disabled, replaced and unapproved phrase actions before dispatch', async () => {
  const editor = new Editor({ extensions: [Document, Paragraph, Text] });
  const other = new Editor({ extensions: [Document, Paragraph, Text] });
  const unregister = registerPluginUiDraftEditor('left', editor, () => false);
  const release = registerPluginUiDraftEditor('right', other, () => false);
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    approvedDraftAppends: ['["plain","A"]', '["phrases",true]'],
    manifest: { schemaVersion: 3, id: 'isolate', name: 'Isolate', kind: 'chip', entry: 'main.js', version: '1',
      mcpApps: { host: { capabilities: ['draft'], contributions: [
        { id: 'plain', title: 'Fixed', position: 'composer.header', composerAction: 'append-text', appendText: 'A' },
        { id: 'phrases', title: 'Collection', position: 'composer.header', composerAction: 'append-text', dynamicItems: true },
      ] } } } };
  installed.ghosts = [ghost];
  const scene = (sessionId: string | null, target: string, activeEditor = editor) => <PluginUiProvider>
    <PluginUiComposerActionScope sessionId={sessionId} editor={activeEditor} disabled={false}>
      <PluginUiSlot position="composer.header" sessionId={target} />
    </PluginUiComposerActionScope>
  </PluginUiProvider>;
  const view = render(scene(null, 'temporary'));
  try {
    for (const target of ['new', 'remote', 'guest', 'temporary']) {
      view.rerender(scene(null, target));
      expect(screen.queryByRole('button')).toBeNull();
      expect(host.consumers('isolate')).toBeUndefined();
    }
    view.rerender(scene('left', 'left'));
    await waitFor(() => expect(host.consumers('isolate')).toHaveLength(2));
    const item = { id: 'one', title: 'First', appendText: 'B' };
    const publish = (items: { id: string; title: string; appendText: string; visible?: boolean; disabled?: boolean }[]) =>
      act(async () => { host.publish('isolate', 'phrases', { sessionId: 'left' }, () => ({ visible: true, items })); });
    await publish([item]);
    const first = screen.getByRole('button', { name: 'First' });
    await act(async () => {
      host.publish('isolate', 'phrases', { sessionId: 'left' }, () => ({ visible: true, items: [{ ...item, appendText: 'changed' }] }));
      fireEvent.click(first);
    });
    expect(editor.isEmpty).toBe(true);
    await publish([{ ...item, disabled: true }]);
    fireEvent.click(first);
    await publish([{ ...item, visible: false }]);
    expect(screen.queryByRole('button', { name: 'First' })).toBeNull();
    fireEvent.click(first);
    await publish([]);
    expect(screen.queryByRole('button', { name: 'First' })).toBeNull();
    const fixed = screen.getByRole('button', { name: 'Fixed' });
    const check = window.electronAPI.ghosts.checkDraftAppendSync;
    for (const response of [undefined, { ghosts: [] }, { op: 'check-draft-append-v1', ok: true, text: 'mismatch' }]) {
      Object.assign(window.electronAPI.ghosts, { checkDraftAppendSync: response && (() => response) });
      fireEvent.click(fixed);
      expect(editor.isEmpty).toBe(true);
    }
    Object.assign(window.electronAPI.ghosts, { checkDraftAppendSync: check });
    for (const next of [[], [{ ...ghost, enabled: false }], [{ ...ghost, approvedDraftAppends: [] }]]) {
      installed.ghosts = next;
      fireEvent.click(fixed);
      expect(editor.isEmpty).toBe(true);
    }
    installed.ghosts = [ghost];
    editor.setEditable(false);
    fireEvent.click(fixed);
    editor.setEditable(true);
    expect(editor.isEmpty).toBe(true);
    await publish([item]);
    const old = screen.getByRole('button', { name: 'First' });
    view.rerender(scene('right', 'right', other));
    fireEvent.click(old);
    expect(other.isEmpty).toBe(true);
    expect(editor.isEmpty).toBe(true);
    expect(screen.queryByRole('button', { name: 'First' })).toBeNull();
    view.rerender(scene('left', 'left', other));
    expect(screen.queryByRole('button', { name: 'Fixed' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed' }));
    expect(other.isEmpty).toBe(true);
    unregister();
    view.rerender(scene('left', 'left'));
    fireEvent.click(screen.getByRole('button', { name: 'Fixed' }));
    expect(editor.isEmpty).toBe(true);
  } finally { view.unmount(); unregister(); release(); editor.destroy(); other.destroy(); }
});

it('releases the older button from busy when its final replacement is rejected after takeover', async () => {
  vi.stubGlobal('crypto', webcrypto);
  setDataOwnerGeneration('owner');
  const contributions: GhostHostUiContribution[] = [
    { id: 'a', title: 'Run A', icon: 'languages', iconOnly: true, tool: 'inspect', position: 'message.actions', messageAccess: 'transform' },
    { id: 'b', title: 'Run B', icon: 'sparkles', iconOnly: true, tool: 'inspect', position: 'message.actions', messageAccess: 'transform' },
  ];
  installed.ghosts = [{ enabled: true, dir: '/fixture', approvedMessageActions: messageActionApproval({ contributions }),
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'notes', name: 'Notes',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'inspect', description: 'Inspect' }], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: { inspect: { visibility: ['app'] } } },
        host: { contributions },
      } } }];
  const target = { sessionId: 'task', clientId: 'reply' };
  const surface = new PluginMessageSurface(target.sessionId, target.clientId, 'Original',
    () => [{ id: '0.0', text: 'Original', kind: 'paragraph' }], true);
  render(<PluginUiProvider><MessageActionContext.Provider value={surface}>
    <PluginUiSlot position="message.actions" role="assistant" {...target} />
  </MessageActionContext.Provider></PluginUiProvider>);
  const calls = () => invoke.mock.calls.filter(([, input]) => input.op === 'plugin-action').map(([, input]) =>
    input as { instanceId: string; input: { version: string } });
  fireEvent.click(screen.getByRole('button', { name: 'Run A' }));
  await waitFor(() => expect(calls()).toHaveLength(1));
  const [{ instanceId, input: { version: aVersion } }] = calls();
  const publish = async (id: string, state: Parameters<NativePluginUiState['publish']>[3]) => act(async () => {
    expect(host.publish(instanceId, id, target, state)).toBe(true);
  });
  await publish('a', () => ({ title: 'A is working', message: { version: aVersion, busy: true, items: [] } }));
  const aButton = await screen.findByRole<HTMLButtonElement>('button', { name: 'A is working' });
  expect(aButton.disabled).toBe(true);
  expect(aButton.getAttribute('aria-busy')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Run B' }));
  await waitFor(() => expect(calls()).toHaveLength(2));
  const bVersion = calls()[1].input.version;
  await publish('b', () => ({ message: { version: bVersion, items: [{ block: '0.0', position: 'replace', text: 'B wins' }] } }));
  expect(Array.from(surface.snapshot().values(), layer => layer.display.items[0].text)).toEqual(['B wins']);

  await publish('a', () => ({ title: 'A finished', message: { version: aVersion,
    items: [{ block: '0.0', position: 'replace', text: 'A late' }] } }));
  expect(Array.from(surface.snapshot().values(), layer => layer.display.items[0].text)).toEqual(['B wins']);
  expect(screen.queryByRole('button', { name: 'A finished' })).toBeNull();
  const liveButton = screen.getByRole<HTMLButtonElement>('button', { name: 'A is working' });
  expect({ busy: liveButton.getAttribute('aria-busy'), disabled: liveButton.disabled }).toEqual({ busy: 'false', disabled: false });
  fireEvent.click(liveButton);
  await waitFor(() => expect(calls()).toHaveLength(3));
});

it('resets the restored transform button and keeps independent notes through the next click', async () => {
  vi.stubGlobal('crypto', webcrypto);
  setDataOwnerGeneration('owner');
  installed.ghosts = (['transform', 'append'] as const).map(messageAccess => {
    const contributions: GhostHostUiContribution[] = [{ id: 'inspect', title: messageAccess === 'transform' ? 'Translate' : 'Annotate',
      icon: 'languages', iconOnly: true, tool: 'inspect', position: 'message.actions', messageAccess }];
    return { enabled: true, dir: '/fixture', approvedMessageActions: messageActionApproval({ contributions }),
      approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: messageAccess, name: messageAccess,
        kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'inspect', description: 'Inspect' }], mcpApps: {
          ui: { resources: [], tools: { inspect: { visibility: ['app'] } } }, host: { contributions },
        } } };
  });
  const authority = {};
  host = new NativePluginUiState({ owner: () => 'owner', authority: () => authority, demand: () => {},
    messageHost: instance => {
      const ghost = installed.ghosts.find(candidate => installedGhostStoragePart(candidate) === instance);
      return ghost && getApprovedGhostHostUi(ghost);
    },
    send: (_caller, epoch, updates) => receive?.({ epoch, updates }) });
  const target = { sessionId: 'restore-task', clientId: 'reply' };
  const surface = new PluginMessageSurface(target.sessionId, target.clientId, 'Original',
    () => [{ id: '0.0', text: 'Original', kind: 'paragraph' }], true);
  render(<PluginUiProvider><MessageActionContext.Provider value={surface}>
    <PluginMessageBody surface={surface}><RestoreScenarioReply /></PluginMessageBody>
    <PluginUiSlot position="message.actions" role="assistant" {...target} />
  </MessageActionContext.Provider></PluginUiProvider>);
  const calls = () => invoke.mock.calls.filter(([, input]) => input.op === 'plugin-action').map(([, input]) =>
    input as { instanceId: string; input: { version: string } });
  const click = async (title: string, count: number) => {
    fireEvent.click(screen.getByRole('button', { name: title }));
    await waitFor(() => expect(calls()).toHaveLength(count));
    return calls()[count - 1];
  };
  const publish = async (call: ReturnType<typeof calls>[number], state: Omit<PluginUiControlState, 'message'>,
    items: PluginMessageItem[], busy = false) => act(async () => {
    expect(host.publish(call.instanceId, 'inspect', target, () =>
      ({ ...state, message: { version: call.input.version, items, busy } }))).toBe(true);
  });

  const notes = await click('Annotate', 1);
  await publish(notes, { title: 'Notes expanded' }, [{ block: '0.0', position: 'after', text: 'Independent note' }], true);
  const notesButton = await screen.findByRole<HTMLButtonElement>('button', { name: 'Notes expanded' });
  expect(notesButton.getAttribute('aria-busy')).toBe('true');
  expect(screen.getByText('Independent note')).toBeTruthy();

  const first = await click('Translate', 2);
  await publish(first, { title: 'Translating', disabled: true }, [{ block: '0.0', position: 'replace', text: 'First translation' }], true);
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Translating' })).disabled).toBe(true);
  expect(screen.getByText('First translation')).toBeTruthy();
  expect(screen.queryByText('Original')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'pluginUi.restoreOriginal' }));
  expect(screen.getByText('Original')).toBeTruthy();
  expect(screen.queryByText('First translation')).toBeNull();
  const restored = screen.getByRole<HTMLButtonElement>('button', { name: 'Translate' });
  expect({ disabled: restored.disabled, busy: restored.getAttribute('aria-busy') }).toEqual({ disabled: false, busy: 'false' });
  expect(screen.getByRole('button', { name: 'Notes expanded' })).toBe(notesButton);
  expect(notesButton.getAttribute('aria-busy')).toBe('true');
  expect(screen.getByText('Independent note')).toBeTruthy();

  await publish(first, { title: 'Late replacement' }, [{ block: '0.0', position: 'replace', text: 'Late translation' }]);
  await publish(first, { title: 'Late progress', disabled: true }, [], true);
  expect(screen.getByText('Original')).toBeTruthy();
  expect(screen.queryByText('Late translation')).toBeNull();
  expect(restored.getAttribute('aria-label')).toBe('Translate');
  expect(restored.getAttribute('aria-busy')).toBe('false');
  expect(restored.disabled).toBe(false);

  const second = await click('Translate', 3);
  expect(second.instanceId).toBe(first.instanceId);
  await publish(second, { title: 'Translating again' }, [], true);
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Translating again' })).disabled).toBe(true);
  await publish(second, { title: 'Translated again' }, [{ block: '0.0', position: 'replace', text: 'New translation' }]);
  expect(screen.getByText('New translation')).toBeTruthy();
  expect(restored.getAttribute('aria-busy')).toBe('false');
  expect(restored.disabled).toBe(false);
  expect(notesButton.getAttribute('aria-busy')).toBe('true');
});

it.each(['resolve', 'reject', 'first call pending'] as const)('keeps a restored transform reset when the next outcome is %s', async outcome => {
  let report!: IntersectionObserverCallback;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { report = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('crypto', webcrypto);
  setDataOwnerGeneration('owner');
  const contributions: GhostHostUiContribution[] = [{ id: 'inspect', title: 'Translate', icon: 'languages',
    iconOnly: true, tool: 'inspect', position: 'message.actions', messageAccess: 'transform' }];
  installed.ghosts = [{ enabled: true, dir: '/fixture', approvedMessageActions: messageActionApproval({ contributions }),
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'transform', name: 'Transform',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'inspect', description: 'Inspect' }], mcpApps: {
        ui: { resources: [], tools: { inspect: { visibility: ['app'] } } }, host: { contributions },
      } } }];
  const target = { sessionId: 'review-r1', clientId: 'reply' };
  const surface = new PluginMessageSurface(target.sessionId, target.clientId, 'Original',
    () => [{ id: '0.0', text: 'Original', kind: 'paragraph' }], true);
  const { container } = render(<PluginUiProvider><MessageActionContext.Provider value={surface}>
    <div data-message-client-id={target.clientId}>
      <PluginMessageBody surface={surface}><RestoreScenarioReply /></PluginMessageBody>
      <PluginUiSlot position="message.actions" role="assistant" {...target} />
    </div>
  </MessageActionContext.Provider></PluginUiProvider>);
  const row = container.querySelector('[data-message-client-id]')!;
  await act(async () => {
    report([{ target: row, isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver);
  });
  const calls = () => invoke.mock.calls.filter(([, input]) => input.op === 'plugin-action').map(([, input]) =>
    input as { instanceId: string; input: { version: string } });
  const clickTranslate = () => fireEvent.click(screen.getByRole('button', { name: 'Translate' }));
  let finishFirst!: (value: object) => void;
  if (outcome === 'first call pending') {
    const firstReply = new Promise<object>(resolve => { finishFirst = resolve; });
    invoke.mockImplementation((_session, input) => input.op === 'native-interest'
      ? Promise.resolve({ updates: host.subscribe('renderer:1', input.epoch, input.entries) })
      : firstReply);
  }
  clickTranslate();
  await waitFor(() => expect(calls()).toHaveLength(1));
  const [{ instanceId, input: { version } }] = calls();
  const interest = { instanceId, id: 'inspect', ...target };
  host.subscribe('review-retained-reader', '1', [interest]);
  try {
    await act(async () => {
      expect(host.publish(instanceId, interest.id, target, () => ({ title: 'Old title', disabled: true,
        message: { version, busy: true, items: [{ block: '0.0', position: 'replace', text: 'Old translation' }] },
      }))).toBe(true);
    });
    expect(screen.getByText('Old translation')).toBeTruthy();
    const old = screen.getByRole<HTMLButtonElement>('button', { name: 'Old title' });
    expect(old.disabled).toBe(true);
    if (outcome === 'first call pending') expect(old.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'pluginUi.restoreOriginal' }));
    expect(screen.getByText('Original')).toBeTruthy();
    if (outcome === 'first call pending') {
      const restored = screen.getByRole<HTMLButtonElement>('button', { name: 'Translate' });
      expect(restored.disabled).toBe(false);
      expect(restored.getAttribute('aria-busy')).toBe('false');
      let finishSecond!: (value: object) => void;
      const secondReply = new Promise<object>(resolve => { finishSecond = resolve; });
      invoke.mockImplementation((_session, input) => input.op === 'native-interest'
        ? Promise.resolve({ updates: host.subscribe('renderer:1', input.epoch, input.entries) })
        : secondReply);
      clickTranslate();
      await waitFor(() => expect(calls()).toHaveLength(2));
      expect(restored.disabled).toBe(true);
      expect(restored.getAttribute('aria-busy')).toBe('true');
      await act(async () => { finishFirst({}); });
      expect(restored.disabled).toBe(true);
      expect(restored.getAttribute('aria-busy')).toBe('true');
      await act(async () => { finishSecond({}); });
      expect(restored.disabled).toBe(false);
      expect(restored.getAttribute('aria-busy')).toBe('false');
      return;
    }
    if (outcome === 'reject') {
      await act(async () => {
        expect(host.publish(instanceId, interest.id, target, () => ({ title: 'Old title', disabled: true,
          message: { version, busy: false, items: [{ block: '0.0', position: 'replace', text: 'Old translation' }] },
        }))).toBe(true);
      });
      expect(screen.getByText('Original')).toBeTruthy();
    }
    const retained = host.snapshot('review-retained-reader', interest);
    expect(retained?.title).toBe('Old title');
    let settle!: () => void;
    const reply = new Promise((resolve, reject) => {
      settle = () => outcome === 'resolve' ? resolve({}) : reject(new Error('fixture tool failed'));
    });
    invoke.mockImplementation((_session, input) => input.op === 'native-interest'
      ? Promise.resolve({ updates: host.subscribe('renderer:1', input.epoch, input.entries) })
      : reply);
    clickTranslate();
    await waitFor(() => expect(calls()).toHaveLength(2));
    expect(calls()[1].input.version).toBe(version);
    await act(async () => { settle(); });
    expect(screen.getByText('Original')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Translate' }).disabled).toBe(false);
    const setVisibility = async (state: DocumentVisibilityState) => act(async () => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await setVisibility('hidden');
    expect(host.snapshot('renderer:1', interest)).toBeUndefined();
    await setVisibility('visible');
    expect(host.snapshot('renderer:1', interest)).toBe(retained);
    expect(screen.getByText('Original')).toBeTruthy();
    expect(screen.queryByText('Old translation')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Old title' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Translate' }).disabled).toBe(false);
    expect(calls()).toHaveLength(2);
  } finally {
    host.release('review-retained-reader');
  }
});

it('keeps a default-hidden reply transform available after restore and follows later control visibility', async () => {
  vi.stubGlobal('crypto', webcrypto);
  setDataOwnerGeneration('owner');
  const contributions: GhostHostUiContribution[] = [{ id: 'inspect', title: 'Translate', icon: 'languages',
    iconOnly: true, tool: 'inspect', position: 'message.actions', messageAccess: 'transform', visible: false }];
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture', approvedMessageActions: messageActionApproval({ contributions }),
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'transform', name: 'Transform',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'inspect', description: 'Inspect' }], mcpApps: {
        ui: { resources: [], tools: { inspect: { visibility: ['app'] } } }, host: { contributions },
      } } };
  installed.ghosts = [ghost];
  const target = { sessionId: 'restore-visibility', clientId: 'reply' };
  const surface = new PluginMessageSurface(target.sessionId, target.clientId, 'Original',
    () => [{ id: '0.0', text: 'Original', kind: 'paragraph' }], true);
  render(<PluginUiProvider><MessageActionContext.Provider value={surface}>
    <PluginMessageBody surface={surface}><RestoreScenarioReply /></PluginMessageBody>
    <PluginUiSlot position="message.actions" role="assistant" {...target} />
  </MessageActionContext.Provider></PluginUiProvider>);

  const instanceId = installedGhostStoragePart(ghost);
  const calls = () => invoke.mock.calls.filter(([, input]) => input.op === 'plugin-action').map(([, input]) =>
    input.input as { clientId: string; version: string });
  const publish = async (state: PluginUiControlState) => act(async () => {
    expect(host.publish(instanceId, 'inspect', target, () => state)).toBe(true);
  });
  const button = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'Translate' });
  expect(button()).toBeNull();
  await waitFor(() => expect(host.consumers(instanceId)).toEqual([expect.objectContaining(target)]));
  await publish({ visible: true });
  fireEvent.click(screen.getByRole('button', { name: 'Translate' }));
  await waitFor(() => expect(calls()).toHaveLength(1));
  const [{ version }] = calls();
  const message = { version, items: [{ block: '0.0', position: 'replace' as const, text: 'Old translation' }] };
  await publish({ visible: true, title: 'Old title', disabled: true, message });
  expect(screen.getByText('Old translation')).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Old title' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'pluginUi.restoreOriginal' }));

  const restored = screen.getByRole<HTMLButtonElement>('button', { name: 'Translate' });
  expect({ disabled: restored.disabled, busy: restored.getAttribute('aria-busy') }).toEqual({ disabled: false, busy: 'false' });
  expect(screen.getByText('Original')).toBeTruthy();
  expect(screen.queryByText('Old translation')).toBeNull();
  await publish({ visible: false });
  expect(button()).toBeNull();
  await publish({ visible: true, title: 'Late title', disabled: true, message });
  expect(screen.queryByRole('button', { name: 'Late title' })).toBeNull();
  expect(button()).toBeNull();
  expect(screen.getByText('Original')).toBeTruthy();
  await publish({ visible: true });
  await publish({ visible: false, title: 'Late title', message });
  expect(button()?.disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Translate' }));
  await waitFor(() => expect(calls()).toHaveLength(2));
  expect(calls()[1]).toMatchObject({ clientId: target.clientId, version });
  expect(screen.getByText('Original')).toBeTruthy();
  expect(screen.queryByText('Old translation')).toBeNull();
});

function RestoreScenarioReply() {
  const layout = useContext(MessageLayoutContext);
  const replaced = layout?.get('0.0')?.has('replace');
  return <p>{replaced ? <MessageSpan data-cindy-message-slot="0.0/replace" /> : <span>Original</span>}
    <MessageSpan data-cindy-message-slot="0.0/after" /></p>;
}

it('reveals only configured header slots and rejects stale actions across clearing, switching and reopening', async () => {
  setDataOwnerGeneration('owner', 1);
  const sessionId = 'inline-composer-ui';
  const editor = new Editor({ extensions: [Document, Paragraph, Text], content: '<p>Original</p>' });
  const original = plainTextToTiptapDoc('Original');
  saveDraft(sessionId, { text: original, attachments: [] });
  const releaseEditor = registerPluginUiDraftEditor(sessionId, editor, () => false);
  const releaseDraft = subscribePluginUiDraft(sessionId, () => {});
  const revision = pluginUiDraftSnapshot(sessionId).revision;
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], contributions: [
          { id: 'quick', title: 'Empty slot', position: 'composer.header', view: 'view', composerAction: 'inline' },
          { id: 'static', title: 'Static action', position: 'composer.header', view: 'view', composerAction: 'inline', visible: true },
          { id: 'polish', title: 'AI Polish', position: 'composer.toolbar', icon: 'sparkles', view: 'view', composerAction: 'inline', visible: true },
        ] },
      } } };
  installed.ghosts = [ghost];
  const scene = (eligible: boolean, forSession?: string) => <PluginUiProvider host={<PluginUiHost />}>
    <PluginUiComposerActionScope sessionId={eligible ? sessionId : null} editor={editor} disabled={false}>
      <div data-chat-input-root>
        <PluginUiSlot position="composer.header" sessionId={forSession} />
        <span>Draft body</span>
        <PluginUiSlot position="composer.toolbar" sessionId={forSession} />
        <PluginUiComposerActionStatus />
        <button>Other control</button>
      </div>
    </PluginUiComposerActionScope>
  </PluginUiProvider>;
  const talk = async (composerAction: (typeof page.bindings)[number], action: Record<string, unknown>, openId = 'opening') => {
    await act(async () => receiveAction({ sessionId, requestId: 'action', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 },
      composerAction: { ...composerAction, openId, instanceId: 'planner' }, ...action }));
  };
  const showQuick = (visible: boolean) => act(async () => {
    host.publish('planner', 'quick', undefined, () => ({ title: 'Saved prompt', visible }));
  });
  const view = render(scene(false));
  try {
    for (const target of [undefined, 'remote', 'guest']) {
      view.rerender(scene(false, target));
      expect(screen.queryByRole('button', { name: 'AI Polish' })).toBeNull();
      expect(view.container.querySelector('[data-plugin-composer-header]')).toBeNull();
    }
    expect(invoke).not.toHaveBeenCalled();
    view.rerender(scene(true, sessionId));
    await waitFor(() => expect(host.consumers('planner')).toHaveLength(3));
    const toolbar = screen.getByRole('button', { name: 'AI Polish' });
    expect(screen.queryByRole('button', { name: 'Empty slot' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Static action' })).toBeTruthy();
    expect(page.mounted).not.toHaveBeenCalled();
    await act(async () => { host.publish('planner', 'quick', undefined, () => ({ title: 'No visibility state' })); });
    expect(screen.queryByRole('button', { name: 'No visibility state' })).toBeNull();
    await showQuick(true);
    const quick = screen.getByRole('button', { name: 'Saved prompt' });
    expect(page.mounted).not.toHaveBeenCalled();
    fireEvent.click(quick);
    await waitFor(() => expect(page.bindings).toHaveLength(1));
    fireEvent.click(quick);
    expect(page.bindings).toHaveLength(1);
    const cleared = page.bindings[0];
    await talk(cleared, { kind: 'composer-action-start' });
    expect(screen.getByText('Draft body')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Saved prompt');
    await showQuick(false);
    expect(screen.queryByRole('button', { name: 'Saved prompt' })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(page.released).toHaveBeenCalledTimes(1);
    expect(host.consumers('planner')).toHaveLength(3);
    await talk(cleared, { kind: 'draft', mode: 'append', text: 'Late append' });
    expect(invoke).toHaveBeenLastCalledWith(null, expect.objectContaining({ error: 'MCP_APP_ACTION_UNAVAILABLE' }));

    fireEvent.click(toolbar);
    await waitFor(() => expect(page.bindings).toHaveLength(2));
    const polish = page.bindings[1];
    await talk(polish, { kind: 'composer-action-start' });
    await showQuick(true);
    fireEvent.click(screen.getByRole('button', { name: 'Saved prompt' }));
    await waitFor(() => expect(page.bindings).toHaveLength(3));
    const next = page.bindings[2];
    await talk(next, { kind: 'composer-action-start' });
    await talk(polish, { kind: 'draft', mode: 'replace', text: 'Late rewrite', revision });
    expect(invoke).toHaveBeenLastCalledWith(null, expect.objectContaining({ error: 'MCP_APP_ACTION_UNAVAILABLE' }));
    expect(getDraft(sessionId)?.text).toEqual(original);
    await talk(polish, { kind: 'composer-action-finish', status: 'success' });
    expect(screen.getByRole('status').textContent).toContain('Saved prompt');
    await talk(next, { kind: 'composer-action-finish', status: 'success' }, 'reconnected');
    expect(screen.getByRole('status').textContent).toContain('Saved prompt');
    expect(screen.getByRole('status').classList.contains('sr-only')).toBe(true);
    expect(screen.queryByRole('button', { name: 'commonUi.confirmDialog.cancel' })).toBeNull();
    await showQuick(false);
    expect(screen.queryByRole('status')).toBeNull();

    fireEvent.click(toolbar);
    await waitFor(() => expect(page.bindings).toHaveLength(4));
    const reopened = page.bindings[3];
    await talk(reopened, { kind: 'composer-action-start' });
    installed.ghosts = [{ ...ghost, approval: { state: 'approved', revision: 'two' } }];
    view.rerender(scene(true, sessionId));
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'AI Polish' }));
    await waitFor(() => expect(page.bindings).toHaveLength(5));
    const updated = page.bindings[4];
    await talk(updated, { kind: 'composer-action-start' });
    await talk(reopened, { kind: 'composer-action-finish', status: 'success' });
    expect(screen.getByRole('status').textContent).toContain('AI Polish');
    const elsewhere = screen.getByRole('button', { name: 'Other control' });
    elsewhere.focus();
    await talk(updated, { kind: 'composer-action-finish', status: 'error', message: 'Draft changed' });
    expect(screen.getByRole('status').textContent).toBe('Draft changed');
    expect(document.activeElement).toBe(elsewhere);
    expect(new Set(page.bindings.map(binding => binding.id)).size).toBe(5);
  } finally {
    view.unmount();
    releaseEditor();
    releaseDraft();
    editor.destroy();
  }
});

it('renders only published dynamic items and dispatches their IDs through the declared action', async () => {
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'collection', name: 'Collection', kind: 'chip', entry: 'main.js', version: '1',
      tools: [{ name: 'apply', description: 'Apply' }], mcpApps: {
        ui: { resources: [], tools: { apply: { visibility: ['app'] } } }, host: { contributions: [
          { id: 'actions', title: 'Never render this template', position: 'composer.header', tool: 'apply', dynamicItems: true },
        ] },
      } } }];
  const editor = new Editor({ extensions: [Document, Paragraph, Text] });
  const view = render(<PluginUiProvider><PluginUiComposerActionScope sessionId="task-a" editor={editor} disabled={false}>
    <PluginUiSlot position="composer.header" sessionId="task-a" />
  </PluginUiComposerActionScope></PluginUiProvider>);
  await waitFor(() => expect(host.consumers('collection')).toHaveLength(1));
  expect(screen.queryByRole('button', { name: 'Never render this template' })).toBeNull();
  const items = Array.from({ length: 12 }, (_, index) => ({ id: `item-${index}`, title: `Action ${index + 1}` }));
  await act(async () => { host.publish('collection', 'actions', { sessionId: 'task-a' }, () => ({ visible: true, items })); });
  expect(screen.getAllByRole('button', { name: /^Action / })).toHaveLength(12);
  fireEvent.click(screen.getByRole('button', { name: 'Action 10' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('task-a', {
    op: 'plugin-action', instanceId: 'collection', id: 'actions', value: 'item-9',
  }));
  await act(async () => { host.publish('collection', 'actions', { sessionId: 'task-a' }, () => ({
    visible: true, items: [{ ...items[9], icon: 'sparkles' }, items[0]],
  })); });
  expect(screen.getByRole('button', { name: 'Action 10' }).textContent).toBe('');
  expect(screen.getAllByRole('button', { name: /^Action / })).toHaveLength(2);
  await act(async () => { host.publish('collection', 'actions', { sessionId: 'task-a' }, () => ({ visible: true, items: [] })); });
  expect(view.container.querySelector('[data-header-control]')).toBeNull();
  expect(host.consumers('collection')).toHaveLength(1);
  view.unmount();
  editor.destroy();
});

it('passes a dynamic item value to an explicitly opened popover', async () => {
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'collection', name: 'Collection', kind: 'chip', entry: 'main.js', version: '1', tools: [],
      mcpApps: { ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} }, host: {
        views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], contributions: [
          { id: 'actions', title: 'Template', position: 'composer.header', dynamicItems: true, presentation: 'popover', view: 'view',
            arguments: { fixed: 'same' } },
        ],
      } } } }];
  const editor = new Editor({ extensions: [Document, Paragraph, Text] });
  const view = render(<PluginUiProvider><PluginUiComposerActionScope sessionId="task-a" editor={editor} disabled={false}>
    <PluginUiSlot position="composer.header" sessionId="task-a" />
  </PluginUiComposerActionScope></PluginUiProvider>);
  await waitFor(() => expect(host.consumers('collection')).toHaveLength(1));
  await act(async () => { host.publish('collection', 'actions', { sessionId: 'task-a' }, () => ({ visible: true,
    items: [{ id: 'two', title: 'Second' }],
  })); });
  fireEvent.click(screen.getByRole('button', { name: 'Second' }));
  await screen.findByText('Local page');
  expect(page.inputs).toEqual([{ fixed: 'same', value: 'two' }]);
  view.unmount();
  editor.destroy();
});

it('binds inline collection values to separate click lifetimes', async () => {
  setDataOwnerGeneration('owner', 1);
  const sessionId = 'inline-items';
  const editor = new Editor({ extensions: [Document, Paragraph, Text], content: '<p>Original</p>' });
  const releaseEditor = registerPluginUiDraftEditor(sessionId, editor, () => false);
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'collection', name: 'Collection', kind: 'chip', entry: 'main.js', version: '1', tools: [],
      mcpApps: { ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} }, host: {
        views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], contributions: [
          { id: 'actions', title: 'Template', position: 'composer.header', dynamicItems: true, composerAction: 'inline', view: 'view' },
        ],
      } } } }];
  const view = render(<PluginUiProvider host={<PluginUiHost />}>
    <PluginUiComposerActionScope sessionId={sessionId} editor={editor} disabled={false}>
      <div data-chat-input-root><PluginUiSlot position="composer.header" sessionId={sessionId} /><PluginUiComposerActionStatus /></div>
    </PluginUiComposerActionScope>
  </PluginUiProvider>);
  try {
    await waitFor(() => expect(host.consumers('collection')).toHaveLength(1));
    await act(async () => { host.publish('collection', 'actions', { sessionId }, () => ({ visible: true,
      items: [{ id: 'one', title: 'First' }, { id: 'two', title: 'Second' }],
    })); });
    fireEvent.click(screen.getByRole('button', { name: 'First' }));
    await waitFor(() => expect(page.inputs).toEqual([{ value: 'one' }]));
    const old = page.bindings[0];
    fireEvent.click(screen.getByRole('button', { name: 'Second' }));
    await waitFor(() => expect(page.inputs).toEqual([{ value: 'one' }, { value: 'two' }]));
    expect(page.bindings[1].id).not.toBe(old.id);
    await act(async () => receiveAction({ requestId: 'old', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 },
      kind: 'draft', mode: 'append', text: 'Late', sessionId,
      composerAction: { ...old, openId: 'one', instanceId: 'collection' },
    }));
    expect(invoke).toHaveBeenLastCalledWith(null, expect.objectContaining({ error: 'MCP_APP_ACTION_UNAVAILABLE' }));
  } finally { view.unmount(); releaseEditor(); editor.destroy(); }
});

it.each([false, true])('serializes declared actions (dynamic: %s) across typing and replacement', async dynamic => {
  setDataOwnerGeneration('owner', 1);
  const sessionId = 'queued-actions';
  const editor = new Editor({ extensions: [Document, Paragraph, Text], content: '<p>Original</p>' });
  saveDraft(sessionId, { text: editor.getJSON(), attachments: [] });
  const save = () => saveDraft(sessionId, { text: editor.getJSON(), attachments: [] }, { silent: true });
  editor.on('update', save);
  const release = registerPluginUiDraftEditor(sessionId, editor, () => false);
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'actions', name: 'Actions', kind: 'chip', entry: 'main.js', version: '1', tools: [],
      mcpApps: { ui: { resources: [{ uri: 'ui://action', file: 'action.html' }], tools: {} }, host: {
        views: [{ id: 'action', title: 'Action', resourceUri: 'ui://action', scope: 'task' }],
        contributions: [
          ...(dynamic ? [{ id: 'queued', title: 'Queued actions', position: 'composer.header' as const,
            view: 'action', composerAction: 'inline' as const, dynamicItems: true, concurrency: 'queue' as const }]
            : ['One', 'Two', 'Three'].map(title => ({ id: title.toLowerCase(), title, position: 'composer.header' as const,
              view: 'action', composerAction: 'inline' as const, visible: true, concurrency: 'queue' as const }))),
          { id: 'replace', title: 'Replace', position: 'composer.header', view: 'action', composerAction: 'inline', visible: true },
        ],
      } } } }];
  const scene = (task = sessionId) => <PluginUiProvider host={<PluginUiHost />}>
    <PluginUiComposerActionScope sessionId={task} editor={editor} disabled={false}>
      <div data-chat-input-root><PluginUiSlot position="composer.header" sessionId={task} /><PluginUiComposerActionStatus /></div>
    </PluginUiComposerActionScope>
  </PluginUiProvider>;
  const view = render(scene());
  const talk = async (binding: (typeof page.bindings)[number], input: Record<string, unknown>) => act(async () => receiveAction({
    requestId: crypto.randomUUID(), ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 }, sessionId,
    composerAction: { ...binding, openId: binding.id, instanceId: 'actions' }, ...input,
  }));
  try {
    await waitFor(() => expect(host.consumers('actions')).toHaveLength(dynamic ? 2 : 4));
    if (dynamic) await act(async () => { host.publish('actions', 'queued', { sessionId }, () => ({ visible: true,
      items: ['One', 'Two', 'Three'].map(title => ({ id: title.toLowerCase(), title })),
    })); });
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    await waitFor(() => expect(page.bindings).toHaveLength(1));
    const one = page.bindings[0];
    await talk(one, { kind: 'composer-action-start' });
    fireEvent.click(screen.getByRole('button', { name: 'Two' }));
    fireEvent.click(screen.getByRole('button', { name: 'Two' }));
    fireEvent.click(screen.getByRole('button', { name: 'Three' }));
    expect(page.bindings).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Two' }).getAttribute('aria-busy')).toBe('true');
    const subscriptions = invoke.mock.calls.filter(([, input]) => input.op === 'native-interest').length;
    await act(async () => { editor.commands.insertContent('Editing '); view.rerender(scene()); });
    expect(screen.getByRole('button', { name: 'One' }).getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('button', { name: 'Two' }).getAttribute('aria-busy')).toBe('true');
    expect(invoke.mock.calls.filter(([, input]) => input.op === 'native-interest')).toHaveLength(subscriptions);
    await talk(one, { kind: 'draft', mode: 'append', text: 'First' });
    expect(editor.getText()).toContain('First');
    await talk(one, { kind: 'composer-action-finish', status: 'success' });
    await waitFor(() => expect(page.bindings).toHaveLength(2));
    expect(page.bindings[1].contributionId).toBe(dynamic ? 'queued' : 'two');
    expect(page.inputs[1]).toEqual(dynamic ? { value: 'two' } : {});
    const two = page.bindings[1];
    await talk(two, { kind: 'composer-action-start' });
    await talk(two, { kind: 'composer-action-finish', status: 'error', message: 'Failed' });
    await waitFor(() => expect(page.bindings).toHaveLength(3));
    expect(page.bindings[2].contributionId).toBe(dynamic ? 'queued' : 'three');
    expect(page.inputs[2]).toEqual(dynamic ? { value: 'three' } : {});
    const three = page.bindings[2];
    await talk(three, { kind: 'composer-action-start' });
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(page.bindings).toHaveLength(4));
    expect(page.bindings[3].contributionId).toBe('replace');
    await talk(three, { kind: 'draft', mode: 'append', text: 'Late' });
    expect(editor.getText()).not.toContain('Late');
    await talk(page.bindings[3], { kind: 'composer-action-start' });
    await talk(page.bindings[3], { kind: 'composer-action-finish', status: 'success' });
    expect(page.bindings).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    fireEvent.click(screen.getByRole('button', { name: 'Two' }));
    view.rerender(scene('other-task'));
    if (dynamic) expect(screen.queryByRole('button', { name: 'Two' })).toBeNull();
    else expect(screen.getByRole('button', { name: 'Two' }).getAttribute('aria-busy')).toBe('false');
    expect(page.bindings).toHaveLength(5);
  } finally { view.unmount(); release(); editor.destroy(); }
});

it.each(['hidden', 'disabled', 'revoked', 'timeout'] as const)('releases queued actions on %s', async change => {
  setDataOwnerGeneration('owner', 1);
  const sessionId = 'queue-cleanup';
  const editor = new Editor({ extensions: [Document, Paragraph, Text] });
  const release = registerPluginUiDraftEditor(sessionId, editor, () => false);
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' }, manifest: {
    schemaVersion: 3, id: 'actions', name: 'Actions', kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
      ui: { resources: [{ uri: 'ui://action', file: 'action.html' }], tools: {} }, host: {
        views: [{ id: 'action', title: 'Action', resourceUri: 'ui://action', scope: 'task' }],
        contributions: ['one', 'two'].map(id => ({ id, title: id, position: 'composer.header', view: 'action',
          composerAction: 'inline' as const, concurrency: 'queue' as const, visible: true })),
      },
    },
  } };
  installed.ghosts = [ghost];
  const scene = () => <PluginUiProvider><PluginUiComposerActionScope sessionId={sessionId} editor={editor} disabled={false}>
    <div data-chat-input-root><PluginUiSlot position="composer.header" sessionId={sessionId} /><PluginUiComposerActionStatus /></div>
  </PluginUiComposerActionScope></PluginUiProvider>;
  const view = render(scene());
  try {
    if (change === 'timeout') vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'one' }));
    if (change === 'timeout') await act(() => vi.advanceTimersByTimeAsync(0));
    else await waitFor(() => expect(page.bindings).toHaveLength(1));
    expect(page.bindings).toHaveLength(1);
    const binding = { ...page.bindings[0], instanceId: 'actions', openId: 'opening' };
    startPluginUiComposerAction(sessionId, binding);
    fireEvent.click(screen.getByRole('button', { name: 'two' }));
    expect(page.bindings).toHaveLength(1);
    if (change === 'timeout') {
      await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
      view.rerender(scene());
      await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
      expect(page.bindings).toHaveLength(2);
      expect(page.bindings[1].contributionId).toBe('two');
      expect(() => finishPluginUiComposerAction(sessionId, binding, { status: 'success' })).toThrow('MCP_APP_ACTION_UNAVAILABLE');
    } else if (change === 'revoked') {
      installed.ghosts = [{ ...ghost, enabled: false }];
      view.rerender(scene());
      expect(screen.queryByRole('button', { name: 'two' })).toBeNull();
      expect(() => finishPluginUiComposerAction(sessionId, binding, { status: 'success' })).toThrow('MCP_APP_ACTION_UNAVAILABLE');
      expect(page.bindings).toHaveLength(1);
    } else {
      await act(async () => { host.publish('actions', 'two', { sessionId }, () => change === 'hidden' ? { visible: false } : { disabled: true }); });
      await act(async () => finishPluginUiComposerAction(sessionId, binding, { status: 'success' }));
      expect(page.bindings).toHaveLength(1);
    }
  } finally { vi.useRealTimers(); view.unmount(); release(); editor.destroy(); }
});

it('retains an action when one of its duplicate presenters unmounts', async () => {
  setDataOwnerGeneration('owner', 1);
  const sessionId = 'duplicate-action';
  const editor = new Editor({ extensions: [Document, Paragraph, Text] });
  const release = registerPluginUiDraftEditor(sessionId, editor, () => false);
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' }, manifest: {
    schemaVersion: 3, id: 'action', name: 'Action', kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
      ui: { resources: [{ uri: 'ui://action', file: 'action.html' }], tools: {} }, host: {
        views: [{ id: 'action', title: 'Action', resourceUri: 'ui://action', scope: 'task' }],
        contributions: [{ id: 'action', title: 'Run', position: 'composer.toolbar', view: 'action', composerAction: 'inline', visible: true }],
      },
    },
  } }];
  const scene = (duplicate: boolean) => <PluginUiProvider><PluginUiComposerActionScope sessionId={sessionId} editor={editor} disabled={false}>
    <div data-chat-input-root><PluginUiSlot position="composer.toolbar" sessionId={sessionId} />
      {duplicate && <PluginUiSlot position="composer.toolbar" sessionId={sessionId} />}<PluginUiComposerActionStatus /></div>
  </PluginUiComposerActionScope></PluginUiProvider>;
  const view = render(scene(true));
  try {
    fireEvent.click(screen.getAllByRole('button', { name: 'Run' })[1]);
    await waitFor(() => expect(page.bindings).toHaveLength(1));
    view.rerender(scene(false));
    expect(screen.getByRole('button', { name: 'Run' }).getAttribute('aria-busy')).toBe('true');
  } finally { view.unmount(); release(); editor.destroy(); }
});

it('keeps the native folder action and opens a workdir plugin only after selection', async () => {
  const openDirectory = vi.fn();
  const scene = () => <PluginUiProvider><PluginUiWorkdirButton sessionId="task-a" path="/project" onOpenDirectory={openDirectory}>
    Project
  </PluginUiWorkdirButton></PluginUiProvider>;
  const view = render(scene());
  fireEvent.click(screen.getByRole('button'));
  expect(openDirectory).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'editor', name: 'Editor', kind: 'chip', entry: 'main.js', version: '1', tools: [],
      mcpApps: { ui: { resources: [{ uri: 'ui://open', file: 'open.html' }], tools: {} }, host: {
        views: [{ id: 'open', title: 'Open', resourceUri: 'ui://open', scope: 'task' }],
        contributions: [{ id: 'open', title: 'Open in', position: 'workdir.menu', view: 'open', presentation: 'popover' }],
      } } } }];
  view.rerender(scene());
  fireEvent.keyDown(screen.getByRole('button', { name: 'Project' }), { key: 'Enter' });
  expect(screen.getByRole('menuitem', { name: 'ccAgent.layout.openWorkingDirAria' })).toBeTruthy();
  expect(page.mounted).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open in · Editor' }));
  expect(await screen.findByText('Local page')).toBeTruthy();
  await waitFor(() => expect(page.mounted).toHaveBeenCalledWith({ workingDir: '/project' }));
  installed.ghosts = [];
  view.rerender(scene());
  expect(screen.queryByText('Local page')).toBeNull();
  expect(screen.getByRole('button', { name: 'ccAgent.layout.openWorkingDirAria' })).toBeTruthy();
});

it('exposes header controls through the existing actions and removes the empty header', async () => {
  const scene = <PluginUiProvider><PluginUiSlot position="composer.header" sessionId="task-a" /></PluginUiProvider>;
  const view = render(scene);
  const original = view.container.innerHTML;
  expect(invoke).not.toHaveBeenCalled();
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'refresh', description: 'Refresh' }], mcpApps: {
        ui: { resources: [], tools: { refresh: { visibility: ['app'] } } }, host: { contributions: [
          { id: 'refresh', title: 'Refresh', position: 'composer.header', icon: 'sparkles', tool: 'refresh' },
          { id: 'plain', title: 'Plain action', position: 'composer.header', tool: 'refresh' },
          { id: 'scope', title: 'Scope', position: 'composer.header', kind: 'select', tool: 'refresh', options: [{ label: 'All', value: 'all' }] },
          { id: 'progress', title: 'Ready', position: 'composer.header', kind: 'status', visible: false },
        ] },
      } } };
  installed.ghosts = [ghost];
  view.rerender(<PluginUiProvider><PluginUiSlot position="composer.header" sessionId="task-a" /></PluginUiProvider>);
  expect(screen.queryByText('Ready')).toBeNull();
  await waitFor(() => expect(host.consumers('planner')).toHaveLength(4));
  await act(async () => { host.publish('planner', 'progress', { sessionId: 'task-a' }, () => ({ title: 'Processing 40%', visible: true })); });
  expect(screen.getByText('Processing 40%')).toBeTruthy();
  await act(async () => { host.publish('planner', 'progress', { sessionId: 'task-a' }, () => ({ title: 'Check the result', visible: true })); });
  expect(screen.getByText('Check the result')).toBeTruthy();
  expect(screen.queryByText('Processing 40%')).toBeNull();
  await act(async () => { host.publish('planner', 'progress', { sessionId: 'task-a' }, () => ({ visible: false })); });
  expect(screen.queryByText('Check the result')).toBeNull();
  const iconButton = screen.getByRole('button', { name: 'Refresh' });
  expect(iconButton.querySelector('svg')).not.toBeNull();
  expect(iconButton.textContent).toBe('');
  expect(screen.getByRole('button', { name: 'Plain action' }).textContent).toBe('Plain action');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('task-a',
    { op: 'plugin-action', instanceId: 'planner', id: 'refresh', value: undefined }));
  fireEvent.click(screen.getByRole('combobox', { name: 'Scope' }));
  fireEvent.click(await screen.findByRole('option', { name: 'All' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('task-a',
    { op: 'plugin-action', instanceId: 'planner', id: 'scope', value: 'all' }));
  for (const inactive of [{ ...ghost, enabled: false }, { ...ghost, approval: { state: 'invalid' as const } }]) {
    installed.ghosts = [inactive];
    view.rerender(<PluginUiProvider><PluginUiSlot position="composer.header" sessionId="task-a" /></PluginUiProvider>);
    expect(view.container.innerHTML).toBe(original);
  }
});

const sidebarGhost = { enabled: true, dir: '/fixture',
  approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
    kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
      ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} }, host: {
        views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'global' }],
        contributions: [{ id: 'summary', title: 'Summary', position: 'sidebar.section', view: 'view' }],
      },
    } } } satisfies InstalledGhost;

it('respects each collapsed section’s plugin name preference when its title changes', async () => {
  setDataOwnerGeneration('sidebar-title-owner');
  const ghost = { ...structuredClone(sidebarGhost), installationSource: { kind: 'local' as const } };
  const contributions: GhostHostUiContribution[] = ghost.manifest.mcpApps.host.contributions;
  const summary = contributions[0]!;
  contributions.push(
    { ...summary, id: 'board', title: 'Board', showPluginName: false },
    { ...summary, id: 'queue', title: 'Queue', showPluginName: true },
  );
  installed.ghosts = [ghost];
  function Sections() {
    return <aside><PluginUiSidebarSections entries={readPluginUiEntries('sidebar.section')} sessionId={null} /></aside>;
  }
  render(<PluginUiProvider><Sections /></PluginUiProvider>);
  const checkButton = (name: string) => {
    const button = screen.getByRole('button', { name, expanded: false });
    expect(button.getAttribute('title')).toBe('Planner · mcpApps.source.local');
  };
  checkButton('Board');
  checkButton('Summary · Planner');
  checkButton('Queue · Planner');
  await waitFor(() => expect(host.consumers('planner')).toHaveLength(3));
  await act(async () => {
    host.publish('planner', 'board', undefined, () => ({ title: '2 pending · 3 running' }));
    host.publish('planner', 'summary', undefined, () => ({ title: 'Updated' }));
    host.publish('planner', 'queue', undefined, () => ({ title: 'Empty' }));
  });
  checkButton('2 pending · 3 running');
  checkButton('Updated · Planner');
  checkButton('Empty · Planner');
  expect(page.mounted).not.toHaveBeenCalled();
});

it('keeps the sidebar view through collapse and releases it immediately on revocation', async () => {
  setDataOwnerGeneration('sidebar-owner');
  const Sections = () => {
    const entries = readPluginUiEntries('sidebar.section');
    return <aside><span>Original sidebar</span>{entries.length > 0 && <PluginUiSidebarSections entries={entries} sessionId={null} />}</aside>;
  };
  const view = render(<PluginUiProvider><Sections /></PluginUiProvider>);
  expect(screen.getByText('Original sidebar')).toBeTruthy(); expect(invoke).not.toHaveBeenCalled();
  const ghost = sidebarGhost;
  installed.ghosts = [ghost];
  view.rerender(<PluginUiProvider><Sections /></PluginUiProvider>);
  expect(page.mounted).not.toHaveBeenCalled();
  const toggle = screen.getByRole('button', { name: 'Summary · Planner' });
  fireEvent.click(toggle);
  expect(await screen.findByText('Local page')).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.getByText('Local page')).toBeTruthy();
  expect(page.released).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  await waitFor(() => expect(page.mounted).toHaveBeenCalledTimes(1));
  fireEvent.click(toggle);
  await waitFor(() => expect(page.released).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('Local page')).toBeNull();
  fireEvent.click(toggle);
  expect(await screen.findByText('Local page')).toBeTruthy();
  fireEvent.click(toggle);
  installed.ghosts = [{ ...ghost, approval: { state: 'invalid' as const } }];
  view.rerender(<PluginUiProvider><Sections /></PluginUiProvider>);
  expect(screen.queryByRole('button', { name: 'Summary · Planner' })).toBeNull();
  expect(page.released).toHaveBeenCalledTimes(2); expect(screen.getByText('Original sidebar')).toBeTruthy();
});

it('restores each sidebar section on remount and waits for visibility to load its page', async () => {
  let visibility!: IntersectionObserverCallback;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { visibility = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });

  const contribution = getApprovedGhostHostUi(sidebarGhost)!.contributions![0]!;
  const entries = [
    { ghost: sidebarGhost, instanceId: 'planner', contribution },
    { ghost: sidebarGhost, instanceId: 'planner', contribution: { ...contribution, id: 'details', title: 'Details' } },
    { ghost: { ...sidebarGhost, manifest: { ...sidebarGhost.manifest, name: 'Second' } }, instanceId: 'planner-copy', contribution },
  ];
  const mount = () => render(<aside><PluginUiSidebarSections entries={entries} sessionId={null} /></aside>);
  const showSidebar = () => act(() => {
    const target = screen.getByRole('complementary');
    const bounds = target.getBoundingClientRect();
    visibility([{ target, boundingClientRect: bounds, intersectionRect: bounds, rootBounds: null,
      intersectionRatio: 1, isIntersecting: true, time: performance.now() }], {} as IntersectionObserver);
  });
  const summary = () => screen.getByRole('button', { name: 'Summary · Planner' });
  const legacyKey = 'sidebar.pluginSection.expanded:planner:summary';
  localStorage.setItem(legacyKey, 'true');
  setDataOwnerGeneration('owner-a');
  const first = mount();
  showSidebar();
  expect(summary().getAttribute('aria-expanded')).toBe('false');
  expect(page.mounted).not.toHaveBeenCalled();
  fireEvent.click(summary());
  await screen.findByText('Local page');
  act(() => setDataOwnerGeneration(null));
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByText('Local page')).toBeNull();

  act(() => setDataOwnerGeneration('owner-b'));
  showSidebar();
  expect(summary().getAttribute('aria-expanded')).toBe('false');
  expect(page.mounted).toHaveBeenCalledTimes(1);
  fireEvent.click(summary());
  await screen.findByText('Local page');
  fireEvent.click(summary());
  act(() => setDataOwnerGeneration('owner-a'));
  expect(summary().getAttribute('aria-expanded')).toBe('true');
  expect(screen.queryByText('Local page')).toBeNull();
  first.unmount();

  const second = mount();
  expect(summary().getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: 'Details · Planner' }).getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByRole('button', { name: 'Summary · Second' }).getAttribute('aria-expanded')).toBe('false');
  expect(page.mounted).toHaveBeenCalledTimes(2);
  showSidebar();
  await screen.findByText('Local page');
  fireEvent.click(summary());
  second.unmount();

  mount();
  showSidebar();
  expect(summary().getAttribute('aria-expanded')).toBe('false');
  expect(page.mounted).toHaveBeenCalledTimes(3);
  localStorage.removeItem(legacyKey);
});

it('runs an approved titlebar action and restores the original chrome after revocation', async () => {
  const Chrome = () => {
    const entries = readPluginUiEntries('window.titlebar');
    return <header><span>Original chrome</span>{entries.length > 0 && <PluginUiSlotControls entries={entries} appearance="titlebar" />}</header>;
  };
  const view = render(<PluginUiProvider><Chrome /></PluginUiProvider>);
  expect(invoke).not.toHaveBeenCalled(); expect(translation.read).not.toHaveBeenCalled();
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'refresh', description: 'Refresh' }], mcpApps: {
        ui: { resources: [], tools: { refresh: { visibility: ['app'] } } }, host: {
          contributions: [{ id: 'refresh', title: 'Refresh', position: 'window.titlebar', tool: 'refresh' }],
        },
      } } };
  installed.ghosts = [ghost];
  view.rerender(<PluginUiProvider><Chrome /></PluginUiProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh · Planner' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(null,
    { op: 'plugin-action', instanceId: 'planner', id: 'refresh', value: undefined }));
  installed.ghosts = [{ ...ghost, approval: { state: 'invalid' as const } }];
  view.rerender(<PluginUiProvider><Chrome /></PluginUiProvider>);
  expect(screen.queryByRole('button', { name: 'Refresh · Planner' })).toBeNull();
  expect(screen.getByText('Original chrome')).toBeTruthy();
});

it('mounts the window host only for enabled and approved host declarations', () => {
  const view = render(<PluginUiProvider host={<span>Window host</span>}>Chat</PluginUiProvider>);
  expect(screen.queryByText('Window host')).toBeNull();
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: { host: { capabilities: ['draft'] } } } };
  installed.ghosts = [ghost];
  view.rerender(<PluginUiProvider host={<span>Window host</span>}>Chat</PluginUiProvider>);
  expect(screen.getByText('Window host')).toBeTruthy();
  view.rerender(<PluginUiProvider enabled={false} host={<span>Window host</span>}>Chat</PluginUiProvider>);
  expect(screen.queryByText('Window host')).toBeNull();
  installed.ghosts = [{ ...ghost, enabled: false }];
  view.rerender(<PluginUiProvider host={<span>Window host</span>}>Chat</PluginUiProvider>);
  expect(screen.queryByText('Window host')).toBeNull();
});
afterEach(async () => { cleanup(); await Promise.resolve(); await Promise.resolve(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([100, 1000])('keeps %i ordinary history rows free of additional payload construction and IPC', (count) => {
  const context = vi.fn(() => ({ message: 'Should not be built' }));
  render(<PluginUiProvider>{Array.from({ length: count }, (_, index) =>
    <PluginUiBody key={index} position="message.body" sessionId="task-a" context={context}><span>Original</span></PluginUiBody>)}
  </PluginUiProvider>);
  expect(screen.getAllByText('Original')).toHaveLength(count);
  expect(context).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
  expect(translation.read).not.toHaveBeenCalled();
});

it('keeps 500 message rows and 1000 tool bodies on their original elements with one stable candidate projection', () => {
  const rowRender = vi.fn();
  const Row = memo(({ candidates }: { candidates: PluginUiMessageCandidates }) => {
    rowRender();
    const message = <span>Original message</span>;
    const tool = <span>Original tool</span>;
    const body = renderPluginUiBody(candidates.messageBody ? { position: 'message.body' } : undefined, message);
    const toolBody = renderPluginUiBody(candidates.toolBody ? { position: 'tool.body' } : undefined, tool);
    expect(body).toBe(message); expect(toolBody).toBe(tool);
    return <article>{body}{toolBody}{toolBody}{candidates.messageActions && <PluginUiSlot position="message.actions" />}
      {candidates.turnFooter && <PluginUiSlot position="turn.footer" />}</article>;
  });
  let projection: PluginUiMessageCandidates | undefined;
  const List = () => {
    const candidates = usePluginUiMessageCandidates();
    projection = candidates;
    return <>{Array.from({ length: 500 }, (_, index) => <Row key={index} candidates={candidates} />)}</>;
  };
  const view = render(<PluginUiProvider><List /></PluginUiProvider>);
  expect(projection).toBe(EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES);
  expect(rowRender).toHaveBeenCalledTimes(500);
  expect(screen.getAllByText('Original tool')).toHaveLength(1000);
  installed.ghosts = [{ enabled: false } as InstalledGhost];
  view.rerender(<PluginUiProvider><List /></PluginUiProvider>);
  expect(projection).toBe(EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES);
  expect(rowRender).toHaveBeenCalledTimes(500);
  expect(invoke).not.toHaveBeenCalled(); expect(translation.read).not.toHaveBeenCalled();
});

it('does not subscribe history when the installed plugin only matches another kind of tool', () => {
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view' }],
          contributions: [{ id: 'body', title: 'Body', position: 'tool.body', view: 'view', match: { tools: ['other'] } }] },
      } } };
  installed.ghosts = [ghost];
  const context = vi.fn(() => ({}));
  render(<PluginUiProvider><PluginUiBody position="tool.body" sessionId="task-a" tool="actual" context={context}>Original</PluginUiBody></PluginUiProvider>);
  expect(screen.getByText('Original')).toBeTruthy(); expect(invoke).not.toHaveBeenCalled(); expect(context).not.toHaveBeenCalled();
});

it.each(['statusbar', 'statusbar.trailing'] as const)('shares a visible %s status source and releases it after unmount', async position => {
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { contributions: [{ id: 'progress', title: 'Ready', position, kind: 'status' }] },
      } } };
  installed.ghosts = [ghost];
  const view = render(<PluginUiProvider><PluginUiSlot position={position} sessionId="task-a" /><PluginUiSlot position={position} sessionId="task-a" /></PluginUiProvider>);
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  expect(host.consumers('planner')).toHaveLength(1);
  await act(async () => { host.publish('planner', 'progress', undefined, () => ({ title: 'Working' })); });
  expect(screen.getAllByText('Working')).toHaveLength(2);
  view.unmount(); await act(async () => {});
  expect(host.consumers('planner')).toBeUndefined();
});

it.each([100, 1000])('subscribes only visible native controls among %i mounted history rows', async count => {
  let report!: IntersectionObserverCallback;
  const elements = new Set<Element>();
  const disconnect = vi.fn();
  const observe = vi.fn((element: Element) => { elements.add(element); });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { report = callback; }
    observe = observe;
    unobserve(element: Element) { elements.delete(element); }
    disconnect = disconnect;
  });
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { contributions: [{ id: 'progress', title: 'Ready', position: 'turn.footer', kind: 'status' }] },
      } } };
  installed.ghosts = [ghost];
  const view = render(<PluginUiProvider>{Array.from({ length: count }, (_, index) =>
    <div key={index} data-message-client-id={`message-${index}`}>
      <PluginUiSlot position="turn.footer" sessionId="task-a" clientId={`message-${index}`} />
    </div>)}
  </PluginUiProvider>);
  await act(async () => {});
  expect(invoke).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledTimes(count);
  const visible = [...elements].slice(0, 3);
  const visibility = (intersecting: boolean) => report(visible.map(target => ({ target, isIntersecting: intersecting })) as IntersectionObserverEntry[], {} as IntersectionObserver);
  await act(async () => { visibility(true); });
  expect(host.consumers('planner')).toHaveLength(3);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0][1].entries).toHaveLength(3);
  const documentVisibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(host.consumers('planner')).toBeUndefined();
  documentVisibility.mockReturnValue('visible');
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(host.consumers('planner')).toHaveLength(3);
  await act(async () => { host.publish('planner', 'progress', { sessionId: 'task-a', clientId: 'message-0' }, () => ({ title: 'Changed' })); });
  expect(screen.getAllByText('Changed')).toHaveLength(1);
  await act(async () => { visibility(false); });
  expect(host.consumers('planner')).toBeUndefined();
  const build = vi.fn(() => ({ title: 'Offscreen' }));
  host.publish('planner', 'progress', undefined, build);
  expect(build).not.toHaveBeenCalled();
  view.unmount();
  expect(elements.size).toBe(0);
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it('keeps one authorized pet across prompt changes, offers a retry on failure and releases it on disable', async () => {
  const host = { views: [{ id: 'buddy', title: 'Buddy', resourceUri: 'ui://pet' }],
    composerPet: { view: 'buddy', width: 48, height: 60, overhang: 12 } };
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'buddy', name: 'Buddy', kind: 'chip', entry: 'main.js', version: '1', tools: [],
      mcpApps: { host, ui: { resources: [{ uri: 'ui://pet', file: 'view.html' }], tools: {} } } } };
  const anchor = createRef<HTMLDivElement>();
  const task = (waiting = false) => <PluginUiProvider><section data-pet-bounds="">
    {waiting && <div>Confirm</div>}
    <TaskComposerPet scope="task" activity={waiting ? 'waiting' : 'running'}>
      {!waiting && <div ref={anchor}><TaskPetInput anchor={anchor} editor={null} /></div>}
    </TaskComposerPet>
  </section></PluginUiProvider>;
  installed.ghosts = [ghost];
  const view = render(task());
  expect(page.mounted).not.toHaveBeenCalled();
  installed.ghosts = [{ ...ghost, approvedComposerPet: composerPetApproval(host) }];
  view.rerender(task());
  const content = await screen.findByText('Local page');
  view.rerender(task(true));
  expect(screen.getByText('Local page')).toBe(content);
  view.rerender(task());
  expect(page.mounted).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('Fail'));
  expect(screen.getByRole('alert').textContent).toContain('mcpApps.loadFailed');
  fireEvent.click(screen.getByText('mcpApps.retry'));
  expect(await screen.findByText('Local page')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(page.mounted).toHaveBeenCalledTimes(2);
  installed.ghosts = [{ ...installed.ghosts[0], enabled: false }];
  view.rerender(task());
  expect(screen.queryByText('Local page')).toBeNull();
  expect(page.released).toHaveBeenCalledTimes(2);
});

it.each(['statusbar', 'statusbar.trailing'] as const)('isolates opted-in remote %s status from actions and local controls', async position => {
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'run', description: 'Run' }], agent: { hostTools: ['history'] }, mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { contributions: [
          { id: 'progress', title: 'Ready', position, kind: 'status', remoteSessions: true },
          { id: 'local', title: 'Local', position, kind: 'status' },
          { id: 'action', title: 'Run', position, tool: 'run', remoteSessions: true },
        ] },
      } } };
  installed.ghosts = [ghost];
  const authority = {};
  host = new NativePluginUiState({ owner: () => 'owner', authority: () => authority, remoteAvailable: () => true,
    demand: () => {}, send: (_caller, epoch, updates) => receive?.({ epoch, updates }) });
  const slot = (deviceId: string, disabled = false) => <PluginUiProvider>
    <PluginUiSlot position={position} sessionId="task-a" deviceId={deviceId} disabled={disabled} />
  </PluginUiProvider>;
  const view = render(slot('a'));
  await waitFor(() => expect(host.consumers('planner')).toEqual([expect.objectContaining({ id: 'progress', deviceId: 'a' })]));
  expect(screen.getByText('Ready')).toBeTruthy();
  expect(screen.queryByText('Local')).toBeNull();
  expect(screen.queryByText('Run')).toBeNull();
  await act(async () => { host.publish('planner', 'progress', host.consumers('planner')![0], () => ({ title: 'A' })); });
  expect(screen.getByText('A')).toBeTruthy();
  view.rerender(slot('b'));
  expect(screen.queryByText('A')).toBeNull();
  await waitFor(() => expect(host.consumers('planner')?.[0]?.deviceId).toBe('b'));
  installed.ghosts = [{ ...ghost, manifest: { ...ghost.manifest, agent: {} } }];
  view.rerender(slot('b'));
  await waitFor(() => expect(host.consumers('planner')).toBeUndefined());
  expect(screen.queryByText('Ready')).toBeNull();
  installed.ghosts = [ghost];
  view.rerender(slot('b'));
  await waitFor(() => expect(host.consumers('planner')?.[0]?.deviceId).toBe('b'));
  view.rerender(slot('b', true));
  await waitFor(() => expect(host.consumers('planner')).toBeUndefined());
});

it.each(['statusbar', 'statusbar.trailing'] as const)('renders and runs opted-in remote %s buttons against the target device only', async position => {
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
      kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'run', description: 'Run' }],
      agent: { hostTools: ['history'] }, mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
        host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], contributions: [
          { id: 'run', title: 'Run remote', position, kind: 'button', tool: 'run', remoteSessions: true },
          { id: 'open', title: 'Open remote', position, kind: 'button', view: 'view', presentation: 'popover', remoteSessions: true },
          { id: 'plain', title: 'Not remote', position, kind: 'button', tool: 'run' },
          { id: 'no-kind', title: 'No kind', position, tool: 'run', remoteSessions: true },
          { id: 'no-popover', title: 'No popover', position, kind: 'button', view: 'view', remoteSessions: true },
        ] },
      } } };
  installed.ghosts = [ghost];
  let allowed = true;
  const authority = {};
  host = new NativePluginUiState({ owner: () => 'owner', authority: () => authority,
    remoteAvailable: deviceId => allowed && (deviceId === 'device-b' || deviceId === 'device-c'),
    demand: () => {}, send: (_caller, epoch, updates) => receive?.({ epoch, updates }) });
  const slot = (deviceId: string, disabled = false) => <PluginUiProvider>
    <PluginUiSlot position={position} sessionId="task-a" deviceId={deviceId} disabled={disabled} />
  </PluginUiProvider>;
  const view = render(slot('device-b'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run remote' })).toBeTruthy());
  expect(screen.getByRole('button', { name: 'Open remote' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Not remote' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'No kind' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'No popover' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Run remote' }));
  expect(invoke).toHaveBeenCalledWith('task-a', { op: 'plugin-action', instanceId: 'planner', id: 'run', value: undefined, deviceId: 'device-b' });

  fireEvent.click(screen.getByRole('button', { name: 'Open remote' }));
  expect(await screen.findByText('Local page')).toBeTruthy();
  expect(page.targets.at(-1)).toEqual({ deviceId: 'device-b', sessionId: 'task-a', viewId: 'view' });

  view.rerender(slot('device-c'));
  await waitFor(() => expect(host.consumers('planner')?.[0]?.deviceId).toBe('device-c'));
  expect(screen.queryByText('Local page')).toBeNull();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run remote' })).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Run remote' }));
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('task-a', { op: 'plugin-action', instanceId: 'planner', id: 'run', value: undefined, deviceId: 'device-c' }));

  view.rerender(slot('device-b'));
  await waitFor(() => expect(host.consumers('planner')?.[0]?.deviceId).toBe('device-b'));
  allowed = false;
  act(() => host.refreshRemote());
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Run remote' })).toBeNull());
  expect(screen.queryByRole('button', { name: 'Open remote' })).toBeNull();
  allowed = true;
  act(() => host.refreshRemote());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run remote' })).toBeTruthy());

  view.rerender(slot(sharedTaskHostPeer('task-a', 'device-b')));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Run remote' })).toBeNull());
  view.rerender(slot('device-b', true));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Run remote' })).toBeNull());
  view.rerender(slot('device-b'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run remote' })).toBeTruthy());

  installed.ghosts = [{ ...ghost, manifest: { ...ghost.manifest, agent: {} } }];
  view.rerender(slot('device-b'));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Run remote' })).toBeNull());
  installed.ghosts = [{ ...ghost, enabled: false }];
  view.rerender(slot('device-b'));
  expect(screen.queryByRole('button', { name: 'Run remote' })).toBeNull();
  view.unmount();
});
