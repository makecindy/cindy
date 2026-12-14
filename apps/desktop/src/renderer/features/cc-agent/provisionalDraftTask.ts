import type { JSONContent } from '@tiptap/core';

import {
  getDataOwnerGeneration,
  isDataOwnerIdCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { emitAutoTitlePreview, emitAutoTitlePreviewCleared } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';

import {
  getProvisionalDraftProjectTaskId,
  getProvisionalDraftTaskId,
  setProvisionalDraftTaskId,
  subscribeProvisionalDraftTaskId,
} from './lib/provisionalDraftTaskId';

const log = createLogger('provisional-draft-task');

export interface ProvisionalDraftCreateArgs {
  id: string;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  model: string;
  effort: string;
  permissionMode: string;
  fastMode?: boolean | 'ultrafast';
  planModeEnabled?: boolean;
  workingDir?: string;
  workspaceKind: 'project' | 'dialogue';
  extraDirs?: string[];
  writableDirs?: string[];
  remoteHostId?: string;
  agentDeviceId?: string;
  providerId?: string | null;
}

interface Current {
  id: string;
  key: string;
  session: Session;
  title: string | null;
  owner: DataOwnerGeneration;
}

let current: Current | null = null;
let chain: Promise<unknown> = Promise.resolve();
let generation = 0;
let pendingOpen: {
  id: string;
  key: string;
  owner: DataOwnerGeneration;
  seq: number;
  retired: boolean;
} | null = null;
let pendingOpenSeq = 0;
const retiringIds = new Set<string>();
let claimedId: string | null = null;

function activePendingOpen() {
  if (pendingOpen && !isDataOwnerIdCurrent(pendingOpen.owner)) {
    pendingOpen = null;
  }
  return pendingOpen;
}

function retireProvisionalId(staleId: string): void {
  if (pendingOpen && pendingOpen.id === staleId) {
    pendingOpen.retired = true;
  }
  if (retiringIds.has(staleId)) return;
  retiringIds.add(staleId);
  void discardProvisionalDraftTask(() => current?.id === staleId && current.id !== claimedId);
}

function notify(): void {
  const claimedProjectId = current && current.id === claimedId ? current.id : false;
  setProvisionalDraftTaskId(current && !claimedProjectId ? current.id : null, claimedProjectId);
}

function serial<T>(op: () => Promise<T>): Promise<T> {
  const next = chain.then(op, op);
  chain = next.catch(() => undefined);
  return next;
}

export function provisionalDraftArgsKey(args: ProvisionalDraftCreateArgs): string {
  const list = (dirs?: string[]) => (dirs && dirs.length > 0 ? [...dirs] : []);
  return JSON.stringify([
    args.agentKind,
    args.model,
    args.effort || '',
    args.permissionMode,
    args.fastMode ?? false,
    args.planModeEnabled ?? false,
    args.workingDir || '',
    args.workspaceKind,
    list(args.extraDirs),
    list(args.writableDirs),
    args.remoteHostId || '',
    args.agentDeviceId || '',
    args.providerId ?? null,
  ]);
}

export function canOpenProvisionalDraftTask(args: ProvisionalDraftCreateArgs): boolean {
  return (
    args.agentKind !== 'acp' &&
    !!args.model &&
    !args.remoteHostId &&
    !args.agentDeviceId &&
    (args.writableDirs?.length ?? 0) === 0 &&
    (args.workspaceKind === 'dialogue' || !!args.workingDir)
  );
}

export const provisionalDraftTaskId = getProvisionalDraftTaskId;

export function provisionalDraftTaskIdForCurrentOwner(): string | null {
  releaseForeignCurrent();
  return current && !retiringIds.has(current.id) && current.id !== claimedId ? current.id : null;
}
export const subscribeProvisionalDraftTask = subscribeProvisionalDraftTaskId;

export function provisionalDraftTaskGeneration(): number {
  return generation;
}

function releaseForeignCurrent(): void {
  activePendingOpen();
  if (!current || isDataOwnerIdCurrent(current.owner)) return;
  current = null;
  retiringIds.clear();
  claimedId = null;
  notify();
}

async function discardCurrent(): Promise<boolean> {
  releaseForeignCurrent();
  const target = current;
  if (!target) return true;
  let removed = false;
  try {
    const result = await window.electronAPI.maker.discardProvisionalSession?.(target.id);
    removed = !result?.remaining;
  } catch (error) {
    log.warn('discard provisional task failed', error);
  }
  retiringIds.delete(target.id);
  if (!removed) return false;
  if (current === target) {
    current = null;
    notify();
  }
  if (target.title) emitAutoTitlePreviewCleared(target.id);
  sessionsStore.removeLocal(target.id);
  makerChatStore.purgeSession(target.id);
  return true;
}

export function ensureProvisionalDraftTask(
  args: ProvisionalDraftCreateArgs,
): Promise<Session | null> {
  const queuedKey = provisionalDraftArgsKey(args);
  const queuedOwner = getDataOwnerGeneration();
  const seq = ++pendingOpenSeq;
  const op = { id: args.id, key: queuedKey, owner: queuedOwner, seq, retired: false };
  pendingOpen = op;
  return serial(async () => {
    try {
      releaseForeignCurrent();
      if (op.retired || retiringIds.has(args.id)) {
        if (current?.id !== args.id) retiringIds.delete(args.id);
        return null;
      }
      const key = queuedKey;
      if (current && current.id === args.id && current.key === key) {
        return current.session;
      }
      if (!(await discardCurrent())) return null;
      if (op.retired || retiringIds.has(args.id)) {
        if (current?.id !== args.id) retiringIds.delete(args.id);
        return null;
      }
      if (!canOpenProvisionalDraftTask(args)) return null;
      const owner = getDataOwnerGeneration();
      let session: Session;
      try {
        session = await sessionService.create({ ...args, provisional: true });
      } catch (error) {
        log.info('provisional task not opened', error);
        return null;
      }
      if (!isDataOwnerIdCurrent(owner)) return null;
      if (op.retired || retiringIds.has(session.id)) {
        current = { id: session.id, key, session, title: null, owner };
        if (!(await discardCurrent())) {
          generation += 1;
          notify();
          sessionsStore.prependCreated(session);
        }
        return null;
      }
      current = { id: session.id, key, session, title: null, owner };
      generation += 1;
      notify();
      sessionsStore.prependCreated(session);
      return session;
    } finally {
      if (pendingOpen?.seq === seq) pendingOpen = null;
    }
  });
}

export function discardProvisionalDraftTask(shouldDiscard: () => boolean = () => true): Promise<void> {
  return serial(async () => {
    if (current && current.id === claimedId) return;
    if (shouldDiscard()) await discardCurrent();
  });
}

export function prepareProvisionalDraftForSend(
  args: ProvisionalDraftCreateArgs,
  mintSessionId: () => string,
  options?: { disallowReuse?: boolean },
): string {
  releaseForeignCurrent();
  const disallowReuse = options?.disallowReuse === true;
  const wantedKey = provisionalDraftArgsKey(args);
  const pending = activePendingOpen();
  const isRetiring = retiringIds.has(args.id);
  const currentMatch =
    !disallowReuse && current !== null && current.id === args.id && current.key === wantedKey && !isRetiring;
  const pendingMatch =
    !disallowReuse && pending !== null && pending.id === args.id && pending.key === wantedKey && !pending.retired && !isRetiring;
  if (currentMatch || pendingMatch) {
    claimedId = args.id;
    setProvisionalDraftTaskId(null, args.id);
    return args.id;
  }
  if ((args.writableDirs?.length ?? 0) > 0) return args.id;
  const currentCollision = current !== null && current.id === args.id;
  const pendingCollision = pending !== null && pending.id === args.id;
  if (!currentCollision && !pendingCollision && !isRetiring) return args.id;
  retireProvisionalId(args.id);
  return mintSessionId();
}

export const detachMismatchedProvisionalDraftForSend = prepareProvisionalDraftForSend;

export class ProvisionalDraftTaskBusyError extends Error {
  constructor(sessionId: string) {
    super(`unsent task ${sessionId} could not be removed before creating the task`);
    this.name = 'ProvisionalDraftTaskBusyError';
  }
}

export function takeProvisionalDraftTask(
  args: ProvisionalDraftCreateArgs,
): Promise<Session | null> {
  releaseForeignCurrent();
  const pending = activePendingOpen();
  if (current?.id !== args.id && pending?.id !== args.id) {
    if (claimedId === args.id) {
      claimedId = null;
      if (!current && getProvisionalDraftProjectTaskId() === args.id) {
        setProvisionalDraftTaskId(null);
      }
    }
    const staleId = current?.id ?? pending?.id ?? null;
    if (staleId) retireProvisionalId(staleId);
    return Promise.resolve(null);
  }
  return serial(async () => {
    try {
      releaseForeignCurrent();
      if (!current) {
        if (claimedId === args.id && getProvisionalDraftProjectTaskId() === args.id) {
          setProvisionalDraftTaskId(null);
        }
        return null;
      }
      if (current.id !== args.id || current.key !== provisionalDraftArgsKey(args)) {
        const blocked = current.id === args.id ? current.id : null;
        if (!(await discardCurrent()) && blocked) throw new ProvisionalDraftTaskBusyError(blocked);
        return null;
      }
      const taken = current;
      try {
        await window.electronAPI.maker.commitProvisionalSession?.(taken.id);
      } catch (error) {
        log.warn('commit provisional task failed', error);
      }
      if (!isDataOwnerIdCurrent(taken.owner)) {
        releaseForeignCurrent();
        throw new ProvisionalDraftTaskBusyError(taken.id);
      }
      current = null;
      retiringIds.delete(taken.id);
      setProvisionalDraftTaskId(null, true);
      return taken.session;
    } finally {
      if (claimedId === args.id) claimedId = null;
    }
  });
}

export function previewProvisionalDraftTitle(title: string | null): void {
  if (!current || current.id === claimedId || retiringIds.has(current.id) || current.title === title) return;
  current.title = title;
  if (title) emitAutoTitlePreview(current.id, title);
  else emitAutoTitlePreviewCleared(current.id);
}

export function composerDocPlainText(doc: JSONContent | null | undefined): string {
  if (!doc) return '';
  const parts: string[] = [];
  const walk = (node: JSONContent) => {
    if (node.type === 'text') parts.push(node.text ?? '');
    else if (node.type === 'hardBreak') parts.push('\n');
    else if (node.attrs && typeof (node.attrs as { label?: unknown }).label === 'string') {
      parts.push((node.attrs as { label: string }).label);
    }
    node.content?.forEach(walk);
    if (node.type === 'paragraph' || node.type === 'heading') parts.push('\n');
  };
  walk(doc);
  return parts.join('').trim();
}

export function resetProvisionalDraftTaskForTest(): void {
  current = null;
  pendingOpen = null;
  pendingOpenSeq = 0;
  retiringIds.clear();
  claimedId = null;
  chain = Promise.resolve();
  generation = 0;
  setProvisionalDraftTaskId(null);
}
