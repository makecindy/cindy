import fs from 'node:fs';
import path from 'node:path';

export function cleanOldUpdateFiles(
  updatesDir: string,
  keepFileName: string,
  persistentFileNames: readonly string[],
): void {
  const keepSet = new Set([
    keepFileName,
    `${keepFileName}.part`,
    `${keepFileName}.meta.json`,
    `${keepFileName}.meta.json.tmp`,
    ...persistentFileNames,
  ]);
  for (const entry of fs.readdirSync(updatesDir, { withFileTypes: true })) {
    if (entry.isDirectory() || keepSet.has(entry.name)) continue;
    try {
      fs.unlinkSync(path.join(updatesDir, entry.name));
    } catch {
    }
  }
}
