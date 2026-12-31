import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalGuideStore } from '../localGuideStore.js';
import type { MediaInvocationGuide } from '../../../shared/mediaInvocation.js';
const target = { providerId: 'relay', agent: 'pi' as const, modelId: 'unknown' };
const guide: MediaInvocationGuide = { schemaVersion: 1, guideId: 'private', revision: 'draft', operations: [{
  capability: 'image.generate', request: { method: 'POST', path: '/render', timeoutMs: 1000, maxRequestBytes: 1024, maxResponseBytes: 1024 },
  response: { mode: 'sync', media: [{ path: ['image'], encoding: 'base64', kind: 'image' }] },
  instructions: 'Send prompt.', exampleBody: { prompt: 'cat' }, inputSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } },
}] };
describe('local media Guides', () => {
  let folder: string;
  beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-guides-')); });
  afterEach(() => { fs.rmSync(folder, { recursive: true, force: true }); });
  it('does not write on missing reads and reads a saved Guide immediately', () => {
    const file = path.join(folder, 'a', 'guides.json');
    const store = createLocalGuideStore(() => file);
    expect(store.read(target, 'endpoint-1')).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    const saved = store.save(target, 'endpoint-1', guide, null, { kind: 'prompt' });
    expect(store.read(target, 'endpoint-1')).toEqual(saved);
    expect(saved.guide.revision).not.toBe('draft');
  });
  it.each(['documentation', 'curl', 'prompt'] as const)('persists only the %s evidence kind on create and update', kind => {
    const file = path.join(folder, 'guides.json');
    const store = createLocalGuideStore(() => file);
    const secret = 'invalid-test-media-evidence-key';
    const evidence = { kind, reference: `curl -H 'Authorization: Bearer ${secret}' https://example.test/render`,
      rawRequest: { headers: { Authorization: secret } } };
    let revision: string | null = null;
    for (let write = 0; write < 2; write++) {
      const saved = store.save(target, 'endpoint-1', guide, revision, evidence);
      const encoded = fs.readFileSync(file, 'utf8');
      const entries = Object.values(JSON.parse(encoded).guides);
      expect(entries).toEqual([{ ...saved, evidence: { kind } }]);
      expect(saved.evidence).toEqual({ kind });
      expect(store.read(target, 'endpoint-1')?.evidence).toEqual({ kind });
      expect(encoded).not.toContain(secret);
      expect(encoded).not.toContain(evidence.reference);
      revision = saved.guide.revision;
    }
  });
  it('rejects unknown evidence kinds before creating or replacing a file', () => {
    const file = path.join(folder, 'guides.json');
    const store = createLocalGuideStore(() => file);
    const evidence = { kind: 'invalid-test-evidence-kind' } as unknown as NonNullable<Parameters<typeof store.save>[4]>;
    expect(() => store.save(target, 'endpoint-1', guide, null, evidence)).toThrow('GUIDE_EVIDENCE_INVALID');
    expect(fs.existsSync(file)).toBe(false);
    const saved = store.save(target, 'endpoint-1', guide, null);
    const original = fs.readFileSync(file, 'utf8');
    expect(() => store.save(target, 'endpoint-1', guide, saved.guide.revision, evidence)).toThrow('GUIDE_EVIDENCE_INVALID');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });
  it('rejects stale or invalid saves without replacing the existing definition', () => {
    const store = createLocalGuideStore(() => path.join(folder, 'guides.json'));
    const saved = store.save(target, 'endpoint-1', guide, null);
    expect(() => store.save(target, 'endpoint-1', guide, null)).toThrow('GUIDE_REVISION_CONFLICT');
    expect(() => store.save(target, 'endpoint-1', { ...guide, operations: [] }, saved.guide.revision)).toThrow('GUIDE_INVALID');
    expect(store.read(target, 'endpoint-1')).toEqual(saved);
  });
  it('clears only the matching target with a non-empty revision and current connection scope', () => {
    const file = path.join(folder, 'guides.json');
    const store = createLocalGuideStore(() => file);
    expect(() => store.clear(target, 'endpoint-1', 'missing')).toThrow('GUIDE_REVISION_CONFLICT');
    expect(fs.existsSync(file)).toBe(false);
    const saved = store.save(target, 'endpoint-1', guide, null);
    const other = store.save({ ...target, modelId: 'other' }, 'endpoint-1', guide, null);
    expect(() => store.clear(target, 'endpoint-1', '')).toThrow('GUIDE_REVISION_CONFLICT');
    expect(() => store.clear(target, 'endpoint-2', saved.guide.revision)).toThrow('GUIDE_REVISION_CONFLICT');
    expect(() => store.clear(target, 'endpoint-1', 'stale')).toThrow('GUIDE_REVISION_CONFLICT');
    expect(store.read(target, 'endpoint-1')).toEqual(saved);
    store.clear(target, 'endpoint-1', saved.guide.revision);
    expect(store.read(target, 'endpoint-1')).toBeNull();
    expect(store.revision(target)).toBeNull();
    expect(store.read({ ...target, modelId: 'other' }, 'endpoint-1')).toEqual(other);
    expect(() => store.clear(target, 'endpoint-1', saved.guide.revision)).toThrow('GUIDE_REVISION_CONFLICT');
  });
  it('clears a target from a surviving atomic backup without losing siblings', () => {
    const file = path.join(folder, 'guides.json');
    const store = createLocalGuideStore(() => file);
    const saved = store.save(target, 'endpoint-1', guide, null);
    const other = store.save({ ...target, modelId: 'other' }, 'endpoint-1', guide, null);
    fs.renameSync(file, `${file}.bak`);
    store.clear(target, 'endpoint-1', saved.guide.revision);
    expect(store.read(target, 'endpoint-1')).toBeNull();
    expect(store.read({ ...target, modelId: 'other' }, 'endpoint-1')).toEqual(other);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });
  it('isolates endpoints, runtimes and the active owner path', () => {
    let owner = 'one';
    const store = createLocalGuideStore(() => path.join(folder, owner, 'guides.json'));
    store.save(target, 'endpoint-1', guide, null);
    expect(store.read(target, 'endpoint-2')).toBeNull();
    expect(store.read({ ...target, agent: 'codex' }, 'endpoint-1')).toBeNull();
    owner = 'two';
    expect(store.read(target, 'endpoint-1')).toBeNull();
    owner = 'one';
    expect(store.read(target, 'endpoint-1')).not.toBeNull();
  });
  it('reads a surviving atomic backup without writes and preserves its siblings on save', () => {
    const file = path.join(folder, 'guides.json');
    const store = createLocalGuideStore(() => file);
    const saved = store.save(target, 'endpoint-1', guide, null);
    fs.renameSync(file, `${file}.bak`);
    expect(store.read(target, 'endpoint-1')).toEqual(saved);
    expect(fs.existsSync(file)).toBe(false);
    store.save({ ...target, modelId: 'other' }, 'endpoint-1', guide, null);
    expect(store.read(target, 'endpoint-1')).toEqual(saved);
  });
});
