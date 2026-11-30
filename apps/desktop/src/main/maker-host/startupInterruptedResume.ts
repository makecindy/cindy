import fs from 'node:fs';
import path from 'node:path';

const MARKER = 'resume-interrupted-tasks-on-startup.json';

export function consumeStartupInterruptedResumeMarker(userDataDir: string): boolean {
  const file = path.join(userDataDir, MARKER);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    const value = JSON.parse(raw) as { resume?: unknown };
    return value.resume === true;
  } catch {
    return false;
  }
}

