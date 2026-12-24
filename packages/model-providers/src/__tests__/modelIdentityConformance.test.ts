import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import bundledRules from '../../catalog/model-identity.json';
import registry from '../../catalog/model-registry.json';
import upstream from '../modelIdentity/upstream.json';
import { createModelIdentityResolver, type ModelIdentity, type ModelIdentityInput, type ResolveModelOptions } from '../modelIdentity/index.js';
import fixture from '../modelIdentity/conformance/fixture.json';
import inputs from '../modelIdentity/conformance/inputs.json';
import vectors from '../modelIdentity/conformance/vectors.json';

describe('model identity matches the Server engine', () => {
  const resolver = createModelIdentityResolver(fixture as unknown as ModelIdentityInput & { hosts: string[] });
  const cases = vectors as Array<{ raw: string; options?: ResolveModelOptions; expect: ModelIdentity }>;

  it('replays every Server conformance input', () => {
    expect(cases.map(({ raw, options }) => ({ raw, ...(options ? { options } : {}) }))).toEqual(inputs);
  });

  it.each(cases.map((vector) => [vector.raw || '(empty)', vector.options ? JSON.stringify(vector.options) : '', vector] as const))(
    '%s %s',
    (_raw, _options, vector) => {
      expect(resolver.resolve(vector.raw, vector.options)).toEqual(vector.expect);
    },
  );
});

describe('model identity copies stay in step with the Server', () => {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

  it('keeps every engine file byte-identical to the synced Server commit', () => {
    const changed = upstream.files
      .filter(({ target, sha256 }) => createHash('sha256').update(readFileSync(path.join(packageRoot, target))).digest('hex') !== sha256)
      .map(({ target }) => target);
    expect(changed).toEqual([]);
  });

  it('ships the same identity rules as the bundled catalog snapshot', () => {
    expect(bundledRules).toEqual((registry as { modelIdentity?: unknown }).modelIdentity);
  });
});
