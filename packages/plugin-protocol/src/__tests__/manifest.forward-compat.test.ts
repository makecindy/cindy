import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readGhostLinkHosts, validateGhostManifest, validateStoredGhostManifest } from '../manifest.js';
import { parsePluginSceneIndexPage } from '../catalog.js';

const base = {
  schemaVersion: 3, minCindyVersion: '0.1.0', id: 'future-declarations',
  name: 'Future declarations', version: '1.0.0', entry: 'main.js',
};
const extension = { mode: 'future', options: [1, null, { enabled: true }] };

// Byte-identical scene-server v3 fixture. SHA-256:
// 43c2a61422f1a845fd9b9007a0fb2291869df3391288c31e2fdc5d9dbcaa2c3e
const scene = JSON.parse(readFileSync(new URL('./fixtures/scene-wire.v3.json', import.meta.url), 'utf8')) as {
  declarations: { case: string; manifestVersion: number; input?: unknown; repeat?: [string, number]; validUpload: boolean; hosts: string[] }[];
  storedCompatibility: { case: string; manifestVersion: number; input?: unknown; preserveOriginalField?: boolean; hosts: string[] }[];
  ranking: { pages: { plugins: unknown[] }[] };
};

describe('shared scene recommendation wire', () => {
  // Unit, D5: strict new declarations, including the raw bound, have no effect on historical parsing.
  it.each(scene.declarations)('validates $case', data => {
    const input = data.repeat ? Array<string>(data.repeat[1]).fill(data.repeat[0]) : data.input;
    const result = validateGhostManifest({ ...base, schemaVersion: data.manifestVersion,
      ...(data.manifestVersion === 2 ? { kind: 'chip', slots: [] } : {}),
      ...(input === undefined ? {} : { linkHosts: input }),
    });
    expect(result.ok).toBe(data.validUpload);
    if (result.ok) expect(readGhostLinkHosts(result.manifest)).toEqual(data.hosts);
  });

  it.each(scene.storedCompatibility)('preserves $case', data => {
    const result = validateStoredGhostManifest({ ...base, schemaVersion: data.manifestVersion,
      ...(data.manifestVersion === 2 ? { kind: 'chip', slots: [] } : {}),
      ...(data.input === undefined ? {} : { linkHosts: data.input }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (data.preserveOriginalField) expect(result.manifest.linkHosts).toEqual(data.input);
    expect(readGhostLinkHosts(result.manifest)).toEqual(data.hosts);
    expect(validateStoredGhostManifest(result.manifest)).toEqual(result);
  });

  it('accepts each shared sparse index page and rejects noncanonical capabilities', () => {
    for (const page of scene.ranking.pages) expect(parsePluginSceneIndexPage(page)).toEqual(page);
    const page = scene.ranking.pages[0];
    const row = page.plugins[0] as object;
    expect(() => parsePluginSceneIndexPage({ ...page, plugins: [{ ...row, linkHosts: ['Not.Canonical.test.'] }] })).toThrow();
    expect(() => parsePluginSceneIndexPage({ ...page, plugins: [{ ...row, namespace: 'organization' }] })).toThrow();
  });
});

describe('declaration forward compatibility is not Host authorization', () => {
  it('exposes a setting only when its read and update actions reference declared tools', () => {
    const tools = [
      { name: 'read_digest', description: 'Read digest' },
      { name: 'update_digest', description: 'Update digest' },
    ];
    const setting = { key: 'digest', scope: 'account', readTool: 'read_digest', updateTool: 'update_digest' };
    expect(validateGhostManifest({ ...base, tools, agentSettings: [setting] })).toMatchObject({
      ok: true, manifest: { agentSettings: [setting] },
    });
    const malformed = validateGhostManifest({ ...base, tools, agentSettings: [{ ...setting, updateTool: 'other' }] });
    expect(malformed).toMatchObject({ ok: true, manifest: { agentSettings: undefined } });
    const existing = validateGhostManifest({ ...base, tools });
    expect(existing.ok && Object.hasOwn(existing.manifest, 'agentSettings')).toBe(false);
  });

  // §1.2: group names are forward-compatible data, but the known field must be a string array.
  it('preserves host tool groups and rejects malformed declarations', () => {
    const agent = { hostTools: ['history', 'scheduler', 'future-group'] };
    expect(validateGhostManifest({ ...base, agent })).toMatchObject({ ok: true, manifest: { agent } });
    for (const hostTools of ['history', [3], [null], {}]) {
      expect(validateGhostManifest({ ...base, agent: { hostTools } }).ok).toBe(false);
    }
  });

  it.each([
    ['mobile', { channels: ['practice-ui'], panel: 'mobile/panel.html' }],
    ['mainView', { html: 'view.html' }],
    ['taskView', { html: 'task.html' }],
    ['panel', { html: 'panel.html' }],
    ['card', {}],
    ['agent', {}],
    ['node', { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' }],
    ['preview', { hosts: ['example.test'] }],
    ['skill', { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo', future: extension }] }],
    ['manual', { items: [{ dir: 'manual/demo', name: 'demo', description: 'Demo', future: extension }] }],
    ['subscribe', {}],
  ])('preserves unknown %s fields through repeated normalization', (field, declaration) => {
    const raw = { ...base, [field]: { ...declaration, future: extension } };
    const result = validateGhostManifest(raw);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.manifest[field]).toEqual(raw[field as keyof typeof raw]);
    expect(validateGhostManifest(result.manifest)).toEqual(result);
  });

  it('preserves future categories, actions, topics and hooks without requiring known hook lifecycle', () => {
    const raw = { ...base, cindy: { image: ['generate', 'future-action'], future: extension },
      subscribe: { topics: ['future-topic'], hooks: ['future-hook'] } };
    const result = validateGhostManifest(raw);
    expect(result).toMatchObject({ ok: true, manifest: { cindy: raw.cindy, subscribe: raw.subscribe } });
  });

  it('keeps prototype-like extension keys as own data without changing object prototypes', () => {
    const cindy = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"future":true}}');
    const result = validateGhostManifest({ ...base, cindy });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.hasOwn(result.manifest.cindy!, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(result.manifest.cindy!)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('preserves unresolved OAuth and future binding metadata for runtime resolution', () => {
    const binding = { key: 'access_token', label: 'Account', methods: ['run'],
      oauthSecret: 'future_account', future: extension };
    const result = validateGhostManifest({ ...base, settingsHtml: 'settings.html',
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', secretBindings: [binding] } });
    expect(result).toMatchObject({ ok: true, manifest: { node: { secretBindings: [binding] } } });
  });

  it.each([
    { mainView: { html: '../escape.html', future: extension } },
    { card: { externalLinks: 'yes', future: extension } },
    { agent: { background: 'yes', future: extension } },
    { node: { entry: '../worker.cjs', protocol: 'json-rpc-stdio', future: extension } },
    { preview: { hosts: ['https://example.test/path'], future: extension } },
    { skill: { items: [{ dir: '../escape', name: 'demo', description: 'Demo' }], future: extension } },
    { cindy: { image: [42], future: extension } },
    { cindy: { image: ['generate', 'generate'], future: extension } },
    { subscribe: { topics: [42], future: extension } },
    { subscribe: { hooks: ['will-user-message'], future: extension } },
  ])('still rejects malformed known fields and unsafe paths: %j', (fields) => {
    expect(validateGhostManifest({ ...base, ...fields }).ok).toBe(false);
  });
});

it('validates opt-in delegation while preserving unrelated future agent fields', () => {
  const agent = { tasks: true, targets: true, delegation: true, future: extension };
  expect(validateGhostManifest({ ...base, agent })).toMatchObject({ ok: true, manifest: { agent } });
  for (const invalid of [{ delegation: true }, { tasks: true, delegation: true }, { tasks: true, targets: true, delegation: 'yes' }]) {
    expect(validateGhostManifest({ ...base, agent: invalid }).ok).toBe(false);
  }
  expect(validateGhostManifest({ ...base, agent: { tasks: true, targets: true } })).toMatchObject({ ok: true });
});
