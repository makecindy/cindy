import fs from 'node:fs';
import path from 'node:path';
import { onTestFinished, vi } from 'vitest';
import * as media from '../outboxProtection.js';

// The fixture allocates this profile with mkdtemp and controls every writer
// for its lifetime. Bind that ownership to the directory's identity.
export function useIsolatedOutboxRoot(profile: string) {
  const blobs = path.join(profile, 'cindy-media', 'blobs');
  fs.mkdirSync(blobs, { recursive: true });
  const expected = fs.statSync(blobs, { bigint: true });
  const filter = media.filterOutboxCandidates;
  const spy = vi.spyOn(media, 'filterOutboxCandidates').mockImplementation((hashes, consume) =>
    filter(hashes, consume, current => {
      const actual = fs.statSync(current, { bigint: true });
      if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.ino === 0n) {
        throw new Error('Outbox profile is outside fixture ownership');
      }
    }));
  onTestFinished(() => spy.mockRestore());
}
