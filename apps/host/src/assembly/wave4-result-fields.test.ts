import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHostIpcValue, findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';

function contract(channel: string, valid: object, ...invalid: unknown[]) {
  const entry = findHostIpcEntry(channel);
  assert.ok(entry, channel);
  const check = (value: unknown) => checkHostIpcValue(entry.result, value, channel);
  assert.equal(check(valid), null, channel);
  for (const bad of [{}, { ...valid, unexpected: true }, ...invalid]) {
    assert.notEqual(check(bad), null, channel + ' accepted ' + JSON.stringify(bad));
  }
}

test('personal IM receipts distinguish redacted status, save errors and clear acknowledgement', () => {
  const telegram = { status: { kind: 'idle', appId: null, code: null }, botUsername: null, ownerUserId: null };
  const discord = { status: { kind: 'connected', appId: '42' }, lifecycleAnnouncement: false, ownerUserId: null };
  const error = { kind: 'error', reason: 'unavailable' };
  for (const op of ['disconnect', 'set-config', 'set-online']) {
    contract('telegramBot:' + op, telegram, { ...telegram, status: { kind: 'idle' } }, { ...telegram, ownerUserId: undefined });
  }
  for (const op of ['disconnect', 'set-config', 'reconnect']) {
    contract('discordBot:' + op, discord, { ...discord, status: { kind: 'error' } }, { ...discord, lifecycleAnnouncement: 'on' });
    contract('discordBot:' + op, { ...discord, lifecycleAnnouncement: true }, { ...discord, lifecycleAnnouncement: undefined });
  }
  contract('telegramBot:set-config', { ...telegram, saveTimedOut: true,
    saveErrorStatus: { kind: 'error', appId: null, code: 'network' } }, { ...telegram, saveErrorStatus: error });
  contract('discordBot:set-config', { ...discord, status: error, saveErrorStatus: error }, { ...discord, saveErrorStatus: {} });
  contract('feishuBot:clear', { ok: true }, { ok: false });
});

test('official settings validate the manager view down to each binding and preserve workspace aliases', () => {
  const lane = { enabled: false, status: 'disabled', url: '', lastError: null, available: false,
    capabilityPending: false, binding: null, defaultWorkspace: null };
  const hook = { enabled: false, status: 'disabled', url: '', lastError: null, lifecycleAnnouncement: false,
    workspaces: { project: '/project' }, binding: null, bindings: [], pendingBind: null, serverMultiTeam: false,
    telegram: lane, feishu: lane, discord: lane, x: lane, wecom: lane, dingtalk: lane, taptap: lane };
  const withoutWecom = Object.fromEntries(Object.entries(hook).filter(([key]) => key !== 'wecom'));
  const withoutDingtalk = Object.fromEntries(Object.entries(hook).filter(([key]) => key !== 'dingtalk'));
  const withoutTaptap = Object.fromEntries(Object.entries(hook).filter(([key]) => key !== 'taptap'));
  const codeOnly = { provider: 'wecom', state: 'pending', attemptId: 'attempt', bindingId: null, principalId: null,
    principalName: null, scopeId: null, scopeName: null, connectUrl: null, bindCode: 'ABCD-EFGH', expiresAt: 1,
    reason: null, remediationUrl: null, actions: ['cancel'] };
  for (const { channel } of HOST_IPC_FAMILIES['wave4-im-settings']) {
    if (channel.startsWith('maker:hook-control:')) {
      contract(channel, { hook }, { hook: null }, { hook: { ...hook, workspaces: { project: 7 } } },
        { hook: { ...hook, feishu: { ...lane, bindings: [{ state: 'pending' }] } } }, { hook: withoutWecom },
        { hook: { ...hook, wecom: { ...lane, binding: { provider: 'wecom', state: 'pending' } } } });
      contract(channel, { hook: { ...hook, wecom: { ...lane, enabled: true, binding: codeOnly } } },
        { hook: { ...hook, wecom: { ...lane, binding: { ...codeOnly, provider: 'wechat' } } } });
      contract(channel, { hook: { ...hook, dingtalk: { ...lane, enabled: true, binding: { ...codeOnly, provider: 'dingtalk' } } } },
        { hook: withoutDingtalk },
        { hook: { ...hook, dingtalk: { ...lane, binding: { ...codeOnly, provider: 'dingding' } } } });
      contract(channel, { hook: { ...hook, taptap: { ...lane, enabled: true, binding: { ...codeOnly, provider: 'taptap',
        state: 'awaiting_confirmation', bindCode: null, principalId: '10001', scopeId: '9001', actions: ['confirm', 'cancel'] } } } },
        { hook: withoutTaptap },
        { hook: { ...hook, taptap: { ...lane, binding: { ...codeOnly, provider: 'tap' } } } });
    }
  }
});

test('provider import distinguishes missing sources and incomplete local edits from accepted previews', () => {
  const source = { source: 'codex', issue: 'missing' };
  const item = { importId: 'draft', source: 'codex', name: 'test', endpoints: [
    { agent: 'codex', baseUrl: '', hasCredential: false },
  ] };
  contract('maker:provider:import:local-scan', { items: [item], sources: [source] }, { items: [], sources: [{}] });
  contract('maker:provider:import:local-edit', item, { ...item, endpoints: [{ ...item.endpoints[0], apiKey: 'unexpected' }] });
  const preview = { importId: 'draft', kind: 'custom', name: 'test', authMethod: 'oauth', action: 'create',
    providerId: 'test', runtimes: [], updateTargets: [], oauth: { flow: 'device-code', authorizeHost: 'auth', tokenHost: 'token' } };
  contract('maker:provider:import:preview', preview, { ...preview, updateTargets: [{ id: 'test' }] });
  contract('maker:provider:import:cancel', { ok: true }, { ok: false });
});

test('provider probes keep cancellation, partial listings, protocol attempts and failure receipts', () => {
  const model = { id: 'm', name: 'test', discoveredMetadata: { nativeApi: null, defaultEffort: null },
    discoveredCost: { tiers: [{ inputTokensAbove: 1 }] } };
  const catalog = { ok: true, models: [model] };
  const detection = { candidates: [], reason: 'insufficient_evidence' };
  contract('maker:provider:detect', detection, { ...detection, catalog: { ok: true, models: [{}] } });
  contract('maker:provider:detect', { ...detection, catalog }, { ...detection, reason: 'unknown' });
  contract('maker:provider:models-fetch', { ...catalog, complete: false, listingReceipt: 'receipt' },
    { ok: true, models: [{ ...model, discoveredCost: { tiers: [{}] } }] });
  contract('maker:provider:models-fetch', { ok: false, code: 'TIMEOUT' }, { ok: false, status: '500' });
  const cancelled = { ok: false, decision: 'cancelled', latencyMs: 0 };
  const attempt = { baseUrl: 'local', wireProtocol: 'openai-chat', decision: 'blocked', status: 403 };
  contract('maker:provider:test-connection', cancelled, { ok: false });
  contract('maker:provider:test-connection', { ...cancelled, attempts: [attempt] }, { ...cancelled, selected: attempt });
  const admissionRejected = { ok: false, code: 'PROVIDER_CLIENT_ADMISSION_REJECTED', latencyMs: 12 };
  contract('maker:provider:test-connection:v3', admissionRejected,
    { ...admissionRejected, code: 'PROVIDER_CLIENT_ADMISSION_REJECTED_OTHER' });
  contract('maker:provider:test-connection:v2', { ...admissionRejected, code: 'AUTH_FORBIDDEN' }, admissionRejected);
  contract('maker:provider:test-connection', { ...admissionRejected, code: 'AUTH_FORBIDDEN' }, admissionRejected);
  const rejectedCatalog = { ok: false, code: admissionRejected.code };
  contract('maker:provider:detect:v4', { ...detection, catalog: rejectedCatalog },
    { ...detection, catalog: { ...rejectedCatalog, code: 'PROVIDER_CLIENT_ADMISSION_REJECTED_OTHER' } });
  contract('maker:provider:models-fetch:v4', rejectedCatalog, { ...rejectedCatalog, code: 'UNKNOWN_CODE' });
  contract('maker:provider:detect:v3', { ...detection, catalog: { ok: false, code: 'TIMEOUT' } }, { ...detection, catalog: rejectedCatalog });
  contract('maker:provider:models-fetch:v3', { ok: false, code: 'TIMEOUT' }, rejectedCatalog);
  contract('maker:provider:detect:v2', { ...detection, catalog: { ok: false, code: 'TIMEOUT' } }, { ...detection, catalog: rejectedCatalog });
  contract('maker:provider:models-fetch:v2', { ok: false, code: 'TIMEOUT' }, rejectedCatalog);
  contract('maker:provider:models-auto-refresh', { ok: true }, { ok: false });
  contract('maker:provider:models-refresh', { ok: true, providerId: 'xd' }, { ok: true });
  const failure = { kind: 'network', at: 'time' };
  contract('maker:provider:models-rediscover', { ok: true }, { ok: false }, { ok: true, failure });
  contract('maker:provider:models-rediscover', { ok: false, failure }, { ok: false, failure: { ...failure, detail: 'private' } });
  const rotate = { state: 'failed', errorCode: 'offline', source: null, endpoint: null, accountTier: null };
  contract('model-access:rotate', rotate, { ...rotate, endpoint: undefined });
});

test('draft results preserve arbitrary document nodes but reject malformed attachments and tombstones', () => {
  const attachment = { id: 'a', name: 'one', mimeType: 'text/plain', size: 1, ext: 'txt', category: 'text', addedAt: 1 };
  const sharedAttachment = { ...attachment, cacheUrlShared: true, stagedPathShared: true };
  const annotatedAttachment = {
    ...attachment,
    category: 'image',
    mimeType: 'image/png',
    ext: '.png',
    annotationStrokes: [
      { points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop', points: [{ x: 0.1, y: 0.1 }, { x: 0.8, y: 0.8 }] },
    ],
    annotationImageSize: { width: 800, height: 600 },
  };
  const browserComment = {
    id: 'bc-1',
    markerNumber: 1,
    pageUrl: 'https://example.com',
    target: {
      kind: 'element',
      point: { x: 10, y: 20 },
      viewport: { width: 1280, height: 720 },
      region: null,
      selectedText: null,
      immediate: false,
      targetTag: 'button',
      targetLabel: 'Save',
      targetRole: 'button',
      targetSelector: '#save',
      targetPath: 'html > body > button',
      nearbyText: null,
      themeVariant: 'light',
      designBaseline: { styles: { color: '#000' }, editableText: null, provenance: { color: '.btn' } },
      markerNumber: 1,
    },
    comment: 'fix alignment',
    screenshot: {
      id: 'shot-1',
      name: 'browser-comment-1.png',
      mimeType: 'image/png',
      size: 512,
      ext: '.png',
      category: 'image',
      mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`,
      addedAt: 1,
    },
    styleChanges: [{ property: 'color', previousValue: '#000', value: '#fff' }],
  };
  const record = { sessionKey: 's', text: '', attachments: [attachment], revision: 2, updatedAt: 1,
    richDoc: { content: [{ type: 'paragraph', attrs: { custom: true } }] } };
  const list = { drafts: [record], revision: 2 };
  contract('maker:composer-draft:list', list, { ...list, clearedBySessionKey: { s: null } },
    { ...list, drafts: [{ ...record, attachments: [{ ...attachment, extra: true }] }] });
  contract('maker:composer-draft:list', { ...list, drafts: [{ ...record, attachments: [sharedAttachment] }] },
    { ...list, drafts: [{ ...record, attachments: [{ ...attachment, cacheUrlShared: 'yes' }] }] },
    { ...list, drafts: [{ ...record, attachments: [{ ...attachment, stagedPathShared: 1 }] }] });
  contract('maker:composer-draft:list', { ...list, drafts: [{ ...record, attachments: [annotatedAttachment] }] },
    { ...list, drafts: [{ ...record, attachments: [{ ...annotatedAttachment, annotationStrokes: [{ kind: 'bogus', points: [{ x: 0, y: 0 }] }] }] }] },
    { ...list, drafts: [{ ...record, attachments: [{ ...annotatedAttachment, annotationImageSize: { width: '800', height: 600 } }] }] });
  contract('maker:composer-draft:list', { ...list, drafts: [{ ...record, browserComments: [browserComment] }] },
    { ...list, drafts: [{ ...record, browserComments: [{ ...browserComment, target: { ...browserComment.target, kind: 'bogus' } }] }] },
    { ...list, drafts: [{ ...record, browserComments: [{ ...browserComment, screenshot: { ...browserComment.screenshot, category: 'pdf' } }] }] });
  const clear = { applied: false, draft: null, revision: 2 };
  contract('maker:composer-draft:mutate', clear, { ...clear, draft: undefined });
  contract('maker:composer-draft:mutate', { ...clear, applied: true, draft: { ...record, richDoc: null }, attachment },
    { ...clear, attachment: { ...attachment, category: 'other' } });
  contract('maker:composer-draft:mutate',
    { ...clear, applied: true, draft: { ...record, richDoc: null, attachments: [sharedAttachment] }, attachment: sharedAttachment },
    { ...clear, attachment: { ...attachment, stagedPathShared: 'true' } });
  contract('maker:composer-draft:mutate',
    { ...clear, applied: true, draft: { ...record, richDoc: null, attachments: [annotatedAttachment] }, attachment: annotatedAttachment },
    { ...clear, attachment: { ...annotatedAttachment, annotationStrokes: 'bad' } });
  contract('maker:composer-draft:mutate',
    { ...clear, applied: true, draft: { ...record, richDoc: null, browserComments: [browserComment] } },
    { ...clear, applied: true, draft: { ...record, richDoc: null, browserComments: [{ ...browserComment, extra: true }] } });
});

test('plugin interaction results validate remote cards, pending snapshots, mail previews, task routing and answer calls', () => {
  contract('ghosts:card:action', { ok: true }, { ok: 'yes' }, { ticket: 't1' });
  contract('ghosts:card:action', { ticket: 't1', inline: false }, { ticket: 't1', inline: 'no' });
  const pending = { clickId: 'clk1', actionId: 'send', phase: 'pending', label: 'Sending', note: 'step 1' };
  const card = { ghostId: 'local:mail', html: '<p>Hi</p>', height: 240, revision: '1', externalLinks: true, mailUpload: false, pending };
  contract('ghosts:card:get-remote', { card }, { card: { ...card, pending: { clickId: 'clk1', actionId: 'send', phase: 'bogus' } } },
    { card: { ...card, height: '240' } });
  contract('ghosts:card:get-remote', { card: null, unsupported: true }, { card: null, failed: 'yes' });
  const pendingEntry = findHostIpcEntry('ghosts:card:pending-snapshot');
  assert.ok(pendingEntry);
  assert.equal(checkHostIpcValue(pendingEntry.result, {}, 'ghosts:card:pending-snapshot'), null);
  assert.equal(checkHostIpcValue(pendingEntry.result, { c1: pending }, 'ghosts:card:pending-snapshot'), null);
  assert.notEqual(checkHostIpcValue(pendingEntry.result, { c1: { ...pending, phase: 'unknown' } }, 'ghosts:card:pending-snapshot'), null);
  assert.notEqual(checkHostIpcValue(pendingEntry.result, null, 'ghosts:card:pending-snapshot'), null);
  const message = {
    accountId: 'acc1', messageId: 'm1', from: 'a@example.test', to: 'b@example.test', cc: '', bcc: '',
    subject: 'Hi', date: '2026-12-17', bodyText: 'Hello', bodyHtml: '<p>Hello</p>',
    attachments: [{ key: 'k1', filename: 'a.txt', bytes: 5 }],
    participantPhotos: [{ email: 'a@example.test', url: 'https://example.invalid/a.png' }],
    conversation: { threadId: 't1', messages: [{ messageId: 'm1', url: 'cindy-mail://m1', from: 'a@example.test', date: '2026-12-17', subject: 'Hi', snippet: 'Hello' }] },
  };
  contract('ghosts:mail-preview', { supported: true, message, draftCallId: 'd1' },
    { supported: true, message: { ...message, attachments: [{ key: 'k1' }] } },
    { supported: true, providers: [{ id: 'p1', name: 'Mail' }] });
  contract('ghosts:mail-preview', { supported: false, error: 'MAIL_PROVIDER_AMBIGUOUS', providers: [{ id: 'p1', name: 'Mail', namespace: 'local' }] },
    { supported: 'yes' });
  const recordEntry = findHostIpcEntry('ghosts:record-view-activation');
  assert.ok(recordEntry);
  assert.equal(checkHostIpcValue(recordEntry.result, undefined, 'ghosts:record-view-activation'), null);
  assert.notEqual(checkHostIpcValue(recordEntry.result, { ok: true }, 'ghosts:record-view-activation'), null);
  contract('ghosts:start-task:route', {
    outcome: 'routed', pluginName: 'Router',
    route: { agentKind: 'codex', model: 'm1', providerId: 'p1', effort: 'high', fastMode: false },
    modelName: 'Model One', reason: 'matched',
  }, { outcome: 'routed', pluginName: 'Router', route: { agentKind: 'unknown', model: 'm1', providerId: 'p1' }, modelName: 'Model One', reason: null });
  contract('ghosts:start-task:route', { outcome: 'kept', pluginName: 'Router', why: 'unavailable-route', modelName: 'Model One' },
    { outcome: 'kept', pluginName: 'Router', why: 'other', modelName: 'Model One' });
  contract('maker:answer-plugin-call:v1', { ok: true, result: { saved: true } }, { ok: true });
  contract('maker:answer-plugin-call:v1', { ok: false, message: 'declined' }, { ok: false, message: 123 });
});
