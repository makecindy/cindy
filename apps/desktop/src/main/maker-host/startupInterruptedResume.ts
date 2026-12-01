import fs from 'node:fs';
import path from 'node:path';

const MARKER = 'resume-interrupted-tasks-on-startup.json';

/** Request one startup pass that resumes tasks interrupted by an application update. */
export function requestStartupInterruptedResumeMarker(userDataDir: string): boolean {
  const file = path.join(userDataDir, MARKER);
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, JSON.stringify({
      resume: true,
      reason: 'application-update',
      at: Date.now(),
    }) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, file);
    return true;
  } catch {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    return false;
  }
}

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
