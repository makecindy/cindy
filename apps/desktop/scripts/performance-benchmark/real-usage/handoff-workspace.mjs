import assert from 'node:assert/strict';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

// Resolve the current product session's managed workspace before staging a blinded input.
export async function codexHandoffWorkspace(page, profile, sid) {
  const session = await page.evaluate(async id => {
    const active = () => location.hash.split('?')[0] === '#/cc-agent/' + id;
    if (!active()) return null;
    const row = await window.electronAPI.localDb.sessions.get(id);
    return active() && row ? {id:row.id, engine:row.agentKind, workspaceKind:row.workspaceKind, cwd:row.workingDir} : null;
  }, sid);
  assert(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(sid) && session?.id === sid &&
    session.engine === 'codex' && session.workspaceKind === 'dialogue' && typeof session.cwd === 'string' &&
    path.isAbsolute(session.cwd), 'Missing current Codex dialogue workspace');
  const profileRoot = await realpath(profile);
  const owners = path.join(profileRoot, 'owners');
  const cwd = await realpath(session.cwd);
  const parts = path.relative(owners, cwd).split(path.sep);
  assert(!path.relative(session.cwd, cwd) && parts.length === 4 && /^[a-f\d]{20}$/i.test(parts[0]) &&
    parts[1] === 'dialogues' && /^\d{4}-\d{2}-\d{2}$/.test(parts[2]) && parts[3] === sid &&
    (await stat(cwd)).isDirectory(), 'Codex handoff workspace outside the owned dialogue');
  return cwd;
}
