import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  vi.restoreAllMocks();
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

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });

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

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: false, partners: false });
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

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: true, partners: false });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(true);
    fs.appendFileSync(
      owner('guest-adoption-copied-files.jsonl'),
      [
        JSON.stringify({ copy: guest('model-groups.json'), stage: guest('model-groups.json') }),
        JSON.stringify({ copy: owner('model-groups.json'), stage: owner('model-groups.json') }),
        JSON.stringify(guest('model-groups.json')),
        'not-json',
        '',
      ].join('\n'),
    );

    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.existsSync(owner('provider-order-prefs.json'))).toBe(false);
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
    expect(fs.existsSync(owner('maker-memory', '-work-app', 'project_notes.md'))).toBe(false);
    expect(fs.existsSync(owner('guest-adoption-copied-files.jsonl'))).toBe(false);
    expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);
    expect(fs.readFileSync(guest('model-groups.json'), 'utf8')).toBe('guest-groups');
    expect(countOwnerMemoryFiles(userData, 'owner-a')).toBe(0);
    await expect(discardGuestOwnerFileCopies(userData, 'owner-a')).resolves.toBeUndefined();
  });

  it('never publishes a copy it could not record', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    fs.mkdirSync(owner('guest-adoption-copied-files.jsonl'), { recursive: true });

    await expect(
      copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false }),
    ).rejects.toThrow();

    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('only shows a copied file once it is complete, so a retry after a crash finishes it', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockRejectedValueOnce(Object.assign(new Error('fixture'), { code: 'EIO' }));

    await expect(
      copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false }),
    ).rejects.toMatchObject({ code: 'EIO' });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('keeps a retry undoable after power loss cut the last copy record short', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(owner('guest-adoption-copied-files.jsonl'), '{"copy":"');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('never undoes a file the account wrote itself while the copy was in flight', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    const link = fs.promises.link.bind(fs.promises);
    vi.spyOn(fs.promises, 'link').mockImplementationOnce(async (existing, created) => {
      write(String(created), 'owner-memory');
      return link(existing, created);
    });

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('owner-memory');
    expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);
  });

  it('copies onto drives without hard links, still never overwriting and still undoable', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('model-groups.json'), 'guest-groups');
    write(guest('provider-order-prefs.json'), 'guest-order');
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(owner('model-groups.json'), 'owner-groups');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.readFileSync(owner('provider-order-prefs.json'), 'utf8')).toBe('guest-order');
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.existsSync(owner('provider-order-prefs.json'))).toBe(false);
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
    expect(fs.readFileSync(guest('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');
  });

  it('never undoes a file the account wrote itself on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockImplementation(async (_existing, created) => {
      write(String(created), 'owner-memory');
      throw Object.assign(new Error('fixture'), { code: 'EOPNOTSUPP' });
    });

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('owner-memory');
  });

  it('redoes a copy a crash left half-written on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    fs.truncateSync(owner('user-memory', 'user_role.md'), 'guest-'.length);
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('redoes a copy a crash left empty before it was recorded on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    const target = owner('user-memory', 'user_role.md');
    const stage = owner('guest-adoption-staging', 'crashed-stage');
    write(stage, 'guest-memory');
    write(target, '');
    write(
      owner('guest-adoption-copied-files.jsonl'),
      [JSON.stringify({ copy: target, stage }), JSON.stringify({ copy: target, stage, mode: 'creating' }), ''].join('\n'),
    );
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(target, 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('never undoes a file raced in with the same bytes on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockImplementation(async (_existing, created) => {
      write(String(created), 'guest-');
      throw Object.assign(new Error('fixture'), { code: 'EPERM' });
    });

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-');
  });

  it('leaves nothing behind when a copy on a drive without hard links cannot be recorded', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));
    type Appender = { appendFile(data: string | Uint8Array, options?: unknown): Promise<void> };
    const probe = await fs.promises.open(path.join(userData, 'probe'), 'w');
    const handles = Object.getPrototypeOf(probe) as Appender;
    await probe.close();
    const append = handles.appendFile;
    vi.spyOn(handles, 'appendFile').mockImplementation(function (this: Appender, data, options) {
      if (String(data).includes('"mode":"copy"')) {
        return Promise.reject(Object.assign(new Error('fixture'), { code: 'ENOSPC' }));
      }
      return append.call(this, data, options);
    });

    await expect(
      copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false }),
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('brings each buddy’s own folder only when buddies are picked, and can undo it', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('bots', 'bot-1', 'SOUL.md'), 'guest-soul');
    write(guest('bots', 'bot-1', 'memories', 'USER.md'), 'guest-buddy-memory');
    write(guest('bots', 'bot-1', 'skills', 'notes', 'SKILL.md'), 'guest-buddy-skill');
    write(guest('bots', 'bot-1', 'workspace', 'draft.md'), 'guest-buddy-file');
    write(guest('bots', 'bot-1', 'workbench.json'), '{}');
    write(guest('bots', 'bot-1', 'SOUL.md.tmp-41-2'), 'partial');
    write(guest('bots', 'bot-1.migrating-41-3', 'SOUL.md'), 'staging');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: true, partners: false });
    expect(fs.existsSync(owner('bots'))).toBe(false);

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: false, partners: true });
    expect(fs.readFileSync(owner('bots', 'bot-1', 'SOUL.md'), 'utf8')).toBe('guest-soul');
    expect(fs.readFileSync(owner('bots', 'bot-1', 'memories', 'USER.md'), 'utf8')).toBe('guest-buddy-memory');
    expect(fs.readFileSync(owner('bots', 'bot-1', 'skills', 'notes', 'SKILL.md'), 'utf8')).toBe('guest-buddy-skill');
    expect(fs.readFileSync(owner('bots', 'bot-1', 'workspace', 'draft.md'), 'utf8')).toBe('guest-buddy-file');
    expect(fs.existsSync(owner('bots', 'bot-1', 'workbench.json'))).toBe(true);
    expect(fs.existsSync(owner('bots', 'bot-1', 'SOUL.md.tmp-41-2'))).toBe(false);
    expect(fs.existsSync(owner('bots', 'bot-1.migrating-41-3'))).toBe(false);

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('bots', 'bot-1', 'SOUL.md'))).toBe(false);
    expect(fs.existsSync(owner('bots', 'bot-1', 'workspace', 'draft.md'))).toBe(false);
    expect(fs.readFileSync(guest('bots', 'bot-1', 'SOUL.md'), 'utf8')).toBe('guest-soul');
  });

  it('keeps copied files once the adoption finishes', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await forgetGuestOwnerFileCopies(userData, 'owner-a');
    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');
    expect(fs.existsSync(owner('guest-adoption-copied-files.jsonl'))).toBe(false);
    expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);
  });

  it('stages read-only git objects and executable scripts inside buddy workspaces and cleans up cleanly', async () => {
    for (const fallbackCopy of [false, true]) {
      vi.restoreAllMocks();
      const userData = root();
      const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
      const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
      const gitObject = guest('bots', 'bot-1', 'workspace', '.git', 'objects', 'ab', 'cdef0123');
      const strictReadOnly = guest('bots', 'bot-1', 'workspace', 'readonly.txt');
      const scriptFile = guest('bots', 'bot-1', 'workspace', 'scripts', 'run.sh');
      const roSubdir = guest('bots', 'bot-1', 'workspace', 'locked-dir');
      const fileInRoSubdir = path.join(roSubdir, 'nested.txt');
      write(gitObject, 'git-blob-bytes');
      write(strictReadOnly, 'strict-ro');
      write(scriptFile, '#!/bin/sh\necho ok\n');
      write(fileInRoSubdir, 'inside-ro-dir');
      fs.chmodSync(gitObject, 0o444);
      fs.chmodSync(strictReadOnly, 0o400);
      fs.chmodSync(scriptFile, 0o755);
      fs.chmodSync(roSubdir, 0o555);
      if (fallbackCopy) {
        vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));
      }
      try {
        await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: false, partners: true });
        const copiedGitObject = owner('bots', 'bot-1', 'workspace', '.git', 'objects', 'ab', 'cdef0123');
        const copiedScript = owner('bots', 'bot-1', 'workspace', 'scripts', 'run.sh');
        const copiedNested = owner('bots', 'bot-1', 'workspace', 'locked-dir', 'nested.txt');
        expect(fs.readFileSync(copiedGitObject, 'utf8')).toBe('git-blob-bytes');
        expect(fs.readFileSync(copiedScript, 'utf8')).toBe('#!/bin/sh\necho ok\n');
        expect(fs.readFileSync(copiedNested, 'utf8')).toBe('inside-ro-dir');
        if (process.platform !== 'win32') {
          expect(fs.statSync(copiedGitObject).mode & 0o777).toBe(0o444);
          expect(fs.statSync(copiedScript).mode & 0o777).toBe(0o755);
        }

        await discardGuestOwnerFileCopies(userData, 'owner-a');
        expect(fs.existsSync(copiedGitObject)).toBe(false);
        expect(fs.existsSync(copiedScript)).toBe(false);
        expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);

        await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: false, partners: true });
        await forgetGuestOwnerFileCopies(userData, 'owner-a');
        expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);
        expect(fs.readFileSync(copiedGitObject, 'utf8')).toBe('git-blob-bytes');
      } finally {
        fs.chmodSync(roSubdir, 0o755);
        fs.chmodSync(gitObject, 0o644);
        fs.chmodSync(strictReadOnly, 0o644);
      }
    }
  });
});
