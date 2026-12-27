import { describe, expect, it } from 'vitest';

import {
  parseRemoteActionInvokeRequest,
  parseRemoteCollectionListRequest,
  parseRemoteResourceChangedPayload,
  parseRemoteResourceClientDescriptor,
  parseRemoteResourceGetRequest,
  resolveRemoteText,
} from '../remoteResources.js';

const client = {
  protocolVersion: 1,
  primitives: ['markdown', 'action', 'markdown'],
  locale: 'zh-CN',
};

describe('remote resource request parsing', () => {
  it('normalizes additive client capabilities without closing future primitive names', () => {
    expect(parseRemoteResourceClientDescriptor(client)).toEqual({
      protocolVersion: 1,
      primitives: ['markdown', 'action'],
      locale: 'zh-CN',
    });
    expect(parseRemoteResourceClientDescriptor({
      protocolVersion: 2,
      primitives: ['future.timeline-object.v7'],
      ignoredByOlderHost: true,
    })).toEqual({
      protocolVersion: 2,
      primitives: ['future.timeline-object.v7'],
    });
  });

  it('bounds collection reads while ignoring additive request fields', () => {
    expect(parseRemoteCollectionListRequest({
      client,
      collectionId: 'teammates',
      limit: 50,
      query: 'design',
      futureOption: { anything: true },
    })).toEqual({
      client: {
        protocolVersion: 1,
        primitives: ['markdown', 'action'],
        locale: 'zh-CN',
      },
      collectionId: 'teammates',
      limit: 50,
      query: 'design',
    });
    expect(parseRemoteCollectionListRequest({ client, collectionId: 'teammates', limit: 201 }))
      .toBeNull();
  });

  it('requires a fully scoped resource reference', () => {
    expect(parseRemoteResourceGetRequest({
      client,
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
    })).toMatchObject({
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
    });
    expect(parseRemoteResourceGetRequest({ client, ref: { kind: 'bot', id: 'bot-1' } }))
      .toBeNull();
  });

  it('accepts namespaced physical resource keys without relaxing other identifier bounds', () => {
    const ref = { collectionId: 'plugins', kind: 'plugin', id: '_ns__' + 'a'.repeat(128) + '__' + 'p'.repeat(32) };
    expect(parseRemoteResourceGetRequest({ client, ref })?.ref).toEqual(ref);
    expect(parseRemoteActionInvokeRequest({ client, collectionId: 'plugins', resourceRef: ref,
      actionId: 'enable', input: {} })?.resourceRef).toEqual(ref);
    expect(parseRemoteResourceGetRequest({ client, ref: { ...ref, id: 'x'.repeat(257) } })).toBeNull();
    expect(parseRemoteResourceGetRequest({ client, ref: { ...ref, collectionId: 'x'.repeat(161) } })).toBeNull();
  });

  it('passes a bounded optional search query through resource reads', () => {
    const ref = { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-1/memory' };
    expect(parseRemoteResourceGetRequest({ client, ref, query: '咖啡' })).toEqual({
      client: { protocolVersion: 1, primitives: ['markdown', 'action'], locale: 'zh-CN' }, ref, query: '咖啡',
    });
    expect(parseRemoteResourceGetRequest({ client, ref })).not.toHaveProperty('query');
    expect(parseRemoteResourceGetRequest({ client, ref, query: '' })).not.toHaveProperty('query');
    expect(parseRemoteResourceGetRequest({ client, ref, query: 42 })).toBeNull();
    expect(parseRemoteResourceGetRequest({ client, ref, query: 'x'.repeat(1_001) })).toBeNull();
  });

  it('forwards only a minimal, optional mark for plugin invalidations', () => {
    const mark={instance:'plugin-a',at:501,unread:true};
    expect(parseRemoteResourceChangedPayload({collectionId:'plugins',pluginBadge:{...mark,summary:'private'}}))
      .toEqual({collectionId:'plugins',pluginBadge:mark});
    for(const at of [0,-1,0.5,'123'])expect(parseRemoteResourceChangedPayload({
      collectionId:'plugins',pluginBadge:{...mark,at}
    })).toEqual({collectionId:'plugins'});
    expect(parseRemoteResourceChangedPayload({collectionId:'files',pluginBadge:mark}))
      .toEqual({collectionId:'files'});
  });

  it('validates generic invalidation payload scope', () => {
    expect(parseRemoteResourceChangedPayload({
      collectionId: 'teammates',
      resourceRefs: [{ collectionId: 'teammates', kind: 'bot', id: 'bot-1' }],
      revision: '42',
      futureField: true,
    })).toEqual({
      collectionId: 'teammates',
      resourceRefs: [{ collectionId: 'teammates', kind: 'bot', id: 'bot-1' }],
      revision: '42',
    });
    expect(parseRemoteResourceChangedPayload({
      collectionId: 'teammates',
      resourceRefs: [{ collectionId: 'other', kind: 'bot', id: 'bot-1' }],
    })).toBeNull();
  });

  it('only preserves recognized companion activity hints and falls back to ordinary invalidation', () => {
    const change = { collectionId: 'teammates', resourceRefs: [{ collectionId: 'teammates', kind: 'bot', id: 'bot-1' }] };
    for (const activity of [{ kind: 'message', sessionId: 'task-1' }, { kind: 'read-position' }]) {
      expect(parseRemoteResourceChangedPayload({ ...change, activity })).toEqual({ ...change, activity });
    }
    for (const activity of [true, { kind: 'message' }, { kind: 'message', sessionId: ' ' }, { kind: 'future' }]) {
      expect(parseRemoteResourceChangedPayload({ ...change, activity })).toEqual(change);
    }
  });

  it('accepts bounded generic action input and rejects oversized payloads', () => {
    expect(parseRemoteActionInvokeRequest({
      client,
      collectionId: 'teammates',
      actionId: 'future-action',
      input: { answer: 'yes' },
      additiveField: true,
    })).toMatchObject({
      collectionId: 'teammates',
      actionId: 'future-action',
      input: { answer: 'yes' },
    });
    expect(parseRemoteActionInvokeRequest({
      client,
      collectionId: 'teammates',
      actionId: 'future-action',
      input: { huge: 'x'.repeat(70_000) },
    })).toBeNull();
  });
});

describe('resolveRemoteText', () => {
  const text = {
    fallback: 'Teammates',
    translations: { zh: '伙伴', 'zh-TW': '夥伴' },
  };

  it('uses exact locale, then language, then host fallback', () => {
    expect(resolveRemoteText(text, 'zh-TW')).toBe('夥伴');
    expect(resolveRemoteText(text, 'zh-CN')).toBe('伙伴');
    expect(resolveRemoteText(text, 'fr-FR')).toBe('Teammates');
    expect(resolveRemoteText('Already rendered', 'zh-CN')).toBe('Already rendered');
  });
});
