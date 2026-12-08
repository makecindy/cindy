import { readFileSync } from 'node:fs';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { validateGhostManifest } from '@cindy/plugin-protocol';
import { expect, it } from 'vitest';

const artifacts = new URL('../../../plugin-protocol/author/v3.2.0/', import.meta.url);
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
    byokModelRelay: { protocol: 'anthropic-messages' },
  };
  const relayManifest = {
    ...example,
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
    harnesses: [harness],
  };
  const samples = [
    [true, relayManifest],
    [false, { ...relayManifest, harnesses: [{
      ...harness, byokModelRelay: { ...harness.byokModelRelay, enabled: true },
    }] }],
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
    [false, { ...example, fileOpener: { extensions: ['.md'] } }],
    [true, {
      ...example,
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
      fileOpener: { extensions: ['.docx'], view: 'studio' },
      mcpApps: {
        ui: { resources: [{ uri: 'ui://forge/v1', file: 'ui/index.html' }], tools: {} },
        host: { views: [{ id: 'studio', title: 'Studio', resourceUri: 'ui://forge/v1' }] },
      },
    }],
    [false, {
      ...example,
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
      fileOpener: { extensions: ['.docx'], view: '   ' },
    }],
  ] as const;
  expect(example.$schema).toBe(schema.$id);
  for (const [expected, manifest] of samples) {
    expect(validate(manifest).valid).toBe(expected);
    expect(validateGhostManifest(manifest).ok).toBe(expected);
  }
});
