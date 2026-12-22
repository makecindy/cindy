import type { Editor } from '@tiptap/core';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  boundAgentReferenceText,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';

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
  return title.replace(/[[\]]/g, ' ').replace(/@/g, '＠').replace(/\s+/g, ' ').trim();
}

export function pastedSessionChipAttrs(seg: {
  href: string;
  label: string | null;
}): MentionChipAttrs {
  const target = parseSessionDeepLinkHref(seg.href);
  const sessionId = target?.sessionId ?? seg.href;
  if (target?.messageClientId) {
    return {
      kind: 'session',
      label: shortSessionId(target.messageClientId),
      path: seg.href,
      titled: false,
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

const pendingMessageResolutions = new WeakMap<Editor, Map<string, Promise<void>>>();

function patchResolvedMessageChip(editor: Editor, path: string, value: string): void {
  const display = summarizeSessionMessageChipLabel(value);
  if (!display || editor.isDestroyed) return;
  const agentText = boundAgentReferenceText(value);
  const tr = editor.state.tr;
  let changed = false;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'mentionChip') return;
    const attrs = node.attrs as MentionChipAttrs;
    if (attrs.kind !== 'session' || attrs.path !== path) return;
    tr.setNodeMarkup(pos, undefined, {
      ...attrs,
      label: display,
      titled: true,
      agentText: agentText.text,
      ...(agentText.truncated ? { agentTextTruncated: true } : {}),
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
  let editorPending = pendingMessageResolutions.get(editor);
  if (!editorPending) {
    editorPending = new Map();
    pendingMessageResolutions.set(editor, editorPending);
  }
  const existing = editorPending.get(path);
  if (existing) return existing;

  const pending = resolveMessageText(target.sessionId, target.messageClientId!, target.deviceId)
    .then((value) => {
      if (value) patchResolvedMessageChip(editor, path, value);
    })
    .catch(() => {
    })
    .finally(() => {
      editorPending?.delete(path);
      if (editorPending?.size === 0) pendingMessageResolutions.delete(editor);
    });
  editorPending.set(path, pending);
  return pending;
}

export async function resolveSessionMessageReferencesForSend(
  editor: Editor,
  resolveMessageText: (
    sessionId: string,
    clientId: string,
    deviceId?: string | null,
  ) => Promise<string | null> = resolvePastedSessionMessageText,
): Promise<void> {
  const pendingTargets = new Map<
    string,
    NonNullable<ReturnType<typeof parseSessionDeepLinkHref>>
  >();
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'mentionChip') return;
    const attrs = node.attrs as MentionChipAttrs;
    if (attrs.kind !== 'session' || attrs.agentText) return;
    const target = parseSessionDeepLinkHref(attrs.path);
    if (target?.messageClientId) pendingTargets.set(attrs.path, target);
  });
  await Promise.all(
    [...pendingTargets].map(([path, target]) => (
      resolveMessageChip(editor, path, target, resolveMessageText)
    )),
  );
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
  void resolveSessionMessageReferencesForSend(editor, resolveMessageText);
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
