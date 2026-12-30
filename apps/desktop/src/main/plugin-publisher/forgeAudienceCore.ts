import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseVisibilityAudience, VISIBILITY_AUDIENCE_MAX_EMAILS } from '@cindy/plugin-protocol';
import { audiencePayloadTooLarge } from '@cindy/plugin-protocol/audience-draft';
import type { CindyForgeAudienceRequest } from 'cindy-tools';
import type { SessionPathAuthorization } from '@cindy/mcps';
import type { PluginPublisherConfirmDecision, PublisherAudienceContext } from '../../shared/pluginPublisher.js';

import { previewEmails, readEmailFile } from '../../shared/audienceEmailImport.js';
import { sameAuthorAudience, type AuthorVisibilityAudience, type PersonalPublishContext } from '../../shared/pluginAuthor.js';
import { isPathInsideDir } from '../cindy-brain/dirDeposit.js';
import type { PluginAuthorApi } from '../plugin-author/api.js';
import { resolveAudienceHint } from './audienceContext.js';

type Scope = {
  key: string;
  workdir: string;
  api: Pick<PluginAuthorApi, 'publishContext' | 'visibilitySummary' | 'departments' | 'searchColleagues' | 'updateVisibility'>;
  confirm(ghostId: string, context: EditableDraft, signal: AbortSignal): Promise<PluginPublisherConfirmDecision>;
  authorizeFile(location: string): Promise<SessionPathAuthorization>;
  assertCurrent(): void;
  signal: AbortSignal;
};
type Editable = Extract<PersonalPublishContext, { canEdit: true }>;
type EditableDraft = Extract<PublisherAudienceContext, { kind: 'editable' }>;
type Preview = {
  key: string;
  ghostId: string;
  pluginId?: string;
  authority?: 'author' | 'admin';
  context: EditableDraft & { write: NonNullable<EditableDraft['write']> };
  expires: number;
};
const ttl = 10 * 60_000;
const maxFile = 1024 * 1024;

export class ForgeAudienceError extends Error {}

async function fileEmails(scope: Scope, file: string) {
  const { workdir } = scope;
  try {
    const root = await fs.promises.realpath(workdir);
    const location = await fs.promises.realpath(path.resolve(workdir, file));
    if (!/\.(csv|xlsx)$/i.test(location)) throw new Error();
    const outside = !isPathInsideDir(root, location);
    if (outside && !path.isAbsolute(file)) throw new Error();
    const access = outside ? await scope.authorizeFile(location) : undefined;
    if (access && (!access.allowed || !access.isCurrent?.())) throw new Error();
    scope.assertCurrent();
    const handle = await fs.promises.open(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat({ bigint: true });
      const resolved = await fs.promises.realpath(location);
      const now = await fs.promises.stat(resolved, { bigint: true });
      if (!stat.isFile() || resolved !== location || stat.ino !== now.ino || stat.dev !== now.dev || stat.size > maxFile) {
        throw new Error();
      }
      const size = Number(stat.size);
      const bytes = new Uint8Array(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size || (access && !access.isCurrent?.())) throw new Error();
      return await readEmailFile({ name: location, size, arrayBuffer: async () => bytes.buffer.slice(0, offset) });
    } finally {
      await handle.close();
    }
  } catch {
    throw new ForgeAudienceError('无法读取名单。请检查附件读取权限，使用不超过 1 MiB 的 CSV 或 XLSX，提供单列邮箱或唯一的邮箱表头。');
  }
}

function filters(value: AuthorVisibilityAudience): Extract<AuthorVisibilityAudience, { type: 'matchAny' }> {
  return value.type === 'matchAny' ? value : { type: 'matchAny' as const };
}

function counts(value: AuthorVisibilityAudience) {
  const { emails, membershipIds, departmentIds, roles } = filters(value);
  return { type: value.type, emails: emails?.length ?? 0, members: membershipIds?.length ?? 0,
    departments: departmentIds?.length ?? 0, roles: roles?.length ?? 0 };
}

async function selection(input: CindyForgeAudienceRequest, scope: Scope, context: Editable | null) {
  const { mode, email_file, emails = [], departments = [], members = [] } = input;
  const previous = context?.visibilityAudience ?? { type: 'all' as const };
  const hasItems = email_file || emails.length || departments.length || members.length;
  if (!mode || ((mode === 'current' || mode === 'all') ? hasItems : !hasItems)) {
    throw new ForgeAudienceError('请明确修改方式和名单。current 和 all 不能附带名单。');
  }
  if (mode === 'current' && !context) throw new ForgeAudienceError('首次发布没有可沿用的范围，请明确指定范围。');
  if (mode === 'all') return { next: { type: 'all' as const }, duplicates: 0 };
  if (mode === 'current') {
    return { next: parseVisibilityAudience(previous, 'visibilityAudience', { existingRoles: filters(previous).roles ?? [] }), duplicates: 0 };
  }
  if (mode === 'remove' && !context) throw new ForgeAudienceError('插件尚未发布，无法移除条件。');
  if (context && previous.type === 'all' && (mode === 'append' || mode === 'remove')) {
    throw new ForgeAudienceError('当前全员可见，没有指定名单。若要收窄范围请明确使用 replace。');
  }
  if (mode === 'replace_emails' && (members.length || departments.length)) {
    throw new ForgeAudienceError('replace_emails 仅能替换邮箱。');
  }
  const old = filters(previous);
  const text = email_file ? await fileEmails(scope, email_file) : '';
  scope.assertCurrent();
  const resolved = await resolveAudienceHint(scope.api, { departments, members, emails: [] }, scope.signal);
  scope.assertCurrent();
  if (resolved.unresolved.length || resolved.emails.length) {
    throw new ForgeAudienceError('存在同名或未找到的部门、成员，请指定唯一名称或将完整邮箱放入 emails。未修改范围。');
  }
  const change = (before: string[] = [], incoming: string[]) => {
    if (mode === 'replace') return incoming;
    const selected = new Set(incoming);
    return mode === 'remove' ? before.filter(id => !selected.has(id)) : [...new Set([...before, ...incoming])];
  };
  const membershipIds = change(old.membershipIds, resolved.members.map(m => m.membershipId));
  const selectedIds = new Set(membershipIds);
  const references = [...(context?.visibilityAudienceMembers ?? []), ...resolved.members]
    .filter(m => selectedIds.has(m.membershipId));
  const inline = emails.map(email => '"' + email.replaceAll('"', '""') + '"').join('\n');
  const result = previewEmails(text + '\n' + inline, {
    emails: mode === 'append' ? old.emails ?? [] : [], members: mode === 'remove' ? [] : references,
  });
  if (result.invalid.length) throw new ForgeAudienceError('有 ' + result.invalid.length + ' 个无效邮箱，请修正后重新预览。未写入任何条目。');
  const nextEmails = mode === 'replace_emails' ? result.added : change(old.emails, result.added);
  if (nextEmails.length > VISIBILITY_AUDIENCE_MAX_EMAILS) {
    throw new ForgeAudienceError('合并后共 ' + nextEmails.length + ' 个邮箱，超过 ' + VISIBILITY_AUDIENCE_MAX_EMAILS + ' 个的上限。');
  }
  const departmentIds = change(old.departmentIds, resolved.departmentIds);
  if (!departmentIds.length && !membershipIds.length && !nextEmails.length && (mode === 'replace' || !old.roles?.length)) {
    throw new ForgeAudienceError('指定范围至少要保留一项条件。未自动改为全员可见。');
  }
  const next = parseVisibilityAudience({
    type: 'matchAny', membershipIds, departmentIds,
    emails: nextEmails, roles: mode === 'replace' ? [] : old.roles,
  }, 'visibilityAudience', { existingRoles: old.roles ?? [] });
  return { next, duplicates: result.duplicates, references };
}

export class ForgeAudiencePreviews {
  private readonly previews = new Map<string, Preview>();

  private lookup(token: string, ghostId: string, key: string) {
    const plan = this.previews.get(token);
    if (!plan || plan.ghostId !== ghostId || plan.key !== key || plan.expires <= Date.now()) {
      throw new ForgeAudienceError('预览已失效或不属于当前任务、账号和插件，请重新预览。');
    }
    return plan;
  }

  private consume(token: string) {
    if (!this.previews.delete(token)) throw new ForgeAudienceError('预览已使用，请重新预览。');
  }

  prepareForPublish(token: string, ghostId: string, key: string) {
    const plan = this.lookup(token, ghostId, key);
    return () => {
      this.consume(token);
      return { context: plan.context, ...plan.context.write };
    };
  }

  async run(input: CindyForgeAudienceRequest, scope: Scope) {
    const { action, ghost_id: ghostId, preview_token: token } = input;
    if ((action === 'apply') !== !!token || (action !== 'preview' &&
      [input.mode, input.email_file, input.emails, input.departments, input.members].some(value => value !== undefined))) {
      throw new ForgeAudienceError('仅 preview 可以带变更内容。apply 只接受插件 ID 和预览票据。');
    }
    scope.assertCurrent();
    if (action === 'inspect') {
      const summary = await scope.api.visibilitySummary(ghostId, scope.signal);
      scope.assertCurrent();
      return { ok: true as const, ghostId, ...summary };
    }
    if (action === 'apply') {
      const plan = this.lookup(token!, ghostId, scope.key);
      if (!plan.pluginId || !plan.authority) throw new ForgeAudienceError('首次发布请将预览票据交给 ghost_forge_publish。');
      this.consume(token!);
      const decision = await scope.confirm(ghostId, plan.context, scope.signal);
      scope.assertCurrent();
      if (!decision.confirmed || !decision.visibilityAudience) {
        return decision.cancelled
          ? { ok: false as const, errorCode: 'CANCELLED', message: '已取消保存，名单没有变更。' }
          : { ok: false as const, errorCode: 'CONFIRM_UNAVAILABLE', message: '未收到弹窗确认，名单没有变更。' };
      }
      const selected = parseVisibilityAudience(decision.visibilityAudience, 'visibilityAudience', {
        existingRoles: filters(plan.context.current).roles ?? [],
      });
      const changed = !sameAuthorAudience(plan.context.current, selected);
      let saved: AuthorVisibilityAudience;
      if (changed) {
        saved = await scope.api.updateVisibility(plan.pluginId, plan.authority, {
          expectedVisibilityRevision: plan.context.write.expectedVisibilityRevision, visibilityAudience: selected,
        }, scope.signal);
      } else {
        const current = await scope.api.publishContext(ghostId, scope.signal, 'visibility');
        if (!current.exists || !current.canEdit || current.pluginId !== plan.pluginId) throw new ForgeAudienceError('无法核对当前插件，请重新预览。');
        saved = current.visibilityAudience;
      }
      scope.assertCurrent();
      if (!sameAuthorAudience(saved, selected)) throw new ForgeAudienceError('核对结果与确认内容不一致，请先重新查询当前范围。');
      return { ok: true as const, ghostId, verified: true, changed, after: counts(saved) };
    }
    const context = await scope.api.publishContext(ghostId, scope.signal, 'visibility');
    scope.assertCurrent();
    if (context.exists && !context.canEdit) throw new ForgeAudienceError('当前账号没有管理该插件可见范围的权限。');
    const current = context.exists ? context : null;
    const before = current ? counts(current.visibilityAudience) : null;
    if (current?.status === 'archived') throw new ForgeAudienceError('该插件已归档，无法修改或发布。');
    if (current && (!current.visibilityRevision || !current.visibilityAuthority)) {
      throw new ForgeAudienceError('服务端未提供可见范围版本，无法安全写入，请升级插件服务。');
    }
    const { next, duplicates, references } = await selection(input, scope, current);
    scope.assertCurrent();
    const changed = !current || !sameAuthorAudience(current.visibilityAudience, next);
    const revision = current?.visibilityRevision ?? 'new';
    if (changed && audiencePayloadTooLarge(next, { expectedVisibilityRevision: revision })) {
      throw new ForgeAudienceError('可见范围超过 512 KiB 请求上限，请减少名单后重新预览。');
    }
    const priorEmails = new Set(current ? filters(current.visibilityAudience).emails?.map(email => email.toLowerCase()) : []);
    const nextEmails = new Set(filters(next).emails);
    const tokenId = randomUUID();
    if (this.previews.size >= 16) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(tokenId, {
      key: scope.key, ghostId, pluginId: current?.pluginId, authority: current?.visibilityAuthority,
      expires: Date.now() + ttl,
      context: {
        write: { expectedVisibilityRevision: revision, explicit: input.mode !== 'current' },
        kind: 'editable', isNew: !current, current: current?.visibilityAudience ?? { type: 'all' },
        initial: next, members: references ?? current?.visibilityAudienceMembers ?? [], unresolved: [],
      },
    });
    setTimeout(() => this.previews.delete(tokenId), ttl).unref();
    return {
      ok: true as const, ghostId, previewToken: tokenId, mode: input.mode, changed,
      before, after: counts(next), duplicates,
      added: [...nextEmails].filter(email => !priorEmails.has(email)).length,
      removed: [...priorEmails].filter(email => !nextEmails.has(email)).length,
    };
  }
}
