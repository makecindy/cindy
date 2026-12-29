import { describe, expect, it, vi } from 'vitest';

import { ServerApiError } from '../../serverApiClient.js';
import {
  audienceToSend,
  loadPublisherAudienceContext,
  PublisherAudienceInvalidError,
  type AudienceContextDeps,
} from '../audienceContext.js';

const signal = new AbortController().signal;
const input = { ghostId: 'meeting-notes' };
type PublishContext = Awaited<ReturnType<AudienceContextDeps['api']['publishContext']>>;

function deps(
  overrides: Partial<AudienceContextDeps['api']> = {},
  context: PublishContext | (() => Promise<PublishContext>) = { exists: false },
): AudienceContextDeps {
  return {
    api: {
      publishContext: vi.fn(typeof context === 'function' ? context : async () => context),
      departments: vi.fn(async () => [
        { id: 'd-tech', name: '技术部', parentId: null, sortOrder: 1 },
        { id: 'd-ops-1', name: '运营部', parentId: null, sortOrder: 2 },
        { id: 'd-ops-2', name: '运营部', parentId: 'd-tech', sortOrder: 3 },
      ]),
      searchColleagues: vi.fn(async (q: string) => {
        if (q === '王一鸣') return [
          { membershipId: 'm-wang', displayName: '王一鸣', email: 'wang@acme.com', department: { id: 'd-fe', name: '前端组' }, active: true },
          { membershipId: 'm-wang2', displayName: '王一鸣明', email: 'w2@acme.com', active: true },
        ];
        if (q === '李安') return [
          { membershipId: 'm-li1', displayName: '李安', email: 'li1@acme.com', active: true },
          { membershipId: 'm-li2', displayName: '李安', email: 'li2@acme.com', active: true },
        ];
        return [];
      }),
      ...overrides,
    } as unknown as AudienceContextDeps['api'],
  };
}
const editable = (visibilityAudience: unknown, visibilityAudienceMembers: unknown[] = []) =>
  ({ exists: true, pluginId: 'p1', status: 'active', canEdit: true, visibilityAudience, visibilityAudienceMembers }) as PublishContext;
const serverError = (statusCode: number, code: string) => async () => {
  throw new ServerApiError(code, statusCode, 'server error');
};

describe('loadPublisherAudienceContext', () => {
  it('requires both a server-confirmed revision and no request to change visibility', async () => {
    const current = { type: 'matchAny' as const, departmentIds: ['d-tech'] };
    const audienceRevision = 'b'.repeat(64);
    const saved: PublishContext = { exists: true, pluginId: 'p1', status: 'active', canEdit: true,
      visibilityAudience: current, visibilityAudienceMembers: [], audienceRevision, canReuseAudience: true };
    const api = deps({}, saved);
    await expect(loadPublisherAudienceContext(api, input, signal)).resolves.toMatchObject({
      kind: 'editable', current, initial: current, audienceRevision, canReuseAudience: true,
    });
    for (const hint of [{ mode: 'all' as const }, { mode: 'edit' as const }, { departments: ['技术部'] }, { members: ['李安'] }]) {
      const result = await loadPublisherAudienceContext(api, { ...input, hint }, signal);
      expect(result).toMatchObject({ kind: 'editable', audienceRevision });
      expect(result).not.toHaveProperty('canReuseAudience', true);
      if ('mode' in hint) expect(result).toMatchObject({ initial: hint.mode === 'all' ? { type: 'all' } : current });
    }
    const missingRevision = deps({}, { ...saved, audienceRevision: undefined });
    expect(await loadPublisherAudienceContext(missingRevision, input, signal)).not.toHaveProperty('canReuseAudience', true);
    await expect(loadPublisherAudienceContext(deps({}, { exists: false, audienceRevision: 'new' }), input, signal))
      .resolves.toMatchObject({ isNew: true, audienceRevision: 'new' });
    await expect(loadPublisherAudienceContext(deps({}, async () => { throw new Error('offline'); }),
      { ...input, hint: { mode: 'all' } }, signal)).resolves.toEqual({ kind: 'blocked', reason: 'locked' });
  });

  it('maps publish-context to a new, editable or kept audience', async () => {
    await expect(loadPublisherAudienceContext(deps(), input, signal)).resolves.toEqual({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    });
    const current = { type: 'matchAny' as const, departmentIds: ['d-tech'], membershipIds: ['m-zhang'] };
    const members = [{ membershipId: 'm-zhang', displayName: '张晓', email: 'zx@acme.com' }];
    await expect(loadPublisherAudienceContext(deps({}, editable(current, members)), input, signal)).resolves.toEqual({
      kind: 'editable', isNew: false, current, initial: current, members, unresolved: [],
    });
    await expect(loadPublisherAudienceContext(deps({}, { exists: true, pluginId: 'p1', status: 'active', canEdit: false }), input, signal))
      .resolves.toEqual({ kind: 'locked' });
    await expect(loadPublisherAudienceContext(deps({}, async () => { throw new Error('network'); }), input, signal))
      .resolves.toEqual({ kind: 'locked' });
  });

  it('denies a publish the server would reject for anyone', async () => {
    for (const [status, code, reason] of [
      [403, 'FORBIDDEN', 'forbidden'],
      [409, 'PLUGIN_ARCHIVED', 'archived'],
      [409, 'COMMON_PLUGIN_MANAGED', 'commonManaged'],
      [409, 'PLUGIN_REPOSITORY_MANAGED', 'repositoryManaged'],
    ] as const) {
      await expect(loadPublisherAudienceContext(deps({}, serverError(status, code)), { ...input, hint: { departments: ['技术部'] } }, signal))
        .resolves.toEqual({ kind: 'denied', reason });
    }
    await expect(loadPublisherAudienceContext(deps({}, serverError(400, 'INVALID_PARAMS')), input, signal))
      .resolves.toEqual({ kind: 'locked' });
  });

  it('blocks an explicit audience request when the audience can only be kept', async () => {
    const hint = { departments: ['技术部'] };
    await expect(loadPublisherAudienceContext(deps({}, { exists: true, pluginId: 'p1', status: 'active', canEdit: false }), { ...input, hint }, signal))
      .resolves.toEqual({ kind: 'blocked', reason: 'locked' });
    await expect(loadPublisherAudienceContext(deps({}, async () => { throw new Error('network'); }), { ...input, hint }, signal))
      .resolves.toEqual({ kind: 'blocked', reason: 'locked' });
    await expect(loadPublisherAudienceContext(deps({}, { exists: true, pluginId: 'p1', status: 'active', canEdit: false }),
      { ...input, hint: { members: ['  '] } }, signal)).resolves.toEqual({ kind: 'locked' });
  });

  it('keeps an audience with legacy roles unchanged and blocks an explicit request for it', async () => {
    const existing = (roles: string[]) => deps({}, editable({ type: 'matchAny', departmentIds: ['d-tech'], roles }));
    await expect(loadPublisherAudienceContext(existing(['admin', 'model_admin']), input, signal))
      .resolves.toEqual({ kind: 'locked', reason: 'legacyRoles' });
    await expect(loadPublisherAudienceContext(existing(['model_admin']), { ...input, hint: { departments: ['技术部'] } }, signal))
      .resolves.toEqual({ kind: 'blocked', reason: 'legacyRoles' });
    await expect(loadPublisherAudienceContext(existing(['admin']), input, signal))
      .resolves.toMatchObject({ kind: 'editable', isNew: false });
    expect(audienceToSend({ kind: 'locked', reason: 'legacyRoles' }, { confirmed: true, visibilityAudience: { type: 'all' } }))
      .toBeUndefined();
  });

  it('does not preselect a name from a full search page unless the email matches exactly', async () => {
    const page = (exact: { membershipId: string; displayName: string; email: string }) => [
      exact,
      ...Array.from({ length: 19 }, (_, index) => ({
        membershipId: `m${index}`, displayName: `王一鸣${index}`, email: `w${index}@acme.com`, active: true,
      })),
    ].map((member) => ({ active: true, ...member }));
    const full = deps({
      searchColleagues: vi.fn(async () => page({ membershipId: 'm-wang', displayName: '王一鸣', email: 'wang@acme.com' })),
    });
    await expect(loadPublisherAudienceContext(full, { ...input, hint: { members: ['王一鸣'] } }, signal)).resolves.toMatchObject({
      initial: { type: 'matchAny' }, members: [], unresolved: [{ kind: 'member', text: '王一鸣', reason: 'ambiguous' }],
    });
    await expect(loadPublisherAudienceContext(full, { ...input, hint: { members: ['wang@acme.com'] } }, signal)).resolves.toMatchObject({
      initial: { type: 'matchAny', membershipIds: ['m-wang'] }, unresolved: [],
    });
  });

  it('matches email-shaped text only by exact email, never by a display name equal to it', async () => {
    const lookalike = deps({
      searchColleagues: vi.fn(async () => [
        { membershipId: 'm-fake', displayName: 'boss@acme.com', email: 'someone@acme.com', active: true },
      ]),
    });
    await expect(loadPublisherAudienceContext(lookalike, { ...input, hint: { members: ['boss@acme.com'] } }, signal))
      .resolves.toMatchObject({ initial: { type: 'matchAny', emails: ['boss@acme.com'] }, members: [], unresolved: [] });
    const owner = deps({
      searchColleagues: vi.fn(async () => [
        { membershipId: 'm-fake', displayName: 'Boss@acme.com', email: 'someone@acme.com', active: true },
        { membershipId: 'm-boss', displayName: '老板', email: 'BOSS@acme.com', active: true },
      ]),
    });
    await expect(loadPublisherAudienceContext(owner, { ...input, hint: { members: ['boss@acme.com'] } }, signal))
      .resolves.toMatchObject({ initial: { type: 'matchAny', membershipIds: ['m-boss'] }, unresolved: [] });
  });

  it('keeps emails from the conversation when the colleague search fails or cannot take them', async () => {
    const long = `${'a'.repeat(260)}@partner.com`;
    const offline = deps({ searchColleagues: vi.fn(async () => { throw new Error('offline'); }) });
    await expect(loadPublisherAudienceContext(offline,
      { ...input, hint: { members: ['guest@partner.com', long], emails: ['other@partner.com'] } }, signal))
      .resolves.toMatchObject({
        initial: { type: 'matchAny', emails: ['guest@partner.com', long, 'other@partner.com'] }, unresolved: [],
      });
    expect(offline.api.searchColleagues).toHaveBeenCalledTimes(1);
    expect(offline.api.searchColleagues).toHaveBeenCalledWith('guest@partner.com', signal);
  });

  it('preselects what the user said and reports names it cannot match to exactly one', async () => {
    const context = await loadPublisherAudienceContext(deps(), {
      ...input,
      hint: {
        departments: ['技术部', '运营部', '市场部'],
        members: ['王一鸣', '李安', 'new@acme.com', '赵六'],
        emails: ['Ext@Partner.com', 'not-an-email'],
      },
    }, signal);
    expect(context).toEqual({
      kind: 'editable',
      isNew: true,
      current: { type: 'all' },
      initial: {
        type: 'matchAny',
        departmentIds: ['d-tech'],
        membershipIds: ['m-wang'],
        emails: ['new@acme.com', 'ext@partner.com'],
      },
      members: [{ membershipId: 'm-wang', displayName: '王一鸣', email: 'wang@acme.com', department: { id: 'd-fe', name: '前端组' } }],
      unresolved: [
        { kind: 'department', text: '运营部', reason: 'ambiguous' },
        { kind: 'department', text: '市场部', reason: 'not_found' },
        { kind: 'member', text: '李安', reason: 'ambiguous' },
        { kind: 'member', text: '赵六', reason: 'not_found' },
        { kind: 'email', text: 'not-an-email', reason: 'not_found' },
      ],
    });
  });
});

describe('audienceToSend', () => {
  const newPlugin = {
    kind: 'editable' as const, isNew: true, current: { type: 'all' as const },
    initial: { type: 'all' as const }, members: [], unresolved: [],
  };
  const existing = {
    ...newPlugin, isNew: false,
    current: { type: 'matchAny' as const, departmentIds: ['d1'], emails: ['A@acme.com'], roles: ['model_admin'] },
  };

  it('sends only a real change, normalized like the server', () => {
    expect(audienceToSend({ kind: 'denied', reason: 'forbidden' }, { confirmed: true, visibilityAudience: { type: 'matchAny', departmentIds: ['d1'] } })).toBeUndefined();
    expect(audienceToSend({ kind: 'locked' }, { confirmed: true, visibilityAudience: { type: 'matchAny', departmentIds: ['d1'] } })).toBeUndefined();
    expect(audienceToSend(newPlugin, { confirmed: true, visibilityAudience: { type: 'all' } })).toBeUndefined();
    expect(audienceToSend(newPlugin, { confirmed: true })).toBeUndefined();
    expect(audienceToSend(newPlugin, { confirmed: true, visibilityAudience: { type: 'matchAny', emails: ['B@acme.com', 'b@acme.com'] } }))
      .toEqual({ type: 'matchAny', emails: ['b@acme.com'] });
    expect(audienceToSend(existing, {
      confirmed: true,
      visibilityAudience: { type: 'matchAny', emails: ['a@acme.com'], departmentIds: ['d1'], roles: ['model_admin'] },
    })).toBeUndefined();
    const several = { ...existing, current: { type: 'matchAny' as const, departmentIds: ['d1', 'd2'], membershipIds: ['m1', 'm2'], roles: ['model_admin'] } };
    expect(audienceToSend(several, {
      confirmed: true,
      visibilityAudience: { type: 'matchAny', departmentIds: ['d2', 'd1'], membershipIds: ['m2', 'm1'], roles: ['model_admin'] },
    })).toBeUndefined();
    expect(audienceToSend(existing, { confirmed: true, visibilityAudience: { type: 'all' } })).toEqual({ type: 'all' });
    expect(audienceToSend(existing, { confirmed: true, visibilityAudience: { type: 'matchAny', emails: ['a@acme.com'], departmentIds: ['d1'] } }))
      .toEqual({ type: 'matchAny', departmentIds: ['d1'], emails: ['a@acme.com'] });
    expect(audienceToSend(existing, { confirmed: true, visibilityAudience: { type: 'matchAny', departmentIds: ['d2'], roles: ['model_admin'] } }))
      .toEqual({ type: 'matchAny', departmentIds: ['d2'], roles: ['model_admin'] });
    expect(() => audienceToSend(existing, { confirmed: true, visibilityAudience: { type: 'matchAny', departmentIds: ['d1'], roles: ['admin'] } }))
      .toThrow(PublisherAudienceInvalidError);
    expect(() => audienceToSend(newPlugin, { confirmed: true, visibilityAudience: { type: 'matchAny' } }))
      .toThrow(PublisherAudienceInvalidError);
  });
});
