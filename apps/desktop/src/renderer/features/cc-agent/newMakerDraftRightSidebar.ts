import type { CSSProperties } from 'react';

const PROJECT_DRAFT_RSB_SESSION_PREFIX = '__new_maker_project_draft__:';

export interface NewMakerDraftRightSidebarInput {
  workingDir: string | null | undefined;
  remoteHostId: string | null | undefined;
  deviceLinkDeviceId: string | null | undefined;
}

export interface NewMakerDraftRightSidebarState {
  available: boolean;
  sessionId: string | null;
  workdir: string | null;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
}

export const DRAFT_RIGHT_SIDEBAR_TOGGLE_DRAG_STYLE = {
  WebkitAppRegion: 'no-drag',
} as CSSProperties;

export function makeProjectDraftRightSidebarSessionId(workdir: string): string {
  return `${PROJECT_DRAFT_RSB_SESSION_PREFIX}local:${workdir}`;
}

let draftComposerKey: string | null = null;

export function setDraftRightSidebarComposerKey(composerKey: string | null): void {
  draftComposerKey = composerKey;
}

export function composerDraftKeyForRightSidebarSession(sessionId: string): string {
  return sessionId.startsWith(PROJECT_DRAFT_RSB_SESSION_PREFIX)
    ? draftComposerKey ?? sessionId
    : sessionId;
}

export function resolveNewMakerDraftRightSidebar(
  input: NewMakerDraftRightSidebarInput,
): NewMakerDraftRightSidebarState {
  const workdir = input.workingDir?.trim() || null;
  const remoteHostId = input.remoteHostId ?? null;
  const deviceLinkDeviceId = input.deviceLinkDeviceId ?? null;

  if (!workdir || remoteHostId || deviceLinkDeviceId) {
    return {
      available: false,
      sessionId: null,
      workdir: null,
      remoteHostId: null,
      deviceLinkDeviceId,
    };
  }

  return {
    available: true,
    sessionId: makeProjectDraftRightSidebarSessionId(workdir),
    workdir,
    remoteHostId: null,
    deviceLinkDeviceId: null,
  };
}
