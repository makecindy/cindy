import path from 'node:path';
import { getMakerIfReady } from '../maker-host/index.js';
import type { CollectionInspectionOptions } from './readers/collections.js';

export interface KnownWorkspacesInspection {
  knownWorkspaces: NonNullable<CollectionInspectionOptions['knownWorkspaces']>;
  knownWorkspacesComplete: false;
}

export function readKnownWorkspaces(): KnownWorkspacesInspection {
  try {
    const sessions = getMakerIfReady()?.listActiveSessions() ?? [];
    const knownWorkspaces = new Set<string>();
    for (const session of sessions) {
      if (session.remoteHostId !== null || typeof session.workDir !== 'string'
        || !path.isAbsolute(session.workDir) || session.workDir.includes('\0')) continue;
      knownWorkspaces.add(session.workDir);
    }
    return { knownWorkspaces: [...knownWorkspaces], knownWorkspacesComplete: false };
  } catch {
    return { knownWorkspaces: [], knownWorkspacesComplete: false };
  }
}
