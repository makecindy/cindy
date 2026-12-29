import { lstatSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { isLocalPluginSnapshotId, parseLocalPluginShareDownload, parseLocalPluginShareSnapshot,
  type LocalPluginShareSnapshot } from '@cindy/plugin-protocol';
import { createDownloader, DownloadError } from '../../../desktop/src/main/downloader/service.js';
import { downloadVerifiedPluginObject } from '../../../desktop/src/main/plugin-market/downloadVerifiedPluginCore.js';
import { captureMarketOperation, runMarketOperation, type MarketAuthority } from '../../../desktop/src/main/plugin-market/stage5MarketCatalogCore.js';
import type { LocalMarketSharePorts } from '../../../desktop/src/main/plugin-market/stage5MarketShareCore.js';
import { pinDirectory } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface LocalShareReceiver {
  authority: MarketAuthority;
  local: Pick<LocalMarketSharePorts, 'access' | 'objectUrls' | 'tempRoot'>;
  signal?: AbortSignal;
  fetch(url: string, init: RequestInit, check: () => void): Promise<Response>;
}

const download = createDownloader();

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'The local share or its recipient changed');
}

function same(original: BigIntStats, current: BigIntStats | undefined) {
  return current && original.ino !== 0n && original.dev === current.dev && original.ino === current.ino && original.birthtimeNs === current.birthtimeNs;
}

export function bindLocalShareInstall<T>(receiver: LocalShareReceiver, owner: string, admitted: () => void,
  install: (file: string, snapshot: LocalPluginShareSnapshot, check: () => void) => Promise<T>) {
  const document = captureMarketOperation(receiver.authority);
  if (document.original.owner !== owner) changed();
  return {
    'plugin-market:install-local-share': (id: unknown, expected: unknown) => runMarketOperation(receiver.authority, async () => {
      const current = () => { receiver.signal?.throwIfAborted(); admitted(); document.check(); };
      current();
      const snapshot = parseLocalPluginShareSnapshot(expected);
      if (!isLocalPluginSnapshotId(id) || id !== snapshot.snapshotId) changed();
      const access = receiver.local.access(current);
      const urls = receiver.local.objectUrls();
      function checkRecipient() {
        current();
        access.assertCurrent();
        if (access.owner !== owner || access.realm !== document.original.realm) changed();
      }
      checkRecipient();
      const raw = await access.request('plugin', `/api/local-plugin-shares/${id}/download`);
      const ticket = parseLocalPluginShareDownload(raw, urls);
      const binding = raw as { recipientId?: unknown; realm?: unknown };
      if ((binding.recipientId !== undefined && binding.recipientId !== owner) ||
          (binding.realm !== undefined && binding.realm !== access.realm)) changed();
      const expires = Date.parse(ticket.expiresAt);
      function checkTicket() {
        checkRecipient();
        if (Date.now() >= expires) changed();
      }
      checkTicket();
      if (ticket.snapshot.snapshotId !== id || ticket.snapshot.ghostId !== snapshot.ghostId ||
          ticket.snapshot.version !== snapshot.version || ticket.snapshot.sizeBytes !== snapshot.sizeBytes ||
          ticket.snapshot.sha256 !== snapshot.sha256 || ticket.snapshot.contentSha256 !== snapshot.contentSha256) changed();
      const root = realpathSync.native(receiver.local.tempRoot());
      checkTicket();
      const directory = mkdtempSync(join(root, 'cindy-shared-plugin-install-'));
      const pin = pinDirectory(root, directory);
      const file = join(pin.path, 'package.cindy');
      let identity: BigIntStats | undefined;
      function check() {
        checkTicket();
        if (!same(pin.stat, lstatSync(directory, { bigint: true, throwIfNoEntry: false }))) changed();
        if (identity) {
          const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
          if (!same(identity, now) || !now?.isFile() || now.nlink !== 1n || now.size !== BigInt(snapshot.sizeBytes)) changed();
        }
      }
      const request = async (url: string, init: RequestInit) => {
        check();
        const response = await receiver.fetch(url, init, check);
        try { check(); return { response }; }
        catch (error) { void response.body?.cancel().catch(() => {}); throw error; }
      };
      try {
        if (receiver.signal) {
          const revoked = new AbortController();
          const signal = AbortSignal.any([receiver.signal, revoked.signal]);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const monitor = () => {
            try { check(); }
            catch (error) { revoked.abort(error); return; }
            timer = setTimeout(monitor, Math.min(100, Math.max(1, expires - Date.now())));
          };
          monitor();
          try {
            const result = await download({ url: ticket.url, targetPath: file, request, signal,
              isUrlAllowed: url => url === ticket.url, redirect: 'error', resume: false, existingTarget: 'error',
              retry: { maxAttempts: 1 }, timeout: { connectMs: 60_000, idleMs: 60_000, totalMs: 120_000 },
              sha256: snapshot.sha256, expectedSize: snapshot.sizeBytes, maxBytes: snapshot.sizeBytes,
              assertBeforeWrite: check });
            identity = result.publishedStat ?? changed();
            signal.throwIfAborted();
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof DownloadError)) throw error;
            if (error.code === 'CHECKSUM' || error.code === 'SIZE')
              throwIpcError('GHOST_FILE_INVALID', 'Plugin package size or SHA-256 mismatch');
            if (error.code === 'TIMEOUT') throwIpcError('GHOST_DOWNLOAD_TIMEOUT', 'Plugin download timed out');
            throwIpcError('GHOST_DOWNLOAD_FAILED', 'Plugin download failed');
          } finally { clearTimeout(timer); }
        } else {
          await downloadVerifiedPluginObject(ticket.url, snapshot, file, urls, undefined, request,
            { assertBeforeWrite: check, onPublished(stat) { identity = stat; } });
        }
        check();
        return await install(file, snapshot, check);
      } finally {
        try {
          if (identity?.isFile() && identity.nlink === 1n && same(identity, lstatSync(file, { bigint: true, throwIfNoEntry: false }))) unlinkSync(file);
        } finally {
          pin.close();
          if (same(pin.stat, lstatSync(directory, { bigint: true, throwIfNoEntry: false }))) {
            try { rmdirSync(directory); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error; }
          }
        }
      }
    }),
  };
}
