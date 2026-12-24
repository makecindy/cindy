import fs from 'node:fs';
import path from 'node:path';

import { normalizePrivacyScreenImageUrl } from '../shared/awayGuard.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const MAX_REFERENCE_BYTES = 64 * 1024;

export function readPrivacyScreenImageReferences(profile: string): string[] {
  const file = path.join(profile, 'window-behavior-settings.json');
  let exists = true;
  try {
    fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    exists = false;
  }
  if (!exists) return [];
  const bytes = readBoundedFileNoFollowSync(file, MAX_REFERENCE_BYTES);
  if (!bytes) throw new Error('Cannot read privacy screen image references');
  const raw: unknown = JSON.parse(bytes.toString('utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid privacy screen image references');
  const record = raw as Record<string, unknown>;
  return [record.privacyScreenImageUrl, record.privacyScreenCustomImageUrl]
    .map((value) => {
      const url = normalizePrivacyScreenImageUrl(value);
      if (value !== undefined && value !== '' && !url)
        throw new Error('Invalid privacy screen image reference');
      return url;
    })
    .filter(Boolean);
}
