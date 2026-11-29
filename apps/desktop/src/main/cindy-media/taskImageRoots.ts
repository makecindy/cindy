import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { sessions } from '../localDb/schema.js';

export function claudeScratchpadTempBase(platform: NodeJS.Platform = process.platform): string {
  // Claude uses /tmp on Unix, including macOS where os.tmpdir() differs.
  return process.env.CLAUDE_CODE_TMPDIR || (platform === 'win32' ? os.tmpdir() : '/tmp');
}
export type SessionImageScope = Pick<
  typeof sessions.$inferSelect,
  'id' | 'workingDir' | 'sdkSessionId' | 'agentKind' | 'remoteHostId' | 'status' | 'clearedAt'
>;
/** CC 2.1.280's scratchpad layout. Identity comes from the Host session, never the URL.
 * Long project keys use a native hash; do not guess that hash or scan other tasks.
 */
export function claudeScratchpadPath(
  session: Pick<SessionImageScope, 'workingDir' | 'sdkSessionId' | 'agentKind'>,
  tempBase = claudeScratchpadTempBase(),
  uid = process.getuid?.() ?? 0,
): string | null {
  if (
    session.agentKind !== 'cc' ||
    !session.workingDir ||
    session.workingDir.length > 200 ||
    !session.sdkSessionId ||
    !/^[a-f0-9-]{36}$/i.test(session.sdkSessionId)
  )
    return null;
  return path.join(
    tempBase,
    `claude-${uid}`,
    session.workingDir.replace(/[^a-zA-Z0-9]/g, '-'),
    session.sdkSessionId,
    'scratchpad',
  );
}

export async function taskImageRoots(session: SessionImageScope): Promise<string[]> {
  if (session.remoteHostId || session.status === 'deleted' || !session.workingDir) return [];
  const roots: string[] = [];
  try {
    roots.push(await fs.realpath(session.workingDir));
  } catch {
    /* missing workdir */
  }
  const configuredTempBase = claudeScratchpadTempBase();
  const scratchpad = claudeScratchpadPath(session, configuredTempBase);
  if (scratchpad) {
    try {
      // /tmp may itself alias /private/tmp. No task-owned path component may redirect elsewhere.
      const tempBase = await fs.realpath(configuredTempBase);
      const expected = path.join(tempBase, path.relative(configuredTempBase, scratchpad));
      const actual = await fs.realpath(scratchpad);
      if (actual === expected) roots.push(actual);
    } catch {
      /* native scratchpad has not been created (or was cleaned) */
    }
  }
  return roots;
}
