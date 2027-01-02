import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { SessionPathAuthorization } from '@cindy/mcps';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthorVisibilityAudience, PersonalPublishContext } from '../../../shared/pluginAuthor.js';
import type { PluginPublisherConfirmDecision } from '../../../shared/pluginPublisher.js';
import { ForgeAudiencePreviews } from '../forgeAudienceCore.js';

const original = {
  type: 'matchAny' as const, membershipIds: ['m1'], departmentIds: ['d1'], roles: ['admin'],
  emails: Array.from({ length: 4800 }, (_, i) => 'u' + i + '@example.test'),
};
const context = (visibilityAudience: AuthorVisibilityAudience = original): PersonalPublishContext => ({
  exists: true, canEdit: true, pluginId: 'p1', status: 'active',
  visibilityAuthority: 'author', visibilityRevision: 'a'.repeat(64),
  visibilityAudience, visibilityAudienceMembers: [{ membershipId: 'm1', displayName: 'Name', email: 'member@example.test' }],
});
const api = {
  publishContext: vi.fn(async () => context()),
  visibilitySummary: vi.fn(async () => ({ exists: false as const, current: null })),
  updateVisibility: vi.fn(async (_id: string, _authority: string, body: { visibilityAudience: AuthorVisibilityAudience }) => body.visibilityAudience),
  departments: vi.fn(async () => []),
  searchColleagues: vi.fn(async () => []),
};
const assertCurrent = vi.fn();
const confirm = vi.fn(async (_id: string, draft: { initial: AuthorVisibilityAudience }): Promise<PluginPublisherConfirmDecision> =>
  ({ confirmed: true, visibilityAudience: draft.initial }));
const authorizeFile = vi.fn(async (_path: string): Promise<SessionPathAuthorization> => ({ allowed: false, reason: 'denied' }));
const append = { ghost_id: 'demo', action: 'preview' as const, mode: 'append' as const };
let workdir: string;
let store: ForgeAudiencePreviews;
const scope = () => ({ key: 'task-owner', workdir, api, confirm, authorizeFile, assertCurrent, signal: new AbortController().signal });

beforeEach(async () => {
  vi.clearAllMocks();
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-audience-'));
  store = new ForgeAudiencePreviews();
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(workdir, { recursive: true, force: true });
});

describe('agent visibility management', () => {
  it.each(['append', 'remove', 'replace_emails'] as const)('preserves existing legacy roles on %s', async mode => {
    api.publishContext.mockResolvedValueOnce(context({ type: 'matchAny', roles: ['model_admin'], emails: ['old@example.test'] }));
    const emails = [mode === 'remove' ? 'old@example.test' : 'new@example.test'];
    const preview = await store.run({ ...append, mode, emails }, scope());
    const consume = store.prepareForPublish(preview.previewToken!, 'demo', 'task-owner');
    expect(consume().context.initial).toMatchObject({ roles: ['model_admin'] });
  });

  it('allows an email change that fits a standalone save without upload metadata', async () => {
    const emails = Array.from({ length: 5000 }, (_, i) => String(i).padStart(4, '0') + 'x'.repeat(i < 4060 ? 85 : 84) + '@example.test');
    const next = { type: 'matchAny' as const, emails };
    api.publishContext.mockResolvedValueOnce(context({ type: 'matchAny', emails: ['old@example.test'] }));
    const bytes = Buffer.byteLength(JSON.stringify({ visibilityAudience: next, expectedVisibilityRevision: 'a'.repeat(64) }));
    expect(bytes).toBeLessThanOrEqual(512 * 1024);
    expect(bytes + 96).toBeGreaterThan(512 * 1024);
    await expect(store.run({ ...append, mode: 'replace_emails', emails }, scope())).resolves.toMatchObject({ after: { emails: 5000 } });
  });

  it('inspects counts without requesting the editable audience', async () => {
    expect(await store.run({ ghost_id: 'demo', action: 'inspect' }, scope())).toMatchObject({ exists: false, current: null });
    expect(api.visibilitySummary).toHaveBeenCalledOnce();
    expect(api.publishContext).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
  it.each(['csv', 'xlsx'])('merges a real %s by email and verifies the exact frozen result without leaking rows', async ext => {
    const email_file = '名单.' + ext;
    const input = Array.from({ length: 300 }, (_, i) => 'U' + (4700 + i) + '@example.test');
    input.push('member@example.test');
    const file = path.join(workdir, email_file);
    if (ext === 'csv') await fs.writeFile(file, ['邮箱', ...input].join('\n'));
    else {
      const workbook = new ExcelJS.Workbook();
      workbook.addWorksheet('list').addRows([['姓名', '企业邮箱'], ...input.map(email => ['A', email])]);
      await workbook.xlsx.writeFile(file);
    }
    const preview = await store.run({ ...append, email_file }, scope());
    expect(preview).toMatchObject({ before: { emails: 4800 }, added: 200, removed: 0, duplicates: 101,
      after: { emails: 5000, members: 1, departments: 1, roles: 1 } });
    expect(JSON.stringify(preview)).not.toContain('@');
    expect(api.searchColleagues).not.toHaveBeenCalled();
    expect(api.updateVisibility).not.toHaveBeenCalled();
    await fs.writeFile(file, 'someone-else@example.test');
    const apply = { ghost_id: 'demo', action: 'apply' as const, preview_token: preview.previewToken };
    await expect(store.run(apply, { ...scope(), key: 'another-task' })).rejects.toThrow(/预览/);
    const result = await store.run(apply, scope());
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]![1].initial).toMatchObject({ emails: expect.arrayContaining(['u4999@example.test']) });
    expect(result).toMatchObject({ verified: true, after: { emails: 5000 } });
    expect(JSON.stringify(result)).not.toContain('@');
    const [pluginId, authority, body] = api.updateVisibility.mock.calls[0]!;
    expect([pluginId, authority]).toEqual(['p1', 'author']);
    expect(body).toMatchObject({ expectedVisibilityRevision: 'a'.repeat(64), visibilityAudience: {
      ...original, emails: expect.arrayContaining(['u0@example.test', 'u4999@example.test']),
    } });
    await expect(store.run(apply, scope())).rejects.toThrow(/预览/);
    expect(api.updateVisibility).toHaveBeenCalledOnce();
  });

  it('does not save until the user confirms and uses the edited selection', async () => {
    const preview = await store.run({ ...append, emails: ['a@example.test'] }, scope());
    const publish = store.prepareForPublish(preview.previewToken!, 'demo', 'task-owner');
    const chosen = { type: 'matchAny' as const, emails: ['edited@example.test'] };
    let finish!: (result: Awaited<ReturnType<typeof confirm>>) => void;
    confirm.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const applying = store.run({ action: 'apply', ghost_id: 'demo', preview_token: preview.previewToken }, scope());
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(publish).toThrow(/预览/);
    await expect(store.run({ action: 'apply', ghost_id: 'demo', preview_token: preview.previewToken }, scope())).rejects.toThrow(/预览/);
    expect(api.updateVisibility).not.toHaveBeenCalled();
    finish({ confirmed: true, visibilityAudience: chosen });
    expect(await applying).toMatchObject({ verified: true, after: { emails: 1 } });
    expect(api.updateVisibility.mock.calls[0]![2].visibilityAudience).toEqual(chosen);
  });

  it('cancels an edit without saving or reusing the preview', async () => {
    const preview = await store.run({ ...append, emails: ['a@example.test'] }, scope());
    confirm.mockResolvedValueOnce({ confirmed: false, cancelled: true });
    const input = { action: 'apply' as const, ghost_id: 'demo', preview_token: preview.previewToken };
    expect(await store.run(input, scope())).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    await expect(store.run(input, scope())).rejects.toThrow(/预览/);
    expect(api.updateVisibility).not.toHaveBeenCalled();
  });

  it('reads a chat attachment outside the workdir only with the current file grant', async () => {
    const dir = path.join(workdir, 'project');
    await fs.mkdir(dir);
    const file = path.join(workdir, '名单.csv');
    await fs.writeFile(file, 'email\nnew@example.test');
    const input = { ...append, email_file: file };
    await expect(store.run(input, { ...scope(), workdir: dir })).rejects.toThrow();
    authorizeFile.mockResolvedValueOnce({ allowed: true, isCurrent: () => true });
    expect(await store.run(input, { ...scope(), workdir: dir })).toMatchObject({ added: 1 });
    expect(authorizeFile).toHaveBeenCalledWith(await fs.realpath(file));
    expect(api.updateVisibility).not.toHaveBeenCalled();
  });

  it('keeps the original filters when replacing or removing emails, and reports verification errors', async () => {
    const preview = await store.run({ ...append, mode: 'replace_emails', emails: ['new@example.test'] }, scope());
    expect(preview).toMatchObject({ removed: 4800, added: 1, after: { members: 1, departments: 1, roles: 1, emails: 1 } });
    api.updateVisibility.mockResolvedValueOnce({ type: 'all' });
    await expect(store.run({ action: 'apply', ghost_id: 'demo', preview_token: preview.previewToken }, scope())).rejects.toThrow(/核对/);
    const removal = await store.run({ ...append, mode: 'remove', emails: ['U0@example.test'] }, scope());
    expect(removal).toMatchObject({ removed: 1, after: { emails: 4799 } });
  });

  it('rejects invalid or ambiguous inputs, excess bytes, escapes, and unsafe narrowing from all', async () => {
    for (const extra of [
      { emails: ['bad', 'ok@example.test'] }, { members: ['unknown'] }, { email_file: '../wrong.csv' },
      { emails: Array.from({ length: 201 }, (_, i) => 'extra' + i + '@example.test') },
      { mode: 'replace' as const, emails: Array.from({ length: 5000 }, (_, i) => 'e' + i + '@' + 'b'.repeat(55) + '.' + 'a'.repeat(50) + '.test') },
    ]) await expect(store.run({ ...append, ...extra }, scope())).rejects.toThrow();
    api.publishContext.mockResolvedValueOnce(context({ type: 'all' }));
    await expect(store.run({ ...append, emails: ['a@example.test'] }, scope())).rejects.toThrow(/全员/);
    api.publishContext.mockResolvedValueOnce({ exists: true, canEdit: false, pluginId: 'p1', status: 'active' });
    await expect(store.run({ ...append, mode: 'all' }, scope())).rejects.toThrow(/权限/);
    expect(api.updateVisibility).not.toHaveBeenCalled();
  });

  it('keeps a first-publish preview after apply rejects it, then uses it exactly once', async () => {
    api.publishContext.mockResolvedValueOnce({ exists: false });
    const emails = ['first@example.test'];
    const preview = await store.run({ ...append, mode: 'replace', emails }, scope());
    const apply = { action: 'apply' as const, ghost_id: 'demo', preview_token: preview.previewToken };
    await expect(store.run(apply, scope())).rejects.toThrow(/ghost_forge_publish/);
    expect(confirm).not.toHaveBeenCalled();
    expect(api.updateVisibility).not.toHaveBeenCalled();
    const publish = store.prepareForPublish(preview.previewToken!, 'demo', 'task-owner');
    expect(publish()).toMatchObject({ expectedVisibilityRevision: 'new', context: { isNew: true, initial: { emails } } });
    expect(publish).toThrow(/预览/);
    await expect(store.run(apply, scope())).rejects.toThrow(/预览已失效/);
  });

  it('reuses a legacy audience unchanged without re-submitting its roles', async () => {
    api.publishContext.mockResolvedValueOnce(context({ type: 'matchAny', roles: ['model_admin'] }));
    const preview = await store.run({ ...append, mode: 'current' }, scope());
    const consume = store.prepareForPublish(preview.previewToken!, 'demo', 'task-owner');
    expect(consume()).toMatchObject({
      explicit: false, context: { initial: { roles: ['model_admin'] } },
    });
  });

  it('binds publication to the plugin, task and deadline and never sends a stale unchanged audience', async () => {
    vi.useFakeTimers();
    const preview = await store.run({ ...append, mode: 'current' }, scope());
    expect(() => store.prepareForPublish(preview.previewToken!, 'other', 'task-owner')).toThrow(/预览/);
    const consume = store.prepareForPublish(preview.previewToken!, 'demo', 'task-owner');
    expect(consume()).toMatchObject({ explicit: false, context: { current: original } });
    expect(consume).toThrow(/预览/);
    api.publishContext.mockResolvedValueOnce({ exists: false });
    const first = await store.run({ ...append, mode: 'all' }, scope());
    const consumeFirst = store.prepareForPublish(first.previewToken!, 'demo', 'task-owner');
    expect(consumeFirst()).toMatchObject({
      context: { initial: { type: 'all' }, isNew: true }, expectedVisibilityRevision: 'new',
    });
    const next = await store.run({ ...append, mode: 'all' }, scope());
    vi.advanceTimersByTime(601_000);
    expect(() => store.prepareForPublish(next.previewToken!, 'demo', 'task-owner')).toThrow(/预览/);
  });
});
