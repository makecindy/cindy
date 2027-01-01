import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  HOST_IPC_ENTRIES,
  HOST_IPC_FAMILIES,
  checkHostIpcArgs,
  checkHostIpcValue,
  findHostIpcEntry,
  hostIpcFingerprint,
  type HostIpcEntry,
} from '../hostIpcRegistry';

const sorted = (values: readonly string[]) => [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

type FingerprintFile = { readonly fingerprints: Readonly<Record<string, string>>; readonly problems: readonly string[] };
type FingerprintFiles = ReadonlyMap<string, FingerprintFile>;

const FINGERPRINT_DIR = new URL('./fingerprints/', import.meta.url);

function readFingerprintFile(name: string): FingerprintFile {
  if (!name.endsWith('.json') || !Object.keys(HOST_IPC_FAMILIES).includes(name.replace(/\.json$/, ''))) {
    return { fingerprints: {}, problems: [`unexpected fingerprint file ${name}`] };
  }
  const text = fs.readFileSync(new URL(name, FINGERPRINT_DIR), 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { fingerprints: {}, problems: [`${name} is not valid JSON`] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.values(parsed).some((value) => typeof value !== 'string')) {
    return { fingerprints: {}, problems: [`${name} must hold a JSON object of fingerprint strings`] };
  }
  const keys = [...text.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)].map((match) => JSON.parse(`"${match[1]}"`) as string);
  const duplicates = new Set(keys.filter((key, index) => keys.indexOf(key) !== index));
  return { fingerprints: parsed as Record<string, string>, problems: [...duplicates].map((key) => `${name} has duplicate key ${key}`) };
}

const FINGERPRINT_FILES: FingerprintFiles = new Map(fs.readdirSync(FINGERPRINT_DIR).sort().map((name) => [name, readFingerprintFile(name)]));
const LOCKED_FINGERPRINTS: Readonly<Record<string, string>> = Object.assign({}, ...[...FINGERPRINT_FILES.values()].map((file) => file.fingerprints));

function fingerprintFileProblems(files: FingerprintFiles): string[] {
  const problems: string[] = [];
  const locked = new Map<string, string>();
  for (const [name, file] of files) {
    problems.push(...file.problems);
    const family = name.replace(/\.json$/, '');
    const channels = Object.keys(file.fingerprints);
    if (channels.join('\n') !== sorted(channels).join('\n')) problems.push(`${name} keys are not sorted`);
    for (const channel of channels) {
      if (!HOST_IPC_FAMILIES[family].some((entry) => entry.channel === channel)) {
        problems.push(`${name} locks ${channel}, which is not a ${family} channel`);
      }
      locked.set(channel, file.fingerprints[channel]);
    }
  }
  for (const entry of HOST_IPC_ENTRIES) {
    if (!locked.has(entry.channel)) problems.push(`${entry.channel} has no locked fingerprint`);
    else if (locked.get(entry.channel) !== hostIpcFingerprint(entry)) {
      problems.push(`${entry.channel}: registered signature changed; use a new channel name or keep it compatible`);
    }
  }
  for (const channel of locked.keys()) if (!findHostIpcEntry(channel)) problems.push(`${channel} is locked but not registered`);
  return problems;
}

describe('host IPC registry', () => {
  it('keeps every registered contract fingerprint (change the channel name to change a signature)', () => {
    expect(fingerprintFileProblems(FINGERPRINT_FILES)).toEqual([]);
    expect(HOST_IPC_ENTRIES.every((entry) => (entry.access === 'read' || entry.access === 'write') && entry.audience.join() === 'local')).toBe(true);
  });

  it('reserves the project root for shared project preparation', () => {
    const input = { op: 'prepare', clientId: 'task', shareId: 'share', workingDir: '/repo/sub', useWorktree: false, permissionMode: 'ask' };
    const legacy = findHostIpcEntry('device-share:manage')!;
    const project = findHostIpcEntry('device-share:prepare-project')!;
    expect(checkHostIpcArgs(legacy, [input])).toBeNull();
    expect(checkHostIpcArgs(legacy, [{ ...input, projectRoot: '/repo' }])).not.toBeNull();
    expect(checkHostIpcArgs(project, [input])).not.toBeNull();
    expect(checkHostIpcArgs(project, [{ ...input, projectRoot: '/repo' }])).toBeNull();
  });

  it('reserves saved header references for connection test v2', () => {
    const channel = 'maker:provider:test-connection';
    const args = [{ kind: 'adhoc', savedProviderId: 'fixture',
      spec: { agent: 'codex', authMethod: 'apiKey', baseUrl: 'https://example.test', modelId: 'm' } }];
    expect(checkHostIpcArgs(findHostIpcEntry(channel)!, args)).not.toBeNull();
    expect(checkHostIpcArgs(findHostIpcEntry(channel + ':v2')!, args)).toBeNull();
  });

  it.each(['maker:provider:detect', 'maker:provider:models-fetch'])('validates optional catalog discovery fields for %s', channel => {
    const validate = (catalog: unknown, name = channel + ':v2') => checkHostIpcValue(findHostIpcEntry(name)!.result, channel.endsWith(':detect')
      ? { candidates: [], reason: 'matched', catalog } : catalog);
    const model = { id: 'sample', name: 'Sample' };
    expect(validate({ ok: true, models: [model] })).toBeNull();
    expect(validate({ ok: true, complete: false, models: [{ ...model, openRouterTextOnly: true }] })).toBeNull();
    expect(validate({ ok: true, models: [{ ...model, openRouterTextOnly: true }] }, channel)).toMatch(/openRouterTextOnly/);
    const oldComplete = validate({ ok: true, complete: false }, channel);
    if (channel.endsWith(':detect')) expect(oldComplete).toMatch(/complete/);
    else expect(oldComplete).toBeNull();
    expect(validate({ ok: true, complete: 'false' })).toMatch(/complete/);
    expect(validate({ ok: true, models: [{ ...model, openRouterTextOnly: false }] })).toMatch(/openRouterTextOnly/);
  });

  it('bounds the run-now wait below the transport limit and marks its answer as post-accept', () => {
    const runNow = findHostIpcEntry('maker:schedule:run-now')!;
    expect(runNow.timeoutMs).toBe(270_000);
    expect(runNow.timeoutMs!).toBeLessThan(300_000);
    expect(runNow.awaitsAcceptedWork).toBe(true);
    expect(hostIpcFingerprint(runNow)).toBe(LOCKED_FINGERPRINTS['maker:schedule:run-now']);
  });

  it('keeps every registration point sorted and every channel registered once', () => {
    expect(Object.keys(HOST_IPC_FAMILIES)).toEqual(sorted(Object.keys(HOST_IPC_FAMILIES)));
    for (const [family, entries] of Object.entries(HOST_IPC_FAMILIES)) {
      const channels = entries.map((entry) => entry.channel);
      expect(channels, family).toEqual(sorted(channels));
    }
    const channels = HOST_IPC_ENTRIES.map((entry) => entry.channel);
    expect(channels).toEqual(sorted(channels));
    expect(new Set(channels).size).toBe(channels.length);
  });

  it('fingerprints the contract (shape and meaning), not key order or local policy', () => {
    const base = findHostIpcEntry('maker:side-chat:list:v1')!;
    const reordered = { ...base, result: base.result, params: base.params, channel: base.channel } as HostIpcEntry;
    const policy = { ...base, timeoutMs: 1, sender: base.sender } as HostIpcEntry;
    expect(hostIpcFingerprint(reordered)).toBe(hostIpcFingerprint(base));
    expect(hostIpcFingerprint(policy)).toBe(hostIpcFingerprint(base));
    for (const changed of [
      { ...base, contractVersion: 2 },
      { ...base, params: [{ type: 'string' }] },
      { ...base, result: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } } },
    ] as HostIpcEntry[]) {
      expect(hostIpcFingerprint(changed)).not.toBe(hostIpcFingerprint(base));
    }
  });

  it('keeps the schedule handshake for the exact optional lifecycle extension only', () => {
    const entry = findHostIpcEntry('maker:schedule:get')!;
    const result = entry.result;
    if (result.type !== 'object') throw new Error('Expected schedule result object');
    const { lifecycle, residentConfig, ...legacyProperties } = result.properties;
    const withProperties = (properties: typeof result.properties): HostIpcEntry => ({
      ...entry, result: { ...result, properties },
    });
    expect(hostIpcFingerprint(withProperties(legacyProperties))).toBe(hostIpcFingerprint(entry));
    expect(checkHostIpcValue({ type: 'object', properties: { lifecycle, residentConfig } }, {})).toBeNull();
    expect(checkHostIpcValue(lifecycle, 'oneshot')).toBeNull();
    expect(checkHostIpcValue(lifecycle, 'resident')).toBeNull();
    expect(checkHostIpcValue(lifecycle, 'unknown')).not.toBeNull();
    expect(hostIpcFingerprint(withProperties({ ...legacyProperties, lifecycle: { ...lifecycle, optional: false }, residentConfig })))
      .not.toBe(hostIpcFingerprint(entry));
    expect(hostIpcFingerprint(withProperties({ ...result.properties, other: { type: 'string', optional: true } })))
      .not.toBe(hostIpcFingerprint(entry));
  });

  it('checks arguments like the embedded handler and result shapes strictly', () => {
    const entry = findHostIpcEntry('maker:side-chat:list:v1')!;
    expect.soft(checkHostIpcArgs(entry, ['parent-1'])).toBeNull();
    for (const args of [[], ['a', 'b'], [''], ['   '], [42], 'parent-1']) {
      expect.soft(checkHostIpcArgs(entry, args), JSON.stringify(args)).toMatch(/argument|args/);
    }
    expect(checkHostIpcValue(entry.result, [{ id: 'child-1' }])).toBeNull();
    expect(checkHostIpcValue(entry.result, [{ id: 'child-1', title: 'x' }])).toBe('value[0].title is not part of the contract');
    expect(checkHostIpcValue(entry.result, [{}])).toBe('value[0].id must be a string');
  });

  it('carries cloud instance names up to the 512-character instance limit in the login window results', () => {
    const open = findHostIpcEntry('cloud-login-window:open')!;
    const ready = findHostIpcEntry('cloud-login-window:ready')!;
    for (const length of [256, 257, 512, 513]) {
      const target = { deviceId: 'cloud-a', name: 'n'.repeat(length), ordinal: 1 };
      const expected = length <= 512 ? null : 'value.target.name is too long';
      expect.soft(checkHostIpcValue(open.result, { generation: 1, target, reused: false }), `open ${length}`).toBe(expected);
      expect.soft(checkHostIpcValue(ready.result, { generation: 1, target }), `ready ${length}`).toBe(expected);
    }
  });

  it('names an unexpected result key but never an unexpected argument key, which is caller data', () => {
    const entry = findHostIpcEntry('plugin-author:department-members')!;
    const identity = 'synthetic-person@example.invalid';
    expect(checkHostIpcArgs(entry, [{ departmentId: 'd1', page: 1 }])).toBeNull();
    expect(checkHostIpcArgs(entry, [{ departmentId: 'd1', page: 1, [identity]: true }]))
      .toBe('argument 1 has a field that is not part of the contract');
    expect(checkHostIpcArgs(entry, [{ departmentId: 'd1', page: '1' }])).toBe('argument 1.page must be a finite number');
    expect(checkHostIpcValue({ type: 'object', properties: {} }, { [identity]: 1 }, 'result'))
      .toBe(`result.${identity} is not part of the contract`);
  });

  it.each(['maker:bot-group:send', 'maker:chat-server:reply'])('keeps %s compatible and admits a plugin card only on v2', channel => {
    const legacy = findHostIpcEntry(channel)!;
    const native = findHostIpcEntry(channel + ':v2')!;
    const input = { groupId: 'room', ...(channel.endsWith('reply') ? { rootId: 'topic' } : {}),
      text: '', mentions: { all: false, botIds: [] }, clientId: 'send' };
    const card = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
      data: { scope: 'public', pluginId: 'c' + 'x'.repeat(24) }, fallback: '[插件] GitHub' };
    expect(checkHostIpcArgs(legacy, [input])).toBeNull();
    expect(checkHostIpcArgs(legacy, [{ ...input, pluginCard: card }])).toBeTruthy();
    expect(checkHostIpcArgs(native, [input])).toBeTruthy();
    expect(checkHostIpcArgs(native, [{ ...input, pluginCard: card }])).toBeNull();
    expect(checkHostIpcArgs(native, [{ ...input, pluginCard: { ...card, namespace: 'other' } }])).toBeTruthy();
  });

  it('validates the SSH Codex provider and its nested model projection', () => {
    const { result } = findHostIpcEntry('maker:remote-ssh:list-codex-models')!;
    const model = {
      id: 'fixture-model', name: 'Fixture', group: 'gpt', sortOrder: 0, contextWindow: 272_000,
      efforts: [], defaultEffort: null, status: 'active', defaultEnabled: true,
      supportsUltrafastMode: false, discoveredMetadata: { defaultEffort: 'minimal' },
    };
    const provider = {
      id: 'openai', name: 'Codex', source: 'builtin', connected: true, agents: ['codex'],
      auth: { method: 'oauth', native: 'codex' },
      routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
      models: { codex: [model] },
    };
    expect(checkHostIpcValue(result, [provider])).toBeNull();
    expect(checkHostIpcValue(result, [{ id: 'openai' }])).toBe('value[0].name must be a string');
    expect(checkHostIpcValue(result, [{ ...provider, models: { codex: [{}] } }]))
      .toBe('value[0].models.codex[0].id must be a string');
    expect(checkHostIpcValue(result, [{ ...provider, models: { codex: [{ ...model, effort: 'low' }] } }]))
      .toBe('value[0].models.codex[0].effort is not part of the contract');
    expect(checkHostIpcValue(result, [{ ...provider, models: { codex: [{ ...model, defaultEffort: 'minimal' }] } }]))
      .toBe('value[0].models.codex[0].defaultEffort is not an allowed value');
  });

  it('checks the plugin author result fields without requiring optional server fields', () => {
    const member = { membershipId: 'm1', displayName: null, email: null };
    const colleague = { ...member, active: true };
    const maintainer = { ...member, id: 'a1', authorizationRole: 'maintainer' };
    const plugin = { id: 'p1', ghostId: 'fixture.ghost', myRole: 'creator', status: 'active', name: 'Fixture' };
    const detail = { ...plugin, visibilityAudience: { type: 'all' }, lastRejection: null };
    const results = {
      'add-maintainer': maintainer,
      'department-members': { members: [colleague], total: 1 },
      departments: [{ id: 'd1', name: 'Design', parentId: null, sortOrder: 0 }],
      'list-plugins': { plugins: [plugin], nextCursor: null },
      'lookup-colleagues': [colleague],
      maintainers: [maintainer],
      plugin: detail,
      releases: { releases: [{ id: 'r1', version: '1.0.0' }], nextCursor: null },
      'search-colleagues': [colleague],
      'update-plugin': detail,
    };
    for (const [channel, payload] of Object.entries(results)) {
      const { result } = findHostIpcEntry(`plugin-author:${channel}`)!;
      expect(checkHostIpcValue(result, payload)).toBeNull();
      const drifted = Array.isArray(payload) ? [{ ...payload[0], unknownField: true }] : { ...payload, unknownField: true };
      expect(checkHostIpcValue(result, drifted)).toContain('unknownField is not part of the contract');
    }
  });

  it('requires the author usage fields and keeps hidden counts distinct from exact counts', () => {
    const { result } = findHostIpcEntry('plugin-market:author-usage')!;
    const exact = { state: 'exact', value: '10' };
    const hidden = { state: 'below_minimum' };
    const kinds = ['tool', 'execution', 'main-view', 'panel', 'task-view', 'card-action', 'control-point', 'engine-turn'];
    const dailyAverage = {
      total: { state: 'suppressed' },
      byKind: Object.fromEntries(kinds.map(kind => [kind, { state: 'unavailable' }])),
    };
    const day = { date: '2026-01-01', total: hidden, byKind: Object.fromEntries(kinds.map(kind => [kind, exact])) };
    const usage = { schemaVersion: 1, timeZone: 'UTC', asOf: '2026-01-02T00:00:00.000Z', days: [day], dailyAverage };

    expect(checkHostIpcValue(result, null)).toBeNull();
    expect(checkHostIpcValue(result, usage)).toBeNull();
    expect(checkHostIpcValue(result, { ...usage, days: undefined })).toBe('value.days must be an array');
    expect(checkHostIpcValue(result, { ...usage, days: [{ ...day, byKind: {} }] })).toMatch(/value\.days\[0\]\.byKind\.tool/);
    expect(checkHostIpcValue(result, { ...usage, days: [{ ...day, total: { ...hidden, value: '2' } }] }))
      .toMatch(/value\.days\[0\]\.total/);
    expect(checkHostIpcValue(result, { ...usage, dailyAverage: { ...dailyAverage, total: hidden } }))
      .toMatch(/value\.dailyAverage\.total/);
  });

  it('only exposes daily operation counts on the author channel', () => {
    const { result } = findHostIpcEntry('plugin-market:author-installations')!;
    const counts = { installs: 0, updates: 3, uninstalls: 1 };
    const day = { date: '2026-01-01', counts };
    const usage = { schemaVersion: 2, timeZone: 'UTC', asOf: '2026-01-02T00:00:00.000Z', days: [day] };
    const sources = { home: 0, browse: 0, search: 0, share: 0, proactive: 0, chat: 0 };
    const extended = { ...usage, days: [{ ...day, counts: { ...counts, sources } }] };
    expect(checkHostIpcValue(result, extended)).toMatch(/sources/);
    expect(checkHostIpcValue(result, { ...usage, metrics: ['installs', 'updates'],
      days: [{ ...day, counts: { ...counts, uninstalls: null } }] })).toBeNull();
    expect(checkHostIpcValue(result, { ...usage, metrics: ['deviceCount'] })).toBeTruthy();
    expect(checkHostIpcValue(result, { ...usage, days: [{ ...day, counts: { ...counts, installs: null } }] })).toBeNull();
    expect(checkHostIpcValue(result, null)).toBeNull();
    expect(checkHostIpcValue(result, usage)).toBeNull();
    expect(checkHostIpcValue(result, { ...usage, days: [{ ...day, counts: null }] })).toBeNull();
    expect(checkHostIpcValue(result, { ...usage, days: undefined })).toBe('value.days must be an array');
    expect(checkHostIpcValue(result, { ...usage, days: [{ ...day, counts: {} }] })).toMatch(/installs/);
    expect(checkHostIpcValue(result, { ...usage, dailyAverage: {} })).toMatch(/dailyAverage/);
    expect(checkHostIpcValue(result, { ...usage, days: Array(15).fill(day) })).toBeTruthy();
  });

  it('accepts absent optional fields and refuses values outside a closed set', () => {
    const entry = findHostIpcEntry('maker:session-background-tasks:list')!;
    expect(checkHostIpcArgs(entry, [''])).toBeNull();
    expect(checkHostIpcArgs(entry, [undefined])).toMatch(/argument 1/);
    expect(checkHostIpcValue(entry.result, { tasks: [], pendingContinuations: 0 })).toBeNull();
    expect(checkHostIpcValue(entry.result, { tasks: [{ taskId: 't1' }], pendingContinuations: 1 })).toBeNull();
    expect(checkHostIpcValue(entry.result, {
      tasks: [{ taskId: 't1', taskType: 'local_bash', backgroundCommandKind: 'service', toolUseId: 'u1', title: 'dev',
        provider: 'pi', outputFile: '/tmp/out' }],
      pendingContinuations: 0,
    })).toBeNull();
    expect(checkHostIpcValue(entry.result, { tasks: [{ taskId: 't1', provider: 'codex' }], pendingContinuations: 0 }))
      .toBe('value.tasks[0].provider is not an allowed value');
    expect(checkHostIpcValue(entry.result, { tasks: [] })).toBe('value.pendingContinuations must be a finite number');
    expect(checkHostIpcValue(entry.result, { tasks: [], pendingContinuations: 0.5 }))
      .toBe('value.pendingContinuations must be an integer');
  });

  it('admits the official WeCom, DingTalk and TapTap lanes on every provider-scoped hook-control channel and still refuses unknown providers', () => {
    const providerChannels = HOST_IPC_ENTRIES.filter((entry) => entry.channel.startsWith('maker:hook-control:')
      && entry.params.length === 1 && entry.params[0]!.type === 'object' && 'provider' in entry.params[0]!.properties);
    expect(providerChannels.map((entry) => entry.channel)).toEqual([
      'maker:hook-control:provider-bind-cancel',
      'maker:hook-control:provider-bind-confirm',
      'maker:hook-control:provider-bind-revoke',
      'maker:hook-control:provider-bind-select',
      'maker:hook-control:provider-bind-start',
      'maker:hook-control:provider-open-action',
      'maker:hook-control:set-provider-companion',
      'maker:hook-control:set-provider-default-workspace',
      'maker:hook-control:set-provider-enabled',
    ]);
    const argsFor = (channel: string, provider: string) => {
      if (channel.endsWith('provider-open-action')) return [{ provider, action: 'connect' }];
      if (channel.endsWith('set-provider-enabled')) return [{ provider, enabled: true }];
      if (channel.endsWith('set-provider-default-workspace')) return [{ provider, alias: null }];
      if (channel.endsWith('set-provider-companion')) return [{ provider, botId: null, expectedBotId: null }];
      if (channel.endsWith('provider-bind-confirm')) return [{ provider, attemptId: 'attempt-1', principalId: '10001' }];
      return [{ provider }];
    };
    for (const entry of providerChannels) {
      expect(checkHostIpcArgs(entry, argsFor(entry.channel, 'wecom')), entry.channel).toBeNull();
      expect(checkHostIpcArgs(entry, argsFor(entry.channel, 'dingtalk')), entry.channel).toBeNull();
      expect(checkHostIpcArgs(entry, argsFor(entry.channel, 'taptap')), entry.channel).toBeNull();
      expect(checkHostIpcArgs(entry, argsFor(entry.channel, 'wechat')), entry.channel).toMatch(/provider/);
    }
  });

  it('validates void results, nullable values, and write entries without perturbing existing fingerprints', () => {
    const writeEntry: HostIpcEntry = {
      channel: 'test:write:v1',
      contractVersion: 1,
      audience: ['local'],
      access: 'write',
      sender: 'trusted-app-renderer',
      params: [{ type: 'string', nonBlank: true, nullable: true }],
      result: { type: 'void' },
    };
    expect(checkHostIpcArgs(writeEntry, [null])).toBeNull();
    expect(checkHostIpcArgs(writeEntry, ['ok'])).toBeNull();
    expect(checkHostIpcArgs(writeEntry, ['   '])).toBe('argument 1 must not be blank');
    expect(checkHostIpcArgs(writeEntry, [42])).toBe('argument 1 must be a string');
    expect(checkHostIpcValue(writeEntry.result, undefined)).toBeNull();
    expect(checkHostIpcValue(writeEntry.result, null)).toBe('value must be undefined');
    expect(checkHostIpcValue(writeEntry.result, {})).toBe('value must be undefined');
    const nonNullable: HostIpcEntry = { ...writeEntry, params: [{ type: 'string', nonBlank: true }] };
    expect(hostIpcFingerprint(nonNullable)).not.toBe(hostIpcFingerprint(writeEntry));

    const optionalNullableObj = {
      type: 'object' as const,
      properties: { note: { type: 'string' as const, optional: true, nullable: true } },
    };
    expect(checkHostIpcValue(optionalNullableObj, {})).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: undefined })).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: null })).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: 'ok' })).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: 1 })).toBe('value.note must be a string');

    const nullableItems = { type: 'array' as const, items: { type: 'string' as const, nullable: true } };
    expect(checkHostIpcValue(nullableItems, ['a', null])).toBeNull();
    expect(checkHostIpcValue(nullableItems, [undefined])).toBe('value[0] must be a string');
    expect(checkHostIpcValue(nullableItems, [1])).toBe('value[0] must be a string');
  });

  it('supports optional trailing positional arguments and forbids required params after optional ones', () => {
    for (const entry of HOST_IPC_ENTRIES) {
      let sawOptional = false;
      for (const param of entry.params) {
        if (param.optional) sawOptional = true;
        else expect(sawOptional, `${entry.channel}: required param after optional param`).toBe(false);
      }
    }
    const bounds = findHostIpcEntry('maker:get-context-window-bounds')!;
    expect(checkHostIpcArgs(bounds, ['sess-1'])).toBeNull();
    expect(checkHostIpcArgs(bounds, ['sess-1', undefined])).toBeNull();
    expect(checkHostIpcArgs(bounds, ['sess-1', null])).toBeNull();
    expect(checkHostIpcArgs(bounds, ['sess-1', { agent: 'codex', model: 'gpt-5', providerId: null }])).toBeNull();
    expect(checkHostIpcArgs(bounds, [])).toMatch(/expected 1\.\.2 argument/);
    expect(checkHostIpcArgs(bounds, ['sess-1', null, 'extra'])).toMatch(/expected 1\.\.2 argument/);
    expect(checkHostIpcArgs(bounds, ['sess-1', 42])).toBe('argument 2 must be an object');
  });

  it('validates record (keyless errors), oneOf unions, and boolean literals', () => {
    const mapSchema = {
      type: 'record' as const,
      values: { type: 'boolean' as const },
      maxEntries: 2,
      maxKeyLength: 16,
    };
    expect(checkHostIpcValue(mapSchema, { 'a:b:c': true, 'd:e:f': false })).toBeNull();
    expect(checkHostIpcValue(mapSchema, [])).toBe('value must be an object');
    expect(checkHostIpcValue(mapSchema, { a: true, b: true, c: true })).toBe('value has too many entries');
    const badValueErr = checkHostIpcValue(mapSchema, { 'secret-key': 'nope' });
    expect(badValueErr).toBe('value[*] must be a boolean');
    expect(badValueErr).not.toContain('secret-key');
    const badKeyErr = checkHostIpcValue(mapSchema, { 'secret-key-longer-than-16': true });
    expect(badKeyErr).toBe('value[*] key is too long');
    expect(badKeyErr).not.toContain('secret-key');

    const unionSchema = {
      type: 'oneOf' as const,
      nullable: true,
      variants: [
        { type: 'boolean' as const, literal: true },
        { type: 'string' as const, enum: ['ultrafast'] },
      ],
    };
    expect(checkHostIpcValue(unionSchema, null)).toBeNull();
    expect(checkHostIpcValue(unionSchema, true)).toBeNull();
    expect(checkHostIpcValue(unionSchema, 'ultrafast')).toBeNull();
    expect(checkHostIpcValue(unionSchema, false)).toBe('value did not match any allowed shape');
    expect(checkHostIpcValue(unionSchema, 'other')).toBe('value did not match any allowed shape');

    const opaque = { type: 'json' as const };
    expect(checkHostIpcValue(opaque, { nested: { any: ['json', 1, null, true] } })).toBeNull();
    expect(checkHostIpcValue(opaque, null)).toBeNull();
    const shared = { value: 1 };
    expect(checkHostIpcValue(opaque, { first: shared, second: shared })).toBeNull();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const invalid of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, Symbol('s'), 10n,
      new Date(), new Map(), cyclic]) {
      expect(checkHostIpcValue(opaque, invalid)).toBe('value must be JSON data');
    }
    const nest = (levels: number) => {
      let value: unknown = 'leaf';
      for (let i = 0; i < levels; i += 1) value = { value };
      return value;
    };
    expect(checkHostIpcValue(opaque, nest(120))).toBeNull();
    expect(checkHostIpcValue(opaque, nest(130))).toBe('value must be JSON data');

    const syncEntry = findHostIpcEntry('maker:model-visibility:sync')!;
    expect(checkHostIpcArgs(syncEntry, ['owner-1', 1, { 'codex:openai:gpt-5': true }])).toBeNull();
    expect(checkHostIpcArgs(syncEntry, ['owner-1', 1, { 'codex:openai:gpt-5': true }, { fallback: false, followCatalogKeys: [] }])).toBeNull();
    expect(checkHostIpcArgs(syncEntry, ['owner-1', 1, { 'codex:openai:gpt-5': 'bad' }])).toBe('argument 3[*] must be a boolean');
  });

  it('allows optional boolean headersUnreadable on custom MCP list entries and config inputs', () => {
    const listEntry = findHostIpcEntry('maker:mcp:custom:list')!;
    const listV2Entry = findHostIpcEntry('maker:mcp:custom:list:v2')!;
    const updateEntry = findHostIpcEntry('maker:mcp:custom:update')!;
    const createEntry = findHostIpcEntry('maker:mcp:custom:create')!;
    const baseServer = {
      id: 'broken_one',
      name: 'Broken One',
      transport: 'http',
      url: 'https://broken.example.invalid/mcp',
      headers: {},
    };

    expect(checkHostIpcValue(listEntry.result, { servers: [{ ...baseServer, headersUnreadable: true }] })).toBeNull();
    expect(checkHostIpcValue(listEntry.result, { servers: [{ ...baseServer, headersUnreadable: 'yes' }] })).toMatch(/headersUnreadable/);
    expect(checkHostIpcValue(listV2Entry.result, { servers: [{ ...baseServer, headersUnreadable: true }] })).toBeNull();
    expect(checkHostIpcValue(listV2Entry.result, { servers: [{ ...baseServer, headersUnreadable: 'yes' }] })).toMatch(/headersUnreadable/);
    expect(checkHostIpcArgs(updateEntry, [{ ...baseServer, headersUnreadable: true }])).toBeNull();
    expect(checkHostIpcArgs(updateEntry, [{ ...baseServer, headersUnreadable: 'yes' }])).toMatch(/headersUnreadable/);
    expect(checkHostIpcArgs(createEntry, [{ ...baseServer, headersUnreadable: false }])).toBeNull();
    expect(checkHostIpcArgs(createEntry, [{ ...baseServer, headersUnreadable: 'no' }])).toMatch(/headersUnreadable/);
  });
});
