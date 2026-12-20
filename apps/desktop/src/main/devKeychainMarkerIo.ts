import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';

import { isDevProfileFreshnessArtifact, type KeychainIdentityIo } from './devKeychainName.js';

export interface KeychainMarkerIoDeps {
  markerPath: string;
  profileDir: string;
  fsOverrides?: {
    linkSync?: typeof fs.linkSync;
    writeSync?: typeof fs.writeSync;
    statSync?: (path: string) => fs.Stats;
    readSync?: typeof fs.readSync;
  };
}

export function createKeychainMarkerIo(deps: KeychainMarkerIoDeps): KeychainIdentityIo {
  const { markerPath, profileDir } = deps;
  const linkSync = deps.fsOverrides?.linkSync ?? fs.linkSync;
  const writeSync = deps.fsOverrides?.writeSync ?? fs.writeSync;
  const statPath = deps.fsOverrides?.statSync ?? ((p: string) => fs.lstatSync(p));
  const readSync = deps.fsOverrides?.readSync ?? fs.readSync;

  const flushProfileDirImpl = (): boolean => {
    try {
      const dirFd = fs.openSync(profileDir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
      return true;
    } catch {
      return process.platform === 'win32';
    }
  };

  const writeMarkerContentSync = (fd: number, name: string): void => {
    const data = Buffer.from(`${name}\n`, 'utf8');
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) throw new Error('short write while publishing keychain identity marker');
      offset += written;
    }
  };


  type ReadOutcome = ReturnType<KeychainIdentityIo['readMarker']> | 'changed';
  const readMarkerOnce = (): ReadOutcome => {
    try {
      if (fs.lstatSync(markerPath).isSymbolicLink()) return { kind: 'unreadable' };
      const fd = fs.openSync(
        markerPath,
        fs.constants.O_RDONLY |
          (fs.constants.O_NOFOLLOW ?? 0) |
          (fs.constants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile()) return { kind: 'unreadable' };
        const maxBytes = 256;
        const boundedRead = (): Buffer | null => {
          const buf = Buffer.alloc(maxBytes + 1);
          let total = 0;
          while (total < buf.length) {
            const n = readSync(fd, buf, total, buf.length - total, total);
            if (n <= 0) break;
            total += n;
          }
          return total > maxBytes ? null : buf.subarray(0, total);
        };
        const first = boundedRead();
        if (first === null) return { kind: 'unreadable' };
        const value = first.toString('utf8');
        try {
          fs.fsyncSync(fd);
        } catch {
          if (process.platform !== 'win32') return { kind: 'unreadable' };
        }
        try {
          const now = statPath(markerPath);
          if (now.isSymbolicLink()) return 'changed';
          if (now.dev !== opened.dev || now.ino !== opened.ino) return 'changed';
        } catch {
          return 'changed';
        }
        const second = boundedRead();
        if (second === null || !second.equals(first)) return 'changed';
        return { kind: 'present', value };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
        ? { kind: 'absent' }
        : { kind: 'unreadable' };
    }
  };

  return {
    flushProfileDir: flushProfileDirImpl,
    readMarker: () => {
      const MAX_READ_ATTEMPTS = 3;
      for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt += 1) {
        const result = readMarkerOnce();
        if (result !== 'changed') return result;
      }
      return { kind: 'unreadable' };
    },
    claimMarker: (name) => {
      const tmpPath = `${markerPath}.${process.pid}-${randomUUID()}.tmp`;
      try {
        fs.mkdirSync(profileDir, { recursive: true });
        const fd = fs.openSync(tmpPath, 'wx');
        try {
          writeMarkerContentSync(fd, name);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        let linkOutcome: 'claimed' | 'exists' | null;
        try {
          linkSync(tmpPath, markerPath);
          linkOutcome = 'claimed';
        } catch (err) {
          linkOutcome = (err as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'exists' : null;
        } finally {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
          }
        }
        if (linkOutcome === null) {
          try {
            const exclFd = fs.openSync(markerPath, 'wx');
            let contentComplete = false;
            try {
              writeMarkerContentSync(exclFd, name);
              contentComplete = true;
              fs.fsyncSync(exclFd);
            } catch (writeErr) {
              if (!contentComplete) {
                try {
                  fs.unlinkSync(markerPath);
                } catch {
                }
                throw writeErr;
              }
              return 'error';
            } finally {
              fs.closeSync(exclFd);
            }
            linkOutcome = 'claimed';
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return 'error';
            linkOutcome = 'exists';
          }
        }
        if (!flushProfileDirImpl()) return 'error';
        return linkOutcome;
      } catch {
        return 'error';
      }
    },
    profileHasData: () => {
      try {
        return fs.readdirSync(profileDir, { withFileTypes: true }).some((entry) =>
          !isDevProfileFreshnessArtifact(entry.name) &&
          !(entry.isFile() && entry.name === WRITER_ADMISSION_LEDGER_FILE));
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
      }
    },
  };
}
