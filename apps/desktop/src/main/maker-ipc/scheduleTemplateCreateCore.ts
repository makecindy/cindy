import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { z } from 'zod';
import { applyTemplateParams, BUILTIN_TEMPLATES, resolveSystemTimezone, type CreateScheduleInput } from '@cindy/maker-scheduler';
import { assertProjectRootSync, captureProjectRoot, resolvePersistedProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { throwIpcError } from '../utils/ipcValidate.js';
import { onWebContentsEvent } from '../webContentsEventHubCore.js';

export const templateCreateChannel = 'maker:schedule:create-from-template';
type Check = () => void;
export interface TemplateAuthority { check: Check; deliver: Check }
const denied = (): never => throwIpcError('PERMISSION_DENIED', 'Template creation authority changed');
const invalid = (): never => throwIpcError('INVALID_PARAMS', 'Invalid schedule template request');
const templateIds = new Set(['nightly-test-heal', 'pr-gatekeeper', 'domain-radar', 'competitor-watch', 'weekly-work-draft', 'knowledge-freshness']);
const region = new AsyncLocalStorage<{ peer: string; check: Check; active: boolean }>();
const writing = new AsyncLocalStorage<{ check?: Check; deliver?: Check }>();

export function captureTemplatePeer(peer: string, link: () => boolean, access: () => boolean, epoch: () => string) {
  const firstEpoch = epoch();
  const check = () => { if (!peer || !link() || !access() || epoch() !== firstEpoch) denied(); };
  return {
    current() { try { check(); return true; } catch { return false; } },
    async run<T>(operation: () => T | Promise<T>): Promise<T> {
      check();
      const context = { peer, check, active: true };
      try { return await region.run(context, operation); }
      finally { context.active = false; }
    },
  };
}

export function templateSender(remote: boolean, peer: string | undefined, trustedWindow: () => boolean): Check {
  if (!remote) return () => { if (!trustedWindow()) denied(); };
  const origin = region.getStore();
  if (!origin?.active || !peer || origin.peer !== peer) return denied();
  origin.check();
  return origin.check;
}

const windows = new WeakMap<NodeJS.EventEmitter, { generation: number; navigating: boolean }>();

export function captureTemplateDocument(sender: NodeJS.EventEmitter | undefined, trusted: () => boolean) {
  if (!sender || !trusted()) return () => false;
  let state = windows.get(sender);
  if (!state) {
    const document = { generation: 0, navigating: false };
    onWebContentsEvent(sender, 'did-start-navigation', (detail, _url, inPlace, mainFrame) => {
      if ((detail.isMainFrame ?? mainFrame) && !(detail.isSameDocument ?? inPlace)) {
        document.generation++;
        document.navigating = true;
      }
    });
    onWebContentsEvent(sender, 'did-stop-loading', () => { document.navigating = false; });
    onWebContentsEvent(sender, 'did-navigate', () => { document.generation++; document.navigating = false; });
    onWebContentsEvent(sender, 'render-process-gone', () => { document.generation++; document.navigating = true; });
    onWebContentsEvent(sender, 'destroyed', () => { document.generation++; document.navigating = true; });
    windows.set(sender, document);
    state = document;
  }
  const first = state.generation;
  return () => !state.navigating && state.generation === first && trusted();
}

export function currentTemplateWrite() { return writing.getStore()?.check; }

export function assertTemplateDelivery() { writing.getStore()?.deliver?.(); }

export async function withTemplateWrite<T>(check: Check, deliver: Check, run: () => Promise<T>) {
  const scope: { check?: Check; deliver?: Check } = { check, deliver };
  check();
  try { return await writing.run(scope, run); }
  finally { delete scope.check; delete scope.deliver; }
}

const agent = z.enum(['claude-code', 'codex', 'pi', 'acp']);
const text = z.string().max(1024);
const empty = z.null().optional();
const overrides = z.strictObject({
  name: text.trim().min(1).optional(), prompt: z.string().max(32768).optional(), kind: z.literal('cron').optional(),
  cronExpr: text.trim().min(1).optional(), timezone: text.trim().min(1).optional(),
  recurring: z.boolean().optional(), manual: z.boolean().optional(), intervalMs: z.number().int().positive().nullish(),
  agentKind: agent.optional(), agentDeviceId: text.nullish(), modelAgentKind: agent.optional(), modelAgentDeviceId: text.optional(),
  model: text.optional(), providerId: text.optional(), effort: text.optional(), fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
  workingDir: z.string().max(8192).optional(), useWorktree: z.boolean().optional(), persistentSession: z.boolean().optional(),
  targetSessionId: text.trim().min(1).optional(), silentWhenIdle: z.boolean().optional(), expireAt: z.number().int().positive().nullish(),
  notify: z.strictObject({ desktop: z.boolean(), feishu: z.boolean(), wecomGroup: z.boolean().optional() }).optional(),
  workspaceKind: z.enum(['dialogue','project']).optional(), preRunHook: empty, preRunPlugin: empty,
  groupDelivery: empty, modelGroup: empty, scriptConfig: empty, webhookTrigger: empty,
});

const maxBytes = 32 * 1024;
function jsonSize(value: unknown, level = 0): number {
  if (typeof value === 'string' && value.length > maxBytes) return invalid();
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))) return Buffer.byteLength(JSON.stringify(value));
  if (!value || typeof value !== 'object' || level > 2 ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length > 40) return invalid();
  let bytes = 2, written = 0;
  for (const key of keys) {
    if (typeof key !== 'string' || key.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(key)) return invalid();
    const property = Object.getOwnPropertyDescriptor(value, key)!;
    if (!property.enumerable || !('value' in property)) return invalid();
    if (property.value === undefined) continue;
    bytes += (written++ ? 1 : 0) + Buffer.byteLength(JSON.stringify(key)) + 1 + jsonSize(property.value, level + 1);
    if (bytes > maxBytes) return invalid();
  }
  return bytes;
}

const bodySchema = z.strictObject({ templateId: text, paramValues: z.record(z.string(), text.min(1)).optional(), overrides: overrides.optional() });
export function parseScheduleTemplate(raw: unknown): CreateScheduleInput {
  if (jsonSize(raw) > maxBytes) invalid();
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return invalid();
  const { templateId, paramValues = {}, overrides: o = {} } = parsed.data;
  const t = BUILTIN_TEMPLATES.find(t => templateIds.has(templateId) && t.id === templateId && t.source === 'builtin');
  if (!t) return invalid();
  const params = t.parameters ?? [];
  if (Object.keys(paramValues).some(key => !params.some(p => p.key === key)) ||
    params.some(p => p.required && !paramValues[p.key]?.trim())) invalid();
  const prompt = applyTemplateParams(t.prompt ?? '', paramValues, params);
  return {
    name: o.name ?? t.name, prompt: o.prompt ?? prompt, kind: 'cron',
    cronExpr: o.cronExpr ?? t.cronExpr!, timezone: o.timezone ?? t.timezone ?? resolveSystemTimezone(),
    recurring: o.recurring ?? t.recurring ?? true, manual: o.manual, intervalMs: o.intervalMs ?? undefined,
    agentKind: o.agentKind ?? t.agentKind ?? 'claude-code', agentDeviceId: o.agentDeviceId ?? undefined,
    modelAgentKind: o.modelAgentKind, modelAgentDeviceId: o.modelAgentDeviceId, model: o.model ?? t.model,
    providerId: o.providerId ?? t.providerId, effort: o.effort ?? t.effort, fastMode: o.fastMode ?? t.fastMode,
    workingDir: o.workingDir, useWorktree: o.useWorktree ?? t.useWorktree ?? false, targetSessionId: o.targetSessionId,
    persistentSession: o.persistentSession ?? t.persistentSession, silentWhenIdle: o.silentWhenIdle ?? t.silentWhenIdle,
    notify: o.notify ?? t.notify ?? { desktop: true, feishu: false }, expireAt: o.expireAt,
  };
}

export interface TemplateResources {
  projects(): Promise<string[]>;
  session(id: string): Promise<unknown>;
  projectIdentity?(dir: string): ProjectRootIdentity | undefined;
}

export async function prepareTemplate(raw: unknown, authority: TemplateAuthority, resources: TemplateResources) {
  authority.check();
  const input = parseScheduleTemplate(raw);
  const dir = input.workingDir;
  let root: Awaited<ReturnType<typeof captureProjectRoot>> | undefined;
  if (dir) {
    const registered = await resources.projects();
    authority.check();
    const project = registered.find(p => path.isAbsolute(p) && path.relative(p, dir) === '');
    if (!path.isAbsolute(dir) || !project || dir.split(/[\\/]/).includes('..')) return denied();
    input.workingDir = project;
    const persisted = resources.projectIdentity?.(project);
    root = persisted ? await resolvePersistedProjectRoot(persisted) : await captureProjectRoot(project);
    authority.check();
    assertProjectRootSync(root);
  }
  if (input.targetSessionId) {
    const row = await resources.session(input.targetSessionId);
    authority.check();
    if (!row) denied();
  }
  const check = () => { authority.check(); if (root) assertProjectRootSync(root); };
  check();
  return { input, check };
}

export function captureTemplateAuthority(sender: Check,
  session: () => { dataOwnerId: string | null; generation: number } | null,
  database: () => { userId: string } | null, pending: () => boolean): TemplateAuthority {
  sender();
  const owner = session(), db = database();
  const check = () => {
    sender();
    const now = session();
    if (pending() || !owner?.dataOwnerId || !db || db.userId !== owner.dataOwnerId ||
      now?.dataOwnerId !== owner.dataOwnerId || now.generation !== owner.generation || database() !== db) denied();
  };
  check();
  return { check, deliver: check };
}
