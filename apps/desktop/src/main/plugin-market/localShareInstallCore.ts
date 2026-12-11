import fs from 'node:fs/promises';
import path from 'node:path';
import { isLocalPluginSnapshotId, parseLocalPluginShareDownload, parseLocalPluginShareSnapshot, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function installSharedPlugin(snapshotId: string, expected: unknown, prompt: GhostInstallConsentPrompt, ports: {
  access(): { assertCurrent(): void; ticket(id: string): Promise<unknown> };
  tempRoot(): string;
  urlOptions(): PluginObjectUrlOptions | undefined;
  download(url: string, expected: { sha256: string; sizeBytes: number }, file: string): Promise<void>;
  install(file: string, options: { ghostId: string; version: string; sha256: string; prompt: GhostInstallConsentPrompt; assertCurrent(): void }): Promise<InstalledGhost>;
}) {
  if (!isLocalPluginSnapshotId(snapshotId)) throwIpcError('INVALID_PARAMS', 'Invalid local share ID');
  const snapshot = parseLocalPluginShareSnapshot(expected);
  if (snapshot.snapshotId !== snapshotId) throwIpcError('INVALID_PARAMS', 'Invalid local share binding');
  const access = ports.access();
  const assertCurrent = () => { access.assertCurrent(); };
  assertCurrent();
  const ticket = parseLocalPluginShareDownload(await access.ticket(snapshotId), ports.urlOptions());
  assertCurrent();
  if (ticket.snapshot.snapshotId !== snapshotId || ticket.snapshot.sha256 !== snapshot.sha256 ||
      ticket.snapshot.sizeBytes !== snapshot.sizeBytes || ticket.snapshot.ghostId !== snapshot.ghostId ||
      ticket.snapshot.version !== snapshot.version || new Date(ticket.expiresAt).getTime() <= Date.now())
    throwIpcError('PRECONDITION_FAILED', 'The shared package changed');
  const directory = await fs.mkdtemp(path.join(ports.tempRoot(), 'cindy-shared-plugin-install-'));
  const filePath = path.join(directory, 'package.cindy');
  try {
    assertCurrent();
    await ports.download(ticket.url, { sha256: snapshot.sha256, sizeBytes: snapshot.sizeBytes }, filePath);
    assertCurrent();
    return await ports.install(filePath, {
      ghostId: snapshot.ghostId, version: snapshot.version, sha256: snapshot.sha256,
      prompt, assertCurrent,
    });
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
