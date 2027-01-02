import fs from 'node:fs';
import path from 'node:path';

export function readSanitizedHostLogs(profile: string): string {
  const dir = path.join(profile, 'logs');
  if (!fs.existsSync(dir)) return '';
  const listAndRead = () => fs.readdirSync(dir).filter(name => !name.startsWith('.main-log-reserve-')).sort().map(file => {
    const sanitized = fs.readFileSync(path.join(dir, file), 'utf8')
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
      .replace(/(?:token|secret|password)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '[redacted]');
    return `\n--- logs/${file} ---\n${sanitized.slice(-8000)}`;
  }).join('');
  try {
    return listAndRead();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return listAndRead();
  }
}
