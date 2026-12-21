import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { ownerScopedPath } from '../dataOwnerPath.js';
import {
  copyGuestOwnerFiles,
  countOwnerMemoryFiles,
  discardGuestOwnerFileCopies,
  forgetGuestOwnerFileCopies,
} from '../guestAdoptionFiles.js';

const roots: string[] = [];

function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-adoption-files-'));
  roots.push(dir);
  return dir;
}

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('guest adoption files', () => {
  it('counts memories without the generated index', () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    write(guest('user-memory', 'user_role.md'), 'fixture');
    write(guest('user-memory', 'MEMORY.md'), 'index');
    write(guest('maker-memory', '-work-app', 'project_notes.md'), 'fixture');
    write(guest('maker-memory', '-work-app', 'fts.db'), 'index');
    expect(countOwnerMemoryFiles(userData, 'local-v1')).toBe(2);
    expect(countOwnerMemoryFiles(userData, 'owner-a')).toBe(0);
  });

  it('copies picked files without overwriting or carrying search indexes', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('model-groups.json'), 'guest-groups');
    write(guest('project-icons.json'), 'guest-icons');
    write(guest('memory-settings.json'), 'guest-memory-settings');
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(guest('maker-memory', '-work-app', 'project_notes.md'), 'guest-project-memory');
    write(guest('maker-memory', '-work-app', 'fts.db'), 'index');
    write(guest('maker-memory', '-work-app', 'fts.db-wal'), 'index');
    write(owner('model-groups.json'), 'owner-groups');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true });

    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.existsSync(owner('project-icons.json'))).toBe(false);
    expect(fs.readFileSync(owner('memory-settings.json'), 'utf8')).toBe('guest-memory-settings');
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');
    expect(fs.readFileSync(owner('maker-memory', '-work-app', 'project_notes.md'), 'utf8')).toBe(
      'guest-project-memory',
    );
    expect(fs.existsSync(owner('maker-memory', '-work-app', 'fts.db'))).toBe(false);
    expect(fs.existsSync(owner('maker-memory', '-work-app', 'fts.db-wal'))).toBe(false);
    expect(fs.readFileSync(guest('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: false });
    expect(fs.readFileSync(owner('project-icons.json'), 'utf8')).toBe('guest-icons');
  });

  it('undoes only the files it copied when the adoption is abandoned', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('model-groups.json'), 'guest-groups');
    write(guest('provider-order-prefs.json'), 'guest-order');
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(guest('maker-memory', '-work-app', 'project_notes.md'), 'guest-project-memory');
    write(owner('model-groups.json'), 'owner-groups');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: true });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(true);
    fs.appendFileSync(
      owner('guest-adoption-copied-files.jsonl'),
      `${JSON.stringify({ copy: guest('model-groups.json') })}\n${JSON.stringify(guest('model-groups.json'))}\nnot-json\n`,
    );

    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.existsSync(owner('provider-order-prefs.json'))).toBe(false);
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
    expect(fs.existsSync(owner('maker-memory', '-work-app', 'project_notes.md'))).toBe(false);
    expect(fs.existsSync(owner('guest-adoption-copied-files.jsonl'))).toBe(false);
    expect(fs.readFileSync(guest('model-groups.json'), 'utf8')).toBe('guest-groups');
    expect(countOwnerMemoryFiles(userData, 'owner-a')).toBe(0);
    await expect(discardGuestOwnerFileCopies(userData, 'owner-a')).resolves.toBeUndefined();
  });

  it('records each copy before making it, so nothing is copied without a way back', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    fs.mkdirSync(owner('guest-adoption-copied-files.jsonl'), { recursive: true });

    await expect(
      copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true }),
    ).rejects.toMatchObject({ code: 'EISDIR' });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);

    fs.rmSync(owner('guest-adoption-copied-files.jsonl'), { recursive: true });
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true });
    const lines = fs
      .readFileSync(owner('guest-adoption-copied-files.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([{ copy: owner('user-memory', 'user_role.md') }]);
  });

  it('never undoes a file that was already there when the copy raced it', async () => {
    const userData = root();
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(owner('user-memory', 'user_role.md'), 'owner-memory');
    write(
      owner('guest-adoption-copied-files.jsonl'),
      `${JSON.stringify({ copy: owner('user-memory', 'user_role.md') })}\n${JSON.stringify({ keep: owner('user-memory', 'user_role.md') })}\n`,
    );

    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('owner-memory');
  });

  it('keeps copied files once the adoption finishes', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true });
    await forgetGuestOwnerFileCopies(userData, 'owner-a');
    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');
    expect(fs.existsSync(owner('guest-adoption-copied-files.jsonl'))).toBe(false);
  });
});
