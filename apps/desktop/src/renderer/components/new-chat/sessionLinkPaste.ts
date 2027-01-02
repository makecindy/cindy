import type { Editor } from '@tiptap/core';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  boundAgentReferenceText,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';
import { silenceMentions, unsilenceMentions } from '@cindy/maker-shared/botGroupChat';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { parseSessionDeepLinkHref } from '@/lib/deepLink';
import { shortSessionId } from '@/lib/sessionId';

import type { MentionChipAttrs } from './MentionChipNode';

export const SESSION_MESSAGE_CHIP_LABEL_MAX_CHARS = 240;

export function summarizeSessionMessageChipLabel(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= SESSION_MESSAGE_CHIP_LABEL_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, SESSION_MESSAGE_CHIP_LABEL_MAX_CHARS - 1)}…`;
}

export function sanitizeSessionChipTitle(title: string): string {
  const label = unsilenceMentions(title).replace(/[[\]]/g, ' ').replace(/@/g, '＠');
  return silenceMentions(label.replace(/\s+/g, ' ').trim());
}

function resolvedMessageAttrs(value: string) {
  const agentText = boundAgentReferenceText(value);
  return {
    label: summarizeSessionMessageChipLabel(value),
    titled: true,
    agentText: agentText.text,
    ...(agentText.truncated ? { agentTextTruncated: true } : {}),
  };
}

export function pastedSessionChipAttrs(seg: {
  href: string;
  label: string | null;
  messageText?: string;
}): MentionChipAttrs {
  const target = parseSessionDeepLinkHref(seg.href);
  const sessionId = target?.sessionId ?? seg.href;
  if (target?.messageClientId) {
    return {
      kind: 'session',
      label: shortSessionId(target.messageClientId),
      path: seg.href,
      titled: false,
      ...(seg.messageText?.trim() ? resolvedMessageAttrs(seg.messageText) : {}),
    };
  }
  const label = seg.label ? sanitizeSessionChipTitle(seg.label) : '';
  return label
    ? { kind: 'session', label, path: seg.href, titled: true }
    : { kind: 'session', label: shortSessionId(sessionId), path: seg.href, titled: false };
}

export function serializeSessionChipText(attrs: MentionChipAttrs): string {
  if (parseSessionDeepLinkHref(attrs.path)?.messageClientId) return attrs.path;
  return attrs.titled && attrs.label ? `[${attrs.label}](${attrs.path})` : attrs.path;
}

export async function resolvePastedSessionMessageText(
  sessionId: string,
  clientId: string,
  deviceId?: string | null,
): Promise<string | null> {
  const { resolveSessionMessageText } = await import('@/lib/sessionMessageText');
  return resolveSessionMessageText(sessionId, clientId, deviceId);
}

export async function resolveSerializedSessionMessageReferencesForSend(
  references: readonly AgentInputReference[],
  resolveMessageText: (
    sessionId: string,
    clientId: string,
    deviceId?: string | null,
  ) => Promise<string | null> = resolvePastedSessionMessageText,
): Promise<AgentInputReference[]> {
  return Promise.all(
    references.map(async (reference): Promise<AgentInputReference> => {
      if (reference.kind !== 'message' || reference.text) return reference;
      try {
        const value = await resolveMessageText(
          reference.sessionId,
          reference.messageClientId,
          parseSessionDeepLinkHref(reference.href)?.deviceId,
        );
        if (!value) return reference;
        const bounded = boundAgentReferenceText(value);
        return {
          ...reference,
          text: bounded.text,
          truncated: bounded.truncated || undefined,
        };
      } catch {
        return reference;
      }
    }),
  );
}

export async function resolvePastedSessionTitle(sessionId: string, deviceId?: string | null): Promise<string | null> {
  if (deviceId && isSharedTaskPeer(deviceId)) {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const title = remoteProjectsStore.getDeviceSessions(deviceId).find(session => session.id === sessionId)?.title?.trim();
    return title ? projectResolvedChipTitle(title) : null;
  }
  if (!deviceId || deviceId === 'local' || deviceId === getCurrentAuthDeviceId()) {
    const sessionService = await import('@/lib/sessionService');
    try {
      const session = await sessionService.get(sessionId);
      const title = session.title?.trim();
      if (title) return projectResolvedChipTitle(title);
    } catch {
    }
    if (deviceId) return null;
  }
  const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
  const remote = remoteProjectsStore.getVisibleMergedRemoteSessions().find(
    (s) => s.id === sessionId && (!deviceId || s.deviceLinkDeviceId === deviceId),
  );
  const remoteTitle = remote?.title?.trim();
  return remoteTitle ? projectResolvedChipTitle(remoteTitle) : null;
}

function projectResolvedChipTitle(title: string): string {
  return projectDraftSessionTitle(title, i18n.t('ccAgent.common.unnamedSession'));
}

interface PendingMessageResolution {
  owner: DataOwnerGeneration;
  done: Promise<void>;
}

const pendingMessageResolutions = new WeakMap<Editor, Map<string, PendingMessageResolution>>();

function patchResolvedMessageChip(editor: Editor, path: string, value: string): void {
  const resolved = resolvedMessageAttrs(value);
  if (!resolved.label || editor.isDestroyed) return;
  const tr = editor.state.tr;
  let changed = false;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'mentionChip') return;
    const attrs = node.attrs as MentionChipAttrs;
    if (attrs.kind !== 'session' || attrs.path !== path) return;
    tr.setNodeMarkup(pos, undefined, {
      ...attrs,
      ...resolved,
    });
    changed = true;
  });
  if (!changed) return;
  tr.setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

function resolveMessageChip(
  editor: Editor,
  path: string,
  target: NonNullable<ReturnType<typeof parseSessionDeepLinkHref>>,
  resolveMessageText: (sessionId: string, clientId: string, deviceId?: string | null) => Promise<string | null>,
): Promise<void> {
  const editorPending = pendingMessageResolutions.get(editor) ?? new Map<string, PendingMessageResolution>();
  pendingMessageResolutions.set(editor, editorPending);
  const existing = editorPending.get(path);
  if (existing && (!target.deviceId || isDataOwnerGenerationCurrent(existing.owner))) return existing.done;

  const owner = getDataOwnerGeneration();
  const done = resolveMessageText(target.sessionId, target.messageClientId!, target.deviceId)
    .then((value) => {
      if (value) patchResolvedMessageChip(editor, path, value);
    })
    .catch(() => {
    })
    .finally(() => {
      if (editorPending.get(path) !== pending) return;
      editorPending.delete(path);
      if (editorPending.size === 0) pendingMessageResolutions.delete(editor);
    });
  const pending = { owner, done };
  editorPending.set(path, pending);
  return done;
}

type MessageLinkTargets = Map<string, NonNullable<ReturnType<typeof parseSessionDeepLinkHref>>>;

function unresolvedMessageTargets(editor: Editor): MessageLinkTargets {
  const pendingTargets: MessageLinkTargets = new Map();
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'mentionChip') return;
    const attrs = node.attrs as MentionChipAttrs;
    if (attrs.kind !== 'session' || attrs.agentText) return;
    const target = parseSessionDeepLinkHref(attrs.path);
    if (target?.messageClientId) pendingTargets.set(attrs.path, target);
  });
  return pendingTargets;
}

async function resolveMessageChips(
  editor: Editor,
  targets: MessageLinkTargets,
  resolveMessageText: (sessionId: string, clientId: string, deviceId?: string | null) => Promise<string | null>,
): Promise<void> {
  await Promise.all(
    [...targets].map(([path, target]) => (
      resolveMessageChip(editor, path, target, resolveMessageText)
    )),
  );
}

function isOtherDevice(deviceId: string | null | undefined): boolean {
  return !!deviceId && deviceId !== 'local' && deviceId !== getCurrentAuthDeviceId();
}

export async function resolveSessionMessageReferencesForSend(
  editor: Editor,
  resolveMessageText: (
    sessionId: string,
    clientId: string,
    deviceId?: string | null,
  ) => Promise<string | null> = resolvePastedSessionMessageText,
): Promise<void> {
  const targets = unresolvedMessageTargets(editor);
  const owner = getDataOwnerGeneration();
  let sameAccount = owner.dataOwnerId !== null;
  const unsubscribe = subscribeDataOwnerGeneration(() => {
    if (getDataOwnerGeneration().dataOwnerId !== owner.dataOwnerId) sameAccount = false;
  });
  try {
    await resolveMessageChips(editor, targets, resolveMessageText);
  } finally {
    unsubscribe();
  }
  if (!sameAccount || isDataOwnerGenerationCurrent(owner) || editor.isDestroyed) return;
  const missed = [...unresolvedMessageTargets(editor)]
    .filter(([path, target]) => targets.has(path) && isOtherDevice(target.deviceId));
  await resolveMessageChips(editor, new Map(missed), resolveMessageText);
}

export function resolveSessionChipTitles(
  editor: Editor,
  resolveTitle: typeof resolvePastedSessionTitle = resolvePastedSessionTitle,
  resolveMessageText: (
    sessionId: string,
    clientId: string,
    deviceId?: string | null,
  ) => Promise<string | null> = resolvePastedSessionMessageText,
): void {
  void resolveMessageChips(editor, unresolvedMessageTargets(editor), resolveMessageText);
  const pendingTargets = new Map<
    string,
    NonNullable<ReturnType<typeof parseSessionDeepLinkHref>>
  >();
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'mentionChip') return;
    const attrs = node.attrs as MentionChipAttrs;
    if (attrs.kind !== 'session' || attrs.titled) return;
    const target = parseSessionDeepLinkHref(attrs.path);
    if (target && !target.messageClientId) pendingTargets.set(attrs.path, target);
  });
  for (const [path, target] of pendingTargets) {
    void resolveTitle(target.sessionId, target.deviceId)
      .then((value) => {
        const display = value ? sanitizeSessionChipTitle(value) : '';
        if (!display || editor.isDestroyed) return;
        const tr = editor.state.tr;
        let changed = false;
        editor.state.doc.descendants((node, pos) => {
          if (node.type.name !== 'mentionChip') return;
          const attrs = node.attrs as MentionChipAttrs;
          if (attrs.kind !== 'session' || attrs.titled) return;
          if (attrs.path !== path) return;
          tr.setNodeMarkup(pos, undefined, {
            ...attrs,
            label: display,
            titled: true,
          });
          changed = true;
        });
        if (!changed) return;
        tr.setMeta('addToHistory', false);
        editor.view.dispatch(tr);
      })
      .catch(() => {
      });
  }
}
