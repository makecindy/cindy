import { describe, it, expect, vi } from 'vitest';
vi.mock('../cardStoreDb.js', () => ({ getGhostCard: vi.fn(), upsertGhostCard: vi.fn() }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: vi.fn(), isDataOwnerBroadcastScopeCurrent: vi.fn(), tapWindowBroadcast: vi.fn(), getSafeDataOwnerPushStamp: vi.fn() }));
import { PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE } from '@cindy/maker-shared/ghost-card-form';
import { createPluginIdentityRemoteProvider, createGhostCardRemoteProvider, projectGhostCardBlocks, projectRichCardParts, omitEndedPrOpenOnly, projectGhostCardActions, persistGhostCardWithRemoteChange, findGhostForRemotePluginIdentity } from '../cardRemoteResource.js';
import { upsertGhostCard } from '../cardStoreDb.js';
import { sanitizeGhostCardHtml } from '../cardSanitizer.js';
import { isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast } from '../../device-link/broadcast-tap.js';
import { buildAttachmentOssRef } from '@cindy/device-link';
import { renderMailCard } from '../mailCards';
import { parseMailAttachmentUpload } from '../mailAttachmentUpload';
import { configureMailAttachmentHost, prepareMailAttachmentUpload } from '../mailAttachmentUpload';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
const uploadFixture = vi.hoisted(() => ({ materialize: vi.fn() }));
const image = `cindy-media://blobs/${'b'.repeat(64)}.png`;
const audio = `cindy-media://blobs/${'c'.repeat(64)}.mp3`;
const request = { ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['s', 'c']) }, client: { protocolVersion: 1, primitives: [] } };
const context = { controllerDeviceId: 'phone' };

it('discovers one plain shortcut per enabled card and routes it through revision-checked card clicks', async () => {
  const sanitized = sanitizeGhostCardHtml('<p>Private details</p>' +
    '<button data-ghost-action="play" data-ghost-task-shortcut="gamepad" data-ghost-task-shortcut-title="A &amp; B">Play</button>' +
    '<button data-ghost-action="wall" data-ghost-task-shortcut="globe">Review</button>');
  if (!sanitized.ok) throw new Error(sanitized.reason);
  const card = { sessionId: 's', callId: 'c', ghostId: 'studio', html: sanitized.html, height: 100, v: 2 };
  const dispatch = vi.fn(async () => true);
  const authorize = vi.fn(async () => {});
  let current = true;
  const list = vi.fn(async () => [card, { ...card, callId: 'other', sessionId: 'other' },
    { ...card, callId: 'off', ghostId: 'disabled' }]);
  const provider = createGhostCardRemoteProvider({ readCard: async () => card, authorize,
    listTaskShortcuts: list, captureScope: () => () => current,
    interactions: { externalLinks: () => false, taskShortcutPlugins: () => new Set(['studio']), dispatch } });
  const query = { query: 'task-shortcuts', ref: { ...request.ref, id: 's' },
    client: { protocolVersion: 1, primitives: ['plugin-card-actions'] } };
  const result = await provider.get!(context, query);
  expect(authorize.mock.calls).toEqual([['s'], ['s']]);
  const revision = createHash('sha256').update(card.html).digest('hex');
  expect(result.blocks).toEqual([{ id: 'c', primitive: 'plugin-card-actions', fallbackMarkdown: '',
    data: { pluginId: 'studio', revision, items: [{ id: 'play', label: 'Play', disabled: false,
      taskShortcut: { icon: 'gamepad', title: 'A & B' } }] } }]);
  const click = { client: query.client, collectionId: 'plugin-results', resourceRef: request.ref,
    actionId: 'play', input: { revision, pageId: 'mobile' } };
  await provider.invoke!(context, click);
  expect(dispatch).toHaveBeenCalledTimes(1);
  card.html = '<button data-ghost-action="play">Restart</button>';
  expect((await provider.get!(context, query)).blocks).toEqual([]);
  await expect(provider.invoke!(context, click)).rejects.toThrow('no longer available');
  expect(dispatch).toHaveBeenCalledTimes(1);
  list.mockImplementationOnce(async () => { current = false; return [card]; });
  await expect(provider.get!(context, query)).rejects.toThrow('Task unavailable');
});

it('keeps contextual, duplicate and unknown card actions out of the task header', () => {
  const button = '<button data-ghost-action="open" data-ghost-task-shortcut="panel">Open</button>';
  const fields = JSON.stringify([{ name: 'body', label: 'Message', value: 'Saved' }]).replace(/"/g, '&quot;');
  for (const html of [
    button.replace('panel', 'custom'),
    ...['disabled', 'data-ghost-prompt=""', 'data-ghost-submit="true"', 'data-ghost-model-select=""',
      'data-ghost-link="https://example.com"', 'data-ghost-toggle="on"'].map(attr => button.replace('<button', `<button ${attr}`)),
    `<div data-ghost-form="${fields}">Message</div>${button}`,
    '<button data-ghost-action="open" data-ghost-prompt="Name">Edit</button>' + button,
  ]) {
    const card = sanitizeGhostCardHtml(html);
    if (!card.ok) throw new Error(card.reason);
    const items = projectGhostCardActions(card.html, true);
    expect(items.length).toBeGreaterThan(0);
    expect(items.some(item => item.taskShortcut), html).toBe(false);
  }
});

it('reads only the task archive decision and rechecks access before returning it', async () => {
  let current = true;
  const authorize = vi.fn(async () => {});
  const archiveStatus = vi.fn(async (): Promise<TaskArchiveSnapshot> => ({ status: 'ready', humanRevision: 'rev1' }));
  const readCard = vi.fn();
  const provider = createGhostCardRemoteProvider({ readCard, authorize, archiveStatus, captureScope: () => () => current });
  const query = { ...request, query: 'task-auto-archive', ref: { ...request.ref, id: 's' } };
  const response = await provider.get!(context, query);
  expect(response.blocks?.map(block => block.data)).toEqual([{ archiveStatus: 'ready', humanRevision: 'rev1' }]);
  expect(authorize.mock.calls).toEqual([['s'], ['s']]);
  expect(readCard).not.toHaveBeenCalled();
  archiveStatus.mockResolvedValueOnce({ status: 'disabled' }).mockResolvedValueOnce({ status: 'disabled', optedOut: true });
  const blocked = await provider.get!(context, query);
  const optedOut = await provider.get!(context, query);
  expect(blocked.blocks?.[0]?.data).toEqual({ archiveStatus: 'disabled', humanRevision: undefined });
  expect(optedOut.blocks?.[0]?.data).toEqual({ archiveStatus: 'disabled', humanRevision: undefined, optedOut: true });
  expect(optedOut.revision).not.toBe(blocked.revision);
  archiveStatus.mockImplementationOnce(async () => { current = false; return { status: 'ready', humanRevision: 'rev1' }; });
  await expect(provider.get!(context, query)).rejects.toThrow('Task unavailable');
});

it('discovers persisted spawned cards through the scoped resource list', async () => {
  let current = true;
  const list = vi.fn(async () => ['c::sp1', 'c::sp2']);
  const authorize = vi.fn(async () => {});
  const provider = createGhostCardRemoteProvider({
    readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'plugin', html: '<p>root</p>', height: 80, v: 1 }),
    listSpawnCallIds: list,
    authorize, captureScope: () => () => current,
  });
  const query = { client: request.client, collectionId: 'plugin-results', query: '["s","c"]', limit: 1 };
  const page = await provider.list(context, query);
  expect(page.items.map(item => item.ref.id)).toEqual(['["s","c::sp1"]']);
  expect(page.items[0]).not.toHaveProperty('blocks');
  expect(list).toHaveBeenCalledWith('s', 'c', 'plugin', undefined, 2);
  expect(authorize).toHaveBeenCalledWith('s');
  current = false;
  await expect(provider.list(context, query)).rejects.toThrow('Card does not exist');
});

it('negotiates native task navigation per reader and retains the fallback action for old phones', async () => {
  const html = '<button data-ghost-action="open" data-ghost-session-link="cindy://session/target">Open task</button>';
  let permitted = true;
  const provider = createGhostCardRemoteProvider({
    readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'example', html, v: 2, height: 80 }),
    authorize: async () => {}, captureScope: () => () => true,
    interactions: { externalLinks: () => permitted, dispatch: async () => true },
  });
  const read = async (native: boolean) => {
    const result = await provider.get!(context, { ...request, client: { protocolVersion: 1,
      primitives: ['plugin-card-actions', ...(native ? ['plugin-card-session-links'] : [])] } });
    return result.blocks?.find(block => block.id === 'actions')?.data;
  };
  expect(await read(false)).toMatchObject({ items: [{ id: 'open', label: 'Open task' }] });
  expect((await read(false) as { items: unknown[] }).items[0]).not.toHaveProperty('url');
  expect(await read(true)).toMatchObject({ items: [{ id: 'link:0', label: 'Open task', url: 'cindy://session/target' }] });
  permitted = false;
  expect((await read(true) as { items: unknown[] }).items[0]).not.toHaveProperty('url');
});

it('negotiates cross-device native task links separately so older phones keep the fallback action', async () => {
  const html = '<button data-ghost-action="pr:open-task" data-ghost-session-link="cindy://session/target?device=studio">Open task</button>';
  let permitted = true;
  const dispatch = vi.fn(async () => true);
  const provider = createGhostCardRemoteProvider({
    readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'example', html, v: 2, height: 80 }),
    authorize: async () => {}, captureScope: () => () => true,
    interactions: { externalLinks: () => permitted, dispatch },
  });
  const read = async (primitives: string[]) => {
    const result = await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives } });
    return {
      revision: result.revision,
      data: result.blocks?.find(block => block.id === 'actions')?.data as { items: Array<Record<string, unknown>> },
    };
  };
  const fallback = await read(['plugin-card-actions']);
  expect(fallback.data).toMatchObject({ items: [{ id: 'pr:open-task', label: 'Open task' }] });
  const oldPhone = await read(['plugin-card-actions', 'plugin-card-session-links']);
  expect(oldPhone.data.items).toMatchObject([{ id: 'pr:open-task', label: 'Open task' }]);
  expect(oldPhone.data.items[0]).not.toHaveProperty('url');
  const remoteWithoutBase = await read(['plugin-card-actions', PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE]);
  expect(remoteWithoutBase.data.items).toMatchObject([{ id: 'pr:open-task', label: 'Open task' }]);
  expect(remoteWithoutBase.data.items[0]).not.toHaveProperty('url');
  await provider.invoke!(context, {
    client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-session-links'] },
    collectionId: request.ref.collectionId,
    resourceRef: request.ref,
    actionId: 'pr:open-task',
    input: { revision: oldPhone.revision, pageId: 'page-1' },
  });
  expect(dispatch).toHaveBeenCalledWith('c', 'pr:open-task', undefined, 'page-1', 'example', context.controllerDeviceId, undefined);
  expect((await read(['plugin-card-actions', 'plugin-card-session-links', PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE])).data.items)
    .toMatchObject([{ id: 'link:0', label: 'Open task', url: 'cindy://session/target?device=studio' }]);
  permitted = false;
  expect((await read(['plugin-card-actions', 'plugin-card-session-links', PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE])).data.items[0])
    .not.toHaveProperty('url');
});

it('mail imports reuse task attachment cleanup and verify downloaded bytes before provider delivery', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-upload-test-'));
  try {
    const file = path.join(dir, 'plan.pdf'), bytes = Buffer.from('test attachment');
    await fs.writeFile(file, bytes);
    const accepted = vi.fn(), discard = vi.fn(async () => {});
    uploadFixture.materialize.mockResolvedValue({ message: { content: [{ type: 'file', path: file }] },
      cleanupAfterAcceptance: accepted, cleanupBeforeAcceptance: discard });
    const upload = { name: 'plan.pdf', url: buildAttachmentOssRef({ ossKey: 'fixture', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }) };
    configureMailAttachmentHost({ writeTempFile: vi.fn(), materializeDirectSendOssAttachments: uploadFixture.materialize });
    const result = await prepareMailAttachmentUpload(upload, 'task');
    expect(uploadFixture.materialize).toHaveBeenCalledWith('task', expect.objectContaining({ type: 'user' }), {});
    expect(result.attachment).toMatchObject({ path: file, filename: 'plan.pdf', bytes: bytes.length });
    result.accepted(); expect(accepted).toHaveBeenCalledOnce(); expect(discard).not.toHaveBeenCalled();
    await fs.writeFile(file, 'wrong bytes');
    await expect(prepareMailAttachmentUpload(upload, 'task')).rejects.toThrow('MAIL_ATTACHMENT_INTEGRITY');
    expect(discard).toHaveBeenCalledOnce();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('projects phone attachment support and rejects local paths, oversized uploads and terminal drafts', async () => {
  const mail = { accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc', from: 'self@example.test',
    state: 'draft' as const, status: 'Ready', sendLabel: 'Send', fromLabel: 'From', attachments: [],
    fields: [...['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name })),
      { name: 'attachmentItems', label: 'Files', value: '[]', kind: 'mail-attachments' as const }] };
  let html = renderMailCard(mail);
  const dispatch = vi.fn(async () => true);
  const provider = createGhostCardRemoteProvider({
    readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'mail', html, v: 2, height: 100 }),
    authorize: async () => {}, captureScope: () => () => true, interactions: { externalLinks: () => false, dispatch },
  });
  const resource = await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-forms'] } });
  expect(resource.blocks?.[0].data).toHaveProperty('mailUpload', true);
  const upload = { name: 'plan.pdf', url: buildAttachmentOssRef({ ossKey: 'fixture', size: 100, sha256: 'a'.repeat(64), mimeType: 'application/pdf' }) };
  const values = Object.fromEntries(mail.fields.map(f => [f.name, f.value]));
  const base = { client: request.client, collectionId: 'plugin-results', resourceRef: request.ref, actionId: `mail:attach:${mail.key}`,
    input: { revision: resource.revision, pageId: 'page', mailAttachment: upload, formValues: values } };
  await provider.invoke!(context, base);
  expect(dispatch).toHaveBeenLastCalledWith('c', base.actionId, undefined, 'page', 'mail', 'phone', values, false, upload);
  for (const invalid of [{ ...upload, url: '/private/mail.pdf' }, { ...upload, name: '../secret' },
    { ...upload, url: buildAttachmentOssRef({ ossKey: 'large', size: 17 * 1024 * 1024, sha256: 'a'.repeat(64) }) }]) {
    expect(parseMailAttachmentUpload(invalid)).toBeNull();
    await expect(provider.invoke!(context, { ...base, input: { ...base.input, mailAttachment: invalid } })).rejects.toThrow();
  }
  html = renderMailCard({ ...mail, state: 'deleted' });
  await expect(provider.invoke!(context, base)).rejects.toThrow();
  expect(dispatch).toHaveBeenCalledTimes(1);
});

describe('native mobile card actions', () => {
  it('accepts edits across autosave revisions but rejects replaced form identities and forged actions', async () => {
    const fields = JSON.stringify([{ name: 'body', label: 'Message', value: 'Saved' }]).replace(/"/g, '&quot;');
    let html = `<div data-ghost-form="${fields}" data-ghost-change="change:one">Saved</div><button data-ghost-action="send:one" data-ghost-submit="true">Send</button>`;
    const dispatch = vi.fn(async () => true);
    const provider = createGhostCardRemoteProvider({ readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'mail', html, v: 2, height: 100 }),
      authorize: async () => {}, captureScope: () => () => true, interactions: { externalLinks: () => false, dispatch } });
    const base = { client: request.client, collectionId: 'plugin-results', resourceRef: request.ref, actionId: 'change:one',
      input: { revision: 'earlier-save', pageId: 'page', formChange: true, formValues: { body: 'Latest' } } };
    await provider.invoke!(context, base);
    expect(dispatch).toHaveBeenLastCalledWith('c', 'change:one', undefined, 'page', 'mail', 'phone', { body: 'Latest' }, true);
    await provider.invoke!(context, { ...base, actionId: 'send:one', input: { ...base.input, formChange: false, formKey: 'change:one' } });
    await expect(provider.invoke!(context, { ...base, actionId: 'forged' })).rejects.toThrow();
    html = html.replaceAll(':one', ':two');
    await expect(provider.invoke!(context, base)).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
  it('projects editable fields and rejects old-client, partial and stale submissions', async () => {
    const form = [{ name: 'body', label: 'Message', value: 'Original', multiline: true }];
    const html = `<div data-ghost-form="${JSON.stringify(form).replace(/"/g, '&quot;')}">Original</div><button data-ghost-action="send" data-ghost-submit="true">Send</button>`;
    const dispatch = vi.fn(async () => true);
    const provider = createGhostCardRemoteProvider({ readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'mail', html, v: 2, height: 160 }),
      authorize: async () => {}, captureScope: () => () => true, interactions: { externalLinks: () => false, dispatch } });
    const legacy = await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions'] } });
    expect(legacy.blocks?.find(block => block.id === 'text')?.fallbackMarkdown).toContain('Original');
    expect(legacy.blocks?.find(block => block.id === 'actions')?.data).toEqual(expect.objectContaining({ items: [expect.objectContaining({ disabled: true })] }));
    const resource = await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-forms'] } });
    expect(resource.blocks?.find(block => block.id === 'actions')?.data).toEqual(expect.objectContaining({ form }));
    expect(resource.blocks?.find(block => block.id === 'text')?.fallbackMarkdown).not.toContain('Original');
    const base = { client: request.client, collectionId: 'plugin-results', resourceRef: request.ref, actionId: 'send', input: { revision: resource.revision, pageId: 'page' } };
    for (const values of [undefined, {}, { extra: 'text' }, { body: 'x'.repeat(16001) }])
      await expect(provider.invoke!(context, { ...base, input: { ...base.input, formValues: values } })).rejects.toThrow();
    await provider.invoke!(context, { ...base, input: { ...base.input, formValues: { body: 'Edited' } } });
    expect(dispatch).toHaveBeenCalledWith('c', 'send', undefined, 'page', 'mail', 'phone', { body: 'Edited' });
    await expect(provider.invoke!(context, { ...base, input: { ...base.input, revision: 'old', formValues: { body: 'Edited' } } })).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it('projects declared buttons and approved links, preserving required text input and disabled state', () => {
    const html = '<button data-ghost-action="edit" data-ghost-prompt="Describe &amp; edit">Edit <b>image</b></button><button data-ghost-action="delete" disabled>Delete</button><a data-ghost-link="https://example.com/?a=1&amp;b=2">Visit</a>';
    expect(projectGhostCardActions(html, false)).toEqual([
      { id: 'edit', label: 'Edit image', prompt: 'Describe & edit', disabled: false },
      { id: 'delete', label: 'Delete', disabled: true },
    ]);
    expect(projectGhostCardActions(html, true)[2]).toEqual({ id: 'link:2', label: 'Visit', url: 'https://example.com/?a=1&b=2', disabled: false });
  });
  it('checks the actual persisted card revision and declaration before dispatch, and keeps legacy clients inert', async () => {
    let html = '<button data-ghost-action="edit" data-ghost-prompt="Describe">Edit</button>';
    const dispatch = vi.fn(async () => true);
    const provider = createGhostCardRemoteProvider({
      readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'art', html, v: 1, height: 100 }),
      authorize: async () => {}, captureScope: () => () => true,
      interactions: { externalLinks: () => true, dispatch },
    });
    const old = await provider.get!(context, request);
    expect(old.blocks?.some(b => b.primitive === 'plugin-card-actions')).toBe(false);
    const resource = await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions'] } });
    const base = { client: request.client, collectionId: 'plugin-results', resourceRef: request.ref, actionId: 'edit', input: { revision: resource.revision, pageId: 'page', prompt: 'Change it' } };
    await expect(provider.invoke!(context, { ...base, actionId: 'forged' })).rejects.toThrow();
    await expect(provider.invoke!(context, { ...base, input: { ...base.input, prompt: '' } })).rejects.toThrow();
    await provider.invoke!(context, base);
    expect(dispatch).toHaveBeenCalledWith('c', 'edit', 'Change it', 'page', 'art', 'phone', undefined);
    html = '<p>Changed</p>';
    await expect(provider.invoke!(context, base)).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
    html = '<div data-cindy-superseded-by="new" hidden></div><p>Latest status is below</p><button data-ghost-action="edit">Edit</button>';
    const moved = await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions'] } });
    expect(moved.blocks?.[0].fallbackMarkdown).toContain('Latest status is below');
    expect(moved.blocks?.find(b => b.primitive === 'plugin-card-actions')?.data).toMatchObject({ supersededBy: 'new', items: [] });
    await expect(provider.invoke!(context, { ...base, input: { ...base.input, revision: moved.revision } })).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('desktop controller card markup', () => {
  const desktop = { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-html'] };
  it('returns the stored card only to readers that ask for it, never for mail cards', async () => {
    let html = '<div style="color:red"><button data-ghost-action="pick" data-ghost-model-select="">Model</button></div>';
    const provider = createGhostCardRemoteProvider({
      readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'cindy-github', html, v: 1, height: 240 }),
      authorize: async () => {}, captureScope: () => () => true,
      interactions: { externalLinks: () => true, dispatch: async () => true },
    });
    const card = async (client: typeof desktop) =>
      (((await provider.get!(context, { ...request, client })).blocks?.find(b => b.id === 'actions')?.data) as { card?: unknown } | undefined)?.card;
    expect(await card(desktop)).toEqual({ html, height: 240, externalLinks: true });
    expect(await card({ protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich'] })).toBeUndefined();
    html = renderMailCard({ accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc', from: 'self@example.test',
      state: 'draft', status: 'Ready', sendLabel: 'Send', fromLabel: 'From', attachments: [],
      fields: ['to', 'subject', 'body'].map(name => ({ name, label: name, value: name })) });
    expect(await card(desktop)).toBeUndefined();
  });
  it('forwards a valid model choice and rejects malformed or autosave choices', async () => {
    const html = '<button data-ghost-action="pick" data-ghost-model-select="">Model</button><button data-ghost-action="change">x</button>';
    const dispatch = vi.fn(async () => true);
    const provider = createGhostCardRemoteProvider({
      readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'cindy-github', html, v: 1, height: 80 }),
      authorize: async () => {}, captureScope: () => () => true,
      interactions: { externalLinks: () => false, dispatch },
    });
    const { revision } = await provider.get!(context, { ...request, client: desktop });
    const route = { agentKind: 'cc', providerId: 'anthropic', model: 'm', effort: 'low', fastMode: false, agentDeviceId: 'controller' };
    const base = { client: desktop, collectionId: 'plugin-results', resourceRef: request.ref, actionId: 'pick', input: { revision, pageId: 'page', modelSelection: route } };
    await provider.invoke!({ controllerDeviceId: 'controller' }, base);
    expect(dispatch).toHaveBeenCalledWith('c', 'pick', undefined, 'page', 'cindy-github', 'controller', undefined, undefined, undefined, route);
    await expect(provider.invoke!(context, { ...base, input: { ...base.input, modelSelection: { ...route, agentDeviceId: 'local' } } })).rejects.toThrow();
    await expect(provider.invoke!(context, { ...base, input: { ...base.input, formChange: true } })).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('read-only plugin card projection', () => {
  it('preserves readable text and managed assets, never HTML, styles or executable actions', () => {
    const blocks = projectGhostCardBlocks(`<style>p{color:red}</style><h2>Result &amp; title</h2><p>Done</p><img src="${image}"/><div data-ghost-audio="${audio}"></div><button data-ghost-action="delete">Delete</button><script>secret()</script><img src="file:///secret"/>`);
    expect(blocks[0].fallbackMarkdown).toBe('Result & title\nDone\n\nDelete');
    expect(blocks.filter((b) => b.data).map((b) => b.data)).toEqual([{ url: image }, { url: audio }]);
    expect(JSON.stringify(blocks)).not.toMatch(/<|secret|color:red|data-ghost-action/);
  });
  it('does not let tags assembled from leftover pieces survive the text projection', () => {
    const blocks = projectGhostCardBlocks('<p>a<scr<b></b>ipt>x</scr<b></b>ipt>b</p><sc<script></script>ript>y</sc<script></script>ript>');
    expect(blocks[0].fallbackMarkdown).not.toMatch(/<|script/i);
  });
  it('preserves image descriptions and declared destinations as inert text', () => {
    const blocks = projectGhostCardBlocks(`<img src="${image}" alt="A chart"/><a data-ghost-link="https://example.com/?a=1&amp;b=2">Report</a>`);
    expect(blocks[0].fallbackMarkdown).toContain('A chart');
    expect(blocks[0].fallbackMarkdown).toContain('a=1&b=2');
    expect(blocks[0].fallbackMarkdown).toContain('Report');
  });
  it('invalidates only after persistence and with the task boundary', async () => {
    let resolve!: () => void;
    vi.mocked(upsertGhostCard).mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    vi.mocked(isDataOwnerBroadcastScopeCurrent).mockReturnValue(true);
    const write = persistGhostCardWithRemoteChange({ callId: 'c', sessionId: 's', ghostId: 'art', html: '<p>Done</p>', v: 1, height: 100, updatedAt: 1 });
    expect(tapWindowBroadcast).not.toHaveBeenCalled();
    resolve(); await write;
    expect(tapWindowBroadcast).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sessionId: 's' }), undefined);
    vi.mocked(tapWindowBroadcast).mockClear();
    vi.mocked(isDataOwnerBroadcastScopeCurrent).mockReturnValue(false);
    await persistGhostCardWithRemoteChange({ callId: 'c', sessionId: 's', ghostId: 'art', html: '<p>Done</p>', v: 1, height: 100, updatedAt: 1 });
    expect(tapWindowBroadcast).not.toHaveBeenCalled();
  });
  it('reads only the requested task card and rechecks access after I/O', async () => {
    const authorize = vi.fn(async () => {});
    const readCard = vi.fn(async () => ({ sessionId: 's', callId: 'c', ghostId: 'art', html: '<p>Done</p>', v: 1, height: 100 }));
    const provider = createGhostCardRemoteProvider({ readCard, authorize, captureScope: () => () => true });
    const result = await provider.get!(context, request);
    expect(result.blocks?.[0].fallbackMarkdown).toBe('Done');
    expect(result).not.toHaveProperty('actions');
    expect(authorize.mock.calls).toEqual([['s'], ['s']]);
    readCard.mockResolvedValue({ sessionId: 'other', callId: 'c', ghostId: 'art', html: '<p>private</p>', v: 1, height: 100 });
    await expect(provider.get!(context, request)).rejects.toThrow('Card does not exist');
  });
  it('rejects hidden tasks, malformed refs, missing cards and late owner changes', async () => {
    const readCard = vi.fn(async () => ({ sessionId: 's', callId: 'c', ghostId: 'art', html: '<p>private</p>', v: 1, height: 100 }));
    const provider = createGhostCardRemoteProvider({ readCard, authorize: async () => {}, captureScope: () => () => false });
    await expect(provider.get!(context, request)).rejects.toThrow('Card does not exist');
    readCard.mockClear();
    await expect(provider.get!(context, { ...request, ref: { ...request.ref, id: 'bad' } })).rejects.toThrow('Card does not exist');
    expect(readCard).not.toHaveBeenCalled();
    const hidden = createGhostCardRemoteProvider({ readCard, authorize: async () => { throw new Error('hidden'); }, captureScope: () => () => true });
    await expect(hidden.get!(context, request)).rejects.toThrow('hidden');
    expect(readCard).not.toHaveBeenCalled();
    const missing = createGhostCardRemoteProvider({ readCard: async () => null, authorize: async () => {}, captureScope: () => () => true });
    await expect(missing.get!(context, request)).rejects.toThrow('Card does not exist');
  });
});


describe('plugin identity for mobile annotations', () => {
  it('resolves explicit root and organization identities, but never guesses an ambiguous legacy id', () => {
    const root = { manifest: { id: 'helper' }, namespace: null, name: 'Root' };
    const org = { manifest: { id: 'helper' }, namespace: 'acme', name: 'Organization' };
    expect(findGhostForRemotePluginIdentity([root, org], JSON.stringify([null, 'helper']))).toBe(root);
    expect(findGhostForRemotePluginIdentity([root, org], JSON.stringify(['acme', 'helper']))).toBe(org);
    expect(findGhostForRemotePluginIdentity([root, org], '_ns__acme__helper')).toBe(org);
    expect(findGhostForRemotePluginIdentity([root, org], '_ns/acme/helper')).toBe(org);
    expect(findGhostForRemotePluginIdentity([root, org], 'helper')).toBeUndefined();
    expect(findGhostForRemotePluginIdentity([org], 'helper')).toBe(org);
    expect(findGhostForRemotePluginIdentity([root, org], JSON.stringify(['other', 'helper']))).toBeUndefined();
    expect(findGhostForRemotePluginIdentity([root, org], '["acme","../helper"]')).toBeUndefined();
  });
  it('projects the requested organization identity through the task-scoped resource', async () => {
    const ghosts = [
      { manifest: { id: 'helper' }, namespace: null, name: 'Root' },
      { manifest: { id: 'helper' }, namespace: 'acme', name: 'Organization' },
    ];
    const provider = createPluginIdentityRemoteProvider({
      readIdentity: (id) => {
        const ghost = findGhostForRemotePluginIdentity(ghosts, id);
        return ghost ? { name: ghost.name } : undefined;
      },
      authorize: async () => {}, captureScope: () => () => true,
    });
    const ref = { ...request.ref, id: JSON.stringify(['s', JSON.stringify(['acme', 'helper'])]) };
    expect((await provider.get!(context, { ...request, ref })).display.title).toBe('Organization');
    await expect(provider.get!(context, { ...request, ref: { ...ref, id: JSON.stringify(['s', 'helper']) } })).rejects.toThrow('Plugin not found');
    const longNamespace = 'a'.repeat(126);
    ghosts.push({ manifest: { id: 'helper' }, namespace: longNamespace, name: 'Long Namespace' });
    const longRef = { ...ref, id: JSON.stringify(['s', JSON.stringify([longNamespace, 'helper'])]) };
    expect((await provider.get!(context, { ...request, ref: longRef })).display.title).toBe('Long Namespace');
  });
  const request = { ref: { collectionId: 'plugin-identities', kind: 'plugin', id: '["s","art"]' }, client: { protocolVersion: 1, primitives: [] } };
  it('projects only public name and bounded raster data, never credentials or local URLs', async () => {
    const readIdentity = vi.fn(() => ({ name: 'Art', iconDataUrl: 'data:image/png;base64,YQ==', secret: 'private' }));
    const authorize = vi.fn(async () => {});
    const provider = createPluginIdentityRemoteProvider({ readIdentity, authorize, captureScope: () => () => true });
    const result = await provider.get!(context, request);
    expect(result.display.title).toBe('Art');
    expect(result.blocks?.[0].data).toEqual({ url: 'data:image/png;base64,YQ==' });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(authorize).toHaveBeenCalledWith('s');
    readIdentity.mockReturnValue({ name: 'Art', iconDataUrl: 'file:///private/icon.png', secret: 'private' });
    expect((await provider.get!(context, request)).blocks).toEqual([]);
  });
  it('rejects inaccessible sessions and an account change while authorization awaits', async () => {
    const readIdentity = vi.fn(() => ({ name: 'Art' }));
    const provider = createPluginIdentityRemoteProvider({ readIdentity, authorize: async () => {}, captureScope: () => () => false });
    await expect(provider.get!(context, request)).rejects.toThrow('Plugin not found');
    expect(readIdentity).not.toHaveBeenCalled();
    const denied = createPluginIdentityRemoteProvider({ readIdentity, authorize: async () => { throw new Error('denied'); }, captureScope: () => () => true });
    await expect(denied.get!(context, request)).rejects.toThrow('denied');
    expect(readIdentity).not.toHaveBeenCalled();
  });
});

describe('plugin-card-rich projection', () => {
  const html = '<div><div><a data-ghost-link="https://github.com/o/r/pull/9">#9 Fix login</a></div>'
    + '<div data-ghost-pr-status="O/R#9"><div>CI 运行中</div><div>等待合并</div></div>'
    + '<div data-ghost-live-label="跟进中"><span data-ghost-live=""></span>跟进中</div>'
    + '<button data-ghost-action="pr:ready" aria-label="转为正式 PR" data-ghost-primary=""></button>'
    + '<button data-ghost-action="prset:rename" data-ghost-toggle="on" aria-label="关闭「自动改名」"><div>自动改名</div><div>改成 PR 号</div></button>'
    + '<button data-ghost-action="prset:model" aria-label="指定模型（当前）">指定模型</button>'
    + '<button data-ghost-action="prset:modelPick" aria-label="更换模型（当前：Opus）"><span>Opus</span><span>高</span></button></div>';
  const provider = (prStatus = vi.fn(async () => undefined as never)) => createGhostCardRemoteProvider({
    readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html, v: 2, height: 100 }),
    authorize: async () => {}, captureScope: () => () => true, prStatus,
    interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
  });
  const read = async (primitives: string[], prStatus?: Parameters<typeof provider>[0]) => {
    const resource = await provider(prStatus).get!(context, { ...request, client: { protocolVersion: 1, primitives } });
    const text = resource.blocks?.find(block => block.id === 'text')?.fallbackMarkdown.replace(/\\(.)/g, '$1');
    return { text, data: resource.blocks?.find(block => block.id === 'actions')?.data as Record<string, unknown> };
  };

  it('cuts nested and doubly marked parts once, keeping the text after them', () => {
    const parts = projectRichCardParts('<p>before</p><div data-ghost-pr-status="o/r#1"><span data-ghost-live-label="live">inner</span> tail</div><p>after</p>'
      + '<span data-ghost-live-label="x" data-ghost-pr-status="o/r#2">both</span><p>end</p>');
    expect(parts.textHtml).toBe('<p>before</p><div data-ghost-pr-status="o/r#1"></div><p>after</p><span data-ghost-live-label="x" data-ghost-pr-status="o/r#2"></span><p>end</p>');
  });
  it('keeps older phones on the plain projection without the raw link address', async () => {
    const { text, data } = await read(['plugin-card-actions', 'plugin-card-forms']);
    expect(text).toBe('#9 Fix login\nCI 运行中\n等待合并\n\n跟进中\n自动改名\n改成 PR 号\n指定模型Opus高');
    expect(data.items).toEqual([
      { id: 'link:0', label: '#9 Fix login', url: 'https://github.com/o/r/pull/9', disabled: false },
      { id: 'pr:ready', label: '转为正式 PR', disabled: false },
      { id: 'prset:rename', label: '关闭「自动改名」', disabled: false },
      { id: 'prset:model', label: '指定模型（当前）', disabled: false },
      { id: 'prset:modelPick', label: '更换模型（当前：Opus）', disabled: false },
    ]);
    expect(data).not.toHaveProperty('live');
  });

  it('keeps the link address in the text for a client without the actions primitive', async () => {
    const { text } = await read([]);
    expect(text).toContain('https://github.com/o/r/pull/9');
  });

  it('gives newer phones switches, the primary action, the live label and the title bar PR status', async () => {
    const status = { ok: true as const, owner: 'o', repo: 'r', prNumber: 9, status: 'open' as const, title: '', htmlUrl: '', branch: '', unresolvedCount: 0 };
    const lookup = vi.fn(async () => status as never);
    const { text, data } = await read(['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich'], lookup);
    expect(text).toBe('#9 Fix login');
    expect(lookup).toHaveBeenCalledWith('s', 'o/r#9');
    expect((data.items as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 'link:0', prState: 'open' });
    expect(data).toMatchObject({ live: '跟进中', prStatus: [{ key: 'o/r#9', fallback: ['CI 运行中', '等待合并'], status }] });
    expect((data.items as Array<Record<string, unknown>>).slice(1)).toEqual([
      { id: 'pr:ready', label: '转为正式 PR', disabled: false, primary: true },
      { id: 'prset:rename', label: '关闭「自动改名」', disabled: false, toggle: { on: true, title: '自动改名', hint: '改成 PR 号' } },
      { id: 'prset:model', label: '指定模型（当前）', disabled: false, displayParts: ['指定模型'] },
      { id: 'prset:modelPick', label: '更换模型（当前：Opus）', disabled: false, displayParts: ['Opus', '高'] },
    ]);
    const redundantHtml = '<button data-ghost-action="prset:modelTask" aria-label="跟随当前任务">跟随当前任务</button>'
      + '<button data-ghost-action="prui:settings" aria-label="PR 设置"><span data-ghost-icon="settings"><span></span></span></button>';
    expect(projectGhostCardActions(redundantHtml, false, projectRichCardParts(redundantHtml))).toEqual([
      { id: 'prset:modelTask', label: '跟随当前任务', disabled: false },
      { id: 'prui:settings', label: 'PR 设置', disabled: false },
    ]);
  });

  it('moves generic structure hints out of the text block only for structured readers', async () => {
    const card = '<div><div><span data-ghost-status="failure"><span></span></span><div><a data-ghost-link="https://github.com/o/r/actions/runs/1">Release</a></div>'
      + '<div>o/r · main</div>'
      + '<button data-ghost-action="x:settings" aria-label="设置"><span data-ghost-icon="settings"></span></button></div>'
      + '<div data-ghost-progress="success,failure,queued"><div><span>失败 · 3 个作业中 1 个失败</span><span data-ghost-row-end=""><span> · </span>用时 8 分</span></div></div>'
      + '<button data-ghost-action="x:more" data-ghost-disclosure="open" aria-label="详情"><span aria-hidden="true"></span></button>'
      + '<div data-ghost-callout=""><div>build 失败</div><div>卡在「Compile」</div></div>'
      + '<div data-ghost-details="">'
      + '<button data-ghost-action="x:job:1" data-ghost-row="" data-ghost-disclosure="open" aria-label="build"><span data-ghost-status="failure"></span><span>build</span><span data-ghost-row-end="">2 分</span></button>'
      + '<div data-ghost-row="2"><span data-ghost-status="success"></span>Checkout</div>'
      + '<div>#1 · 最后检查 16:05</div>'
      + '<button data-ghost-action="x:refresh" aria-label="刷新"><span data-ghost-icon="refresh-cw"></span>刷新</button></div>'
      + '<button data-ghost-link="https://github.com/o/r/actions/runs/1/job/2" data-ghost-primary="" aria-label="查看失败日志"><span data-ghost-icon="file-text"></span>查看失败日志</button></div>';
    const sanitized = sanitizeGhostCardHtml(card);
    if (!sanitized.ok) throw new Error(sanitized.reason);
    const stored = sanitized.html;
    const readAs = async (primitives: string[]) => {
      const resource = await createGhostCardRemoteProvider({
        readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html: stored, v: 2, height: 100 }),
        authorize: async () => {}, captureScope: () => () => true,
        interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
      }).get!(context, { ...request, client: { protocolVersion: 1, primitives } });
      const data = resource.blocks?.find(block => block.id === 'actions')?.data as Record<string, unknown>;
      const text = resource.blocks?.find(block => block.id === 'text')?.fallbackMarkdown.replace(/\\(.)/g, '$1');
      return { lines: text?.split('\n').filter(Boolean), data };
    };
    const rich = ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich'];
    const older = await readAs(rich);
    expect(older.lines).toEqual(['Release', 'o/r · main', '失败 · 3 个作业中 1 个失败 · 用时 8 分', 'build 失败', '卡在「Compile」', 'Checkout', '#1 · 最后检查 16:05', '查看失败日志']);
    expect(older.data).not.toHaveProperty('structured');
    expect((older.data.items as Array<Record<string, unknown>>).find(item => item.id === 'x:more')).toEqual({ id: 'x:more', label: '详情', disabled: false });

    const structured = await readAs([...rich, 'plugin-card-structured']);
    expect(structured.lines).toEqual(['Release', 'o/r · main']);
    expect(structured.data.structured).toEqual({
      status: 'failure',
      progress: { segments: ['success', 'failure', 'queued'], lines: ['失败 · 3 个作业中 1 个失败'], end: '用时 8 分' },
      callout: ['build 失败', '卡在「Compile」'],
      details: [
        { row: { status: 'failure', lines: ['build'], end: '2 分', level: 1, action: 'x:job:1', open: true } },
        { row: { status: 'success', lines: ['Checkout'], level: 2 } },
        { text: '#1 · 最后检查 16:05' },
        { action: 'x:refresh' },
      ],
    });
    expect(structured.data.items).toEqual([
      { id: 'link:0', label: 'Release', url: 'https://github.com/o/r/actions/runs/1', disabled: false },
      { id: 'x:settings', label: '设置', disabled: false, icon: 'settings', iconOnly: true },
      { id: 'x:more', label: '详情', disabled: false, disclosure: 'open' },
      { id: 'x:job:1', label: 'build', disabled: false, displayParts: ['build', '2 分'], disclosure: 'open', zone: 'details' },
      { id: 'x:refresh', label: '刷新', disabled: false, icon: 'refresh-cw', zone: 'details' },
      { id: 'link:5', label: '查看失败日志', url: 'https://github.com/o/r/actions/runs/1/job/2', disabled: false, icon: 'file-text', primary: true },
    ]);
  });

  it('cuts text only for parts the structured phone draws', () => {
    const status = '<span data-ghost-status="success"></span><div>Release</div>';
    const rowHtml = status + '<div data-ghost-details=""><div data-ghost-row=""><span data-ghost-status="failure"></span><span>deploy</span>'
      + '<button data-ghost-action="x:retry" aria-label="重试">重试</button></div></div>';
    const row = projectRichCardParts(rowHtml, { structured: true });
    expect(row.structured?.details).toEqual([{ row: { status: 'failure', lines: ['deploy'], level: 1 } }]);
    expect(projectGhostCardActions(rowHtml, false, row, false, true)).toEqual([{ id: 'x:retry', label: '重试', disabled: false, zone: 'details' }]);
    expect(projectRichCardParts(status + '<div data-ghost-details=""><div data-ghost-row=""><span data-ghost-status="running"><span data-ghost-row-end="">x</span></span>'
      + '<span>build</span><span data-ghost-row-end="">3 分</span></div></div>', { structured: true }).structured?.details)
      .toEqual([{ row: { status: 'running', lines: ['build'], end: '3 分', level: 1 } }]);
    expect(projectRichCardParts('<div data-ghost-progress="success"><div>a</div><div>b</div><div>c</div><div>d</div><div>e</div></div>', { structured: true })
      .structured?.progress?.lines).toEqual(['a', 'b', 'c', 'd']);
    const empty = projectRichCardParts(status + '<div data-ghost-details=""><span></span></div>', { structured: true });
    expect(empty.structured).toEqual({ status: 'success' });
    const link = status + '<button data-ghost-link="https://github.com/o/r" aria-label="打开">打开</button>';
    expect(projectRichCardParts(link, { structured: true, externalLinks: false }).textHtml).toContain('打开</button>');
    expect(projectRichCardParts(link, { structured: true, externalLinks: true }).textHtml).not.toContain('打开</button>');
    expect(projectRichCardParts(status + '<div data-ghost-pr-status="o/r#1"><div>CI</div></div>', { structured: true }).structured).toBeUndefined();
    const settings = projectRichCardParts(status + '<div data-ghost-details=""><div>说明</div><div data-ghost-pr-settings="PR 设置"><div>行</div></div></div><div>尾</div>', { structured: true });
    expect(settings.textHtml).toBe('<span data-ghost-status="success"></span><div>Release</div><div>尾</div>');
  });

  it.each([false, true])('keeps only non-projected control text in structured regions (external links: %s)', externalLinks => {
    const link = '<a data-ghost-link="https://example.com/">文档</a>';
    const button = '<button data-ghost-action="x:retry">重试</button>';
    const html = '<div data-ghost-progress="success">进度 <span data-ghost-row-end="">3 分 ' + button + '</span></div>'
      + '<div data-ghost-callout="">说明 ' + link + ' ' + button + '</div>'
      + '<div data-ghost-details=""><div data-ghost-row="">详情 ' + link + '</div></div>';
    const rich = projectRichCardParts(html, { structured: true, externalLinks });
    expect(rich.structured).toEqual({
      progress: { segments: ['success'], lines: ['进度'], end: '3 分' },
      callout: [externalLinks ? '说明' : '说明 文档'],
      details: [{ row: { lines: [externalLinks ? '详情' : '详情 文档'], level: 1 } }],
    });
    expect(projectGhostCardActions(html, externalLinks, rich, false, true).filter(item => item.url).map(item => item.label))
      .toEqual(externalLinks ? ['文档', '文档'] : []);
  });

  it('keeps the label of a detail control beyond the projected control limit', () => {
    const html = Array.from({ length: 64 }, (_, index) => '<button data-ghost-action="x:' + index + '">操作</button>').join('')
      + '<div data-ghost-details=""><div data-ghost-row="">详情 <button data-ghost-action="x:more">后续步骤</button></div></div>';
    const rich = projectRichCardParts(html, { structured: true });
    expect(rich.structured?.details).toEqual([{ row: { lines: ['详情 后续步骤'], level: 1 } }]);
    expect(projectGhostCardActions(html, false, rich, false, true)).toHaveLength(64);
  });

  it.each([false, true])('preserves link labels and detail order (native task links: %s)', sessionLinks => {
    const html = '<div data-ghost-progress="success">状态 <a data-ghost-link="https://example.com/log" aria-label="打开日志"><span data-ghost-icon="file-text">↗</span>日志</a></div>'
      + '<div data-ghost-details=""><div>开始</div><a data-ghost-link="https://example.com/docs" aria-label="访问文档"><span>使用</span><span>说明</span></a>'
      + '<div>中间</div><button data-ghost-action="x:session" data-ghost-session-link="cindy://session/target" aria-label="打开任务"><span data-ghost-icon="external-link">↗</span><span>原</span><span>任务</span></button><div>末尾</div></div>'
      + '<button data-ghost-action="link:1">插件按钮</button>';
    const rich = projectRichCardParts(html, { structured: true, externalLinks: true, sessionLinks });
    const items = projectGhostCardActions(html, true, rich, sessionLinks, true);
    expect(rich.structured?.progress?.lines).toEqual(['状态']);
    expect(rich.structured?.details).toEqual([
      { text: '开始' }, { action: 'link:1:1' }, { text: '中间' },
      { action: sessionLinks ? 'link:2' : 'x:session' }, { text: '末尾' },
    ]);
    expect(items).toMatchObject([
      { id: 'link:0', label: '打开日志', icon: 'file-text', displayParts: ['日志'] },
      { id: 'link:1:1', label: '访问文档', displayParts: ['使用说明'] },
      { id: sessionLinks ? 'link:2' : 'x:session', label: '打开任务', icon: 'external-link', displayParts: sessionLinks ? ['原任务'] : ['原', '任务'] },
      { id: 'link:1', label: '插件按钮' },
    ]);
  });

  it('projects managed media independently of structured text cuts, after card visibility filters', async () => {
    const model = 'cindy-media://blobs/' + 'd'.repeat(64) + '.glb';
    const closedOnly = 'cindy-media://blobs/' + 'e'.repeat(64) + '.png';
    const sanitized = sanitizeGhostCardHtml('<h2>结果</h2>'
      + '<div data-ghost-progress="success">进度<img src="' + image + '"></div>'
      + '<div data-ghost-callout="">说明<div data-ghost-audio="' + audio + '"></div></div>'
      + '<div data-ghost-details="">详情<img src="' + image + '" data-ghost-model="' + model + '"></div>'
      + '<div data-ghost-pr-open-only="o/r#1"><img src="' + closedOnly + '"></div>');
    if (!sanitized.ok) throw new Error(sanitized.reason);
    const provider = createGhostCardRemoteProvider({
      readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'example', html: sanitized.html, v: 2, height: 80 }),
      authorize: async () => {}, captureScope: () => () => true,
      interactions: { externalLinks: () => false, dispatch: async () => true },
      prStatus: async () => ({ ok: true, status: 'merged' } as never),
    });
    for (const structured of [false, true]) {
      const result = await provider.get!(context, { ...request, client: { protocolVersion: 1,
        primitives: ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich', ...(structured ? ['plugin-card-structured'] : [])] } });
      expect(result.blocks?.filter(block => block.id.startsWith('asset-')).map(block => [block.primitive, block.data]))
        .toEqual([['image', { url: image }], ['audio', { url: audio }], ['file', { url: model }]]);
      const text = result.blocks?.find(block => block.id === 'text')?.fallbackMarkdown;
      expect(text?.split(/\n+/)).toEqual(structured ? ['结果'] : ['结果', '进度', '说明', '详情']);
    }
  });

  it('drops open-only parts from every projection once the PR was merged', async () => {
    const card = '<div><span data-ghost-pr-open-only="O/R#9">开放中</span>'
      + '<div data-ghost-pr-open-only="O/R#9"><button data-ghost-action="pr:stop" aria-label="停止跟进"></button>'
      + '<div data-ghost-live-label="跟进中">跟进中</div></div><p>tail</p></div>';
    const projected = async (state: 'open' | 'merged', primitives: string[]) => {
      const lookup = vi.fn(async () => ({ ok: true, owner: 'o', repo: 'r', prNumber: 9, status: state, title: '', htmlUrl: '', branch: '' }) as never);
      const resource = await createGhostCardRemoteProvider({
        readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html: card, v: 2, height: 100 }),
        authorize: async () => {}, captureScope: () => () => true, prStatus: lookup,
        interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
      }).get!(context, { ...request, client: { protocolVersion: 1, primitives } });
      const data = resource.blocks?.find(block => block.id === 'actions')?.data as Record<string, unknown>;
      return { text: resource.blocks?.find(block => block.id === 'text')?.fallbackMarkdown, items: data.items, live: data.live, lookups: lookup.mock.calls.length };
    };
    const rich = ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich'];
    expect(await projected('open', rich)).toMatchObject({ text: '开放中\n\ntail', live: '跟进中', items: [{ id: 'pr:stop' }] });
    expect(await projected('merged', rich)).toMatchObject({ text: 'tail', live: undefined, items: [], lookups: 1 });
    expect(await projected('merged', ['plugin-card-actions'])).toMatchObject({ text: 'tail', items: [] });
  });

  it('tells newer phones when to offer the archive button, using the desktop task page rule', async () => {
    const card = '<div><p>#9 Fix login</p><button data-ghost-task-archive="O/R#9" data-ghost-task-archive-auto="" aria-label="归档任务"></button></div>';
    const projected = async (state: 'open' | 'merged', facts: { allMerged: boolean; attached: boolean }, primitives = ['plugin-card-actions', 'plugin-card-rich']) => {
      const resource = await createGhostCardRemoteProvider({
        readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html: card, v: 2, height: 100 }),
        authorize: async () => {}, captureScope: () => () => true,
        prStatus: async () => ({ ok: true, owner: 'o', repo: 'r', prNumber: 9, status: state, title: '', htmlUrl: '', branch: '' }) as never,
        taskArchive: async () => facts,
        interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
      }).get!(context, { ...request, client: { protocolVersion: 1, primitives } });
      return (resource.blocks?.find(block => block.id === 'actions')?.data as Record<string, unknown>).taskArchive;
    };
    expect(await projected('merged', { allMerged: true, attached: false })).toEqual({ auto: true });
    expect(await projected('merged', { allMerged: true, attached: true })).toEqual({ auto: false });
    expect(await projected('merged', { allMerged: false, attached: false })).toBeUndefined();
    expect(await projected('open', { allMerged: true, attached: false })).toBeUndefined();
    expect(await projected('merged', { allMerged: true, attached: false }, ['plugin-card-actions'])).toBeUndefined();
  });

  it('also drops a nested open-only part whose own PR ended', async () => {
    const html = '<div data-ghost-pr-open-only="o/r#1">one<div data-ghost-pr-open-only="o/r#2">two</div> end1</div><p>tail</p>';
    const ended = async (key: string) => key === 'o/r#2';
    expect(await omitEndedPrOpenOnly(html, ended)).toBe('<div data-ghost-pr-open-only="o/r#1">one end1</div><p>tail</p>');
    expect(await omitEndedPrOpenOnly(html, async () => true)).toBe('<p>tail</p>');
  });

  it('projects a merge-ready button to mobile only when live status is open and CLEAN', async () => {
    const dormantCard = '<div><div data-ghost-pr-open-only="O/R#9"><button style="display:none" data-ghost-action="pr:merge" data-ghost-pr-merge-ready="O/R#9" aria-label="合并"></button></div></div>';
    const activeCard = '<div><div data-ghost-pr-open-only="O/R#9"><button style="display:inline-flex" data-ghost-action="pr:merge" data-ghost-pr-merge-ready="O/R#9" aria-label="合并"></button></div></div>';
    const projected = async (card: string, prStatus?: Record<string, unknown>) => {
      const resource = await createGhostCardRemoteProvider({
        readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html: card, v: 2, height: 100 }),
        authorize: async () => {}, captureScope: () => () => true,
        prStatus: prStatus ? async () => prStatus as never : undefined,
        interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
      }).get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-rich'] } });
      return (resource.blocks?.find(block => block.id === 'actions')?.data as Record<string, unknown>).items;
    };
    expect(await projected(dormantCard, { ok: true, owner: 'o', repo: 'r', prNumber: 9, status: 'open', mergeState: 'BLOCKED', title: '', htmlUrl: '', branch: '' })).toEqual([]);
    expect(await projected(dormantCard, { ok: true, owner: 'o', repo: 'r', prNumber: 9, status: 'open', mergeState: 'CLEAN', title: '', htmlUrl: '', branch: '' })).toMatchObject([{ id: 'pr:merge', label: '合并' }]);
    expect(await projected(dormantCard, undefined)).toEqual([]);
    expect(await projected(activeCard, { ok: true, owner: 'o', repo: 'r', prNumber: 9, status: 'open', mergeState: 'DIRTY', title: '', htmlUrl: '', branch: '' })).toEqual([]);
    expect(await projected(activeCard, undefined)).toMatchObject([{ id: 'pr:merge', label: '合并' }]);
  });

  it('deduplicates prStatus lookups across open-only, merge-ready, status slot, archive and links in one get', async () => {
    const card = '<div><a data-ghost-link="https://github.com/o/r/pull/9">#9 Fix</a>'
      + '<div data-ghost-pr-status="O/R#9">snapshot</div>'
      + '<div data-ghost-pr-open-only="O/R#9"><button style="display:none" data-ghost-action="pr:merge" data-ghost-pr-merge-ready="O/R#9" aria-label="合并"></button></div>'
      + '<button data-ghost-task-archive="O/R#9" aria-label="归档任务"></button></div>';
    const lookup = vi.fn(async () => ({ ok: true, owner: 'o', repo: 'r', prNumber: 9, status: 'open', mergeState: 'CLEAN', title: '', htmlUrl: '', branch: '' }) as never);
    const resource = await createGhostCardRemoteProvider({
      readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html: card, v: 2, height: 100 }),
      authorize: async () => {}, captureScope: () => () => true,
      prStatus: lookup,
      taskArchive: async () => ({ allMerged: false, attached: false }),
      interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
    }).get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-rich'] } });
    const items = (resource.blocks?.find(block => block.id === 'actions')?.data as Record<string, unknown>).items;
    expect(items).toMatchObject([{ url: 'https://github.com/o/r/pull/9', prState: 'open' }, { id: 'pr:merge', label: '合并' }]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
  it('projects an in-card task link to mobile without turning it into a plugin action', () => {
    const html = '<a data-ghost-link="cindy://session/task-42">打开原任务</a>';
    expect(projectGhostCardActions(html, true)).toEqual([{ id: 'link:0', label: '打开原任务', url: 'cindy://session/task-42', disabled: false }]);
    expect(projectGhostCardActions(html, false)).toEqual([]);
    const remoteHtml = '<a data-ghost-link="cindy://session/task-42?device=studio">打开原任务</a>';
    expect(projectGhostCardActions(remoteHtml, true, undefined, true, false, false)).toEqual([]);
    expect(projectGhostCardActions(remoteHtml, true, undefined, true, false, true)).toEqual([
      { id: 'link:0', label: '打开原任务', url: 'cindy://session/task-42?device=studio', disabled: false },
    ]);
  });

  it('returns snapshot immediately on cold PR status and emits one scoped notifyChanged when warmed', async () => {
    const multiCard = '<div><div data-ghost-pr-status="o/r#1">snapshot 1</div><div data-ghost-pr-status="o/r#2">snapshot 2</div></div>';
    const callbacks: Array<() => void> = [];
    let scopeCurrent = true;
    const notifyChanged = vi.fn();
    const provider = createGhostCardRemoteProvider({
      readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html: multiCard, v: 2, height: 100 }),
      authorize: async () => {},
      captureScope: () => () => scopeCurrent,
      notifyChanged,
      prStatus: async (_sessionId, _key, options) => {
        if (options?.onWarmed) callbacks.push(options.onWarmed);
        return undefined;
      },
      interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
    });
    const resource = await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-rich'] } });
    expect((resource.blocks?.find(b => b.primitive === 'plugin-card-actions')?.data as Record<string, unknown>).prStatus).toEqual([
      { key: 'o/r#1', fallback: ['snapshot 1'] },
      { key: 'o/r#2', fallback: ['snapshot 2'] },
    ]);
    expect(callbacks).toHaveLength(2);
    callbacks[0]();
    callbacks[1]();
    expect(notifyChanged).toHaveBeenCalledTimes(1);
    expect(notifyChanged).toHaveBeenCalledWith('s', 'c');

    callbacks.length = 0;
    notifyChanged.mockClear();
    await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-rich'] } });
    scopeCurrent = false;
    callbacks.forEach((cb) => cb());
    expect(notifyChanged).not.toHaveBeenCalled();

    const supersededPrStatus = vi.fn(async () => undefined);
    const supersededProvider = createGhostCardRemoteProvider({
      readCard: async () => ({
        sessionId: 's', callId: 'c', ghostId: 'github',
        html: '<div data-cindy-superseded-by="new" hidden></div><div data-ghost-pr-open-only="o/r#1">old</div>',
        v: 2, height: 100,
      }),
      authorize: async () => {},
      captureScope: () => () => true,
      notifyChanged,
      prStatus: supersededPrStatus,
      interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
    });
    await supersededProvider.get!(context, { ...request, client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-rich'] } });
    expect(supersededPrStatus).not.toHaveBeenCalled();
  });

  it('projects scoped PR settings cleanly and allows invoking declared model clear actions', async () => {
    const html = [
      '<div>#42 Fix</div>',
      '<div>o/r</div>',
      '<div data-ghost-pr-settings="PR 设置">',
      '<div>生效范围</div>',
      '<button data-ghost-selected="" data-ghost-action="prset:scope:pr" aria-label="本 PR（当前）"><span>本 PR</span></button>',
      '<button data-ghost-action="prset:scope:repo" aria-label="本仓库"><span>本仓库</span></button>',
      '<div>仅对 #42 生效</div>',
      '<button data-ghost-action="prset:modelPick" data-ghost-model-select="{&quot;agentKind&quot;:&quot;codex&quot;,&quot;providerId&quot;:&quot;openai&quot;,&quot;model&quot;:&quot;m&quot;,&quot;effort&quot;:&quot;high&quot;,&quot;fastMode&quot;:false}" data-ghost-model-clear-action="prset:modelTask" data-ghost-model-clear-label="跟随当前任务" aria-label="跟进模型"><span>m</span></button>',
      '</div>',
    ].join('');
    const dispatch = vi.fn(async () => true);
    const provider = createGhostCardRemoteProvider({
      readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'cindy-github', html, v: 2, height: 220 }),
      authorize: async () => {},
      captureScope: () => () => true,
      interactions: { externalLinks: () => true, dispatch },
    });
    const richClient = { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-rich'] };
    const res = await provider.get!(context, { ...request, client: richClient });
    const textBlock = res.blocks?.find(b => b.id === 'text')?.fallbackMarkdown ?? '';
    expect(textBlock).toContain('PR 设置');
    expect(textBlock).not.toContain('仅对 #42 生效');
    const actionsData = res.blocks?.find(b => b.id === 'actions')?.data as {
      prSettings?: { title?: string; lines: string[] };
      items: Array<{ id: string; selected?: boolean; clearAction?: { id: string; label: string; selected: boolean } }>;
    };
    expect(actionsData.prSettings).toEqual({ title: 'PR 设置', lines: ['生效范围', '仅对 #42 生效'] });
    expect(actionsData.items.find(i => i.id === 'prset:scope:pr')?.selected).toBe(true);
    expect(actionsData.items.find(i => i.id === 'prset:scope:repo')?.selected).toBeUndefined();
    expect(actionsData.items.find(i => i.id === 'prset:modelPick')?.clearAction).toEqual({
      id: 'prset:modelTask', label: '跟随当前任务', selected: false,
    });
    await provider.invoke!(context, {
      client: richClient,
      collectionId: 'plugin-results',
      resourceRef: request.ref,
      actionId: 'prset:modelTask',
      input: { revision: res.revision, pageId: 'page' },
    });
    expect(dispatch).toHaveBeenCalledWith('c', 'prset:modelTask', undefined, 'page', 'cindy-github', context.controllerDeviceId, undefined);
    await expect(provider.invoke!(context, {
      client: richClient,
      collectionId: 'plugin-results',
      resourceRef: request.ref,
      actionId: 'prset:modelTask',
      input: {
        revision: res.revision,
        pageId: 'page',
        modelSelection: { agentKind: 'codex', providerId: 'openai', model: 'm', effort: 'high', fastMode: false },
      },
    })).rejects.toThrow();
  });
});

it('sends the click record and processing text only to readers that declare plugin-card-pending', async () => {
  const html = '<button data-ghost-action="pr:publish" data-ghost-pending-label="Publishing…">Create PR</button>' +
    '<button data-ghost-action="pr:draft">Draft</button>';
  let view: { clickId: string; actionId: string; label?: string; phase: 'slow' } | null = null;
  const provider = createGhostCardRemoteProvider({
    readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html, v: 2, height: 80 }),
    authorize: async () => {}, captureScope: () => () => true,
    interactions: { externalLinks: () => false, dispatch: async () => true, pendingView: () => view },
  });
  const read = async (primitives: string[]) => (await provider.get!(context, { ...request, client: { protocolVersion: 1, primitives } }))
    .blocks?.find(block => block.id === 'actions')?.data as { pending?: unknown; items: Array<{ id: string; pendingLabel?: string }> };
  const older = await read(['plugin-card-actions']);
  expect(older).not.toHaveProperty('pending');
  expect(older.items.every(item => !('pendingLabel' in item))).toBe(true);
  const aware = await read(['plugin-card-actions', 'plugin-card-pending']);
  expect(aware.pending).toBeNull();
  expect(aware.items).toMatchObject([{ id: 'pr:publish', pendingLabel: 'Publishing…' }, { id: 'pr:draft' }]);
  expect(aware.items[1]).not.toHaveProperty('pendingLabel');
  view = { clickId: 'click0001', actionId: 'pr:publish', label: 'Publishing…', phase: 'slow' };
  expect((await read(['plugin-card-actions', 'plugin-card-pending'])).pending).toEqual(view);
});

it('degrades plugin chat-message links to plain text on non-HTML remote projections without emitting link actions', async () => {
  const [groupId, messageId, threadRootId] = [1, 2, 3].map(n => `12345678-1234-4234-8234-12345678906${n}`);
  const chatUrl = `cindy://chat-message/${groupId}/${messageId}?threadRootId=${threadRootId}`;
  const html = `<div><a data-ghost-link="${chatUrl}">查看回复</a></div><div><a data-ghost-link="https://example.test/doc">文档</a></div>`;
  const provider = createGhostCardRemoteProvider({
    readCard: async () => ({ sessionId: 's', callId: 'c', ghostId: 'github', html, v: 2, height: 100 }),
    authorize: async () => {},
    captureScope: () => () => true,
    interactions: { externalLinks: () => true, dispatch: vi.fn(async () => true) },
  });
  const res = await provider.get!(context, {
    ...request,
    client: { protocolVersion: 1, primitives: ['plugin-card-actions', 'plugin-card-rich'] },
  });
  const text = res.blocks?.find(b => b.id === 'text')?.fallbackMarkdown ?? '';
  expect(text).toContain('查看回复');
  expect(text).not.toContain('cindy://chat-message/');
  const actions = res.blocks?.find(b => b.id === 'actions')?.data as { items: Array<{ url?: string; label: string }> };
  expect(actions.items).toEqual([{ id: 'link:0', label: '文档', url: 'https://example.test/doc', disabled: false }]);
});
