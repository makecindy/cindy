import { readFileSync } from 'node:fs';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { validateGhostManifest } from '@cindy/plugin-protocol';
import { expect, it } from 'vitest';

const artifacts = new URL('../../../plugin-protocol/author/v3.16.0/', import.meta.url);
const fixture = new URL('../../../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/examples/forge-simulation/', import.meta.url);
const readJson = (base: URL, name: string) => JSON.parse(readFileSync(new URL(name, base), 'utf8'));

it('validates the author example and structural invalid variants in both readers', () => {
  const schema = readJson(artifacts, 'ghost.schema.json');
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const example = readJson(fixture, 'ghost.json');
  const dynamic = { ...example, settingsHtml: 'settings.html', network: {
    connections: [{ key: 'service', label: 'Service', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
  } };
  const setup = { requires: [{ anyOf: ['connection:service', { kv: 'endpoint', label: 'Endpoint' }] }] };
  const harness = {
    id: 'fixture-engine', name: 'Fixture engine', protocol: 'acp', entry: 'engine.js',
  };
  const relayHarness = { ...harness, byokModelRelay: { protocol: 'anthropic-messages' } };
  const relayManifest = {
    ...example,
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
    harnesses: [relayHarness],
  };
  const bundledPage = (assetRoot: string, browserFeatures?: string[]) => ({
    ...example, minCindyVersion: '0.1.122-beta',
    mcpApps: { ui: { resources: [{ uri: 'ui://example', file: 'ui/page.html', assetRoot, browserFeatures }], tools: {} } },
  });
  const localPage = (localOnly: unknown) => ({
    ...example, minCindyVersion: '0.1.122-beta',
    mcpApps: { ui: { resources: [{ uri: 'ui://example', file: 'page.html', localOnly }], tools: {} } },
  });
  const oauthScopeParam = (scopeParam: unknown) => ({
    ...example,
    settingsHtml: 'settings.html',
    network: {
      hosts: ['slack.com'],
      secrets: [{
        key: 'slack_account',
        label: 'Slack',
        source: 'oauth',
        inject: { header: 'Authorization', format: 'Bearer {value}' },
        oauth: {
          authorizeUrl: 'https://slack.com/oauth/v2/authorize',
          tokenUrl: 'https://slack.com/api/oauth.v2.access',
          scopes: ['search:read'],
          scopeDelimiter: ',',
          scopeParam,
        },
      }],
    },
  });
  const withPet = (overhang: number) => ({
    ...example, minCindyVersion: '0.1.180',
    mcpApps: { ui: localPage(true).mcpApps.ui, host: {
      views: [{ id: 'buddy', title: 'Buddy', resourceUri: 'ui://example' }],
      composerPet: { view: 'buddy', width: 48, height: 64, overhang, menu: [{ id: 'hide', title: 'Hide' }],
        hitArea: [{ x: 0, y: 0 }, { x: 48, y: 0 }, { x: 24, y: 32 }] },
    } },
  });
  const samples = [
    [true, withPet(16)],
    [false, withPet(25)],
    [true, oauthScopeParam('scope')],
    [true, oauthScopeParam('user_scope')],
    [false, oauthScopeParam('bot_scope')],
    [true, relayManifest],
    [true, { ...relayManifest, harnesses: [{
      ...harness, hostModelRouting: { protocols: ['google-generative-ai'] },
    }] }],
    [false, { ...relayManifest, harnesses: [{
      ...relayHarness, byokModelRelay: { ...relayHarness.byokModelRelay, enabled: true },
    }] }],

    [true, bundledPage('ui')],
    [true, bundledPage('ui', ['worker', 'wasm'])],
    [false, bundledPage('ui', ['worker', 'worker'])],
    [false, bundledPage('../ui')],
    [true, localPage(true)],
    [true, localPage(false)],
    [false, localPage('true')],
    [true, example],
    [true, dynamic],
    [true, { ...dynamic, network: { ...dynamic.network, hosts: [] } }],
    [true, { ...dynamic, setup }],
    [false, { ...dynamic, network: {} }],
    [false, { ...dynamic, network: { hosts: [], connections: [] } }],
    [false, { ...dynamic, setup: { requires: [{ anyOf: [{ kind: 'connection', key: 'service' }] }] } }],
    [true, { ...example, cindy: { image: ['future-action'] }, unknownCapability: { future: true } }],
    [false, readJson(fixture, 'manifest-invalid.json')],
    [false, { ...example, entry: 'code/Con.js' }],
    [false, { ...example, minCindyVersion: '1.2' }],
    [false, { ...example, slots: [] }],
    [false, { ...example, subscribe: { topics: ['turn', 'turn'] } }],
    [false, { ...example, subscribe: { hooks: ['will-user-message'] } }],
    [false, { ...example, subscribe: { defaultOn: true, hooks: ['will-schedule-run'] } }],
    [true, { ...example, subscribe: { hooks: ['did-tool-result'], resultFilter: { minChars: 4097, maxChars: 524288 } } }],
    [true, { ...example, subscribe: { hooks: ['did-tool-result'], resultFilter: { minChars: 900 } } }],
    [true, { ...example, subscribe: { hooks: ['did-tool-result'], resultFilter: { maxChars: 65536 } } }],
    [false, { ...example, subscribe: { hooks: ['did-tool-result'], resultFilter: {} } }],
    [false, { ...example, subscribe: { hooks: ['did-tool-result'], resultFilter: { minChars: -1 } } }],
    [false, { ...example, subscribe: { hooks: ['did-tool-result'], resultFilter: { minChars: 1.5 } } }],
    [false, { ...example, subscribe: { hooks: ['did-tool-result'], resultFilter: { minChars: 100, extra: true } } }],
    [false, { ...example, subscribe: { hooks: ['will-model-request'], resultFilter: { minChars: 900 } } }],
    [false, { ...example, fileOpener: { extensions: ['.md'] } }],
  ] as const;
  expect(example.$schema).toBe(schema.$id);
  for (const [expected, manifest] of samples) {
    expect(validate(manifest).valid).toBe(expected);
    expect(validateGhostManifest(manifest).ok).toBe(expected);
  }
});
