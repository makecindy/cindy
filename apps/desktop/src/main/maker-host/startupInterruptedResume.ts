import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MARKER = 'resume-interrupted-tasks-on-startup.json';

export function requestStartupInterruptedResumeMarker(userDataDir: string): (() => void) | undefined {
  const file = path.join(userDataDir, MARKER);
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  const contents = JSON.stringify({
    resume: true,
    reason: 'application-update',
    at: Date.now(),
    token: randomUUID(),
  }) + '\n';
  try {
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, contents, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    try { fs.unlinkSync(temporary); } catch { }
    return undefined;
  }
  return () => {
    try {
      if (fs.readFileSync(file, 'utf8') === contents) fs.unlinkSync(file);
    } catch {
    }
  };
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
