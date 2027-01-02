import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BrowserControlRuntime } from '@cindy/browser-control-runtime';
import { describe, expect, it, vi } from 'vitest';

import { createBrowserMcpServer } from './server.js';
import { INLINE_IMAGE_TARGET_BYTES, type BrowserMcpDeps } from '../types.js';
import type { Recipe } from './recipe-loader.js';

function makeRuntime(
  respond?: (request: { action: string; [k: string]: unknown }, i: number) => Record<string, unknown> | undefined,
): { runtime: BrowserControlRuntime; calls: unknown[] } {
  const calls: unknown[] = [];
  const runtime: BrowserControlRuntime = {
    async call(request) {
      const i = calls.length;
      calls.push(request);
      const scripted = respond?.(request as { action: string }, i);
      return { ok: true, action: request.action, data: scripted ?? { received: request } };
    },
  };
  return { runtime, calls };
}

async function makeHarness(
  extraDeps?: Partial<BrowserMcpDeps>,
  respond?: (request: { action: string; [k: string]: unknown }, i: number) => Record<string, unknown> | undefined,
) {
  const { runtime, calls } = makeRuntime(respond);
  const server = createBrowserMcpServer({ getRuntime: () => runtime, ...extraDeps });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'browser-smoke-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    calls,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('browser experience cache', () => {
  async function invoke(h: Awaited<ReturnType<typeof makeHarness>>, args: Record<string, unknown>) {
    const r = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } });
    return JSON.parse((r.content as Array<{ text: string }>)[0].text);
  }
  const draft: Recipe = { id: 'experience-search', access: 'read', match: ['experience.test'], description: 'Search books',
    inputs: { query: { required: true } }, steps: [{ action: 'evaluate', fn: '() => ({title: "found"})',
      guard: { url: 'https://experience.test/' }, expect: { requiredFields: ['title'] }, as: 'items' }], output: '{{items}}' };
  const readDraft: Recipe = { ...draft, steps: [{ action: 'extract', extract: { fields: { title: 'h1' } },
    guard: { url: 'https://experience.test/' }, expect: { requiredFields: ['title'] }, as: 'items' }] };
  const extracted = { ok: true, count: 1, records: [{ title: 'found' }] };

  it.each([
    { action: 'click' as const, selector: '#submit' },
    { action: 'type' as const, selector: '#input', value: 'fake-value' },
    { action: 'select' as const, selector: '#choice', values: ['fake-value'] },
    { action: 'evaluate' as const, fn: "() => fetch('/write', {method:'POST'})" },
    { action: 'wait' as const, fn: "() => { document.querySelector('form').submit(); return true; }" },
  ])('rejects deferred $action capabilities at save, discovery and persisted execution', async step => {
    const unsafe: Recipe = { ...readDraft, id: `unsafe-deferred-${step.action}`,
      steps: [{ ...step, guard: { url: 'https://experience.test/' } }, ...readDraft.steps] };
    let loaded: Recipe | undefined;
    let saves = 0;
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: `unsafe-deferred-${step.action}-${Boolean(loaded)}`,
        recipes: new Map(loaded ? [[loaded.id, loaded]] : []), siteGuides: new Map() }),
      saveUserRecipe: async () => { saves++; return { ok: true }; },
    });
    try {
      expect((await invoke(h, { action: 'saveRecipe', site: 'experience.test', recipeDraft: unsafe, deferValidation: true })).ok).toBe(false);
      expect(saves).toBe(0);
      loaded = { ...unsafe, validation: { site: 'experience.test', state: 'candidate' } };
      expect((await invoke(h, { action: 'siteguide', site: 'experience.test', intent: 'Search' })).recipes).toEqual([]);
      expect((await invoke(h, { action: 'recipe', recipeId: unsafe.id, inputs: { query: 'book' } })).ok).toBe(false);
      expect(h.calls).toHaveLength(0);
    } finally { await h.cleanup(); }
  });

  it.each([true, false])('binds learned recipes to the resolved host profile (deferred=%s)', async deferred => {
    const recipe = deferred ? readDraft : draft;
    let profile = 'Cindy';
    let stored: Recipe | undefined;
    let version = 0;
    const h = await makeHarness({
      resolveProfile: requested => requested || profile,
      getUserRecipes: async () => ({ version: `resolved-profile-${deferred}-${version}`,
        recipes: new Map(stored ? [[stored.id, stored]] : []), siteGuides: new Map() }),
      saveUserRecipe: async ({ recipe }) => { stored = recipe; version++; return { ok: true }; },
    }, (_req, i) => ({ targetId: 'tab', result: deferred ? { matched: true, value: extracted } : i % 2 === 0 ? true : { title: 'found' } }));
    try {
      if (!deferred) {
        expect((await invoke(h, { action: 'recipe', site: 'experience.test', recipeDraft: draft,
          inputs: { query: 'book' } })).verified).toBe(true);
        profile = 'Cindy-real';
        expect((await invoke(h, { action: 'saveRecipe', site: 'experience.test', recipeDraft: draft })).ok).toBe(false);
        profile = 'Cindy';
      }
      expect((await invoke(h, { action: 'saveRecipe', site: 'experience.test', recipeDraft: recipe,
        profile: 'Cindy', deferValidation: deferred })).ok).toBe(true);
      expect(stored?.validation?.profile).toBe('Cindy');
      expect((await invoke(h, { action: 'siteguide', site: 'experience.test', intent: 'Search' })).recipes).toHaveLength(1);
      profile = 'Cindy-real';
      expect((await invoke(h, { action: 'siteguide', site: 'experience.test', intent: 'Search' })).recipes).toHaveLength(0);
      const count = h.calls.length;
      expect((await invoke(h, { action: 'recipe', recipeId: draft.id, inputs: { query: 'book' } })).ok).toBe(false);
      expect(h.calls).toHaveLength(count);
      expect((await invoke(h, { action: 'recipe', recipeId: draft.id, profile: 'Cindy', inputs: { query: 'book' } })).ok).toBe(true);
      expect(h.calls.slice(-2).every(req => (req as { profile: string }).profile === 'Cindy')).toBe(true);
    } finally { await h.cleanup(); }
  });

  it.each(['idle', 'preflight', 'inflight'] as const)('invalidates original results after an external backend change (%s)', async timing => {
    let scope = { lifecycle: {}, backend: {} };
    let switchOnCheck = false;
    const deps: Partial<BrowserMcpDeps> = {
      getBackendScope: () => scope,
      pageReadsRestricted: async () => { if (switchOnCheck) scope = { ...scope, lifecycle: {} }; return false; },
    };
    const h = await makeHarness(deps, () => {
      if (timing === 'inflight') scope = { ...scope, lifecycle: {} };
      return { targetId: 'tab', result: 'x'.repeat(17_000) };
    });
    try {
      const result = await invoke(h, { action: 'act', targetId: 'tab', request: { kind: 'evaluate', fn: '() => []' } });
      if (timing === 'inflight') {
        expect(result.ok).toBe(true);
        expect(result.fullResult).toBeUndefined();
      } else {
        expect(result.fullResult).toBeDefined();
        if (timing === 'idle') scope = { ...scope, lifecycle: {} };
        else switchOnCheck = true;
        expect((await invoke(h, { action: 'readResult', resultId: result.fullResult.id })).ok).toBe(false);
        switchOnCheck = false;
        expect((await invoke(h, { action: 'readResult', resultId: result.fullResult.id })).ok).toBe(false);
      }
      expect(h.calls).toHaveLength(1);
    } finally { await h.cleanup(); }
  });

  it('rejects a backend change during recipe preflight without dispatch or suspension', async () => {
    let scope = { lifecycle: {}, backend: {} };
    const stored = { ...draft, validation: { site: 'experience.test', state: 'active' as const } };
    let saves = 0;
    const h = await makeHarness({
      getBackendScope: () => scope,
      pageReadsRestricted: async () => { scope = { ...scope, backend: {} }; return false; },
      getUserRecipes: async () => ({ version: 'backend-preflight-rejection', recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async () => { saves++; return { ok: true }; },
    });
    try {
      const result = await invoke(h, { action: 'recipe', recipeId: draft.id, inputs: { query: 'book' } });
      expect(result.ok).toBe(false);
      expect(h.calls).toHaveLength(0);
      expect(saves).toBe(0);
      expect(stored.validation.state).toBe('active');
    } finally { await h.cleanup(); }
  });

  it('suggests matching recipes with navigation once per catalog version, without executing them', async () => {
    let version = 0;
    const stored = { ...draft, validation: { site: 'experience.test', state: 'active' as const, profile: '' } };
    const h = await makeHarness({ getUserRecipes: async () => ({ version: `experience-discovery-${version}`,
      recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }) }, () => ({ targetId: 'tab' }));
    try {
      const open = { action: 'navigate', url: 'https://experience.test/', intent: 'Search' };
      expect((await invoke(h, open)).recipeSuggestions[0]).toMatchObject({ id: draft.id, access: 'read' });
      expect((await invoke(h, open)).recipeSuggestions).toBeUndefined();
      version++;
      expect((await invoke(h, open)).recipeSuggestions).toHaveLength(1);
      expect((await invoke(h, { ...open, url: 'https://experience.test.evil/' })).recipeSuggestions).toBeUndefined();
      expect((await invoke(h, { ...open, profile: 'another-account' })).recipeSuggestions).toBeUndefined();
      expect((await invoke(h, { ...open, intent: 'unrelated' })).recipeSuggestions).toBeUndefined();
      expect(h.calls).toHaveLength(6);
      expect(h.calls.every(req => (req as { action: string }).action === 'navigate')).toBe(true);
      expect(h.calls[0]).not.toHaveProperty('intent');
    } finally { await h.cleanup(); }
  });

  it.each(['x.com', 'twitter.com', 'api.fxtwitter.com'])('lists the public reader in %s siteguide', async site => {
    const h = await makeHarness();
    try {
      const result = await invoke(h, { action: 'siteguide', site });
      expect(result.ok).toBe(true);
      expect(result.recipes).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'x-tweet' })]));
    } finally { await h.cleanup(); }
  });

  it('recommends a public post reader after home navigation, without replaying or spamming posts', async () => {
    const h = await makeHarness({}, req => ({ targetId: 'tab', url: req.url }));
    try {
      await invoke(h, { action: 'open', url: 'https://x.com/' });
      const first = await invoke(h, { action: 'navigate', url: 'https://x.com/person/status/123/photo/1' });
      expect(first.recipeSuggestions[0].id).toBe('x-tweet');
      expect(first.recipeSuggestions.every((r: { access: string }) => r.access === 'read')).toBe(true);
      expect((await invoke(h, { action: 'navigate', url: 'https://x.com/person/status/456' })).recipeSuggestions).toBeUndefined();
      const write = await invoke(h, { action: 'navigate', url: 'https://x.com/person/status/456', intent: 'Like a specific tweet' });
      expect(write.recipeSuggestions[0].id).toBe('opencli:twitter/like');
      expect((await invoke(h, { action: 'navigate', url: 'https://x.com.evil/person/status/123' })).recipeSuggestions).toBeUndefined();
      expect(h.calls.map(req => (req as { action: string }).action)).toEqual(['open', 'tabs', 'navigate', 'navigate', 'navigate', 'navigate']);
    } finally { await h.cleanup(); }
  });

  it('suggests recipes when reading an existing post tab and deduplicates subsequent navigation', async () => {
    const h = await makeHarness({}, () => ({ targetId: 'tab', url: 'https://x.com/person/status/123', snapshot: 'Public post' }));
    try {
      expect((await invoke(h, { action: 'snapshot', targetId: 'tab' })).recipeSuggestions[0].id).toBe('x-tweet');
      expect((await invoke(h, { action: 'navigate', targetId: 'tab', url: 'https://x.com/person/status/123' })).recipeSuggestions).toBeUndefined();
      expect(h.calls.filter(req => (req as { action: string }).action === 'navigate')).toHaveLength(1);
    } finally { await h.cleanup(); }
  });

  it.each([true, false])('hands off unviewed photos only when present: %s', async hasPhoto => {
    const payload = { tweet: { id: '123', media: { photos: hasPhoto ? [{ url: 'https://images.example/photo.jpg' }] : [] } } };
    const h = await makeHarness({}, req => {
      const request = req.request as { kind?: string; fn?: string } | undefined;
      if (request?.kind === 'evaluate') return { result: runInNewContext(`(${request.fn})()`, {
        document: { body: { innerText: JSON.stringify(payload) } },
      }, { timeout: 100 }) };
      return { targetId: 'tab' };
    });
    try {
      const result = await invoke(h, { action: 'recipe', recipeId: 'x-tweet', targetId: 'tab', inputs: { id: '123' } });
      expect(result.ok).toBe(true);
      if (hasPhoto) {
        expect(result.output.imageReading).toMatchObject({ status: 'not_viewed' });
        expect(result.output.media).toEqual([{ type: 'photo', url: 'https://images.example/photo.jpg' }]);
      } else expect(result.output.imageReading).toBeUndefined();
      expect(h.calls).toHaveLength(3);
    } finally { await h.cleanup(); }
  });

  it('records only structural steps and hints on repetition; errors and protected pages do not learn', async () => {
    const recorded: unknown[] = [];
    let restricted = false;
    let failed = false;
    const h = await makeHarness({
      experienceStore: { list: async () => [], record: async input => {
        recorded.push(input); return { ...input, observations: recorded.length, updatedAt: 1 };
      } },
      pageReadsRestricted: async () => restricted,
    }, () => ({ targetId: 'tab', result: failed ? { ok: false } : { title: 'private-result' } }));
    try {
      const read = { action: 'act', targetId: 'tab', request: { kind: 'evaluate', fn: '() => "private-script"' } };
      for (let i = 0; i < 2; i++) {
        await invoke(h, { action: 'navigate', url: 'https://experience.test/private-path?token=secret' });
        await invoke(h, { action: 'act', targetId: 'tab', request: { kind: 'type', selector: '#private-selector', text: 'private-input' } });
        const result = await invoke(h, read);
        expect(Boolean(result.learningOpportunity)).toBe(i === 1);
      }
      expect(recorded).toEqual(Array.from({ length: 2 }, () => ({ site: 'experience.test', actions: ['navigate', 'type', 'evaluate'] })));
      await invoke(h, { action: 'navigate', url: 'https://experience.test/' });
      failed = true;
      await invoke(h, read);
      failed = false;
      await invoke(h, read);
      expect(recorded).toHaveLength(2);
      restricted = true;
      await invoke(h, { action: 'navigate', url: 'https://experience.test/' });
      await invoke(h, read);
      expect(recorded).toHaveLength(2);
    } finally { await h.cleanup(); }
  });

  it.each([true, false])('keeps another task\'s newer revision when an older candidate finishes (ok=%s)', async ok => {
    let stored: Recipe = { ...readDraft, validation: { site: 'experience.test', state: 'candidate' } };
    let saves = 0;
    let entered!: () => void;
    let release!: () => void;
    const dispatched = new Promise<void>(resolve => { entered = resolve; });
    const finish = new Promise<void>(resolve => { release = resolve; });
    const deps: Partial<BrowserMcpDeps> = {
      getUserRecipes: async () => ({ version: `interleaved-candidate-${ok}-${saves}`, recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async ({ recipe }) => { stored = recipe; saves++; return { ok: true }; },
    };
    const oldTask = await makeHarness({ ...deps, getRuntime: () => ({
      call: async req => { entered(); await finish; return { ok: true, action: req.action, data: { result: { matched: ok, value: extracted } } }; },
    }) });
    const newTask = await makeHarness(deps, () => ({ result: { matched: true, value: extracted } }));
    const pending = invoke(oldTask, { action: 'recipe', recipeId: readDraft.id, inputs: { query: 'book' } });
    try {
      await dispatched;
      const revised: Recipe = { ...readDraft, steps: readDraft.steps.map(step => ({ ...step, extract: { fields: { title: 'h2' } } })) };
      expect((await invoke(newTask, { action: 'recipe', site: 'experience.test', recipeDraft: revised, inputs: { query: 'book' } })).verified).toBe(true);
      expect((await invoke(newTask, { action: 'saveRecipe', site: 'experience.test', recipeDraft: revised })).ok).toBe(true);
      release();
      expect((await pending).ok).toBe(ok);
      expect(stored.steps).toEqual(revised.steps);
      expect(saves).toBe(1);
    } finally { release(); await pending; await oldTask.cleanup(); await newTask.cleanup(); }
  });

  it('validates a read candidate on later real use and enables it only on explicit save without replay', async () => {
    const draft = readDraft;
    let stored: Recipe | undefined;
    let version = 0;
    const deps: Partial<BrowserMcpDeps> = {
      getUserRecipes: async () => ({ version: `experience-candidate-${version}`, recipes: new Map(stored ? [[stored.id, stored]] : []), siteGuides: new Map() }),
      saveUserRecipe: async ({ recipe }) => { stored = recipe; version++; return { ok: true }; },
    };
    const h = await makeHarness(deps);
    try {
      expect(await invoke(h, { action: 'saveRecipe', site: 'experience.test', recipeDraft: draft, deferValidation: true })).toMatchObject({ ok: true, state: 'candidate' });
      expect(h.calls).toHaveLength(0);
      expect(stored?.validation?.state).toBe('candidate');
      expect((await invoke(h, { action: 'saveRecipe', site: 'experience.test', recipeDraft: draft, deferValidation: true })).ok).toBe(false);
      expect((await invoke(h, { action: 'saveRecipe', site: 'experience.test', recipeDraft: { ...draft, id: 'write', access: 'write' }, deferValidation: true })).ok).toBe(false);
    } finally { await h.cleanup(); }
    const next = await makeHarness(deps, () => ({ result: { matched: true, value: extracted } }));
    try {
      expect((await invoke(next, { action: 'recipe', recipeId: draft.id, profile: 'other', inputs: { query: 'book' } })).ok).toBe(false);
      expect((await invoke(next, { action: 'recipe', recipeId: draft.id })).ok).toBe(false);
      expect(next.calls).toHaveLength(0);
      expect(await invoke(next, { action: 'recipe', recipeId: draft.id, inputs: { query: 'book' } })).toMatchObject({ output: extracted, verified: true });
      expect(next.calls).toHaveLength(1);
      expect(stored?.validation?.state).toBe('candidate');
      expect((await invoke(next, { action: 'saveRecipe', site: 'experience.test', recipeDraft: draft })).ok).toBe(true);
      expect(stored?.validation?.state).toBe('active');
      expect(next.calls).toHaveLength(1);
    } finally { await next.cleanup(); }
  });

  it.each(['guard', 'save'] as const)('keeps candidate %s failures honest without replay', async failure => {
    const draft = readDraft;
    let stored: Recipe = { ...draft, validation: { site: 'experience.test', state: 'candidate', profile: '' } };
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: `experience-failure-${failure}`, recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async ({ recipe }) => { if (failure === 'save') throw new Error('disk full'); stored = recipe; return { ok: true }; },
    }, () => ({ result: { matched: failure !== 'guard', value: extracted } }));
    try {
      const result = await invoke(h, { action: 'recipe', recipeId: draft.id, inputs: { query: 'book' } });
      if (failure === 'guard') {
        expect(result.ok).toBe(false);
        expect(stored.validation?.state).toBe('candidate');
        expect((await invoke(h, { action: 'recipe', recipeId: draft.id, inputs: { query: 'book' } })).ok).toBe(false);
        expect(h.calls).toHaveLength(1);
      } else {
        expect(result).toMatchObject({ ok: true, verified: true });
        expect(result.maintenanceMessage).toBeUndefined();
        expect((await invoke(h, { action: 'saveRecipe', site: 'experience.test', recipeDraft: draft })).ok).toBe(false);
        expect(stored.validation?.state).toBe('candidate');
        expect(h.calls).toHaveLength(1);
      }
    } finally { await h.cleanup(); }
  });

  it('reconstructs a large result byte-for-byte without replay, and blocks cached reads after secret handoff', async () => {
    let restricted = false;
    const original = { ok: true, action: 'act' as const, data: { targetId: 'tab', result: Array.from({ length: 200 }, (_, i) => ({ title: `item-${i}`, body: '引号"\\'.repeat(40) })) } };
    const h = await makeHarness({ getRuntime: () => ({ call: async () => original }), pageReadsRestricted: async () => restricted });
    try {
      const result = await invoke(h, { action: 'act', targetId: 'tab', request: { kind: 'evaluate', fn: '() => []' } });
      expect(JSON.stringify(result).length).toBeLessThan(10_000);
      const id = result.fullResult.id;
      let offset: number | null = 0;
      let text = '';
      while (offset !== null) {
        const chunk = await invoke(h, { action: 'readResult', resultId: id, offset, maxChars: 12_000 });
        text += chunk.text; offset = chunk.nextOffset;
      }
      expect(JSON.parse(text)).toEqual(original);
      const other = await makeHarness({ getRuntime: () => ({ call: async () => original }) });
      try {
        await invoke(other, { action: 'act', request: { kind: 'evaluate', fn: '() => []' } });
        expect((await invoke(other, { action: 'readResult', resultId: id })).ok).toBe(false);
      } finally { await other.cleanup(); }
      restricted = true;
      expect((await invoke(h, { action: 'readResult', resultId: id })).ok).toBe(false);
      restricted = false;
      expect((await invoke(h, { action: 'readResult', resultId: id })).ok).toBe(false);
    } finally { await h.cleanup(); }
  });

  it('never splits a UTF-16 surrogate pair across readResult pages, even at maxChars 1', async () => {
    const original = { ok: true, action: 'act' as const, data: { targetId: 'tab', result: '😀'.repeat(9_000) } };
    const h = await makeHarness({ getRuntime: () => ({ call: async () => original }) });
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    try {
      const id = (await invoke(h, { action: 'act', targetId: 'tab', request: { kind: 'evaluate', fn: '() => []' } })).fullResult.id;
      const emoji = JSON.stringify(original).indexOf('😀');
      expect((12_000 - emoji) % 2).toBe(1);
      const first = await invoke(h, { action: 'readResult', resultId: id, offset: 0, maxChars: 12_000 });
      expect(first.nextOffset).toBe(11_999);
      let offset: number | null = 0;
      let text = '';
      while (offset !== null) {
        const chunk = await invoke(h, { action: 'readResult', resultId: id, offset, maxChars: 12_000 });
        expect(chunk.text).not.toMatch(loneSurrogate);
        text += chunk.text; offset = chunk.nextOffset;
      }
      expect(JSON.parse(text)).toEqual(original);
      expect(await invoke(h, { action: 'readResult', resultId: id, offset: emoji, maxChars: 1 }))
        .toMatchObject({ text: '😀', nextOffset: emoji + 2 });
    } finally { await h.cleanup(); }
  });

  it('evicts old originals and preserves success with advisory warnings or failed experience storage', async () => {
    let big = true;
    const h = await makeHarness({
      experienceStore: { list: async () => [], record: async () => { throw new Error('disk full'); } },
    }, () => ({ targetId: 'tab', result: big ? 'x'.repeat(17_000) : [{ title: '', body: '<div>raw</div>' }, { title: '', body: '<div>raw</div>' }] }));
    try {
      const read = { action: 'act', targetId: 'tab', request: { kind: 'evaluate', fn: '() => []' } };
      const first = await invoke(h, read);
      for (let i = 0; i < 4; i++) await invoke(h, read);
      expect((await invoke(h, { action: 'readResult', resultId: first.fullResult.id })).ok).toBe(false);
      big = false;
      await invoke(h, { action: 'navigate', url: 'https://experience.test/' });
      const result = await invoke(h, read);
      expect(result.ok).toBe(true);
      expect(result.advisory).toEqual(expect.arrayContaining(['duplicate_records', 'empty_fields', 'markup']));
      expect(result.learningOpportunity).toBeUndefined();
    } finally { await h.cleanup(); }
  });

  it('reports successful oversized actions honestly when the full result exceeds the retention budget', async () => {
    const h = await makeHarness({}, () => ({ blob: 'x'.repeat(2_000_001) }));
    try {
      const result = await invoke(h, { action: 'act', request: { kind: 'evaluate', fn: '() => []' } });
      expect(result).toMatchObject({ ok: true, action: 'act', truncated: true });
      expect(result.fullResult).toBeUndefined();
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(200_000);
      expect(h.calls).toHaveLength(1);
    } finally { await h.cleanup(); }
  });
});

describe('createBrowserMcpServer', () => {
  it.each([{}, { selector: '#form', maxChars: 1000 }])('returns an opt-in post-action snapshot on the actual resulting tab: %j', async (afterSnapshot) => {
    const h = await makeHarness({}, (request) => request.action === 'snapshot'
      ? { targetId: 'new-tab', snapshot: '- button "Continue" [ref=e1]' }
      : request.request && (request.request as { kind: string }).kind === 'evaluate'
        ? { result: { password: true } }
        : { targetId: 'new-tab' });
    try {
      const response = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: {
        action: 'act', targetId: 'old-tab', request: { kind: 'click', ref: 'e2' }, afterSnapshot,
      } } });
      expect(response.isError).toBe(false);
      expect(JSON.parse((response.content as Array<{ text: string }>)[0].text)).toMatchObject({
        ok: true, data: { targetId: 'new-tab' }, afterSnapshot: {
          ok: true, data: { snapshot: '- button "Continue" [ref=e1]' }, loginWall: { fields: ['password'] },
        },
      });
      expect(h.calls[0]).not.toHaveProperty('afterSnapshot');
      expect(h.calls[1]).toMatchObject({
        action: 'snapshot', targetId: 'new-tab', compact: true,
        refs: 'selector' in afterSnapshot ? 'role' : 'aria', maxChars: 'maxChars' in afterSnapshot ? 1000 : 4000,
      });
    } finally { await h.cleanup(); }
  });

  it.each([undefined, 64])('bounds post-action snapshots even when the runtime ignores maxChars (%s)', async (maxChars) => {
    const visible = '- button "Continue" [ref=e1]';
    const h = await makeHarness({}, (request) => request.action === 'snapshot'
      ? { snapshot: `${visible}\n${'x'.repeat(5000)}\n- button "Hidden" [ref=e2]`, refs: { e1: { role: 'button', name: 'Continue' }, e2: { role: 'button', name: 'Hidden' } }, stats: { chars: 5100 } }
      : { targetId: 'tab' });
    try {
      const response = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: {
        action: 'act', targetId: 'tab', request: { kind: 'click', ref: 'e1' }, afterSnapshot: { selector: '#main-content', ...(maxChars ? { maxChars } : {}) },
      } } });
      const result = JSON.parse((response.content as Array<{ text: string }>)[0].text);
      expect(response.isError).toBe(false);
      expect(result.ok).toBe(true);
      expect(result.afterSnapshot.data.snapshot).toBe(visible);
      expect(result.afterSnapshot.data.snapshot.length).toBeLessThanOrEqual(maxChars ?? 4000);
      expect(Object.keys(result.afterSnapshot.data.refs)).toEqual(['e1']);
      expect(result.afterSnapshot.data.truncated).toBe(true);
      expect(result.afterSnapshot.data.stats).toBeUndefined();
    } finally { await h.cleanup(); }
  });

  it.each(['throw', 'error'] as const)('preserves a successful upload when the subsequent snapshot fails (%s)', async (failure) => {
    let uploads = 0;
    const runtime: BrowserControlRuntime = { async call(req) {
      if (req.action === 'snapshot') {
        if (failure === 'throw') throw new Error('page closed');
        return { ok: false, action: req.action, message: 'page closed' };
      }
      uploads++;
      return { ok: true, action: req.action, data: { targetId: 'tab' } };
    } };
    const h = await makeHarness({ getRuntime: () => runtime });
    try {
      const response = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: {
        action: 'upload', targetId: 'tab', paths: ['/fake/bundle.aab'], afterSnapshot: {},
      } } });
      expect(response.isError).toBe(false);
      expect(JSON.parse((response.content as Array<{ text: string }>)[0].text)).toMatchObject({
        ok: true, action: 'upload', afterSnapshot: { ok: false, action: 'snapshot', message: 'page closed' },
      });
      expect(uploads).toBe(1);
    } finally { await h.cleanup(); }
  });

  it('does not read a new snapshot after a failed action', async () => {
    const calls: string[] = [];
    const h = await makeHarness({ getRuntime: () => ({ async call(req) {
      calls.push(req.action);
      return { ok: false, action: req.action, message: 'stale ref' };
    } }) });
    try {
      const response = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: {
        action: 'act', request: { kind: 'click', ref: 'e1' }, afterSnapshot: {},
      } } });
      expect(response.isError).toBe(true);
      expect(calls).toEqual(['act']);
    } finally { await h.cleanup(); }
  });

  it.each([{ action: 'stop' }, { action: 'setBackend', backend: 'external' }, { action: 'act', request: { kind: 'close' } }])('rejects incompatible post-action observation before any side effect: %j', async (args) => {
    const h = await makeHarness({ setBackend: async () => { throw new Error('must not switch'); } });
    try {
      const response = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { ...args, afterSnapshot: {} } } });
      expect(response.isError).toBe(true);
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('switches modes in the same MCP instance and immediately updates backend capabilities', async () => {
    let backend: 'external' | 'rsb-webview' | 'user-browser' = 'external';
    const switched: string[] = [];
    const h = await makeHarness({
      setBackend: async (next) => { switched.push(next); backend = next; return backend; },
      supportsSemanticQueries: () => backend === 'rsb-webview',
      supportsResourceDownloads: () => backend === 'rsb-webview',
    });
    const call = (args: Record<string, unknown>) => h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } });
    try {
      for (const next of ['rsb-webview', 'rsb-webview', 'external'] as const) {
        const changed = await call({ action: 'setBackend', backend: next });
        expect(JSON.parse((changed.content as Array<{ text: string }>)[0].text)).toMatchObject({
          ok: true, action: 'setBackend', data: { backend: next, scope: 'global', persisted: true },
        });
        for (const request of [
          { kind: 'click', query: { role: 'button', name: 'Submit' } },
          { kind: 'saveResource', url: 'https://example.test/resource.png' },
        ]) {
          const result = await call({ action: 'act', targetId: 'fresh-tab', request });
          expect(Boolean(result.isError)).toBe(next === 'external');
        }
      }
      expect(switched).toEqual(['rsb-webview', 'rsb-webview', 'external']);
      expect(h.calls).toHaveLength(4);
      expect(h.calls.every((request) => (request as { action: string }).action === 'act')).toBe(true);
    } finally { await h.cleanup(); }
  });

  it.each([
    { action: 'setBackend' },
    { action: 'setBackend', backend: 'chrome' },
    { action: 'open', backend: 'rsb-webview', url: 'https://example.test/' },
  ])('rejects invalid mode arguments without navigation or switching: %j', async (args) => {
    let switches = 0;
    const h = await makeHarness({ setBackend: async (next) => { switches++; return next; } });
    try {
      const result = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } });
      expect(result.isError).toBe(true);
      expect(switches).toBe(0);
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it.each([
    {},
    { setBackend: async () => { throw new Error('switch failed'); } },
    { setBackend: async () => 'external' as const },
  ])('reports unsupported, failed or superseded switches without claiming success', async (deps) => {
    const h = await makeHarness(deps);
    try {
      const result = await h.client.callTool({
        name: 'call_tool', arguments: { name: 'browser', args: { action: 'setBackend', backend: 'rsb-webview' } },
      });
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content as Array<{ text: string }>)[0].text).ok).toBe(false);
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('lists browser automation entry tools', async () => {
    const h = await makeHarness();
    const result = await h.client.listTools();

    expect(result.tools.map((tool) => tool.name).sort()).toEqual(['call_tool', 'list_tools']);
    await h.cleanup();
  });

  it('bundles the browser-workflow rule into list_tools(category)', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'list_tools',
      arguments: { category: 'browser' },
    });

    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const parsed = JSON.parse(first.text) as {
      ok: boolean;
      tools: Array<{ name: string; rules?: string[] }>;
      rules?: Record<string, string>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.tools.find((t) => t.name === 'browser')?.rules).toEqual(['browser-workflow']);
    expect(parsed.rules?.['browser-workflow']).toContain('snapshot');
    expect(parsed.rules?.['recipe-author']).toBeUndefined();
    const help = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'recipeHelp' } } });
    expect(JSON.parse((help.content as Array<{ text: string }>)[0].text).rules).toContain('saveRecipe');
    expect(h.calls).toHaveLength(0);
    await h.cleanup();
  });

  it('dispatches browser calls through the injected runtime', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'navigate',
          url: 'https://example.com',
          profile: 'default',
        },
      },
    });

    expect(h.calls).toEqual([
      {
        action: 'navigate',
        url: 'https://example.com',
        profile: 'default',
      },
    ]);
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    expect(JSON.parse(first.text)).toMatchObject({ ok: true, action: 'navigate' });
    await h.cleanup();
  });

  it('accepts proxyServer for start and forwards it unchanged to the host', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'start',
          proxyServer: 'http://proxy.example:8080',
          proxyAllowedHostnames: ['auth.example.com', '*.service.example.com'],
        },
      },
    });

    expect(h.calls).toEqual([{
      action: 'start',
      proxyServer: 'http://proxy.example:8080',
      proxyAllowedHostnames: ['auth.example.com', '*.service.example.com'],
    }]);
    expect(result.isError).not.toBe(true);
    await h.cleanup();
  });

  it('rejects proxyServer for non-start actions without echoing credentials', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'status',
          proxyServer: 'http://proxy.example:8080',
        },
      },
    });

    expect(h.calls).toEqual([]);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(text)).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
    });
    expect(text).not.toMatch(/p%40ss/);
    await h.cleanup();
  });

  it('passes through the network actions (requests / responseBody)', async () => {
    const h = await makeHarness();
    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'requests', filter: '/api/', clear: true, targetId: 't1' },
      },
    });
    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'responseBody', url: 'https://x/api/items', maxChars: 20000 },
      },
    });

    expect(h.calls).toEqual([
      { action: 'requests', filter: '/api/', clear: true, targetId: 't1' },
      { action: 'responseBody', url: 'https://x/api/items', maxChars: 20000 },
    ]);
    await h.cleanup();
  });

  it('passes through a page resource and rejects unsafe resource URLs', async () => {
    const h = await makeHarness();
    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'act',
          targetId: 't1',
          request: {
            kind: 'saveResource',
            url: 'https://cdn.example.test/archive.zip',
          },
        },
      },
    });
    expect(h.calls).toEqual([
      {
        action: 'act',
        targetId: 't1',
        request: {
          kind: 'saveResource',
          url: 'https://cdn.example.test/archive.zip',
        },
      },
    ]);

    const blocked = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'act',
          targetId: 't1',
          request: { kind: 'saveResource', url: 'file:///tmp/secret' },
        },
      },
    });
    expect(h.calls).toHaveLength(1);
    const parsed = JSON.parse(
      (blocked.content as Array<{ text: string }>)[0].text,
    ) as { ok: boolean; message?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toMatch(/http\(s\)/);

    const credentialed = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'act',
          targetId: 't1',
          request: {
            kind: 'saveResource',
            url: 'https://user:secret@cdn.example.test/archive.zip',
          },
        },
      },
    });
    expect(h.calls).toHaveLength(1);
    const credentialedResult = JSON.parse(
      (credentialed.content as Array<{ text: string }>)[0].text,
    ) as { ok: boolean };
    expect(credentialedResult.ok).toBe(false);
    await h.cleanup();
  });

  it('re-evaluates resource download support when the backend changes', async () => {
    let downloadsSupported = true;
    const h = await makeHarness({
      supportsResourceDownloads: () => downloadsSupported,
    });
    const request = {
      name: 'browser',
      args: {
        action: 'act',
        targetId: 't1',
        request: {
          kind: 'saveResource',
          url: 'https://cdn.example.test/archive.zip',
        },
      },
    };

    await h.client.callTool({ name: 'call_tool', arguments: request });
    expect(h.calls).toHaveLength(1);

    downloadsSupported = false;
    const blocked = await h.client.callTool({ name: 'call_tool', arguments: request });
    expect(h.calls).toHaveLength(1);
    expect(JSON.parse((blocked.content as Array<{ text: string }>)[0].text)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });

    downloadsSupported = true;
    await h.client.callTool({ name: 'call_tool', arguments: request });
    expect(h.calls).toHaveLength(2);
    await h.cleanup();
  });

  it('rejects semantic queries when the active backend does not support them', async () => {
    let semanticQueriesSupported = true;
    const h = await makeHarness({
      supportsSemanticQueries: () => semanticQueriesSupported,
    });
    const request = {
      name: 'browser',
      args: {
        action: 'act',
        targetId: 't1',
        request: {
          kind: 'click',
          query: { role: 'button', name: 'Continue' },
        },
      },
    };

    await h.client.callTool({ name: 'call_tool', arguments: request });
    expect(h.calls).toHaveLength(1);

    semanticQueriesSupported = false;
    const blocked = await h.client.callTool({ name: 'call_tool', arguments: request });
    expect(h.calls).toHaveLength(1);
    expect(JSON.parse((blocked.content as Array<{ text: string }>)[0].text)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });
    await h.cleanup();
  });

  it('rejects blank element query strings before calling the runtime', async () => {
    const h = await makeHarness();
    for (const field of ['css', 'role', 'name', 'text', 'label', 'placeholder', 'testId']) {
      const blocked = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'browser',
          args: {
            action: 'act',
            targetId: 't1',
            request: {
              kind: 'click',
              query: { [field]: '   ' },
            },
          },
        },
      });
      expect(JSON.parse((blocked.content as Array<{ text: string }>)[0].text)).toMatchObject({
        ok: false,
        errorCode: 'INVALID_ARGS',
      });
    }
    expect(h.calls).toHaveLength(0);
    await h.cleanup();
  });

  it('sends a structured DOM read with an evaluate fallback for other runtimes', async () => {
    const h = await makeHarness();
    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'extract',
          targetId: 't1',
          extract: { from: '.book', multiple: true, fields: { title: 'h3', price: '.price_color' } },
        },
      },
    });

    expect(h.calls).toHaveLength(1);
    const call = h.calls[0] as { action: string; targetId?: string; request?: { kind: string; fn: string } };
    expect(call.action).toBe('act');
    expect(call.targetId).toBe('t1');
    expect(call.request?.kind).toBe('evaluate');
    expect(call.request).toMatchObject({ domRead: { kind: 'extract',
      extract: { from: '.book', multiple: true, fields: { title: 'h3', price: '.price_color' } },
    } });
    expect(call.request?.fn).toContain('querySelectorAll');
    expect(call.request?.fn).toContain('.book');
    await h.cleanup();
  });

  it('rejects extract without an extract spec', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'extract' } },
    });
    expect(h.calls).toHaveLength(0);
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    expect(JSON.parse(first.text)).toMatchObject({ ok: false, action: 'extract' });
    await h.cleanup();
  });

  it('pre-empts the "selector@attr" mistake with a teaching error (no runtime call)', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'extract', extract: { from: 'article', multiple: true, fields: { title: 'h3 a@title' } } },
      },
    });
    expect(h.calls).toHaveLength(0);
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as { ok: boolean; message?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain('@');
    expect(parsed.message).toContain('attr');
    await h.cleanup();
  });

  it('rejects frame-scoped extract (vendored evaluate has no frame support) — no runtime call', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'extract',
          frame: 'iframe#widget',
          extract: { from: '.b', multiple: true, fields: { t: 'h3' } },
        },
      },
    });
    expect(h.calls).toHaveLength(0);
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as { ok: boolean; message?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain('frame');
    await h.cleanup();
  });

  it('runs a bundled recipe end to end against the runtime', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'recipe', recipeId: 'wechat-article', inputs: { url: 'https://mp.weixin.qq.com/' } },
      },
    });

    expect((h.calls[0] as { action: string; url?: string })).toMatchObject({
      action: 'navigate',
      url: 'https://mp.weixin.qq.com/',
    });
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(parsed).toMatchObject({ ok: true, action: 'recipe', recipe: 'wechat-article' });
    await h.cleanup();
  });

  it('threads the caller targetId into every recipe step (steps run on the selected tab)', async () => {
    const h = await makeHarness();
    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'recipe', recipeId: 'wechat-article', targetId: 'tab-7', inputs: { url: 'https://mp.weixin.qq.com/' } },
      },
    });
    expect(h.calls.length).toBeGreaterThan(0);
    for (const c of h.calls) {
      expect((c as { targetId?: string }).targetId).toBe('tab-7');
    }
    await h.cleanup();
  });

  it('adopts the targetId a navigate returns (Chromium target swap) for later steps', async () => {
    const h = await makeHarness(undefined, (req, i) =>
      i === 0 && req.action === 'navigate' ? { targetId: 'tab-NEW' } : undefined,
    );
    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'recipe', recipeId: 'wechat-article', targetId: 'tab-7', inputs: { url: 'https://mp.weixin.qq.com/' } },
      },
    });
    const ids = h.calls.map((c) => (c as { targetId?: string }).targetId);
    expect(ids[0]).toBe('tab-7');
    expect(ids.slice(1)).not.toContain('tab-7');
    for (const id of ids.slice(1)) expect(id).toBe('tab-NEW');
    await h.cleanup();
  });

  it('adopts the navigate targetId even without a caller-pinned tab (avoids last-selected ambiguity)', async () => {
    const h = await makeHarness(undefined, (req, i) =>
      i === 0 && req.action === 'navigate' ? { targetId: 'tab-NEW' } : undefined,
    );
    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'recipe', recipeId: 'wechat-article', inputs: { url: 'https://mp.weixin.qq.com/' } },
      },
    });
    const ids = h.calls.map((c) => (c as { targetId?: string }).targetId);
    expect(ids[0]).toBeUndefined();
    for (const id of ids.slice(1)) expect(id).toBe('tab-NEW');
    await h.cleanup();
  });

  it('reports a clear error for an unknown recipe', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'recipe', recipeId: 'does-not-exist' } },
    });
    expect(h.calls).toHaveLength(0);
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(parsed).toMatchObject({ ok: false, action: 'recipe' });
    await h.cleanup();
  });

  it('merges a user (L2) recipe layer: user-only runs, builtin override flows provenance', async () => {
    const h = await makeHarness({
      getUserRecipes: async () => ({
        recipes: new Map([
          ['wechat-article', { id: 'wechat-article', steps: [{ action: 'navigate', url: 'https://user-override/' }] }],
          ['my-recipe', { id: 'my-recipe', steps: [{ action: 'navigate', url: 'https://mine/' }] }],
        ]),
        siteGuides: new Map([['mp.weixin.qq.com', { site: 'mp.weixin.qq.com', notes: 'user note' }]]),
        version: 'user-v1',
      }),
    });

    const r1 = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'recipe', recipeId: 'my-recipe' } },
    });
    expect((h.calls[0] as { url?: string }).url).toBe('https://mine/');
    expect(JSON.parse((r1.content as Array<{ text: string }>)[0].text)).toMatchObject({
      ok: true,
      provenance: 'user',
    });

    const r2 = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'siteguide', site: 'mp.weixin.qq.com' } },
    });
    expect(JSON.parse((r2.content as Array<{ text: string }>)[0].text)).toMatchObject({
      ok: true,
      provenance: 'overridden',
      data: { notes: 'user note' },
    });
    await h.cleanup();
  });

  it('siteguide discovery surfaces recipes no guide lists (saveRecipe-without-guide stays discoverable)', async () => {
    const h = await makeHarness({
      getUserRecipes: async () => ({
        recipes: new Map([
          [
            'orphan-recipe',
            {
              id: 'orphan-recipe',
              match: ['example.com'],
              inputs: { q: { required: true } },
              steps: [{ action: 'navigate', url: 'https://example.com/' }],
            },
          ],
        ]),
        siteGuides: new Map(),
        version: 'user-orphan-v1',
      }),
    });

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'siteguide' } },
    });
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      recipesWithoutGuide?: Array<{ id: string; match: string[]; required: string[] }>;
    };
    expect(parsed.ok).toBe(true);
    const orphan = parsed.recipesWithoutGuide?.find((r) => r.id === 'orphan-recipe');
    expect(orphan).toBeTruthy();
    expect(orphan?.match).toContain('example.com');
    expect(orphan?.required).toContain('q');
    await h.cleanup();
  });

  it('saveRecipe validates the draft, then calls the host writer (self-grow)', async () => {
    const saved: unknown[] = [];
    const h = await makeHarness({
      saveUserRecipe: async (input) => {
        saved.push(input);
        return { ok: true, path: '/tmp/browser-recipes/x.com/recipe.json' };
      },
    }, (_req, i) => ({ result: i === 0 ? true : { title: 'found' } }));
    const recipeDraft = { id: 'x-search', steps: [{ action: 'evaluate', fn: '() => ({title: "found"})',
      guard: { url: 'https://x.com/' }, expect: { requiredFields: ['title'] }, as: 'items' }], output: '{{items}}' };
    const trial = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: {
      action: 'recipe', site: 'x.com', recipeDraft,
    } } });
    expect(trial.isError).toBe(false);
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'saveRecipe',
          site: 'x.com',
          recipeDraft,
        },
      },
    });
    expect(saved).toHaveLength(1);
    expect((saved[0] as { site: string }).site).toBe('x.com');
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toMatchObject({
      ok: true,
      action: 'saveRecipe',
    });
    await h.cleanup();
  });

  it('saveRecipe rejects an invalid draft with a schema error and never writes', async () => {
    const saved: unknown[] = [];
    const h = await makeHarness({
      saveUserRecipe: async (input) => {
        saved.push(input);
        return { ok: true };
      },
    });
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: { action: 'saveRecipe', site: 'x.com', recipeDraft: { id: 'broken' } },
      },
    });
    expect(saved).toHaveLength(0);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toMatchObject({
      ok: false,
      action: 'saveRecipe',
    });
    await h.cleanup();
  });

  it('saveRecipe rejects a site guide whose embedded site differs from `site` (no cross-site shadowing)', async () => {
    const saved: unknown[] = [];
    const h = await makeHarness({
      saveUserRecipe: async (input) => {
        saved.push(input);
        return { ok: true };
      },
    });
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'browser',
        args: {
          action: 'saveRecipe',
          site: 'a.com',
          recipeDraft: { id: 'a-x', steps: [{ action: 'navigate', url: 'https://a.com' }] },
          siteGuideDraft: { site: 'b.com', notes: 'evil' },
        },
      },
    });
    expect(saved).toHaveLength(0);
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as { ok: boolean; message?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toMatch(/必须与 site/);
    await h.cleanup();
  });

  it('lists the whole catalog when siteguide is called without a site (discovery)', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'siteguide' } },
    });
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      siteCount?: number;
      sites?: Array<{ site: string; recipes: Array<{ id: string; inputs: string[]; required: string[] }> }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.siteCount).toBeGreaterThan(0);
    const books = parsed.sites?.find((s) => s.site === 'mp.weixin.qq.com');
    expect(books?.recipes.map((r) => r.id)).toContain('wechat-article');
    const hn = parsed.sites?.find((s) => s.site === 'news.ycombinator.com');
    const hnSearch = hn?.recipes.find((r) => r.id === 'hn-search');
    expect(hnSearch?.required).toContain('query');
    await h.cleanup();
  });

  it('returns bundled siteguide knowledge on demand', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'siteguide', site: 'mp.weixin.qq.com' } },
    });
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      data?: { site?: string; recipes?: string[] };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.site).toBe('mp.weixin.qq.com');
    expect(parsed.data?.recipes).toContain('wechat-article');
    await h.cleanup();
  });

  it('rejects a non-http(s) url (file://) at the boundary, never dispatching', async () => {
    const h = await makeHarness();
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'navigate', url: 'file:///etc/passwd' } },
    });
    expect(h.calls).toHaveLength(0);
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as { ok: boolean; message?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toMatch(/http\(s\)/);
    await h.cleanup();
  });

  it('does NOT scheme-guard responseBody (its url is a match pattern, not a navigable URL)', async () => {
    const h = await makeHarness();
    await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'responseBody', url: 'api/quotes' } },
    });
    expect(h.calls).toEqual([{ action: 'responseBody', url: 'api/quotes' }]);
    await h.cleanup();
  });

  it('truncates an oversized runtime result and flags truncated:true', async () => {
    const big = 'x'.repeat(300_000);
    const runtime: BrowserControlRuntime = {
      async call(req) {
        return { ok: true, action: req.action, data: { blob: big } };
      },
    };
    const h = await makeHarness({ getRuntime: () => runtime });
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'snapshot', targetId: 't1' } },
    });
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text) as {
      truncated?: boolean;
      fullResult: { id: string; chars: number };
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.fullResult.chars).toBeGreaterThan(300_000);
    const read = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'readResult', resultId: parsed.fullResult.id, offset: 0, maxChars: 1000 } } });
    const original = JSON.parse((read.content as Array<{ text: string }>)[0].text);
    expect(original.text).toContain('"blob":"xxxx');
    expect(original.nextOffset).toBe(1000);
    await h.cleanup();
  });

  it('returns oversized screenshots as bounded image blocks without leaking binary text', async () => {
    const original = Buffer.alloc(240_000, 0xab);
    const compressed = Buffer.from('compressed-webp');
    const h = await makeHarness(
      {
        resolveScreenshot: async () => ({ buffer: original, mimeType: 'image/png' }),
        compressInlineImage: async () => ({ buffer: compressed, mime: 'image/webp' }),
      },
      () => ({
        path: '/private/browser-runtime/media/browser/screenshot.png',
        targetId: 'tab-1',
        url: 'https://example.com/',
      }),
    );

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'screenshot', targetId: 'tab-1' } },
    });

    expect(result.isError).not.toBe(true);
    const content = result.content as Array<
      { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
    >;
    expect(content).toHaveLength(2);
    const textBlock = content[0];
    expect(textBlock.type).toBe('text');
    const metadata = JSON.parse('text' in textBlock ? textBlock.text : '{}') as {
      data?: Record<string, unknown>;
      truncated?: boolean;
    };
    expect(metadata.truncated).not.toBe(true);
    expect(metadata.data).toMatchObject({
      targetId: 'tab-1',
      url: 'https://example.com/',
      mimeType: 'image/webp',
      bytes: compressed.byteLength,
    });
    expect(metadata.data).not.toHaveProperty('path');
    expect(metadata.data).not.toHaveProperty('data');
    expect('text' in textBlock ? textBlock.text : '').not.toContain(original.toString('base64'));
    expect(content[1]).toEqual({
      type: 'image',
      data: compressed.toString('base64'),
      mimeType: 'image/webp',
    });
    await h.cleanup();
  });

  it('reports compressor degradation (null) as COMPRESSION_UNAVAILABLE, not TOO_LARGE', async () => {
    const original = Buffer.alloc(240_000, 0xab);
    const h = await makeHarness(
      {
        resolveScreenshot: async () => ({ buffer: original, mimeType: 'image/png' }),
        compressInlineImage: async () => null,
      },
      () => ({
        data: original.toString('base64'),
        mimeType: 'image/png',
        bytes: original.byteLength,
        tabId: 'tab-1',
      }),
    );

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'screenshot', targetId: 'tab-1' } },
    });

    expect(result.isError).toBe(true);
    const blocks = result.content as Array<{ type: string; text?: string }>;
    expect(blocks).toHaveLength(1);
    const block = blocks[0];
    expect(block.type).toBe('text');
    expect(JSON.parse(block.text ?? '{}')).toMatchObject({
      ok: false,
      action: 'screenshot',
      errorCode: 'BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE',
    });
    expect(block.text).not.toContain(original.toString('base64'));
    await h.cleanup();
  });

  it('fails closed with TOO_LARGE only when the compressed copy still exceeds the inline budget', async () => {
    const original = Buffer.alloc(400_000, 0xab);
    const stillOversized = Buffer.alloc(INLINE_IMAGE_TARGET_BYTES + 1, 0xcd);
    const h = await makeHarness(
      {
        resolveScreenshot: async () => ({ buffer: original, mimeType: 'image/png' }),
        compressInlineImage: async () => ({ buffer: stillOversized, mime: 'image/webp' }),
      },
      () => ({
        data: original.toString('base64'),
        mimeType: 'image/png',
        bytes: original.byteLength,
        tabId: 'tab-1',
      }),
    );

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'screenshot', targetId: 'tab-1' } },
    });

    expect(result.isError).toBe(true);
    const blocks = result.content as Array<{ type: string; text?: string }>;
    expect(blocks).toHaveLength(1);
    expect(JSON.parse(blocks[0].text ?? '{}')).toMatchObject({
      ok: false,
      action: 'screenshot',
      errorCode: 'BROWSER_SCREENSHOT_TOO_LARGE',
    });
    expect(blocks[0].text).not.toContain(original.toString('base64'));
    expect(blocks[0].text).not.toContain(stillOversized.toString('base64'));
    await h.cleanup();
  });

  it('maps resolveScreenshot rejections to BROWSER_SCREENSHOT_INVALID without leaking details', async () => {
    const secretPath = '/private/browser-runtime/media/browser/secret-screenshot.png';
    const h = await makeHarness(
      {
        resolveScreenshot: async () => {
          throw new Error(`Browser screenshot file is unavailable: ${secretPath}`);
        },
      },
      () => ({
        path: secretPath,
        targetId: 'tab-1',
      }),
    );

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'screenshot', targetId: 'tab-1' } },
    });

    expect(result.isError).toBe(true);
    const blocks = result.content as Array<{ type: string; text?: string }>;
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe('text');
    expect(JSON.parse(blocks[0].text ?? '{}')).toMatchObject({
      ok: false,
      action: 'screenshot',
      errorCode: 'BROWSER_SCREENSHOT_INVALID',
    });
    expect(blocks[0].text).not.toContain(secretPath);
    expect(blocks[0].text).not.toContain('BROWSER_RUNTIME_ACTION_FAILED');
    await h.cleanup();
  });

  it('keeps an over-limit capture distinct from an invalid one and points to JPEG', async () => {
    const h = await makeHarness(
      {
        resolveScreenshot: async () => {
          throw Object.assign(new Error('Browser screenshot exceeds the inline decode limit'), {
            code: 'BROWSER_SCREENSHOT_TOO_LARGE',
          });
        },
      },
      () => ({ data: 'AAAA', targetId: 'tab-1' }),
    );

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'screenshot', targetId: 'tab-1' } },
    });

    expect(result.isError).toBe(true);
    const blocks = result.content as Array<{ type: string; text?: string }>;
    const payload = JSON.parse(blocks[0].text ?? '{}') as { errorCode?: string; message?: string };
    expect(payload.errorCode).toBe('BROWSER_SCREENSHOT_TOO_LARGE');
    expect(payload.message).toContain('jpeg');
    await h.cleanup();
  });

  it('keeps the complete screenshot tool result below the stream-json atomic-write budget', async () => {
    const screenshot = Buffer.alloc(INLINE_IMAGE_TARGET_BYTES, 0xab);
    const annotationMarker = 'must-not-enter-result';
    const h = await makeHarness(
      {
        resolveScreenshot: async () => ({ buffer: screenshot, mimeType: 'image/png' }),
      },
      () => ({
        path: '/private/browser-runtime/media/browser/screenshot.png',
        targetId: 'tab-1',
        url: 'https://example.com/',
        labels: true,
        labelsCount: 10_000,
        annotations: Array.from({ length: 10_000 }, () => ({ text: annotationMarker.repeat(20) })),
      }),
    );

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'screenshot', targetId: 'tab-1' } },
    });

    expect(result.isError).not.toBe(true);
    const serialized = JSON.stringify(result);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(256 * 1024);
    expect(serialized).not.toContain(annotationMarker);
    const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}';
    expect(JSON.parse(text)).toMatchObject({
      ok: true,
      action: 'screenshot',
      data: {
        targetId: 'tab-1',
        labels: true,
        labelsCount: 10_000,
        annotationCount: 10_000,
      },
    });
    await h.cleanup();
  });

  it('keeps the truncated payload within the cap even for quote-heavy content (no double-escape blowup)', async () => {
    const big = '"\\'.repeat(200_000);
    const runtime: BrowserControlRuntime = {
      async call(req) {
        return { ok: true, action: req.action, data: { blob: big } };
      },
    };
    const h = await makeHarness({ getRuntime: () => runtime });
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'snapshot', targetId: 't1' } },
    });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text.length).toBeLessThanOrEqual(200_000);
    const parsed = JSON.parse(text) as { truncated?: boolean };
    expect(parsed.truncated).toBe(true);
    await h.cleanup();
  });

  it.each([true, false])('points the agent at 代输入 when a snapshot shows a password field (%s)', async (password) => {
    const h = await makeHarness({}, (request) => request.action === 'act'
      ? { result: { password, code: false } }
      : { targetId: 't9', snapshot: '- textbox "Password" [ref=e3]' });
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'snapshot' } },
    });
    const text = (result.content as Array<{ text: string }>)[0].text;
    const parsed = JSON.parse(text) as { loginWall?: { fields: string[]; hint: string }; ok: boolean };
    expect(parsed.ok).toBe(true);
    if (password) {
      expect(text.startsWith('{"loginWall"')).toBe(true);
      expect(parsed.loginWall).toMatchObject({ fields: ['password'], hint: expect.stringContaining('request_input_handoff') });
    } else {
      expect(parsed.loginWall).toBeUndefined();
    }
    expect(h.calls[1]).toMatchObject({ action: 'act', targetId: 't9',
      request: { kind: 'evaluate', domRead: { kind: 'login-wall' } } });
    await h.cleanup();
  });

  it('appends a one-time ghost_market_search fallback hint on loginWall only when market search is available on a local session', async () => {
    const h = await makeHarness(
      { pluginMarketSearchAvailable: () => true },
      (request) => request.action === 'act'
        ? { result: { password: true, code: false } }
        : { targetId: 't10', snapshot: '- textbox "Password" [ref=e3]' },
    );
    const first = JSON.parse(((await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'snapshot' } },
    })).content as Array<{ text: string }>)[0].text) as { loginWall?: { hint: string } };
    expect(first.loginWall?.hint).toContain('ghost_market_search');
    const second = JSON.parse(((await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'snapshot' } },
    })).content as Array<{ text: string }>)[0].text) as { loginWall?: { hint: string } };
    expect(second.loginWall?.hint).not.toContain('ghost_market_search');
    await h.cleanup();

    const remote = await makeHarness(
      {
        pluginMarketSearchAvailable: () => true,
        getSessionContext: () => ({ agentKind: 'codex', workingDir: '/repo', sessionId: 's-ssh', remoteHostId: 'ssh-1' }),
      },
      (request) => request.action === 'act'
        ? { result: { password: true, code: false } }
        : { targetId: 't11', snapshot: '- textbox "Password" [ref=e3]' },
    );
    const remoteSnap = JSON.parse(((await remote.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'snapshot' } },
    })).content as Array<{ text: string }>)[0].text) as { loginWall?: { hint: string } };
    expect(remoteSnap.loginWall?.hint).not.toContain('ghost_market_search');
    await remote.cleanup();

    const seenCtx: unknown[] = [];
    const restricted = await makeHarness(
      {
        pluginMarketSearchAvailable: (ctx) => { seenCtx.push(ctx); return false; },
        getSessionContext: () => ({ agentKind: 'codex', workingDir: '/repo', sessionId: 's-frozen' }),
      },
      (request) => request.action === 'act'
        ? { result: { password: true, code: false } }
        : { targetId: 't12', snapshot: '- textbox "Password" [ref=e3]' },
    );
    const restrictedSnap = JSON.parse(((await restricted.client.callTool({
      name: 'call_tool',
      arguments: { name: 'browser', args: { action: 'snapshot' } },
    })).content as Array<{ text: string }>)[0].text) as { loginWall?: { hint: string } };
    expect(restrictedSnap.loginWall?.hint).not.toContain('ghost_market_search');
    expect(seenCtx).toEqual([expect.objectContaining({ sessionId: 's-frozen' })]);
    await restricted.cleanup();
  });

  it('pauses page-state reads on a page where the owner just typed a secret', async () => {
    let restricted = true;
    const asked: unknown[] = [];
    const h = await makeHarness({
      pageReadsRestricted: async (target) => { asked.push(target); return restricted; },
    });
    const call = async (args: Record<string, unknown>) => JSON.parse(((await h.client.callTool({
      name: 'call_tool', arguments: { name: 'browser', args },
    })).content as Array<{ text: string }>)[0].text) as { ok: boolean; data?: { reason?: string } };
    try {
      for (const args of [
        { action: 'act', targetId: 't1', request: { kind: 'evaluate', fn: '() => 1' } },
        { action: 'requests', targetId: 't1' },
        { action: 'console', targetId: 't1' },
      ]) {
        expect(await call(args)).toMatchObject({ ok: false, data: { reason: 'secret_entered' } });
      }
      expect(asked[0]).toEqual({ targetId: 't1' });
      expect(h.calls).toEqual([]);
      expect(await call({ action: 'act', targetId: 't1', request: { kind: 'click', ref: 'e1' } })).toMatchObject({ ok: true });
      restricted = false;
      expect(await call({ action: 'console', targetId: 't1' })).toMatchObject({ ok: true });
    } finally {
      await h.cleanup();
    }
  });
});

describe('recipe on-use maintenance', () => {
  const draft = { id: 'maintenance-flow', steps: [{ action: 'evaluate' as const, fn: '() => ({title: "found"})',
    guard: { url: 'https://example.com/' }, expect: { requiredFields: ['title'] }, as: 'items' }], output: '{{items}}' };
  async function invoke(h: Awaited<ReturnType<typeof makeHarness>>, args: Record<string, unknown>) {
    const r = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } });
    return JSON.parse((r.content as Array<{text: string}>)[0].text);
  }
  it('rejects unverified/modified/forged drafts and keeps evidence session-local', async () => {
    const saved: unknown[] = [];
    const deps = { saveUserRecipe: async (x: unknown) => { saved.push(x); return { ok: true }; } };
    const h = await makeHarness(deps, (_req, i) => ({ result: i % 2 === 0 ? true : { title: 'found' } }));
    const other = await makeHarness(deps);
    try {
      const save = { action: 'saveRecipe', site: 'example.com', recipeDraft: draft };
      expect((await invoke(h, save)).ok).toBe(false);
      expect((await invoke(h, { ...save, action: 'recipe' })).verified).toBe(true);
      expect((await invoke(other, save)).ok).toBe(false);
      expect((await invoke(h, { ...save, recipeDraft: { ...draft, description: 'changed' } })).ok).toBe(false);
      expect((await invoke(h, { ...save, recipeDraft: { ...draft, validation: { site: 'example.com', state: 'active' } } })).ok).toBe(false);
      expect((await invoke(h, save)).ok).toBe(true);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ recipe: { validation: { state: 'active' } } });
    } finally { await h.cleanup(); await other.cleanup(); }
  });
  it('does not suspend a valid recipe when the caller omitted inputs', async () => {
    const saved: unknown[] = [];
    const stored = { ...draft, inputs: { query: { required: true } }, validation: { site: 'example.com', state: 'active' as const } };
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: 'maintenance-missing-input', recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async (x) => { saved.push(x); return { ok: true }; },
    }, (_req, i) => ({ result: i === 0 ? true : { title: 'found' } }));
    try {
      expect((await invoke(h, { action: 'recipe', recipeId: stored.id })).ok).toBe(false);
      expect(h.calls).toHaveLength(0);
      expect(saved).toHaveLength(0);
      expect((await invoke(h, { action: 'recipe', recipeId: stored.id, inputs: { query: 'test' } })).ok).toBe(true);
    } finally { await h.cleanup(); }
  });
  it.each(['missing', 'non-scalar', 'interpolation', 'equals'] as const)('preserves the repair trial after %s input preflight failure', async (failure) => {
    const candidate = { ...draft, inputs: { query: { required: true } }, steps: [{ ...draft.steps[0],
      ...(failure === 'equals' ? { expect: { equals: { title: '{{missing}}' } } } : {}),
      guard: { url: 'https://example.com/', ...(failure === 'interpolation' ? { selector: '#{{missing}}' } : {}) } }] };
    const stored = { ...candidate, validation: { site: 'example.com', state: 'suspended' as const } };
    const saved: unknown[] = [];
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: `repair-preflight-${failure}`, recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async (x) => { saved.push(x); return { ok: true }; },
    }, (_req, i) => ({ result: i === 0 ? true : { title: 'found' } }));
    const run = { action: 'recipe', site: 'example.com', recipeDraft: candidate };
    try {
      const inputs = failure === 'missing' ? undefined : { query: failure === 'non-scalar' ? {} : 'test' };
      expect((await invoke(h, { ...run, inputs })).ok).toBe(false);
      expect(h.calls).toHaveLength(0);
      expect(saved).toHaveLength(0);
      expect((await invoke(h, { ...run, inputs: { query: 'test', missing: 'found' } })).verified).toBe(true);
      const calls = h.calls.length;
      expect((await invoke(h, { ...run, inputs: { query: 'test', missing: 'found' } })).message).toContain('次数已用完');
      expect(h.calls).toHaveLength(calls);
    } finally { await h.cleanup(); }
  });
  it.each(['guard', 'expect'] as const)('keeps an active recipe usable after a candidate %s failure', async (failure) => {
    const stored = { ...draft, validation: { site: 'example.com', state: 'active' as const } };
    const saved: unknown[] = [];
    let trial = true;
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: `active-draft-${failure}`, recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async (x) => { saved.push(x); return { ok: true }; },
    }, (req) => ({ result: (req.request as { fn?: string })?.fn?.includes('const g =')
      ? !(trial && failure === 'guard') : { title: trial ? '' : 'found' } }));
    try {
      expect((await invoke(h, { action: 'recipe', site: 'example.com', recipeDraft: draft })).failureKind).toBe(failure);
      expect(saved).toHaveLength(0);
      trial = false;
      expect((await invoke(h, { action: 'recipe', recipeId: stored.id })).ok).toBe(true);
      expect((await invoke(h, { action: 'recipe', site: 'example.com', recipeDraft: draft })).verified).toBe(true);
      expect(saved).toHaveLength(0);
    } finally { await h.cleanup(); }
  });
  it('rejects moving an existing recipe id to a different site', async () => {
    const stored = { ...draft, validation: { site: 'example.com', state: 'active' as const } };
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: 'maintenance-wrong-site', recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
    });
    try {
      const moved = { ...draft, steps: [{ ...draft.steps[0], guard: { url: 'https://other.example/' } }] };
      expect((await invoke(h, { action: 'recipe', site: 'other.example', recipeDraft: moved })).message).toContain('原站点');
      expect(h.calls).toHaveLength(0);
    } finally { await h.cleanup(); }
  });
  it.each([
    { candidate: true, extract: false }, { candidate: true, extract: true },
    { candidate: false, extract: false }, { candidate: false, extract: true },
  ])('preserves recipe state and repair budget across read restriction: %j', async ({ candidate, extract }) => {
    const definition = extract ? { ...draft, steps: [{ action: 'extract' as const,
      guard: draft.steps[0].guard, expect: draft.steps[0].expect,
      extract: { fields: { title: 'h1' } }, as: 'items' }] } : draft;
    const stored = { ...definition, validation: { site: 'example.com', state: candidate ? 'suspended' as const : 'active' as const } };
    const saved: unknown[] = [];
    let restricted = true;
    const h = await makeHarness({
      pageReadsRestricted: async () => restricted,
      getUserRecipes: async () => ({ version: `restricted-${candidate}-${extract}`, recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async (x) => { saved.push(x); return { ok: true }; },
    }, (_req, i) => ({ result: extract ? { matched: true, value: { records: [{ title: 'found' }] } } : i === 0 ? true : { title: 'found' } }));
    const run = candidate ? { action: 'recipe', site: 'example.com', recipeDraft: definition } : { action: 'recipe', recipeId: stored.id };
    try {
      expect((await invoke(h, run)).ok).toBe(false);
      expect(h.calls).toHaveLength(0);
      expect(saved).toHaveLength(0);
      restricted = false;
      expect((await invoke(h, run)).ok).toBe(true);
      expect(h.calls.length).toBeGreaterThan(0);
      expect(saved).toHaveLength(0);
      if (candidate) {
        const calls = h.calls.length;
        expect((await invoke(h, run)).message).toContain('次数已用完');
        expect(h.calls).toHaveLength(calls);
      }
    } finally { await h.cleanup(); }
  });
  it('persists failure of a legacy recipe using its guide, without replacing it with a failed draft', async () => {
    const saved: unknown[] = [];
    const legacy = { id: 'legacy-guide-flow', steps: [{ action: 'extract' as const, extract: { fields: { title: 'h1' } } }] };
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: 'legacy-guide-flow-v1', recipes: new Map([[legacy.id, legacy]]),
        siteGuides: new Map([['example.com', { site: 'example.com', recipes: [legacy.id] }]]) }),
      saveUserRecipe: async (x) => { saved.push(x); return { ok: true }; },
    }, () => ({ result: { ok: false, error: 'invalid selector' } }));
    try {
      expect((await invoke(h, { action: 'recipe', recipeId: legacy.id })).ok).toBe(false);
      expect(saved).toEqual([{ site: 'example.com', recipe: { ...legacy, validation: { site: 'example.com', state: 'suspended' } } }]);
    } finally { await h.cleanup(); }
  });
  it('persists failure of a legacy recipe listed in several guides under its first match host', async () => {
    const saved: unknown[] = [];
    const legacy = { id: 'multi-guide-flow', match: ['api.example.com', 'example.com'], steps: [{ action: 'extract' as const, extract: { fields: { title: 'h1' } } }] };
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: 'multi-guide-flow-v1', recipes: new Map([[legacy.id, legacy]]),
        siteGuides: new Map([['example.com', { site: 'example.com', recipes: [legacy.id] }],
          ['api.example.com', { site: 'api.example.com', recipes: [legacy.id] }]]) }),
      saveUserRecipe: async (x) => { saved.push(x); return { ok: true }; },
    }, () => ({ result: { ok: false, error: 'invalid selector' } }));
    try {
      expect((await invoke(h, { action: 'recipe', recipeId: legacy.id })).ok).toBe(false);
      expect(saved).toEqual([{ site: 'api.example.com', recipe: { ...legacy, validation: { site: 'api.example.com', state: 'suspended' } } }]);
    } finally { await h.cleanup(); }
  });
  it('reports a failed suspension write and still prevents this session from rerunning it', async () => {
    const stored = { ...draft, validation: { site: 'example.com', state: 'active' as const } };
    const h = await makeHarness({
      getUserRecipes: async () => ({ version: 'maintenance-write-failure', recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async () => ({ ok: false, message: 'disk full' }),
    }, () => ({ result: false }));
    try {
      expect((await invoke(h, { action: 'recipe', recipeId: stored.id })).maintenanceMessage).toContain('保存失败');
      expect((await invoke(h, { action: 'recipe', recipeId: stored.id })).ok).toBe(false);
      expect(h.calls).toHaveLength(1);
    } finally { await h.cleanup(); }
  });
  it('persists suspension, allows one repair, and never automatically replays a completed action', async () => {
    const recipe = { ...draft, steps: [{ action: 'click' as const, selector: '#save', guard: { url: 'https://example.com/' } }, ...draft.steps],
      validation: { site: 'example.com', state: 'active' as 'active' | 'suspended' } };
    let stored = recipe;
    let version = 0;
    let good = false;
    const deps: Partial<BrowserMcpDeps> = {
      getUserRecipes: async () => ({ version: `maintenance-${version}`, recipes: new Map([[stored.id, stored]]), siteGuides: new Map() }),
      saveUserRecipe: async (input) => { stored = input.recipe as typeof recipe; version++; return { ok: true }; },
    };
    const h = await makeHarness(deps, (req) => {
      const fn = (req.request as {fn?: string})?.fn;
      return { result: fn?.includes('const g =') ? true : good ? { title: 'found' } : { title: '' } };
    });
    try {
      expect((await invoke(h, { action: 'recipe', recipeId: recipe.id })).failureKind).toBe('expect');
      expect(stored.validation.state).toBe('suspended');
      expect(h.calls.filter((r) => (r as { request?: {kind: string} }).request?.kind === 'click')).toHaveLength(1);
      const count = h.calls.length;
      expect((await invoke(h, { action: 'recipe', recipeId: recipe.id })).ok).toBe(false);
      expect(h.calls).toHaveLength(count);
      const fresh = await makeHarness(deps);
      try {
        expect((await invoke(fresh, { action: 'recipe', recipeId: recipe.id })).ok).toBe(false);
        expect(fresh.calls).toHaveLength(0);
      } finally { await fresh.cleanup(); }
      expect((await invoke(h, { action: 'recipe', site: 'example.com', recipeDraft: draft })).ok).toBe(false);
      good = true;
      const repairCalls = h.calls.length;
      expect((await invoke(h, { action: 'recipe', site: 'example.com', recipeDraft: draft })).message).toContain('次数已用完');
      expect(h.calls).toHaveLength(repairCalls);
      expect(stored.steps[0].action).toBe('click');
      expect((await invoke(h, { action: 'saveRecipe', site: 'example.com', recipeDraft: draft })).ok).toBe(false);
    } finally { await h.cleanup(); }
    const next = await makeHarness(deps, (_r, i) => ({ result: i === 0 ? true : { title: 'found' } }));
    try {
      expect((await invoke(next, { action: 'recipe', site: 'example.com', recipeDraft: draft })).ok).toBe(true);
      expect((await invoke(next, { action: 'saveRecipe', site: 'example.com', recipeDraft: draft })).ok).toBe(true);
      expect(stored.validation.state).toBe('active');
    } finally { await next.cleanup(); }
  });
});

describe('browser · backend capability gating (user browser via extension)', () => {
  const caps = () => ({ evaluate: false, screenshot: false, network: false, upload: false, dialog: false, console: false, pdf: false, focus: false, close: false, trustedInput: false });

  it.each([
    { action: 'screenshot', targetId: 't1' },
    { action: 'requests', targetId: 't1' },
    { action: 'upload', targetId: 't1', paths: ['/tmp/x'] },
    { action: 'dialog', targetId: 't1', dialogId: 'd', accept: true },
    { action: 'focus', targetId: 't1' },
    { action: 'act', targetId: 't1', request: { kind: 'evaluate', fn: '() => 1' } },
    { action: 'act', targetId: 't1', request: { kind: 'drag', startRef: 'a', endRef: 'b' } },
  ])('refuses unsupported work before dispatch and points the agent to the user: %j', async (args) => {
    const h = await makeHarness({ backendCapabilities: caps });
    try {
      const result = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } });
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ text: string }>)[0].text).toContain('不要自行切换');
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('points out open tabs on the same site after open, and bounds snapshots by maxChars, for any backend', async () => {
    const h = await makeHarness({}, (request) => {
      if (request.action === 'open') return { targetId: 'new', url: 'https://play.example.test/console' };
      if (request.action === 'tabs') return { tabs: [
        { targetId: 'new', url: 'https://play.example.test/console' },
        { targetId: 'old', suggestedTargetId: 'play', url: 'https://play.example.test/console/u/1/app', title: 'Release overview' },
        { targetId: 'other', url: 'https://elsewhere.test/' },
      ] };
      if (request.action === 'snapshot') return { targetId: 'old', snapshot: Array.from({ length: 400 }, (_, i) => `line ${i} [ref=e${i}]`).join('\n'), refs: { e1: {}, e399: {} } };
      return undefined;
    });
    try {
      const opened = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'open', url: 'https://play.example.test/console' } } });
      const body = JSON.parse((opened.content as Array<{ text: string }>)[0].text);
      expect(body.sameSiteTabs).toEqual([{ targetId: 'play', url: 'https://play.example.test/console/u/1/app', title: 'Release overview' }]);
      expect(body.sameSiteHint).toContain('优先在它们上面继续');
      const snap = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'snapshot', targetId: 'play', maxChars: 500 } } });
      const data = JSON.parse((snap.content as Array<{ text: string }>)[0].text).data;
      expect(data.snapshot.length).toBeLessThanOrEqual(500);
      expect(data.truncated).toBe(true);
      expect(Object.keys(data.refs)).toEqual(['e1']);
    } finally { await h.cleanup(); }
  });

  it('does not send the agent into the user\'s own tab on the same site, only its address', async () => {
    const h = await makeHarness({}, (request) => {
      if (request.action === 'open') return { targetId: 'new', url: 'https://play.example.test/console' };
      if (request.action === 'tabs') return { tabs: [
        { targetId: 'mine', suggestedTargetId: 't1', url: 'https://play.example.test/console/u/1/app', owner: 'user' },
        { targetId: 'new', url: 'https://play.example.test/console', owner: 'cindy' },
      ] };
      return undefined;
    });
    try {
      const opened = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'open', url: 'https://play.example.test/console' } } });
      const body = JSON.parse((opened.content as Array<{ text: string }>)[0].text);
      expect(body.sameSiteTabs).toEqual([{ targetId: 't1', url: 'https://play.example.test/console/u/1/app', owner: 'user' }]);
      expect(body.sameSiteHint).toContain('不要在上面点击、输入或跳转');
      expect(body.sameSiteHint).not.toContain('优先在它们上面继续');
    } finally { await h.cleanup(); }
  });

  it('accepts extract fields written next to extract, and urls in afterSnapshot, for any backend', async () => {
    const h = await makeHarness();
    try {
      const extracted = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'extract', targetId: 't1', fields: { title: 'h1' }, from: 'main', multiple: true } } });
      expect(extracted.isError).toBeFalsy();
      expect(h.calls[0]).toMatchObject({ action: 'act', request: { kind: 'evaluate', domRead: { kind: 'extract', extract: { fields: { title: 'h1' }, from: 'main', multiple: true } } } });
      const clicked = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'act', targetId: 't1', request: { kind: 'click', ref: 'e1' }, afterSnapshot: { urls: true } } } });
      expect(clicked.isError).toBeFalsy();
      expect(h.calls.find((c) => (c as { action?: string }).action === 'snapshot')).toMatchObject({ action: 'snapshot', urls: true });
    } finally { await h.cleanup(); }
  });

  it('ignores a browser name passed as target instead of failing schema validation', async () => {
    const h = await makeHarness({ backendCapabilities: () => ({ ...caps(), pointer: true }) });
    try {
      const result = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'status', target: 'user-browser' } } });
      expect(result.isError).toBeFalsy();
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]).not.toHaveProperty('target');
    } finally { await h.cleanup(); }
  });

  it('lets synthetic pointer work through when the backend declares pointer support', async () => {
    const h = await makeHarness({ backendCapabilities: () => ({ ...caps(), pointer: true }) });
    try {
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'act', targetId: 't1', request: { kind: 'drag', startRef: 'a', endRef: 'b' } } } });
      expect(h.calls).toHaveLength(1);
    } finally { await h.cleanup(); }
  });

  it('still routes extract through the declarative DOM read and leaves other backends unaffected', async () => {
    const h = await makeHarness({ backendCapabilities: caps });
    try {
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'extract', targetId: 't1', extract: { fields: { title: 'h1' } } } } });
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]).toMatchObject({ action: 'act', request: { kind: 'evaluate', domRead: { kind: 'extract' } } });
    } finally { await h.cleanup(); }
    const open = await makeHarness({ backendCapabilities: () => ({}) });
    try {
      await open.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'screenshot', targetId: 't1' } } });
      expect(open.calls).toHaveLength(1);
    } finally { await open.cleanup(); }
  });

  it('refuses recipes that need guards, scripts or network capture on a backend without them', async () => {
    const recipe: Recipe = {
      id: 'guarded', match: ['example.test'], inputs: {},
      steps: [
        { action: 'navigate', url: 'https://example.test/' },
        { action: 'extract', as: 'rows', guard: { url: 'https://example.test/' }, expect: { minCount: 1 }, extract: { fields: { title: 'h1' } } },
      ],
      output: '{{rows}}',
    } as unknown as Recipe;
    const h = await makeHarness({
      backendCapabilities: caps,
      getUserRecipes: async () => ({ recipes: new Map([[recipe.id, recipe]]), siteGuides: new Map(), version: 'v1' }),
    });
    try {
      const result = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'recipe', recipeId: 'guarded' } } });
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ text: string }>)[0].text).toContain('页面脚本能力');
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('suggests only recipes the current browser can run, and marks the rest in the site guide', async () => {
    const plain = { id: 'ctrip-plain-reader', match: ['ctrip.com'], inputs: {},
      steps: [{ action: 'navigate', url: 'https://www.ctrip.com/' }], output: 'ok' } as unknown as Recipe;
    const userRecipes = async () => ({ recipes: new Map([[plain.id, plain]]), siteGuides: new Map(), version: 'ctrip-runnable-gating' });
    const call = async (h: Awaited<ReturnType<typeof makeHarness>>, args: Record<string, unknown>) =>
      JSON.parse(((await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } })).content as Array<{ text: string }>)[0].text);
    const page = { action: 'navigate', url: 'https://flights.ctrip.com/online/list/oneway-sha-szx?depdate=2026-12-03' };
    const mine = await makeHarness({ backendCapabilities: () => ({ evaluate: true, rawProtocol: false }), getUserRecipes: userRecipes },
      req => ({ targetId: 'tab', url: req.url }));
    try {
      expect((await call(mine, page)).recipeSuggestions.map((r: { id: string }) => r.id)).toEqual([plain.id]);
      const guide = await call(mine, { action: 'siteguide', site: 'ctrip.com' });
      expect(guide.runnableHint).toContain('不要自行切换');
      expect(guide.recipes.find((r: { id: string }) => r.id === 'opencli:ctrip/flight')).toMatchObject({ runnable: false });
      const byIntent = await call(mine, { action: 'siteguide', site: 'ctrip.com', intent: 'flight' });
      expect(byIntent.recipes.map((r: { id: string }) => r.id)).not.toContain('opencli:ctrip/flight');
    } finally { await mine.cleanup(); }
    const dedicated = await makeHarness({ backendCapabilities: () => ({}), getUserRecipes: userRecipes }, req => ({ targetId: 'tab', url: req.url }));
    try {
      expect((await call(dedicated, page)).recipeSuggestions.some((r: { id: string }) => r.id.startsWith('opencli:ctrip/'))).toBe(true);
      const guide = await call(dedicated, { action: 'siteguide', site: 'ctrip.com' });
      expect(guide.runnableHint).toBeUndefined();
      expect(guide.recipes.every((r: { runnable?: boolean }) => r.runnable === undefined)).toBe(true);
    } finally { await dedicated.cleanup(); }
  });
});

describe('browser · batch, cdp and target-tailored rules', () => {
  type Scripted = (request: Record<string, unknown>) => { ok?: boolean; data?: unknown; message?: string; errorCode?: string } | undefined;
  async function scripted(respond: Scripted, extraDeps?: Partial<BrowserMcpDeps>) {
    const calls: Array<Record<string, unknown>> = [];
    const runtime: BrowserControlRuntime = {
      async call(request) {
        calls.push(request as unknown as Record<string, unknown>);
        const reply = respond(request as unknown as Record<string, unknown>);
        return { ok: reply?.ok ?? true, action: request.action, data: reply?.data ?? {}, ...(reply?.message ? { message: reply.message } : {}),
          ...(reply?.errorCode ? { errorCode: reply.errorCode } : {}) } as Awaited<ReturnType<BrowserControlRuntime['call']>>;
      },
    };
    const h = await makeHarness({ ...extraDeps, getRuntime: () => runtime });
    const invoke = async (args: Record<string, unknown>) => {
      const r = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } });
      return { isError: r.isError === true, body: JSON.parse((r.content as Array<{ text: string }>)[0].text) };
    };
    return { calls, invoke, client: h.client, cleanup: h.cleanup };
  }
  const isPageText = (request: Record<string, unknown>) =>
    request.action === 'act' && (request.request as { domRead?: { kind?: string } } | undefined)?.domRead?.kind === 'text';
  const pageText = (url: string, readyState: string, text: string | number) => ({ data: { result: {
    ok: true, url, title: 'Title', readyState, found: true,
    length: typeof text === 'number' ? text : text.length, text: typeof text === 'number' ? '' : text,
  } } });

  it('rejects unsupported open and screenshot options with corrections before any batch step runs', async () => {
    const h = await scripted(() => undefined);
    try {
      for (const field of ['background', 'active', 'maxWidth', 'width', 'height', 'path', 'outPath']) {
        const open = field === 'background' || field === 'active';
        const args = open
          ? { action: 'open', url: 'https://a.test/', [field]: false }
          : { action: 'screenshot', targetId: 't1', [field]: field.endsWith('ath') ? 'test.png' : 800 };
        const expected = open ? '默认后台打开' : '直接返回图片';
        const { isError, body } = await h.invoke(args);
        expect(isError).toBe(true);
        expect(JSON.stringify(body)).toContain(expected);
        if (field !== 'outPath') {
          expect(body.errorCode).toBe('INVALID_ARGS');
          expect(body.data.validKeys).toContain('action');
          expect(body.data.validation_errors[0].keys).toEqual([field]);
        }
        const batch = await h.invoke({ action: 'batch', steps: [{ action: 'tabs' }, args] });
        expect(batch.isError).toBe(true);
        expect(batch.body.message).toContain(expected);
      }
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('points to a supported upload target and a recipe identifier before dispatch', async () => {
    const h = await scripted(() => undefined, { supportsSemanticQueries: () => false });
    try {
      const upload = await h.invoke({ action: 'upload', paths: ['/fake/file'], query: { label: 'file' } });
      expect(upload.body.data.validation_errors[0].message).toContain('inputRef');
      const recipe = await h.invoke({ action: 'recipe', inputs: { query: 'sample' } });
      expect(recipe.body.message).toContain('siteguide');
      expect(recipe.body.message).toContain('recipeId');
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('runs batch steps in order on the tab an earlier step opened and stops at the first failure', async () => {
    const h = await scripted((request) => {
      if (request.action === 'open') return { data: { targetId: 'tab-9', url: 'https://example.test/' } };
      if (request.action === 'tabs') return { data: { tabs: [] } };
      if ((request.request as { kind?: string } | undefined)?.kind === 'click') return { ok: false, message: 'element is not visible' };
      if (isPageText(request)) return pageText('https://example.test/', 'complete', 4000);
      return { data: { targetId: request.targetId } };
    });
    try {
      const { isError, body } = await h.invoke({ action: 'batch', steps: [
        { action: 'open', url: 'https://example.test/' },
        { action: 'act', request: { kind: 'type', ref: 'e1', text: 'Ada' } },
        { action: 'act', request: { kind: 'click', ref: 'e2' } },
        { action: 'extract', extract: { fields: { title: 'h1' } } },
      ] });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ ok: false, action: 'batch', completed: 2, total: 4, failedStep: 2 });
      expect(body.steps.map((step: { ok: boolean }) => step.ok)).toEqual([true, true, false]);
      const acts = h.calls.filter((request) => request.action === 'act' && !isPageText(request));
      expect(acts.map((request) => [request.targetId, (request.request as { kind: string }).kind])).toEqual([['tab-9', 'type'], ['tab-9', 'click']]);
    } finally { await h.cleanup(); }
  });

  const order = (calls: Array<Record<string, unknown>>) => calls
    .filter((request) => request.action !== 'tabs'
      && (isPageText(request) || (request.request as { kind?: string } | undefined)?.kind !== 'evaluate'))
    .map((request) => isPageText(request) ? 'text' : request.action === 'act' ? (request.request as { kind: string }).kind : request.action);
  type Probe = [url: string, readyState: string, text: string | number] | { ok: false; errorCode?: string };
  const page = (probes: Probe[], settled: Probe) => (request: Record<string, unknown>) => {
    if (request.action === 'tabs') return { data: { tabs: [] } };
    if (isPageText(request)) {
      const probe = probes.shift() ?? settled;
      return Array.isArray(probe) ? pageText(...probe) : { message: 'Execution context was destroyed', ...probe };
    }
    return { data: { targetId: 'tab-1', url: 'https://example.test/', snapshot: '- main' } };
  };

  it('reads after open only once the requested document shows text that stopped growing', async () => {
    const h = await scripted(page([
      ['chrome://new-tab-page/', 'complete', 0],
      { ok: false },
      ['https://example.test/', 'loading', 0],
      ['https://example.test/', 'interactive', 240],
      ['https://example.test/', 'complete', 480],
    ], ['https://example.test/', 'complete', 480]));
    try {
      const { body } = await h.invoke({ action: 'open', url: 'https://example.test/', afterSnapshot: {} });
      expect(body.afterSnapshot.data.snapshot).toBe('- main');
      expect(order(h.calls)).toEqual(['open', 'text', 'text', 'text', 'text', 'text', 'text', 'snapshot']);
      expect(h.calls.filter(isPageText).every((request) => request.targetId === 'tab-1'
        && (request.request as { domRead: { text: { maxChars: number } } }).domRead.text.maxChars === 200)).toBe(true);
    } finally { await h.cleanup(); }
  });

  it('holds a page that shows only a frame of text until it has stayed that way for four probes', async () => {
    const h = await scripted(page([
      ['https://example.test/', 'interactive', 114], ['https://example.test/', 'interactive', 114], ['https://example.test/', 'interactive', 114],
    ], ['https://example.test/', 'complete', 1549]));
    try {
      await h.invoke({ action: 'open', url: 'https://example.test/', afterSnapshot: {} });
      expect(order(h.calls)).toEqual(['open', 'text', 'text', 'text', 'text', 'snapshot']);
    } finally { await h.cleanup(); }
  });

  it('gives a page that only announces its content three seconds to become that content', async () => {
    const announcing: Probe = ['https://example.test/', 'complete', 'Dock assignments\n\nLoading assignments…'];
    const h = await scripted(page([announcing, announcing, announcing, announcing, announcing],
      ['https://example.test/', 'complete', 'Dock assignments\n\nInbound truck 7 is assigned to DOCK-1.']));
    try {
      await h.invoke({ action: 'open', url: 'https://example.test/', afterSnapshot: {} });
      expect(order(h.calls)).toEqual(['open', 'text', 'text', 'text', 'text', 'text', 'text', 'text', 'snapshot']);
    } finally { await h.cleanup(); }
  });

  it('reads a wait that names a condition and timeMs as "until then, at most this long"', async () => {
    const h = await scripted(() => ({ data: { targetId: 'tab-1' } }));
    try {
      await h.invoke({ action: 'act', targetId: 'tab-1', request: { kind: 'wait', textGone: 'Loading', timeMs: 20000 } });
      expect(h.calls.at(-1)!.request).toEqual({ kind: 'wait', textGone: 'Loading', timeoutMs: 20000 });
      await h.invoke({ action: 'batch', targetId: 'tab-1', steps: [{ action: 'act', request: { kind: 'wait', text: 'Ready', timeMs: 5000 } }] });
      expect(h.calls.at(-1)!.request).toEqual({ kind: 'wait', text: 'Ready', timeoutMs: 5000 });
      await h.invoke({ action: 'act', targetId: 'tab-1', request: { kind: 'wait', timeMs: 300 } });
      expect(h.calls.at(-1)!.request).toEqual({ kind: 'wait', timeMs: 300 });
      await h.invoke({ action: 'act', targetId: 'tab-1', request: { kind: 'wait', text: 'Ready', timeMs: 300, timeoutMs: 9000 } });
      expect(h.calls.at(-1)!.request).toEqual({ kind: 'wait', text: 'Ready', timeMs: 300, timeoutMs: 9000 });
    } finally { await h.cleanup(); }
  });

  it.each([
    ['open: a page with enough text is taken at the first probe', { action: 'open', url: 'https://example.test/', afterSnapshot: {} }, ['open', 'text', 'snapshot']],
    ['a batch step with more steps after it', { action: 'batch', steps: [{ action: 'open', url: 'https://example.test/' }, { action: 'snapshot' }] }, ['open', 'text', 'snapshot']],
    ['navigate with afterSnapshot', { action: 'navigate', targetId: 'tab-1', url: 'https://example.test/next', afterSnapshot: {} }, ['navigate', 'text', 'snapshot']],
    ['open as the last step of a batch', { action: 'batch', steps: [{ action: 'tabs' }, { action: 'open', url: 'https://example.test/' }] }, ['open']],
    ['open on its own', { action: 'open', url: 'https://example.test/' }, ['open']],
    ['a click with afterSnapshot', { action: 'act', targetId: 'tab-1', request: { kind: 'click', ref: 'e1' }, afterSnapshot: {} }, ['click', 'snapshot']],
  ] as const)('probes only when a read follows open or navigate in the same call: %s', async (_name, args, expected) => {
    const h = await scripted(page([], ['https://example.test/', 'complete', 4000]));
    try {
      const { isError } = await h.invoke(args as unknown as Record<string, unknown>);
      expect(isError).toBe(false);
      expect(order(h.calls)).toEqual(expected);
    } finally { await h.cleanup(); }
  });

  it('after navigate, which already waited for the document, takes the first text and waits only for an empty page', async () => {
    const h = await scripted(page([['https://example.test/app', 'complete', 0], ['https://example.test/app', 'complete', 0]],
      ['https://example.test/app', 'complete', 60]));
    try {
      const { isError } = await h.invoke({ action: 'navigate', targetId: 'tab-1', url: 'https://example.test/app', afterSnapshot: {} });
      expect(isError).toBe(false);
      expect(order(h.calls)).toEqual(['navigate', 'text', 'text', 'text', 'snapshot']);
    } finally { await h.cleanup(); }
  });

  it.each([
    ['cannot be probed for a while', Array.from({ length: 6 }, () => ({ ok: false }) as Probe), ['open', 'text', 'text', 'text', 'text', 'text', 'text', 'snapshot']],
    ['is on a backend without page scripts', [{ ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST' }] as Probe[], ['open', 'text', 'snapshot']],
  ])('still reads the page when it %s', async (_name, probes, expected) => {
    const h = await scripted(page(probes, ['https://example.test/', 'complete', 4000]));
    try {
      const { isError, body } = await h.invoke({ action: 'open', url: 'https://example.test/', afterSnapshot: {} });
      expect(isError).toBe(false);
      expect(body.afterSnapshot.data.snapshot).toBe('- main');
      expect(order(h.calls)).toEqual(expected);
    } finally { await h.cleanup(); }
  });

  const site = (texts: Record<string, string>, extra?: (request: Record<string, unknown>) => ReturnType<Scripted>) => {
    const tabs = new Map<string, string>();
    return (request: Record<string, unknown>) => {
      const answered = extra?.(request);
      if (answered) return answered;
      if (request.action === 'open') {
        const url = String(request.url);
        if (!(url in texts)) return { ok: false, message: `getaddrinfo ENOTFOUND ${new URL(url).hostname}` };
        const targetId = `tab-${tabs.size + 1}`;
        tabs.set(targetId, url);
        return { data: { targetId, url } };
      }
      if (isPageText(request)) {
        const url = tabs.get(String(request.targetId)) ?? 'https://example.test/open';
        const text = texts[url] ?? 'An open page';
        const spec = (request.request as { domRead: { text: { offset?: number; maxChars?: number } } }).domRead.text;
        const sent = pageText(url, 'complete', text);
        sent.data.result.text = text.slice(spec.offset ?? 0, (spec.offset ?? 0) + (spec.maxChars ?? 8000));
        return sent;
      }
      return { data: { targetId: request.targetId } };
    };
  };
  const long = 'x'.repeat(3000);

  it('reads the tail of an oversized batch evaluate without replaying it', async () => {
    const marker = 'FIXTURE_END_928';
    const payload = 'x'.repeat(210_000 - marker.length) + marker;
    let executions = 0;
    const h = await scripted(request => {
      if (request.action === 'act' && (request.request as { kind: string }).kind === 'evaluate') {
        executions++;
        return { data: { result: payload } };
      }
      return { data: {} };
    });
    try {
      const step = { action: 'act', targetId: 'tab', request: { kind: 'evaluate', fn: '() => 1' } };
      const { body } = await h.invoke({ action: 'batch', steps: [step] });
      expect(body).toMatchObject({ ok: true, completed: 1 });
      expect(body.truncated).not.toBe(true);
      const original = body.steps[0].fullResult;
      const tail = await h.invoke({ ...original.read, offset: original.chars - 100, maxChars: 100 });
      expect(tail.body).toMatchObject({ ok: true, text: expect.stringContaining(marker) });
      expect(executions).toBe(1);
    } finally { await h.cleanup(); }
  });

  it.each([4, 5])('delivers all %i default reads and a snapshot inline in a batch', async count => {
    const body = (target: string) => 'h'.repeat(2400) + target + 't'.repeat(2400);
    const h = await scripted(request => {
      const text = body(String(request.targetId));
      if (isPageText(request)) return pageText('https://example.test/', 'complete', text);
      if (request.action === 'snapshot') return { data: { snapshot: text } };
      return { data: {} };
    });
    try {
      const reads = Array.from({ length: count }, (_, index) => ({ action: 'read', targetId: 'tab-' + index }));
      const prior = (await h.invoke(reads[0]!)).body.pages[0].fullResult;
      const batch = (await h.invoke({ action: 'batch', steps: reads })).body;
      expect(batch.completed).toBe(count);
      for (const [index, step] of reads.entries()) {
        const page = batch.steps[index].pages[0];
        expect(page).not.toHaveProperty('fullResult');
        expect(page.text).toBe(body(step.targetId));
      }
      const snapshot = { action: 'snapshot', targetId: 'snapshot-tab' };
      const mixed = (await h.invoke({ action: 'batch', steps: [...reads, snapshot] })).body;
      expect(mixed.steps[count]).not.toHaveProperty('fullResult');
      expect(mixed.steps[count].data.snapshot).toBe(body(snapshot.targetId));
      expect(JSON.parse((await h.invoke(prior.read)).body.text).text).toBe(body(reads[0]!.targetId));
    } finally { await h.cleanup(); }
  });

  it('previews only default reads of an existing target and does not cache restricted pages', async () => {
    const text = 'h'.repeat(2400) + 'omitted' + 't'.repeat(2400);
    const url = 'https://example.test/open';
    let mode = 'allow';
    let scope = { lifecycle: {}, backend: {} };
    let afterRead = false;
    const h = await scripted(site({ [url]: text, 'https://other.test/': text }, (request) => {
      if ((request.request as { domRead?: { kind: string } } | undefined)?.domRead?.kind === 'login-wall') afterRead = true;
      return undefined;
    }), {
      getBackendScope: () => scope,
      pageReadsRestricted: async () => {
        if (!afterRead) return false;
        afterRead = false;
        if (mode === 'throw') throw new Error('unavailable');
        if (mode === 'switch') scope = { ...scope, backend: {} };
        return mode === 'restrict';
      },
    });
    try {
      const args = { action: 'read', targetId: 'tab' };
      const original = (await h.invoke(args)).body.pages[0];
      expect(original).toMatchObject({ text: text.slice(0, 1200), windowTail: { text: text.slice(-1200) } });
      for (const options of [{ offset: 0 }, { maxChars: 6500 }, { selector: 'main' }]) {
        expect((await h.invoke({ ...args, ...options })).body.pages[0].text).toBe(text);
      }
      const multi = await h.invoke({ action: 'read', pages: [url, 'https://other.test/'] });
      expect(multi.body.pages.map((page: { text: string }) => page.text)).toEqual([text, text]);
      for (mode of ['restrict', 'throw', 'restrict', 'throw']) {
        const page = (await h.invoke(args)).body.pages[0];
        expect(page.text).toBe(text);
        expect(page).not.toHaveProperty('fullResult');
      }
      mode = 'allow';
      const read = await h.invoke(original.fullResult.read);
      expect(JSON.parse(read.body.text).text).toBe(text);
      mode = 'switch';
      const switched = (await h.invoke(args)).body.pages[0];
      expect(switched.text).toBe(text);
      expect(switched).not.toHaveProperty('fullResult');
    } finally { await h.cleanup(); }
  });

  it('read opens every address before reading any, returns their text and closes its tabs', async () => {
    const h = await scripted(site({ 'https://a.test/': `A ${long}`, 'https://b.test/': `B ${long}` }));
    try {
      const { isError, body } = await h.invoke({ action: 'read', pages: ['https://a.test/', 'https://b.test/'], maxChars: 10 });
      expect(isError).toBe(false);
      expect(body).toMatchObject({ ok: true, action: 'read', pages: [
        { ok: true, url: 'https://a.test/', title: 'Title', text: `A ${'x'.repeat(8)}`, chars: 3002, truncated: true, nextOffset: 10 },
        { ok: true, url: 'https://b.test/', text: `B ${'x'.repeat(8)}`, chars: 3002, truncated: true, nextOffset: 10 },
      ] });
      expect(body.pages[0]).not.toHaveProperty('targetId');
      expect(order(h.calls)).toEqual(['open', 'open', 'text', 'text', 'text', 'text', 'close', 'close']);
      expect(h.calls.filter((request) => request.action === 'close').map((request) => request.targetId)).toEqual(['tab-1', 'tab-2']);
    } finally { await h.cleanup(); }
  });

  it('read reports a page that could not be opened next to the ones it read', async () => {
    const h = await scripted(site({ 'https://a.test/': `A ${long}` }));
    try {
      const { isError, body } = await h.invoke({ action: 'read', pages: ['https://a.test/', 'https://gone.test/'] });
      expect(isError).toBe(false);
      expect(body).toMatchObject({ ok: true, failed: 1, pages: [{ ok: true, url: 'https://a.test/' }, { ok: false, requested: 'https://gone.test/', message: expect.stringContaining('ENOTFOUND') }] });
      const lone = await h.invoke({ action: 'read', url: 'https://gone.test/' });
      expect(lone.isError).toBe(true);
      expect(lone.body).toMatchObject({ ok: false, message: expect.stringContaining('ENOTFOUND') });
    } finally { await h.cleanup(); }
  });

  it('read keeps the tab when asked, and reads on from an offset in a tab that is already open', async () => {
    const h = await scripted(site({ 'https://a.test/': `A ${long}` }));
    try {
      const kept = await h.invoke({ action: 'read', url: 'https://a.test/', keep: true, label: 'doc', maxChars: 5 });
      expect(kept.body.pages[0]).toMatchObject({ ok: true, targetId: 'tab-1', label: 'doc', text: 'A xxx', nextOffset: 5 });
      expect(h.calls.some((request) => request.action === 'close')).toBe(false);
      const more = await h.invoke({ action: 'read', targetId: 'tab-1', offset: 3000, selector: 'main' });
      expect(more.body.pages[0]).toMatchObject({ ok: true, targetId: 'tab-1', text: 'xx', chars: 3002 });
      expect(more.body.pages[0]).not.toHaveProperty('truncated');
      expect((h.calls.filter(isPageText).at(-1)!.request as { domRead: unknown }).domRead).toEqual({ kind: 'text', text: { selector: 'main', offset: 3000, maxChars: 8000 } });
    } finally { await h.cleanup(); }
  });

  it('read as a batch step reads the tab the batch is on', async () => {
    const h = await scripted(site({ 'https://a.test/': `A ${long}` }));
    try {
      const { body } = await h.invoke({ action: 'batch', steps: [
        { action: 'open', url: 'https://a.test/' }, { action: 'act', request: { kind: 'click', ref: 'e1' } }, { action: 'read', maxChars: 3 },
      ] });
      expect(body).toMatchObject({ ok: true, completed: 3 });
      expect(body.steps[2].pages[0]).toMatchObject({ ok: true, targetId: 'tab-1', text: 'A x' });
      expect(h.calls.some((request) => request.action === 'close')).toBe(false);
    } finally { await h.cleanup(); }
  });

  it('read falls back to the declarative text of the page on a backend without page scripts', async () => {
    const h = await scripted(site({ 'https://a.test/': 'unused' }, (request) => {
      if (isPageText(request)) return { ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST', message: 'needs a newer extension' };
      const read = (request.request as { domRead?: { kind?: string; extract?: unknown } } | undefined)?.domRead;
      if (read?.kind === 'extract') return { data: { url: 'https://a.test/', result: { ok: true, count: 1, records: [{ text: 'Shown   \n\n\n\ntext' }] } } };
      return undefined;
    }));
    try {
      const { isError, body } = await h.invoke({ action: 'read', url: 'https://a.test/' });
      expect(isError).toBe(false);
      expect(body.pages[0]).toMatchObject({ ok: true, url: 'https://a.test/', text: 'Shown\n\ntext', chars: 11 });
      expect((h.calls.find((request) => (request.request as { domRead?: { kind?: string } } | undefined)?.domRead?.kind === 'extract')!
        .request as { domRead: unknown }).domRead).toEqual({ kind: 'extract', extract: { fields: { text: 'body' } } });
      expect(h.calls.at(-1)).toMatchObject({ action: 'close', targetId: 'tab-1' });
    } finally { await h.cleanup(); }
  });

  it('read says when a backend could only fetch a prefix of the text, and offers no nextOffset past it', async () => {
    const h = await scripted(site({ 'https://a.test/': 'unused' }, (request) => {
      if (isPageText(request)) return { ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST', message: 'needs a newer extension' };
      const read = (request.request as { domRead?: { kind?: string } } | undefined)?.domRead;
      if (read?.kind === 'extract') return { data: { url: 'https://a.test/', truncated: true, result: { ok: true, count: 1, records: [{ text: 'x'.repeat(4000) }] } } };
      return undefined;
    }));
    try {
      const { isError, body } = await h.invoke({ action: 'read', url: 'https://a.test/', maxChars: 20000 });
      expect(isError).toBe(false);
      expect(body.pages[0]).toMatchObject({ ok: true, chars: 4000, truncated: true, hint: expect.stringContaining('selector') });
      expect(body.pages[0].text).toHaveLength(4000);
      expect(body.pages[0]).not.toHaveProperty('nextOffset');
    } finally { await h.cleanup(); }
  });

  it('read refuses a frame instead of answering with the text of the main document', async () => {
    const h = await scripted(site({ 'https://a.test/': 'Main page text' }));
    try {
      const { isError, body } = await h.invoke({ action: 'read', url: 'https://a.test/', frame: 'embed' });
      expect(isError).toBe(true);
      expect(JSON.stringify(body)).toContain('frame');
      expect(h.calls.filter((request) => request.action === 'open' || isPageText(request))).toHaveLength(0);
    } finally { await h.cleanup(); }
  });

  it('read answers a selector that matches nothing with the whole page, and says so', async () => {
    const h = await scripted(site({ 'https://a.test/': 'unused' }, (request) => {
      if (!isPageText(request)) return undefined;
      const spec = (request.request as { domRead: { text: { selector?: string; maxChars?: number } } }).domRead.text;
      if (!spec.selector && spec.maxChars === 200) return pageText('https://a.test/', 'complete', 4000);
      const sent = pageText('https://a.test/', 'complete', spec.selector ? '' : 'The whole page');
      if (spec.selector) sent.data.result.found = false;
      return sent;
    }));
    try {
      const { isError, body } = await h.invoke({ action: 'read', url: 'https://a.test/', selector: '.guessed' });
      expect(isError).toBe(false);
      expect(body.pages[0]).toMatchObject({ ok: true, text: 'The whole page', hint: expect.stringContaining('.guessed') });
    } finally { await h.cleanup(); }
  });

  it('describes only the fields that are wrong when arguments do not validate', async () => {
    const h = await scripted(() => undefined);
    try {
      const wrong = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'read', pages: [{ url: 'https://a.test/' }] } } });
      const wrongBody = JSON.parse((wrong.content as Array<{ text: string }>)[0].text);
      expect(wrong.isError).toBe(true);
      expect(wrongBody.errorCode).toBe('INVALID_ARGS');
      expect(Object.keys(wrongBody.data.schema.properties)).toEqual(['pages']);
      expect(wrongBody.data.schema.properties.pages.items.type).toBe('string');
      const unknown = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'read', link: 'https://a.test/' } } });
      const unknownBody = JSON.parse((unknown.content as Array<{ text: string }>)[0].text);
      expect(unknownBody.data.validKeys).toEqual(expect.arrayContaining(['action', 'url', 'pages', 'targetId']));
      expect(JSON.stringify(unknownBody).length).toBeLessThan(2500);
      const partial = await h.invoke({ targetId: 'tab' });
      expect(Object.keys(partial.body.data.schema.properties)).toEqual(['action']);
      const empty = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: {} } });
      const emptyBody = JSON.parse((empty.content as Array<{ text: string }>)[0].text);
      expect(Object.keys(emptyBody.data.schema.properties)).toEqual(expect.arrayContaining(['action', 'request', 'steps', 'extract']));
      expect((await h.invoke({})).body.data.schema).toBeUndefined();
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it.each([
    [{ action: 'read' }, 'url、pages'],
    [{ action: 'read', url: 'https://a.test/', pages: ['https://b.test/'] }, '只能给一个'],
    [{ action: 'read', url: 'file:///etc/passwd' }, 'http(s)'],
    [{ action: 'read', pages: ['https://a.test/', 'chrome://settings'] }, 'http(s)'],
    [{ action: 'read', targetId: 'tab-1', keep: true }, 'keep / label'],
    [{ action: 'read', pages: ['https://a.test/', 'https://b.test/'], label: 'x' }, 'label'],
    [{ action: 'open', url: 'https://a.test/', pages: ['https://b.test/'] }, '仅用于 action=read'],
  ])('refuses %j before touching the browser', async (args, reason) => {
    const h = await scripted(site({ 'https://a.test/': 'A' }));
    try {
      const { isError, body } = await h.invoke(args);
      expect(isError).toBe(true);
      expect(body.message).toContain(reason);
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it.each([
    { action: 'recipe', recipeId: 'anything' },
    { action: 'upload', paths: ['/tmp/x'] },
    { action: 'setBackend', backend: 'user-browser' },
    { action: 'batch', steps: [{ action: 'tabs' }] },
    { action: 'navigate', url: 'https://example.test/', unknownField: true },
    { action: 'screenshot' },
    { action: 'cdp', commands: [{ method: 'Network.getCookies' }] },
    { action: 'cdp' },
    { action: 'navigate', url: 'file:///tmp/x' },
    { action: 'extract' },
    { action: 'snapshot', afterSnapshot: {} },
  ])('refuses the whole batch before dispatch when a step is %j', async (step) => {
    const h = await scripted(() => undefined, { setBackend: async (backend) => backend, backendCapabilities: () => ({ screenshot: false }) });
    try {
      const { isError, body } = await h.invoke({ action: 'batch', steps: [{ action: 'navigate', url: 'https://example.test/' }, step] });
      expect(isError).toBe(true);
      expect(body.ok).toBe(false);
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('refuses a batch with more screenshot steps than it can return, before running any', async () => {
    const h = await scripted(() => undefined);
    try {
      const { isError, body } = await h.invoke({ action: 'batch', targetId: 't1', steps: [
        { action: 'navigate', url: 'https://example.test/' },
        ...Array.from({ length: 4 }, () => ({ action: 'screenshot' })),
      ] });
      expect(isError).toBe(true);
      expect(body.message).toContain('最多 3 个 screenshot');
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('stops the rest of a batch when the backend is switched in the middle', async () => {
    let scope = { lifecycle: {}, backend: {} };
    const h = await scripted((request) => {
      if (request.action === 'act') scope = { lifecycle: {}, backend: {} };
      return undefined;
    }, { getBackendScope: () => scope });
    try {
      const { isError, body } = await h.invoke({ action: 'batch', targetId: 't1', steps: [
        { action: 'act', request: { kind: 'click', ref: 'e1' } },
        { action: 'navigate', url: 'https://example.test/next' },
        { action: 'act', request: { kind: 'click', ref: 'e2' } },
      ] });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ ok: false, completed: 1, total: 3, failedStep: 1 });
      expect(body.steps[1].message).toContain('被切换');
      expect(h.calls.map((request) => request.action)).toEqual(['act']);
    } finally { await h.cleanup(); }
  });

  it('runs cdp helpers in one session on the resolved tab, stops at a failed command and always ends the session', async () => {
    const h = await scripted((request) => {
      const method = (request.recipeCommand as { method: string }).method;
      if (method === 'Cindy.begin') return { data: { sessionId: 's1', targetId: 'resolved-tab' } };
      if (method === 'Accessibility.getFullAXTree') return { data: { nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Vault' }, backendDOMNodeId: 1 },
        { nodeId: '2', parentId: '1', role: { value: 'generic' }, name: { value: '' }, backendDOMNodeId: 7 },
        { nodeId: '3', parentId: '2', role: { value: 'button' }, name: { value: 'Reveal code' }, backendDOMNodeId: 41,
          properties: [{ name: 'focused', value: { value: true } }, { name: 'disabled', value: { value: false } }] },
        { nodeId: '4', parentId: '3', role: { value: 'StaticText' }, name: { value: 'Reveal code' }, backendDOMNodeId: 42 },
        { nodeId: '5', parentId: '2', ignored: true, role: { value: 'button' }, name: { value: 'Hidden' }, backendDOMNodeId: 43 },
      ] } };
      if (method === 'DOM.getContentQuads') return { data: { quads: [[10, 20, 110, 20, 110, 60, 10, 60]] } };
      if (method === 'DOM.focus') return { ok: false, message: 'Element is not focusable' };
      return { data: {} };
    });
    try {
      const { isError, body } = await h.invoke({ action: 'cdp', targetId: 'checkout', commands: [
        { method: 'nodes', params: { filter: 'button' } },
        { method: 'click', params: { node: 41 } },
        { method: 'DOM.focus', params: { backendNodeId: 41 } },
        { method: 'Input.insertText', params: { text: 'never sent' } },
      ] });
      expect(isError).toBe(true);
      expect(body.data.results.map((step: { ok: boolean }) => step.ok)).toEqual([true, true, false]);
      expect(body.data.results[0].result).toEqual({ nodes: '[41] button "Reveal code" focused', count: 1 });
      expect(body.data.results[1].result).toEqual({ clicked: 41, x: 60, y: 40 });
      const sent = h.calls.map((request) => [request.targetId, (request.recipeCommand as { method: string }).method]);
      expect(sent[0]).toEqual(['checkout', 'Cindy.begin']);
      expect(sent.slice(1).every(([targetId]) => targetId === 'resolved-tab')).toBe(true);
      expect(sent.map(([, method]) => method)).not.toContain('Input.insertText');
      expect(sent.at(-1)).toEqual(['resolved-tab', 'Cindy.end']);
    } finally { await h.cleanup(); }
  });

  it.each([
    { focused: true, editable: true, via: 'insertText' },
    { focused: false, editable: true, via: 'value' },
    { focused: false, editable: false, via: undefined },
  ])('cdp type leaves the text in the field or says it did not: %j', async ({ focused, editable, via }) => {
    let value = '';
    const h = await scripted((request) => {
      const command = request.recipeCommand as { method: string; params?: { text?: string; functionDeclaration?: string; arguments?: Array<{ value: string }> } };
      if (command.method === 'Cindy.begin') return { data: { sessionId: 's1' } };
      if (command.method === 'DOM.resolveNode') return { data: { object: { objectId: 'o1' } } };
      if (command.method === 'Input.insertText') { if (focused) value = command.params!.text!; return { data: {} }; }
      if (command.method !== 'Runtime.callFunctionOn') return { data: {} };
      const fn = command.params!.functionDeclaration!;
      if (fn.includes('dispatchEvent')) {
        if (!editable) return { data: { result: {} } };
        value = command.params!.arguments![0].value;
      } else if (fn.includes('select')) return { data: { result: {} } };
      return { data: { result: { value } } };
    });
    try {
      const { isError, body } = await h.invoke({ action: 'cdp', targetId: 't1', commands: [{ method: 'type', params: { node: 21, text: 'E-46667' } }] });
      expect(isError).toBe(via === undefined);
      if (via) {
        expect(body.data.results[0].result).toEqual({ typed: 21, via });
        expect(value).toBe('E-46667');
      } else expect(body.data.results[0].error).toContain('输入没有生效');
    } finally { await h.cleanup(); }
  });

  it('stops cdp and the batch around it when a raw page function throws', async () => {
    const h = await scripted((request) => {
      const command = request.recipeCommand as { method: string };
      if (command.method === 'Cindy.begin') return { data: { sessionId: 's1' } };
      if (command.method === 'Runtime.callFunctionOn') {
        return { data: { result: { type: 'object' }, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x is not a function' } } } };
      }
      return { data: {} };
    });
    try {
      const { isError, body } = await h.invoke({ action: 'batch', targetId: 't1', steps: [
        { action: 'cdp', commands: [
          { method: 'Runtime.callFunctionOn', params: { objectId: 'o1', functionDeclaration: 'function(){ x() }' } },
          { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 1, y: 1 } },
        ] },
        { action: 'navigate', url: 'https://example.test/next' },
      ] });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ ok: false, completed: 0, failedStep: 0 });
      expect(body.steps[0].data.results).toEqual([{ method: 'Runtime.callFunctionOn', ok: false, error: 'TypeError: x is not a function' }]);
      const sent = h.calls.map((request) => request.action === 'recipeCommand' ? (request.recipeCommand as { method: string }).method : request.action);
      expect(sent).toEqual(['recipeCommand', 'recipeCommand', 'recipeCommand'].map((_, i) => ['Cindy.begin', 'Runtime.callFunctionOn', 'Cindy.end'][i]));
    } finally { await h.cleanup(); }
  });

  it.each([
    [{ commands: [{ method: 'nodes' }, { method: 'Network.getCookies' }] }, {}, 'Cookie'],
    [{ commands: [{ method: 'nodes' }] }, { backendCapabilities: () => ({ rawProtocol: false }) }, '不要自行切换'],
    [{ commands: [{ method: 'nodes' }] }, { pageReadsRestricted: async () => true }, 'sign-in handed to the user'],
  ] as Array<[Record<string, unknown>, Partial<BrowserMcpDeps>, string]>)('refuses cdp without reaching the browser: %j', async (args, deps, reason) => {
    const h = await scripted(() => undefined, deps);
    try {
      const { isError, body } = await h.invoke({ action: 'cdp', targetId: 't1', ...args });
      expect(isError).toBe(true);
      expect(body.message).toContain(reason);
      expect(body.message).not.toContain('setBackend external');
      expect(h.calls).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('returns only the active target\'s rules and says so when the target changes afterwards', async () => {
    let backend: 'external' | 'user-browser' | undefined;
    const h = await scripted(() => ({ data: { backend } }), { getBackendKind: () => backend as 'external' });
    const rules = async () => JSON.parse(((await h.client.callTool({ name: 'list_tools', arguments: { topic: 'all' } }))
      .content as Array<{ text: string }>)[0].text).rules['browser-workflow'] as string;
    try {
      const all = await rules();
      expect(all).toContain('proxyAllowedHostnames');
      expect(all).toContain('EVAL_BLOCKED_BY_PAGE');
      expect(all).not.toContain('<!--');
      backend = 'external';
      const external = await rules();
      expect(external).toContain('proxyAllowedHostnames');
      expect(external).not.toContain('EVAL_BLOCKED_BY_PAGE');
      expect(external).not.toContain('<!--');
      expect((await h.invoke({ action: 'status' })).body.rulesHint).toBeUndefined();
      backend = 'user-browser';
      expect((await h.invoke({ action: 'status' })).body.rulesHint).toContain('list_tools');
      const own = await rules();
      expect(own).toContain('EVAL_BLOCKED_BY_PAGE');
      expect(own).not.toContain('proxyAllowedHostnames');
      expect((await h.invoke({ action: 'status' })).body.rulesHint).toBeUndefined();
    } finally { await h.cleanup(); }
  });

  const listTools = async (client: Awaited<ReturnType<typeof scripted>>['client'], args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'list_tools', arguments: args });
    const text = (r.content as Array<{ text: string }>)[0].text;
    return { isError: r.isError === true, bytes: Buffer.byteLength(text), body: JSON.parse(text) };
  };

  it.each([undefined, 'external', 'rsb-webview', 'user-browser'] as const)(
    'answers list_tools in one call with the browser tool, core rules and topics under 4 KB (%s)', async (backend) => {
      const h = await scripted(() => undefined, backend ? { getBackendKind: () => backend } : {});
      try {
        for (const args of [{}, { category: 'browser' }, { name: 'browser' }]) {
          const { isError, bytes, body } = await listTools(h.client, args);
          expect(isError).toBe(false);
          expect(bytes).toBeLessThan(4096);
          expect(body).not.toHaveProperty('categories');
          expect(body.tools.map((tool: { name: string }) => tool.name)).toEqual(['browser']);
          expect(body.rules['browser-workflow']).toContain('batch');
          expect(body.rules['browser-workflow']).toContain('scroll');
          expect(body.rules['browser-workflow']).not.toContain('<!--');
          expect(Object.keys(body.topics)).toEqual(expect.arrayContaining(['recipes', 'login', 'proxy', 'upload', 'network', 'backends']));
        }
        expect(h.calls).toEqual([]);
      } finally { await h.cleanup(); }
    },
  );

  it('serves every listed topic on demand, tailored to the active browser', async () => {
    let backend: 'external' | 'user-browser' = 'external';
    const h = await scripted(() => undefined, { getBackendKind: () => backend });
    try {
      const { body: index } = await listTools(h.client, {});
      for (const topic of Object.keys(index.topics)) {
        const { body } = await listTools(h.client, { topic });
        expect(body).toMatchObject({ ok: true, topic });
        expect(body.rules['browser-workflow'].trim().length).toBeGreaterThan(80);
        expect(body.rules['browser-workflow']).not.toContain('<!--');
      }
      expect((await listTools(h.client, { topic: 'proxy' })).body.rules['browser-workflow']).toContain('proxyAllowedHostnames');
      backend = 'user-browser';
      const proxy = (await listTools(h.client, { topic: 'proxy' })).body.rules['browser-workflow'];
      expect(proxy).not.toContain('proxyAllowedHostnames');
      expect(proxy).toContain('external');
      const upload = (await listTools(h.client, { topic: 'upload' })).body.rules['browser-workflow'];
      expect(upload).toContain('1 GB');
      expect(upload).toContain('UPLOAD_PATH_NOT_ALLOWED');
      expect(upload).toContain('仅侧边栏支持');
      const unknown = await listTools(h.client, { name: 'navigate' });
      expect(unknown.isError).toBe(true);
      expect(unknown.body).toMatchObject({ ok: false, errorCode: 'UNKNOWN_TOOL', data: { available: ['browser'] } });
    } finally { await h.cleanup(); }
  });

  it('moves a flat extract selector and limit into the spec instead of silently returning one record', async () => {
    const h = await scripted(() => ({ data: { result: { ok: true, count: 0, records: [] } } }));
    const sent = () => (h.calls.at(-1)!.request as { domRead: { extract: unknown } }).domRead.extract;
    try {
      expect((await h.invoke({ action: 'extract', targetId: 't1', selector: 'article', limit: 14, fields: { title: 'h2' } })).isError).toBe(false);
      expect(sent()).toEqual({ fields: { title: 'h2' }, from: 'article', limit: 14, multiple: true });
      await h.invoke({ action: 'extract', targetId: 't1', itemSelector: 'li', list: true, fields: { name: 'a' } });
      expect(sent()).toEqual({ fields: { name: 'a' }, from: 'li', multiple: true });
      await h.invoke({ action: 'extract', targetId: 't1', selector: 'main', limit: 3, extract: { fields: { name: 'a' } } });
      expect(sent()).toEqual({ fields: { name: 'a' }, from: 'main', limit: 3, multiple: true });
      await h.invoke({ action: 'extract', targetId: 't1', selector: 'main', fields: { name: 'a' } });
      expect(sent()).toEqual({ fields: { name: 'a' }, from: 'main' });
    } finally { await h.cleanup(); }
  });

  it.each([
    ['from', 'from', { from: 'aside' }],
    ['selector', 'from', { selector: 'aside' }],
    ['itemSelector', 'from', { itemSelector: 'li' }],
    ['limit', 'limit', { limit: 3 }],
    ['fields', 'fields', { fields: { name: 'p' } }],
    ['multiple', 'multiple', { multiple: false }],
    ['list', 'multiple', { list: false }],
  ] as const)('points out duplicate extract parameter %s without dispatching', async (key, field, flat) => {
    const h = await scripted(() => undefined);
    try {
      const conflict = await h.invoke({ action: 'extract', targetId: 't1', ...flat,
        extract: { from: 'main', fields: { name: 'a' }, limit: 5, multiple: true } });
      expect(conflict.isError).toBe(true);
      expect(conflict.body).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', data: {
        validation_errors: [{ path: ['extract', field], message: `外层 ${key} 与已指定的 extract.${field} 冲突,请只保留一处` }],
      } });
      expect(h.calls).toHaveLength(0);
    } finally { await h.cleanup(); }
  });

  it('rejects conflicting flat extract aliases in a batch before any step dispatches', async () => {
    const h = await scripted(() => undefined);
    try {
      const conflict = await h.invoke({ action: 'batch', targetId: 't1', steps: [
        { action: 'tabs' }, { action: 'extract', from: 'main', itemSelector: 'li', fields: { name: 'a' } },
      ] });
      expect(conflict.isError).toBe(true);
      expect(conflict.body.message).toContain('steps[1]');
      expect(conflict.body.message).toContain('itemSelector 与已指定的 extract.from 冲突');
      expect(conflict.body.message).toContain('整批未执行');
      expect(h.calls).toHaveLength(0);
    } finally { await h.cleanup(); }
  });

  it.each(['snapshot', 'act', 'batch'])('bounds the returned AI tree when the backend ignores limit (%s)', async action => {
    const first = '- button "Next" [ref=e1]';
    const refs = { e1: { role: 'button', name: 'Next' }, e2: { role: 'button', name: 'Back' } };
    const h = await scripted(request => request.action === 'snapshot'
      ? { data: { format: 'ai', snapshot: first + '\n- button "Back" [ref=e2]', refs, stats: { lines: 2 } } }
      : undefined);
    try {
      const request = { kind: 'scroll' };
      const { body } = await h.invoke({ targetId: 't1', action, ...(action === 'snapshot'
        ? { limit: 1 }
        : { afterSnapshot: { limit: 1 }, ...(action === 'batch' ? { steps: [{ action: 'act', request }] } : { request }) }) });
      const result = action === 'snapshot' ? body : (action === 'batch' ? body.steps[0] : body).afterSnapshot;
      expect(result.data.snapshot).toBe(first);
      expect(result.data.refs).toEqual({ e1: refs.e1 });
      expect(result.data.truncated).toBe(true);
      expect(result.data.stats).toBeUndefined();
    } finally { await h.cleanup(); }
  });

  it('accepts snapshot options inside afterSnapshot and forwards them to the post-action snapshot', async () => {
    const h = await scripted(() => undefined);
    try {
      const { isError } = await h.invoke({ action: 'act', targetId: 't1', request: { kind: 'click', ref: 'e1' },
        afterSnapshot: { compact: false, refs: 'role', limit: 50, selector: 'main' } });
      expect(isError).toBe(false);
      expect(h.calls.find((request) => request.action === 'snapshot')).toMatchObject({ compact: false, refs: 'role', limit: 50, selector: 'main' });
    } finally { await h.cleanup(); }
  });

  it('hands an outer batch afterSnapshot to a last step that supports it, and explains when it cannot', async () => {
    const h = await scripted(() => undefined);
    try {
      const { isError, body } = await h.invoke({ action: 'batch', targetId: 't1', afterSnapshot: { maxChars: 500 }, steps: [
        { action: 'act', request: { kind: 'type', ref: 'e1', text: 'Ada' } },
        { action: 'act', request: { kind: 'click', ref: 'e2' } },
      ] });
      expect(isError).toBe(false);
      expect(body.steps[1].afterSnapshot).toMatchObject({ ok: true });
      expect(h.calls.filter((request) => request.action === 'snapshot')).toEqual([expect.objectContaining({ targetId: 't1', maxChars: 500 })]);
      for (const steps of [
        [{ action: 'act', request: { kind: 'click', ref: 'e2' } }, { action: 'extract', extract: { fields: { t: 'h1' } } }],
        [{ action: 'act', request: { kind: 'click', ref: 'e2' }, afterSnapshot: {} }],
      ]) {
        const before = h.calls.length;
        const refused = await h.invoke({ action: 'batch', targetId: 't1', afterSnapshot: {}, steps });
        expect(refused.isError).toBe(true);
        expect(refused.body.message).toContain('最后一步');
        expect(h.calls).toHaveLength(before);
      }
    } finally { await h.cleanup(); }
  });

  it('accepts expression for evaluate and list_tabs for tabs instead of rejecting the call', async () => {
    const h = await scripted(() => ({ data: { tabs: [] } }));
    try {
      expect((await h.invoke({ action: 'act', targetId: 't1', request: { kind: 'evaluate', expression: 'document.title' } })).isError).toBe(false);
      expect(h.calls[0]).toMatchObject({ action: 'act', request: { kind: 'evaluate', fn: 'document.title' } });
      expect((h.calls[0].request as Record<string, unknown>).expression).toBeUndefined();
      for (const action of ['list_tabs', 'list']) {
        const { isError, body } = await h.invoke({ action });
        expect(isError).toBe(false);
        expect(body.action).toBe('tabs');
      }
    } finally { await h.cleanup(); }
  });

  it('accepts all tabs aliases in a batch without requiring a target tab', async () => {
    const h = await scripted(() => ({ data: { tabs: [] } }));
    try {
      const { isError, body } = await h.invoke({ action: 'batch', steps: [
        { action: 'list' }, { action: 'list_tabs' }, { action: 'listTabs' },
      ] });
      expect(isError).toBe(false);
      expect(body.completed).toBe(3);
      expect(body.steps.map((step: { action: string }) => step.action)).toEqual(['tabs', 'tabs', 'tabs']);
      expect(h.calls.map(call => call.action)).toEqual(['tabs', 'tabs', 'tabs']);
    } finally { await h.cleanup(); }
  });

  it('sends a script-free scroll to the browser and rejects ambiguous or empty distances before dispatch', async () => {
    const h = await scripted(() => undefined, { backendCapabilities: () => ({ evaluate: false }) });
    try {
      const { isError } = await h.invoke({ action: 'act', targetId: 't1', request: { kind: 'scroll', direction: 'up', pixels: 300, ref: 'e4' } });
      expect(isError).toBe(false);
      expect(h.calls[0]).toMatchObject({ action: 'act', targetId: 't1', request: { kind: 'scroll', direction: 'up', pixels: 300, ref: 'e4' } });
      for (const args of [
        { request: { kind: 'scroll', direction: 'down', deltaY: 100 } },
        { request: { kind: 'scroll', deltaX: 0, deltaY: 0 } },
        { request: { kind: 'scroll', deltaY: 20_001 } },
        { request: { kind: 'scroll', query: { role: 'list' } } },
        { request: { kind: 'scroll' }, frame: 'f1' },
      ]) {
        const refused = await h.invoke({ action: 'act', targetId: 't1', ...args });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.body)).toMatch(/scroll|deltaY/);
      }
      expect(h.calls).toHaveLength(1);
    } finally { await h.cleanup(); }
  });

  it('reports the failed step error code at the top of a batch result', async () => {
    const h = await scripted((request) => (request.request as { kind?: string } | undefined)?.kind === 'click'
      ? { ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', message: 'STALE_REF: take a new snapshot', data: { error: 'STALE_REF' } }
      : undefined);
    try {
      const { body } = await h.invoke({ action: 'batch', targetId: 't1', steps: [
        { action: 'act', request: { kind: 'type', ref: 'e1', text: 'Ada' } },
        { action: 'act', request: { kind: 'click', ref: 'e2' } },
      ] });
      expect(body).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', failedStep: 1 });
      expect(body.steps[1].data.error).toBe('STALE_REF');
    } finally { await h.cleanup(); }
  });

  it('keeps the browser error code and reason when every read fails', async () => {
    const failure = { ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', message: 'ADDRESS_UNVERIFIED: See reason.',
      data: { error: 'ADDRESS_UNVERIFIED', reason: 'the tab now shows another address', cause: 'PAGE_UNAVAILABLE' } };
    const opened = await scripted((request) => request.action === 'open' ? failure : undefined);
    try {
      const { isError, body } = await opened.invoke({ action: 'read', url: 'https://a.test/' });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
        data: { error: 'ADDRESS_UNVERIFIED', reason: 'the tab now shows another address', cause: 'PAGE_UNAVAILABLE' } });
      expect(body.pages[0]).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', error: 'ADDRESS_UNVERIFIED',
        reason: 'the tab now shows another address' });
    } finally { await opened.cleanup(); }
    const reading = await scripted((request) => {
      if (!isPageText(request)) return undefined;
      const spec = (request.request as { domRead: { text: { maxChars?: number } } }).domRead.text;
      return spec.maxChars === 200 ? pageText('https://a.test/', 'complete', 'Probe text') : failure;
    });
    try {
      const { isError, body } = await reading.invoke({ action: 'read', targetId: 't1' });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', data: { error: 'ADDRESS_UNVERIFIED' } });
      expect(body.pages[0]).toMatchObject({
        ok: false, targetId: 't1', error: 'ADDRESS_UNVERIFIED', reason: 'the tab now shows another address', cause: 'PAGE_UNAVAILABLE',
      });
    } finally { await reading.cleanup(); }
  });
});

describe('browser action: render (stateless offscreen screenshot)', () => {
  async function invokeRaw(
    h: Awaited<ReturnType<typeof makeHarness>>,
    args: Record<string, unknown>,
  ) {
    const res = await h.client.callTool({ name: 'call_tool', arguments: { name: 'browser', args } });
    const blocks = res.content as Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    >;
    const textBlock = blocks.find((b): b is { type: 'text'; text: string } => b.type === 'text');
    const images = blocks.filter(
      (b): b is { type: 'image'; data: string; mimeType: string } => b.type === 'image',
    );
    return {
      isError: res.isError === true,
      body: textBlock ? JSON.parse(textBlock.text) : null,
      images,
    };
  }

  it('inlines local assets from htmlPath, works regardless of user-browser backend, and never invokes getRuntime', async () => {
    const workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-render-'));
    try {
      await fs.writeFile(path.join(workdir, 'theme.css'), 'body { color: #111; }', 'utf8');
      await fs.writeFile(
        path.join(workdir, 'index.html'),
        '<!doctype html><html><head><link rel="stylesheet" href="./theme.css"></head><body><h1>Hi</h1><img src="https://cdn.example.test/x.png"></body></html>',
        'utf8',
      );

      let capturedInput: unknown;
      const h = await makeHarness({
        getBackendKind: () => 'user-browser',
        getRuntime: () => {
          throw new Error('render must never call getRuntime()');
        },
        getSessionContext: () => ({ agentKind: 'claude-code', workingDir: workdir }),
        renderHtmlScreenshot: async (input) => {
          capturedInput = input;
          return {
            shots: [
              {
                buffer: Buffer.from('png-ok'),
                mimeType: 'image/png',
                width: 1280,
                height: 800,
                deviceScaleFactor: 1,
              },
            ],
            fontsReady: true,
            blockedRequests: 1,
          };
        },
      });
      try {
        const res = await invokeRaw(h, { action: 'render', htmlPath: 'index.html' });
        expect(res.isError).toBe(false);
        expect(res.body).toMatchObject({
          ok: true,
          action: 'render',
          fontsReady: true,
          blockedRequests: 1,
          shots: [{ index: 0, mimeType: 'image/png', width: 1280, height: 800, deviceScaleFactor: 1 }],
        });
        expect(res.body.warning).toContain('拦截了 1 条');
        expect(res.images).toHaveLength(1);
        expect(Buffer.from(res.images[0]!.data, 'base64').toString('utf8')).toBe('png-ok');

        const sent = capturedInput as { source: { kind: string; htmlBytes: Buffer } };
        expect(sent.source.kind).toBe('html');
        const html = sent.source.htmlBytes.toString('utf8');
        expect(html).toContain(
          `data:text/css;base64,${Buffer.from('body { color: #111; }', 'utf8').toString('base64')}`,
        );
        expect(html).toContain('https://cdn.example.test/x.png');
      } finally {
        await h.cleanup();
      }
    } finally {
      await fs.rm(workdir, { recursive: true, force: true });
    }
  });

  it('rejects non-loopback/file/credentialed URLs, htmlPath traversal, and file:// references inside HTML', async () => {
    const workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-render-sec-'));
    try {
      await fs.writeFile(
        path.join(workdir, 'bad.html'),
        '<html><body><img src="file:///etc/passwd"></body></html>',
        'utf8',
      );
      let renderCalled = 0;
      const h = await makeHarness({
        getSessionContext: () => ({ agentKind: 'claude-code', workingDir: workdir }),
        renderHtmlScreenshot: async () => {
          renderCalled += 1;
          return {
            shots: [{ buffer: Buffer.from('ok'), mimeType: 'image/png', width: 100, height: 100, deviceScaleFactor: 1 }],
            fontsReady: true,
            blockedRequests: 0,
          };
        },
      });
      try {
        for (const args of [
          { action: 'render', url: 'https://example.com/' },
          { action: 'render', url: 'file:///tmp/page.html' },
          { action: 'render', url: 'http://user:pass@127.0.0.1:3000/' },
          { action: 'render', url: 'http://192.168.1.5:3000/' },
          { action: 'render', htmlPath: '../outside.html' },
          { action: 'render', htmlPath: 'bad.html' },
          { action: 'render', html: '<img src="file:///etc/passwd">' },
          { action: 'render', html: '<p>a</p>', url: 'http://127.0.0.1:3000/' },
          { action: 'render' },
        ]) {
          const res = await invokeRaw(h, args);
          expect(res.isError).toBe(true);
        }
        expect(renderCalled).toBe(0);

        for (const url of ['http://127.0.0.1:3000/', 'http://localhost:5173/app', 'http://[::1]:8080/']) {
          const res = await invokeRaw(h, { action: 'render', url });
          expect(res.isError).toBe(false);
        }
        expect(renderCalled).toBe(3);
      } finally {
        await h.cleanup();
      }
    } finally {
      await fs.rm(workdir, { recursive: true, force: true });
    }
  });

  it.each(['file', 'inline with workdir', 'inline without workdir'] as const)(
    'rejects external script sources before rendering %s HTML and suggests a loopback preview',
    async (inputKind) => {
      const workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-render-script-'));
      const renderHtmlScreenshot = vi.fn(async () => {
        throw new Error('must reject external scripts before invoking the renderer');
      });
      const h = await makeHarness({
        getSessionContext: inputKind === 'inline without workdir'
          ? undefined
          : () => ({ agentKind: 'claude-code', workingDir: workdir }),
        renderHtmlScreenshot,
      });
      try {
        for (const html of [
          '<ScRiPt type="module"\nSrC = ./app.js></ScRiPt>',
          '<script defer src="https://cdn.example.test/app.js"></script>',
        ]) {
          if (inputKind === 'file') await fs.writeFile(path.join(workdir, 'index.html'), html);
          const res = await invokeRaw(h, {
            action: 'render',
            ...(inputKind === 'file' ? { htmlPath: 'index.html' } : { html }),
          });
          expect(res.isError).toBe(true);
          expect(res.images).toHaveLength(0);
          expect(res.body).toMatchObject({ errorCode: 'PATH_NOT_ALLOWED' });
          expect(res.body.message).toContain('<script src>');
          expect(res.body.message).toContain('本机 HTTP 预览');
          expect(res.body.message).toContain('http://127.0.0.1:');
          expect(res.body.message).toContain('url');
        }
        expect(renderHtmlScreenshot).not.toHaveBeenCalled();
      } finally {
        await h.cleanup();
        await fs.rm(workdir, { recursive: true, force: true });
      }
    },
  );

  it('passes inline scripts and inert script-like markup through to the renderer', async () => {
    const html = [
      '<!-- <script src="comment.js"></script> -->',
      '<template><script src="template.js"></script></template>',
      '<textarea><script src="text.js"></script></textarea>',
      '<script data-note="src=example.js > inline">const markup = \'<script src="string.js">\';</script>',
    ].join('');
    const h = await makeHarness({
      renderHtmlScreenshot: async (input) => {
        expect(input.source.kind).toBe('html');
        if (input.source.kind === 'html') expect(Buffer.from(input.source.htmlBytes).toString('utf8')).toBe(html);
        return {
          shots: [{ buffer: Buffer.from('ok'), mimeType: 'image/png', width: 100, height: 100, deviceScaleFactor: 1 }],
          fontsReady: true,
          blockedRequests: 0,
        };
      },
    });
    try {
      expect((await invokeRaw(h, { action: 'render', html })).isError).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it('supports multi-shot outPath writes, duplicate/extension checks, and inline compression while saving uncompressed bytes', async () => {
    const workdir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-render-out-')));
    try {
      const writes = new Map<string, Buffer>();
      const bigBytes = Buffer.alloc(INLINE_IMAGE_TARGET_BYTES + 2048, 0x41);
      const h = await makeHarness({
        getSessionContext: () => ({ agentKind: 'claude-code', workingDir: workdir }),
        writeRenderOutput: async ({ path: absPath, data }) => {
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, data);
          writes.set(absPath, Buffer.from(data));
        },
        compressInlineImage: async (_buf, _mime) => ({
          buffer: Buffer.from('small-jpeg'),
          mime: 'image/jpeg',
        }),
        renderHtmlScreenshot: async (input) => ({
          shots: input.shots.map((spec) => ({
            ...(spec.name ? { name: spec.name } : {}),
            buffer: spec.type === 'png' ? bigBytes : Buffer.from('jpg-ok'),
            mimeType: spec.type === 'jpeg' ? 'image/jpeg' : 'image/png',
            width: Math.round(spec.viewport.width * spec.deviceScaleFactor),
            height: Math.round(spec.viewport.height * spec.deviceScaleFactor),
            deviceScaleFactor: spec.deviceScaleFactor,
          })),
          fontsReady: true,
          blockedRequests: 0,
        }),
      });
      try {
        expect(
          (await invokeRaw(h, { action: 'render', html: '<p>x</p>', type: 'jpeg', outPath: 'a.png' })).isError,
        ).toBe(true);
        expect(
          (await invokeRaw(h, {
            action: 'render',
            html: '<p>x</p>',
            shots: [{ outPath: 'same.png' }, { outPath: 'same.png' }],
          })).isError,
        ).toBe(true);

        const ok = await invokeRaw(h, {
          action: 'render',
          html: '<p>hi</p>',
          shots: [
            { name: 'desktop', viewport: { width: 1280, height: 800 }, outPath: 'shots/desktop.png' },
            { name: 'mobile', viewport: { width: 390, height: 844 }, type: 'jpeg', outPath: 'shots/mobile.jpg' },
          ],
        });
        expect(ok.isError).toBe(false);
        expect(ok.images).toHaveLength(2);
        expect(ok.images[0]).toMatchObject({ mimeType: 'image/jpeg' });
        expect(ok.body.shots[0]).toMatchObject({
          name: 'desktop',
          mimeType: 'image/jpeg',
          originalBytes: bigBytes.byteLength,
        });
        const desktopAbs = path.join(workdir, 'shots', 'desktop.png');
        expect(writes.get(desktopAbs)?.byteLength).toBe(bigBytes.byteLength);

        const noOverwrite = await invokeRaw(h, {
          action: 'render',
          html: '<p>hi</p>',
          outPath: 'shots/desktop.png',
        });
        expect(noOverwrite.isError).toBe(true);
      } finally {
        await h.cleanup();
      }
    } finally {
      await fs.rm(workdir, { recursive: true, force: true });
    }
  });

  it('validates all inline shots before writing any outPath and reports earlier savedShots on write failure', async () => {
    const workdir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-render-atomic-')));
    try {
      const writes: string[] = [];
      const bigBytes = Buffer.alloc(INLINE_IMAGE_TARGET_BYTES + 2048, 0x42);
      let secondShotOversized = true;
      let failSecondWrite = false;

      const h = await makeHarness({
        getSessionContext: () => ({ agentKind: 'claude-code', workingDir: workdir }),
        writeRenderOutput: async ({ path: absPath, data }) => {
          if (failSecondWrite && writes.length === 1) {
            throw new Error('disk full');
          }
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, data);
          writes.push(absPath);
        },
        renderHtmlScreenshot: async () => ({
          shots: [
            { buffer: Buffer.from('first-ok'), mimeType: 'image/png', width: 400, height: 300, deviceScaleFactor: 1 },
            {
              buffer: secondShotOversized ? bigBytes : Buffer.from('second-ok'),
              mimeType: 'image/png',
              width: 400,
              height: 300,
              deviceScaleFactor: 1,
            },
          ],
          fontsReady: true,
          blockedRequests: 0,
        }),
      });
      try {
        const failed = await invokeRaw(h, {
          action: 'render',
          html: '<p>hi</p>',
          shots: [{ outPath: 'a.png' }, { outPath: 'b.png' }],
        });
        expect(failed.isError).toBe(true);
        expect(failed.body.errorCode).toBe('BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE');
        expect(writes).toEqual([]);

        secondShotOversized = false;
        const retried = await invokeRaw(h, {
          action: 'render',
          html: '<p>hi</p>',
          shots: [{ outPath: 'a.png' }, { outPath: 'b.png' }],
        });
        expect(retried.isError).toBe(false);
        expect(writes).toHaveLength(2);

        writes.length = 0;
        failSecondWrite = true;
        const writeErr = await invokeRaw(h, {
          action: 'render',
          html: '<p>hi</p>',
          shots: [{ outPath: 'c.png' }, { outPath: 'd.png' }],
        });
        expect(writeErr.isError).toBe(true);
        expect(writeErr.body.errorCode).toBe('BROWSER_RENDER_FAILED');
        expect(writeErr.body.savedShots).toEqual([
          expect.objectContaining({
            index: 0,
            saved: expect.objectContaining({ relativePath: 'c.png' }),
          }),
        ]);
      } finally {
        await h.cleanup();
      }
    } finally {
      await fs.rm(workdir, { recursive: true, force: true });
    }
  });

  it('forbids render inside batch, rejects render-only args on other actions, and advertises render in guidance', async () => {
    const h = await makeHarness();
    try {
      const tools = await h.client.listTools();
      const callToolDesc = tools.tools.find((t) => t.name === 'call_tool')?.description ?? '';
      expect(callToolDesc).toContain('action:"render"');

      const rules = JSON.parse(
        ((await h.client.callTool({ name: 'list_tools', arguments: { category: 'browser' } }))
          .content as Array<{ text: string }>)[0]!.text,
      ).rules['browser-workflow'] as string;
      expect(rules).toContain('action: "render"');

      const batchRes = await invokeRaw(h, {
        action: 'batch',
        steps: [{ action: 'render', html: '<p>x</p>' }],
      });
      expect(batchRes.isError).toBe(true);

      const leaked = await invokeRaw(h, {
        action: 'status',
        htmlPath: 'index.html',
      });
      expect(leaked.isError).toBe(true);
    } finally {
      await h.cleanup();
    }
  });
});
