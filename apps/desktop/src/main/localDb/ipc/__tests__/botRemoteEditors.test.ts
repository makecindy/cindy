import { describe, expect, it, vi } from 'vitest';
import { createBotRemoteEditors, type BotRemoteEditorDeps } from '../botRemoteEditors.js';
import { createBotRemoteSettingsResource } from '../botRemoteSettingsResource.js';
import { RemoteResourceRegistryError } from '../../../device-link/remoteResourceRegistry.js';
import { __testing as wrapper } from '../../../device-link/remoteResourcesCore.js';
import { createIpcError } from '../../../../shared/ipc-errors.js';
import type { BotMemoryDetail } from '../../../../shared/botMemory.js';
import type { BotSkillDetail } from '../../../../shared/botSkill.js';

function fixture(now?: () => number) {
  let owner = 'a';
  const source = { id: 'bot-a', name: 'Cindy', description: '', avatar: '', avatarColor: '', status: 'active', canonicalSessionId: 'main-a', lastMessagePreview: null, lastMessageAt: null, lastMessageRole: null, needsAttention: false, hiddenAt: null, pinnedAt: null, activityAt: 1, currentVersion: 3, updatedAt: 1 };
  const settings = { source, identity: '', userContext: '', memory: true, permissions: 'auto', modelChain: [], followsDefault: true, skills: ['existing'], connections: [], toolsets: [] };
  let skill: BotSkillDetail = { slug: 'learned', name: '写简报', description: '写简报时使用', body: '保留准确来源。', updatedAt: '1' };
  const catalog = [{ id: 'existing', name: 'Existing', description: 'A skill', available: false, joined: true }, { id: 'new', name: 'New', description: 'Available skill', available: true, joined: false }];
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 8, 1, 0, 0, clock++)).toISOString();
  const memories = new Map<string, BotMemoryDetail>([
    ['user_coffee.md', { filename: 'user_coffee.md', type: 'user', title: '喝咖啡', body: '早上喝美式，不加糖。', updatedAt: stamp() }],
    ['feedback_short.md', { filename: 'feedback_short.md', type: 'feedback', title: '简短回复', body: '回复先给结论。'.repeat(40), updatedAt: stamp() }],
    ['feedback_sources.md', { filename: 'feedback_sources.md', type: 'feedback', title: '注明来源', body: '引用要带链接。', updatedAt: stamp() }],
  ]);
  const gone = () => createIpcError('NOT_FOUND', 'Memory not found');
  const changed = () => createIpcError('PRECONDITION_FAILED', 'bot-memory-changed');
  const memory: BotRemoteEditorDeps['memory'] = {
    list: vi.fn(async (_botId: string, query?: string) => [...memories.values()]
      .filter(item => !query || item.title.includes(query) || item.body.includes(query))
      .map(({ body, ...item }) => ({ ...item, preview: body }))),
    read: vi.fn(async (_botId: string, filename: string) => { const item = memories.get(filename); if (!item) throw gone(); return { ...item }; }),
    update: vi.fn(async input => {
      const item = memories.get(input.filename); if (!item) throw gone(); if (item.updatedAt !== input.expectedUpdatedAt) throw changed();
      const next = { ...item, title: input.title, body: input.body, updatedAt: stamp() }; memories.set(input.filename, next); return next;
    }),
    delete: vi.fn(async input => {
      const item = memories.get(input.filename); if (!item) throw gone(); if (item.updatedAt !== input.expectedUpdatedAt) throw changed();
      memories.delete(input.filename);
    }),
  };
  const deps: BotRemoteEditorDeps = {
    owner: () => owner, assertOwner: captured => { if (captured !== owner) throw Error('OWNER_CHANGED'); },
    read: vi.fn(async () => settings), update: vi.fn(async () => { source.currentVersion++; }),
    modelDefaults: vi.fn(async () => []),
    create: vi.fn(async () => {}), avatar: vi.fn(async () => {}),
    skills: vi.fn(async () => [skill]), skill: vi.fn(async () => skill), saveSkill: vi.fn(async (_bot, value) => { skill = value; }),
    removeSkill: vi.fn(async () => {}), capabilities: vi.fn(async () => catalog), memory,
    setSkillEnabled: vi.fn(async (_bot: string, _slug: string, enabled: boolean) => { skill = { ...skill, enabled }; }),
    coreGuide: vi.fn(() => '## teammate-guide'),
  };
  const host = createBotRemoteSettingsResource({ ...deps, now, lifecycle: vi.fn(async () => ({})) });
  const get = createBotRemoteEditors(deps, host.bindResource);
  const context = { controllerDeviceId: 'phone' };
  const client = { protocolVersion: 1, primitives: ['form'] };
  const resource = (id: string) => get(context, id, 'zh-CN');
  const send = (resource: Awaited<ReturnType<typeof get>>, input: Record<string, unknown>, index = 0) => host.invoke(context, { collectionId: 'teammates', resourceRef: resource.ref, actionId: resource.actions![index].id, input, client });
  const entries = (resource: Awaited<ReturnType<typeof get>>, id?: string) => ((id ? resource.blocks!.find(block => block.id === id)! : resource.blocks![0]).data as { entries: Array<{ id: string; resourceId: string; subtitle?: unknown }> }).entries;
  const teammateWrites = (filename: string) => { memories.set(filename, { ...memories.get(filename)!, body: '伙伴刚写入的新内容。', updatedAt: stamp() }); };
  return { resource, get, context, send, entries, deps, settings, catalog, memories, teammateWrites, changeSkill: () => { skill = { ...skill, body: '在电脑上修改后的正文。' }; }, owner: (next: string) => { owner = next; } };
}
describe('portable teammate editors', () => {
  it('accepts one explicit creation model without changing the default or losing intent identity', async () => {
    const f = fixture();
    const route = { harness: 'pi', model: 'available', providerId: 'provider', effort: '', fastMode: false };
    const input = { name: 'Nova', avatarImageBase64: 'aGVsbG8=', requestId: 'model-intent-12345678', modelChain: JSON.stringify([route]) };
    await f.send(await f.resource('create'), input);
    expect(f.deps.create).toHaveBeenCalledWith(expect.objectContaining({ capabilities: { modelChainOverride: [route] } }));
    expect(f.deps.update).not.toHaveBeenCalled();
    await expect(f.send(await f.resource('create'), { ...input, modelChain: '[]' })).rejects.toThrow();
    await f.send(await f.resource('create'), { ...input, modelChain: JSON.stringify([route, { ...route, model: 'backup' }]) });
    expect(f.deps.create).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: { modelChainOverride: [route] } }));
    const six = Array.from({ length: 6 }, (_, index) => ({ ...route, model: `m${index}` }));
    await expect(f.send(await f.resource('create'), { ...input, modelChain: JSON.stringify(six) })).rejects.toThrow();
  });

  it('keeps the same durable create identity across a lost ACK, but separates paired controllers and owners', async () => {
    const f = fixture(); const input = { name: '小助手', avatarImageBase64: 'aGVsbG8=', requestId: 'same-intent-12345678' };
    await f.send(await f.resource('create'), input); await f.send(await f.resource('create'), input);
    const calls = vi.mocked(f.deps.create).mock.calls;
    expect(calls[0][0]).toEqual(calls[1][0]);
    expect(calls[0][0]).toMatchObject({ name: '小助手', locale: 'zh-CN' });
    f.owner('b'); await f.send(await f.resource('create'), input);
    expect(vi.mocked(f.deps.create).mock.calls[2][0].id).not.toBe(calls[0][0].id);
  });
  it('rejects hidden create fields, empty names and missing intent identity', async () => {
    const f = fixture();
    for (const input of [{ name: '', requestId: 'same-intent-12345678', avatarImageBase64: 'x' }, { name: 'Cindy', avatarImageBase64: 'x' }, { name: 'Cindy', requestId: 'same-intent-12345678', avatarImageBase64: 'x', permissions: 'trusted' }])
      await expect(f.send(await f.resource('create'), input)).rejects.toThrow();
    expect(f.deps.create).not.toHaveBeenCalled();
  });
  it('opens learned skill content, patches just edited fields and preserves its stable slug', async () => {
    const f = fixture(); const shelf = await f.resource('settings:bot-a/skills');
    const detail = await f.resource(f.entries(shelf, 'skills')[0].resourceId);
    expect(detail.actions![1]).toMatchObject({ tone: 'destructive', confirmation: expect.any(Object) });
    await f.send(detail, { body: '新的写作步骤。' });
    expect(f.deps.saveSkill).toHaveBeenCalledWith('bot-a', expect.objectContaining({ slug: 'learned', name: '写简报', description: '写简报时使用', body: '新的写作步骤。' }));
  });
  it('keeps oversized skill content read-only, labels the bounded preview and offers only the on/off switch', async () => {
    const f = fixture(); const body = '完整内容'.repeat(5_000);
    vi.mocked(f.deps.skill).mockResolvedValue({ slug: 'learned', name: 'Large', description: '', body, updatedAt: '1' });
    const detail = await f.resource('settings:bot-a/skills/learned');
    expect(detail.actions!.map(action => action.fields?.map(field => field.id))).toEqual([['enabled']]);
    expect(detail.blocks![0].fallbackMarkdown).toContain('仅预览部分内容');
    expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(55_000);
    await expect(f.send(detail, { body: 'clipped' })).rejects.toThrow();
    expect(f.deps.saveSkill).not.toHaveBeenCalled();
    await f.send(await f.resource('settings:bot-a/skills/learned'), { enabled: false });
    expect(f.deps.setSkillEnabled).toHaveBeenCalledExactlyOnceWith('bot-a', 'learned', false);
    vi.mocked(f.deps.skill).mockResolvedValue({ slug: 'learned', name: 'Huge', description: '', body: 'x'.repeat(70 * 1024), updatedAt: '1' });
    expect((await f.resource('settings:bot-a/skills/learned')).actions![0].disabled).toBe(false);
  });
  it('does not overwrite a skill changed by another writer or delete after that conflict', async () => {
    const f = fixture(); const detail = await f.resource('settings:bot-a/skills/learned'); f.changeSkill();
    await expect(f.send(detail, { body: 'stale' })).rejects.toThrow();
    await expect(f.send(detail, {}, 1)).rejects.toThrow();
    expect(f.deps.saveSkill).not.toHaveBeenCalled(); expect(f.deps.removeSkill).not.toHaveBeenCalled();
  });
  it('deletes only the selected personal skill through its owner service', async () => {
    const f = fixture(); await f.send(await f.resource('settings:bot-a/skills/learned'), {}, 1);
    expect(f.deps.removeSkill).toHaveBeenCalledWith('bot-a', 'learned');
  });
  it('keeps unavailable selected references removable and changes only the requested category', async () => {
    const f = fixture(); const list = await f.resource('settings:bot-a/connections/skill');
    const detail = await f.resource(f.entries(list)[0].resourceId);
    await f.send(detail, { joined: false });
    expect(f.deps.update).toHaveBeenCalledWith({ id: 'bot-a', capabilities: { skills: [], skillMode: 'allowlist' } }, 3);
    expect(f.deps.removeSkill).not.toHaveBeenCalled();
  });
  it('reports inherited official skills without offering a per-teammate override', async () => {
    const f = fixture();
    vi.mocked(f.deps.capabilities).mockResolvedValue([
      { id: 'pr', name: 'pr', description: 'Pull requests', available: true, joined: true, cindyOfficial: true },
    ]);
    const list = await f.resource('settings:bot-a/connections/skill');
    const detail = await f.resource(f.entries(list)[0].resourceId);
    expect(detail.actions![0].disabled).toBe(true);
    expect(detail.blocks![0].fallbackMarkdown).toContain('Cindy');
    await expect(f.send(detail, { joined: false })).rejects.toThrow();
    expect(f.deps.update).not.toHaveBeenCalled();
  });
  it('rejects a stale capability selection and arbitrary resource paths', async () => {
    const f = fixture(); const list = await f.resource('settings:bot-a/connections/skill');
    const detail = await f.resource(f.entries(list)[1].resourceId); f.settings.source.currentVersion++;
    await expect(f.send(detail, { joined: true })).rejects.toThrow();
    for (const id of ['settings:bot-a/skills/../../secret', 'settings:bot-a/connections/credentials', 'settings:bot-a/unknown', 'settings:bot-a/follow-up']) await expect(f.resource(id)).rejects.toThrow();
    expect(f.deps.update).not.toHaveBeenCalled();
  });
  it('lists the read-only core and every learned skill, marking the ones turned off', async () => {
    const f = fixture();
    await f.deps.setSkillEnabled('bot-a', 'learned', false);
    const shelf = await f.resource('settings:bot-a/skills');
    expect(shelf.blocks!.map(block => block.id)).toEqual(['core', 'skills']);
    expect(f.entries(shelf, 'core')).toMatchObject([{ resourceId: 'settings:bot-a/skills/_core', subtitle: { translations: { 'zh-CN': '所有伙伴共用 · 始终开启 · 随 Cindy 更新' } } }]);
    expect(f.entries(shelf, 'skills')).toMatchObject([{ resourceId: 'settings:bot-a/skills/learned', subtitle: { fallback: 'Off' } }]);
    const core = await f.resource('settings:bot-a/skills/_core');
    expect(core.actions ?? []).toEqual([]);
    expect(core.blocks!.map(block => block.fallbackMarkdown)).toEqual([expect.stringContaining('了解与设置 Cindy'), '## teammate-guide']);
    for (const id of ['_memory', '_todo', '_follow', '_routine']) {
      await expect(f.resource(`settings:bot-a/skills/${id}`)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(f.deps.update).not.toHaveBeenCalled();
  });
  it('turns a learned skill off without rewriting it and back on together with an edit', async () => {
    const f = fixture();
    const detail = await f.resource('settings:bot-a/skills/learned');
    expect(detail.blocks![0].data).toMatchObject({ values: { enabled: true, body: '保留准确来源。' } });
    await f.send(detail, { enabled: false });
    expect(f.deps.setSkillEnabled).toHaveBeenLastCalledWith('bot-a', 'learned', false);
    expect(f.deps.saveSkill).not.toHaveBeenCalled();
    expect(f.entries(await f.resource('settings:bot-a/skills'), 'skills')[0].subtitle).toBeDefined();
    const off = await f.resource('settings:bot-a/skills/learned');
    expect(off.blocks![0].data).toMatchObject({ values: { enabled: false } });
    await f.send(off, { enabled: true, body: '新的步骤。' });
    expect(f.deps.saveSkill).toHaveBeenCalledWith('bot-a', expect.objectContaining({ slug: 'learned', body: '新的步骤。' }));
    expect(f.deps.setSkillEnabled).toHaveBeenLastCalledWith('bot-a', 'learned', true);
    expect(f.deps.setSkillEnabled).toHaveBeenCalledTimes(2);
  });
  it('binds avatar changes to the original profile and rejects cross-account saves', async () => {
    const f = fixture(); const panel = await f.resource('settings:bot-a/avatar'); f.owner('b');
    await expect(f.send(panel, { avatarImageBase64: 'aGVsbG8=' })).rejects.toThrow('OWNER_CHANGED');
    expect(f.deps.avatar).not.toHaveBeenCalled();
  });
});

describe('portable teammate memory pages', () => {
  type Group = { id: string; data: { count: number; entries: Array<{ id: string; title: string; subtitle: string; timestamp?: number; resourceId: string }> } };
  const groups = (resource: { blocks?: unknown[] }) => (resource.blocks as Group[]).filter(block => block.id.startsWith('memory-'));
  it('lists far more than a fixed page of memories and stays inside one device-link frame', async () => {
    const f = fixture(); f.memories.clear();
    for (let i = 0; i < 1200; i++) f.memories.set(`project_m${i}.md`, { filename: `project_m${i}.md`, type: 'project', title: `Project ${i}`, body: 'x'.repeat(140), updatedAt: new Date(Date.UTC(2026, 8, 1) + i).toISOString() });
    const [project] = groups(await f.resource('settings:bot-a/memory'));
    expect(project.data.count).toBe(1200);
    expect(project.data.entries).toHaveLength(1200);
    expect(project.data.entries.every(entry => entry.subtitle === 'x'.repeat(140))).toBe(true);
    f.memories.clear();
    for (let i = 0; i < 3000; i++) f.memories.set(`project_m${i}.md`, { filename: `project_m${i}.md`, type: 'project', title: `Project ${i}`, body: '记'.repeat(200), updatedAt: new Date(Date.UTC(2026, 8, 1) + i).toISOString() });
    const large = await f.resource('settings:bot-a/memory');
    const [bounded] = groups(large);
    expect(bounded.data.count).toBe(3000);
    expect(bounded.data.entries).toHaveLength(2000);
    expect(bounded.data.entries[0].subtitle).toBeTruthy();
    expect(bounded.data.entries.at(-1)).not.toHaveProperty('subtitle');
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(2 * 1024 * 1024);
  });
  it('groups saved memories by kind with counts and excerpts, and offers search only to declaring controllers', async () => {
    const f = fixture();
    const plain = await f.resource('settings:bot-a/memory');
    expect(groups(plain).map(group => [group.id, group.data.count])).toEqual([['memory-user', 1], ['memory-feedback', 2]]);
    expect(plain.blocks!.some(block => block.id === 'search')).toBe(false);
    const [coffee] = groups(plain)[0].data.entries;
    expect(coffee).toMatchObject({ id: 'user_coffee', title: '喝咖啡', subtitle: '早上喝美式，不加糖。', resourceId: 'settings:bot-a/memory/user_coffee' });
    expect(typeof coffee.timestamp).toBe('number');
    expect(Array.from(groups(plain)[1].data.entries[0].subtitle).length).toBeLessThanOrEqual(141);
    expect(plain.actions ?? []).toEqual([]);
    expect(JSON.stringify(plain)).not.toMatch(/filename|\.md|digest/);
    const searched = await f.get(f.context, 'settings:bot-a/memory', 'zh-CN', { query: '链接', primitives: ['form', 'search'] });
    expect(f.deps.memory.list).toHaveBeenLastCalledWith('bot-a', '链接');
    expect(searched.blocks![0]).toMatchObject({ id: 'search', primitive: 'search', data: { query: '链接' } });
    expect(groups(searched).map(group => group.data.entries.map(entry => entry.id))).toEqual([['feedback_sources']]);
    expect(searched.revision).not.toBe(plain.revision);
  });
  it('saves only against the updatedAt it was opened at and never overwrites or deletes a newer teammate write', async () => {
    const f = fixture();
    const detail = await f.resource('settings:bot-a/memory/user_coffee');
    const opened = f.memories.get('user_coffee.md')!.updatedAt;
    expect(detail.revision).toBe(opened);
    expect(detail.display).toMatchObject({ title: '喝咖啡', subtitle: { fallback: 'About you' } });
    expect(detail.blocks![0].data).toMatchObject({ values: { title: '喝咖啡', body: '早上喝美式，不加糖。' } });
    const receipt = await f.send(detail, { body: '只喝美式。' });
    expect(f.deps.memory.update).toHaveBeenCalledWith({ botId: 'bot-a', filename: 'user_coffee.md', title: '喝咖啡', body: '只喝美式。', expectedUpdatedAt: opened });
    expect(receipt.effects).toContainEqual({ kind: 'refresh-resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-a/memory' } });
    const stale = await f.resource('settings:bot-a/memory/user_coffee');
    f.teammateWrites('user_coffee.md');
    await expect(f.send(stale, { body: '手机上的旧草稿' })).rejects.toThrow();
    await expect(f.send(stale, {}, 1)).rejects.toThrow();
    expect(f.deps.memory.update).toHaveBeenCalledTimes(1);
    expect(f.deps.memory.delete).not.toHaveBeenCalled();
    expect(f.memories.get('user_coffee.md')!.body).toBe('伙伴刚写入的新内容。');
  });
  it('confirms deletion with the teammate and memory names and deletes through the service', async () => {
    const f = fixture();
    const detail = await f.resource('settings:bot-a/memory/feedback_sources');
    expect(detail.actions![1]).toMatchObject({ tone: 'destructive', confirmation: { body: { translations: { 'zh-CN': 'Cindy之后不会再参考「注明来源」。' } } } });
    const body = detail.actions![1].confirmation!.body!;
    expect(typeof body).toBe('object');
    for (const locale of ['es', 'fr', 'de', 'pt-PT', 'pt-BR']) {
      const translated = typeof body === 'object' ? body.translations?.[locale] : undefined;
      expect(translated, locale).toEqual(expect.stringContaining('Cindy'));
      expect(translated, locale).toEqual(expect.stringContaining('注明来源'));
      expect(translated, locale).not.toBe(typeof body === 'object' ? body.fallback : body);
    }
    await f.send(detail, {}, 1);
    expect(f.deps.memory.delete).toHaveBeenCalledWith({ botId: 'bot-a', filename: 'feedback_sources.md', expectedUpdatedAt: detail.revision });
    await expect(f.resource('settings:bot-a/memory/feedback_sources')).rejects.toBeInstanceOf(RemoteResourceRegistryError);
  });
  it('rejects internal kinds, traversal and fields outside the memory form before writes', async () => {
    const f = fixture();
    for (const id of ['settings:bot-a/memory/digest_x', 'settings:bot-a/memory/../secret', 'settings:bot-a/memory/user_coffee.md', 'settings:bot-a/memory/user_coffee/x', 'settings:bot-a/memory/hzzzz'])
      await expect(f.resource(id)).rejects.toThrow();
    for (const input of [{ description: 'hidden digest' }, {}, { filename: 'feedback_short.md', body: 'x' }, { body: 42 }])
      await expect(f.send(await f.resource('settings:bot-a/memory/user_coffee'), input)).rejects.toThrow();
    await expect(f.send(await f.resource('settings:bot-a/memory/user_coffee'), { confirm: true }, 1)).rejects.toThrow();
    expect(f.deps.memory.update).not.toHaveBeenCalled();
    expect(f.deps.memory.delete).not.toHaveBeenCalled();
  });
  it('keeps entries of a long teammate id addressable within the protocol id limit', async () => {
    const f = fixture(); const botId = `bot_${'x'.repeat(124)}`;
    const list = await f.resource(`settings:${botId}/memory`);
    const ids = groups(list).flatMap(group => group.data.entries.map(entry => entry.resourceId));
    expect(ids.every(id => id.length <= 160)).toBe(true);
    const hashed = ids.find(id => /\/h[a-f0-9]{12}$/.test(id));
    expect(hashed).toBeDefined();
    const detail = await f.resource(hashed!);
    expect(detail.ref.id).toBe(hashed);
    expect(f.deps.memory.read).toHaveBeenLastCalledWith(botId, expect.stringMatching(/\.md$/));
  });
  it('drops a memory read that finishes after the account changed', async () => {
    const f = fixture();
    vi.mocked(f.deps.memory.read).mockImplementationOnce(async () => { f.owner('b'); return { ...f.memories.get('user_coffee.md')! }; });
    await expect(f.resource('settings:bot-a/memory/user_coffee')).rejects.toThrow('OWNER_CHANGED');
  });
});

it('links multiple projects through settings while keeping paths private and rejecting stale or foreign saves', async () => {
  const f = fixture();
  const projects = [
    { id: 'a'.repeat(64), name: 'First', path: '/PRIVATE/first', linked: true, available: true },
    { id: 'b'.repeat(64), name: 'Second', path: '/PRIVATE/second', linked: false, available: true },
    { id: 'c'.repeat(64), name: 'Remote', path: '/PRIVATE/remote', deviceId: 'other', linked: true, available: false },
  ];
  f.deps.projects = { list: vi.fn(async () => projects.map(project => ({ ...project }))), set: vi.fn(async (_bot, id, linked) => { projects.find(p => p.id === id)!.linked = linked; }) };
  const list = await f.resource('settings:bot-a/projects');
  expect(f.entries(list)).toHaveLength(3);
  expect(JSON.stringify(list)).not.toContain('/PRIVATE');
  const id = 'settings:bot-a/projects/' + projects[1].id;
  const detail = await f.resource(id);
  expect(JSON.stringify(detail)).not.toContain('/PRIVATE');
  expect(f.deps.projects.set).not.toHaveBeenCalled();
  await f.send(detail, { linked: true });
  expect(projects.map(p => p.linked)).toEqual([true, true, true]);
  await expect(f.send(detail, { linked: false })).rejects.toThrow();
  const foreign = await f.resource(id); f.owner('other');
  await expect(f.send(foreign, { linked: false })).rejects.toThrow();
  expect(projects[1].linked).toBe(true);
  f.owner('a');
  await f.send(await f.resource(id), { linked: false });
  expect(projects.map(p => p.linked)).toEqual([true, false, true]);
});

it('distinguishes equal project paths on different devices in the list and toggle detail', async () => {
  const f = fixture();
  const projects = ['desk-a', 'desk-b'].map((deviceId, index) => ({
    id: String(index).repeat(64), name: 'app', path: '/PRIVATE/app', deviceId, linked: true, available: false,
  }));
  f.deps.projects = {
    list: async () => projects.map(project => ({ ...project })),
    set: async (_bot, id, linked) => { projects.find(project => project.id === id)!.linked = linked; },
  };
  const list = await f.resource('settings:bot-a/projects');
  expect(f.entries(list)).toMatchObject([
    { title: expect.stringContaining('desk-a') }, { title: expect.stringContaining('desk-b') },
  ]);
  const detail = await f.resource(f.entries(list)[0].resourceId);
  expect(detail.display.title).toContain('desk-a');
  expect(JSON.stringify([list, detail])).not.toContain('/PRIVATE');
  await f.send(detail, { linked: false });
  expect(projects.map(project => project.linked)).toEqual([false, true]);
});

it('lists and switches only the automations of the teammate project', async () => {
  const f = fixture();
  Object.assign(f.settings, { projectMode: true });
  const base = { cronExpr: '0 9 * * *', recurring: true, manual: false, workspaceKind: 'project', lastFiredAt: undefined, nextFireAt: undefined };
  const schedules = [
    { ...base, id: 'own', name: '早报', status: 'active', workingDir: '/home/bots/bot-a/workspace' },
    { ...base, id: 'paused', name: '周报', status: 'paused', workingDir: '/home/bots/bot-a/workspace/' },
    { ...base, id: 'other', name: '别人的', status: 'active', workingDir: '/home/bots/bot-b/workspace' },
  ];
  const set = (id: string, status: string) => { schedules.find(item => item.id === id)!.status = status; };
  f.deps.automations = {
    workspace: botId => `/home/bots/${botId}/workspace`,
    list: async () => schedules.map(item => ({ ...item })) as never,
    inflight: async () => 0,
    pause: vi.fn(async (id: string) => set(id, 'paused')), resume: vi.fn(async (id: string) => set(id, 'active')),
  };
  const list = await f.resource('settings:bot-a/automations');
  expect(f.entries(list, 'automations')).toEqual([
    expect.objectContaining({ id: 'paused', subtitle: '每天 09:00 · 已暂停' }),
    expect.objectContaining({ id: 'own', subtitle: '每天 09:00' }),
  ]);
  await expect(f.resource('settings:bot-a/automations/other')).rejects.toThrow();
  await f.send(await f.resource('settings:bot-a/automations/own'), { active: false });
  await f.send(await f.resource('settings:bot-a/automations/paused'), { active: true });
  expect(schedules.map(item => item.status)).toEqual(['paused', 'active', 'active']);
  await f.send(await f.resource('settings:bot-a/automations'), { own: true });
  expect(schedules.map(item => item.status)).toEqual(['active', 'active', 'active']);
  await expect(f.send(await f.resource('settings:bot-a/automations'), { other: false })).rejects.toThrow();
  expect(schedules[2].status).toBe('active');
});

describe('direct avatar conflict feedback over the remote resource wrapper', () => {
  const route = 'settings:bot-a/avatar';
  const input = { avatarImageBase64: 'aGVsbG8=' };
  async function wire(f: ReturnType<typeof fixture>, panel: Awaited<ReturnType<ReturnType<typeof fixture>['resource']>>, values: Record<string, unknown> = input) {
    try {
      return await f.send(panel, values);
    } catch (error) {
      return wrapper.rethrowRegistryError(error);
    }
  }
  it('shows a stable conflict for a stale avatar revision without writing', async () => {
    const f = fixture();
    const panel = await f.resource(route);
    f.settings.source.avatar = '🦊';
    const reads = vi.mocked(f.deps.read).mock.calls.length;
    await expect(wire(f, panel)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] Avatar settings changed; refresh before retrying',
    });
    expect(f.deps.avatar).not.toHaveBeenCalled();
    expect(f.settings.source.avatar).toBe('🦊');
    expect(f.deps.read).toHaveBeenCalledTimes(reads + 1);
  });
  it('does not report an avatar conflict when the account changes as the read resolves', async () => {
    const f = fixture();
    const panel = await f.resource(route);
    f.settings.source.avatar = '🦊';
    const read = Promise.withResolvers<typeof f.settings>();
    vi.mocked(f.deps.read).mockReturnValueOnce(read.promise);
    const started = wire(f, panel);
    read.resolve(f.settings);
    queueMicrotask(() => f.owner('next'));
    await expect(started).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed' });
    expect(f.deps.avatar).not.toHaveBeenCalled();
  });
  it('does not report an avatar conflict for an action that expires as the read resolves', async () => {
    let now = 0;
    const f = fixture(() => now);
    const panel = await f.resource(route);
    f.settings.source.avatar = '🦊';
    const read = Promise.withResolvers<typeof f.settings>();
    vi.mocked(f.deps.read).mockReturnValueOnce(read.promise);
    const started = wire(f, panel);
    read.resolve(f.settings);
    queueMicrotask(() => { now = 15 * 60_000; });
    await expect(started).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed' });
    expect(f.deps.avatar).not.toHaveBeenCalled();
  });
  it('does not expose a conflict code while constructing an avatar resource', async () => {
    const f = fixture();
    const before = { ...f.settings, source: { ...f.settings.source } };
    const changed = { ...before, source: { ...before.source, avatar: '🦊' } };
    vi.mocked(f.deps.read).mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValueOnce(changed);
    await expect(f.resource(route).catch(wrapper.rethrowRegistryError)).rejects.toMatchObject({
      code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed',
    });
    expect(f.deps.read).toHaveBeenCalledTimes(3);
    expect(f.deps.avatar).not.toHaveBeenCalled();
  });
  it('hides a typed late avatar update conflict without returning a Saved toast', async () => {
    const f = fixture();
    const panel = await f.resource(route);
    vi.mocked(f.deps.avatar).mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', 'Expected avatar changed'));
    await expect(wire(f, panel)).rejects.toMatchObject({
      code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed',
    });
    expect(f.deps.avatar).toHaveBeenCalledOnce();
  });
  it.each(['PERMISSION_DENIED', 'INVALID_PARAMS', 'INTERNAL'] as const)(
    'does not relabel or disclose a protected avatar failure (%s)', async code => {
      const f = fixture(); const panel = await f.resource(route);
      vi.mocked(f.deps.avatar).mockRejectedValueOnce(createIpcError(code, 'Private synthetic diagnostic'));
      await expect(wire(f, panel)).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed' });
      expect(f.settings.source.avatar).toBe('');
    },
  );
  it('does not write or relabel an absent avatar value', async () => {
    const f = fixture(); const panel = await f.resource(route);
    await expect(wire(f, panel, {})).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed' });
    expect(f.deps.avatar).not.toHaveBeenCalled();
  });
  it.each([{}, { avatarImageBase64: '' }])('does not report a stale avatar conflict for absent media input (%j)', async values => {
    const f = fixture();
    const panel = await f.resource(route);
    f.settings.source.avatar = '🦊';
    await expect(wire(f, panel, values)).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed' });
    expect(f.deps.avatar).not.toHaveBeenCalled();
  });
  it('returns Saved only after the exact ordinary avatar write succeeds', async () => {
    const f = fixture(); const panel = await f.resource(route);
    const result = await wire(f, panel);
    expect(f.deps.avatar).toHaveBeenCalledExactlyOnceWith('bot-a', input.avatarImageBase64, 3, '');
    expect(result.effects).toContainEqual(expect.objectContaining({ kind: 'toast' }));
  });
  it('does not relabel stale ownership as an avatar conflict', async () => {
    const f = fixture(); const panel = await f.resource(route); f.owner('other');
    await expect(wire(f, panel)).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] remote resource provider failed' });
    expect(f.deps.avatar).not.toHaveBeenCalled();
  });
});
