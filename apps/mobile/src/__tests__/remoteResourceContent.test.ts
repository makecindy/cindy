import { describe, expect, it, vi } from 'vitest';
import { getRemoteResource, invokeRemoteResourceAction, listRemoteCollection, loadRemoteResourceManifest, MAX_REMOTE_ICON_DATA_URL_CHARS, MOBILE_REMOTE_RESOURCE_PRIMITIVES, normalizeRemoteCollectionItems } from '../device-link/remoteResources';
import { BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { normalizeRemoteActions, normalizeRemoteBlocks } from '../device-link/remoteResourceContent';
import type { RemoteInvoke } from '../device-link/mobileMakerTransport';
const ref = { collectionId: 'teammates', kind: 'bot', id: 'settings:b/r' };
const action = { id: 'opaque', label: 'Save', fields: [{ id: 'name', label: 'Name', kind: 'text' }] };
const block = { id: 'r', primitive: 'form', fallbackMarkdown: 'Daily', data: {
  id: 'r', revision: 1, editable: true, input: { name: 'Daily', prompt: 'Read updates', enabled: true },
  operationActions: { save: 'opaque' },
} };
describe('resource content through the actual mobile API boundary', () => {
  it('retains the complete form and opaque actions instead of projecting them away as a list item', async () => {
    const invoke = vi.fn(async () => ({ ref, display: { title: 'Daily' }, revision: '1', links: [], actions: [action], blocks: [block] })) as RemoteInvoke;
    const result = await getRemoteResource(invoke, { deviceId: 'host', deviceName: 'Mac' }, ref, 'en', ['form']);
    expect(result.actions).toEqual([action]);
    expect(result.blocks).toEqual([block]);
    expect(vi.mocked(invoke).mock.calls[0]![2]).toMatchObject([{ client: { primitives: [...MOBILE_REMOTE_RESOURCE_PRIMITIVES, 'form'] } }]);
  });
  it('keeps only public invitation progress for the ordinary teammate resolver', async () => {
    const invoke = vi.fn(async () => ({ ref, display: { title: 'Mimi' }, revision: '1', links: [], blocks: [{ id: 'invitation', primitive: 'status', fallbackMarkdown: '', data: { stage: 'skills', generatedDraft: 'private' } }] })) as RemoteInvoke;
    const result = await getRemoteResource(invoke, { deviceId: 'host', deviceName: 'Mac' }, ref, 'en');
    expect(result.blocks?.[0].data).toEqual({ stage: 'skills' });
  });
  it('does not advertise module-specific editors from the generic shell', () => {
    expect(MOBILE_REMOTE_RESOURCE_PRIMITIVES).toEqual(['status', 'session-link', 'session-controls']);
  });
  it('advertises extended session sources on the import action itself', async () => {
    const invoke = vi.fn(async () => ({ result: {} })) as RemoteInvoke;
    await invokeRemoteResourceAction(invoke, { deviceId: 'host', deviceName: 'Mac' }, {
      collectionId: 'session-import', actionId: 'import', input: { keys: ['antigravity:thread'] },
    }, 'en');
    expect(vi.mocked(invoke).mock.calls[0]![2]).toMatchObject([{
      client: { primitives: [...MOBILE_REMOTE_RESOURCE_PRIMITIVES, 'session-import', 'session-import-sources-v2', 'terminal-relay-v1'] },
    }]);
  });
  it('advertises group reading and execution only at group discovery and group action boundaries', async () => {
    const invoke = vi.fn(async () => ({ collections: [] })) as RemoteInvoke;
    const target = { deviceId: 'host', deviceName: 'Mac' };
    await loadRemoteResourceManifest(invoke, target, 'en');
    await listRemoteCollection(invoke, target, BOT_GROUP_REMOTE_COLLECTION_ID, 'en');
    await invokeRemoteResourceAction(invoke, target, { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'mark-read' }, 'en');
    await listRemoteCollection(invoke, target, 'teammates', 'en');
    await invokeRemoteResourceAction(invoke, target, { collectionId: 'teammates', actionId: 'open' }, 'en');
    const primitives = vi.mocked(invoke).mock.calls.map((call) => (call[2] as { client: { primitives: string[] } }[])[0].client.primitives);
    const groupPrimitives = [...MOBILE_REMOTE_RESOURCE_PRIMITIVES, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE];
    expect(primitives).toEqual([groupPrimitives, groupPrimitives, groupPrimitives,
      MOBILE_REMOTE_RESOURCE_PRIMITIVES, MOBILE_REMOTE_RESOURCE_PRIMITIVES]);
  });
  it('rejects the entire action when one editable field is unsupported or oversized', () => {
    expect(normalizeRemoteActions([{ ...action, fields: [...action.fields, { id: 'future', kind: 'future', label: 'Future' }] }])).toEqual([]);
    expect(normalizeRemoteActions([{ ...action, fields: Array.from({ length: 65 }, (_, i) => ({ id: String(i), kind: 'text', label: 'Field' })) }])).toEqual([]);
  });
  it('does not truncate editable JSON or retain prototype-bearing data', () => {
    expect(normalizeRemoteBlocks([{ ...block, data: { ...block.data, input: { ...block.data.input, prompt: 'x'.repeat(1_000_001) } } }])).toEqual([]);
    expect(normalizeRemoteBlocks([{ ...block, data: JSON.parse('{"__proto__":{"polluted":true}}') }])).toEqual([]);
    expect(normalizeRemoteBlocks([block])).toEqual([block]);
  });
  it('retains empty select choices and localized confirmations without inventing defaults', () => {
    const value = { ...action, confirmation: { title: { fallback: 'Remove', translations: { 'zh-CN': '删除' } } }, fields: [{ id: 'model', label: 'Model', kind: 'select', options: [{ value: '', label: 'None' }] }] };
    expect(normalizeRemoteActions([value])).toEqual([value]);
  });
  it('retains plugin avatars and plugin-identities icons between 256k chars and 768 KiB while dropping values above 768 KiB', async () => {
    const legacyLargeIcon = `data:image/png;base64,${'A'.repeat(290_120)}`;
    const tooLargeIcon = `data:image/png;base64,${'A'.repeat(MAX_REMOTE_ICON_DATA_URL_CHARS)}`;
    const items = normalizeRemoteCollectionItems({
      items: [
        { ref: { collectionId: 'plugins', kind: 'plugin', id: 'pstack' }, revision: '1', links: [], display: { title: 'pstack', avatar: { kind: 'asset', value: legacyLargeIcon, fallbackText: 'p' } } },
        { ref: { collectionId: 'plugins', kind: 'plugin', id: 'huge' }, revision: '1', links: [], display: { title: 'huge', avatar: { kind: 'asset', value: tooLargeIcon, fallbackText: 'h' } } },
      ],
    }, 'plugins');
    expect(items[0]?.display.avatar?.value).toBe(legacyLargeIcon);
    expect(items[1]?.display.avatar).toBeUndefined();

    const identityRef = { collectionId: 'plugin-identities', kind: 'plugin', id: '["s","pstack"]' };
    const invoke = vi.fn(async () => ({
      ref: identityRef,
      display: { title: 'pstack' },
      revision: '1',
      links: [],
      blocks: [{ id: 'icon', primitive: 'image', fallbackMarkdown: '', data: { url: legacyLargeIcon } }],
    })) as RemoteInvoke;
    const identity = await getRemoteResource(invoke, { deviceId: 'host', deviceName: 'Mac' }, identityRef, 'en');
    expect((identity.blocks?.[0]?.data as { url?: string } | undefined)?.url).toBe(legacyLargeIcon);
  });
});
