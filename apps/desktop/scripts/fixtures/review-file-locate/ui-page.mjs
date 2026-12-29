import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const files = ['scripts/Game/Coach.lua', 'scripts/Menu/Coach.lua', 'scripts/Old.lua'];
const searchFiles = {
  'notes.txt': Array.from({ length: 160 }, (_, i) =>
    i === 2 || i === 139 ? 'needle ' + (i + 1) : 'entry ' + (i + 1)),
  'other.txt': ['intro', 'needle 2'],
};
const root = path.join(realpathSync(os.tmpdir()), 'cindy-review-file-locate-' + process.pid);
const git = (workdir, ...args) => execFileSync('git', ['-C', workdir, ...args], { encoding: 'utf8' });
const patch = files.map((file, index) => [
  'diff --git a/' + file + ' b/' + file,
  ...(index === 2 ? ['deleted file mode 100644', '--- a/' + file, '+++ /dev/null', '@@ -1 +0,0 @@', '-return 3']
    : ['--- a/' + file, '+++ b/' + file, '@@ -1 +1 @@', '-return ' + (index + 1), '+return ' + (index + 10)]),
].join('\n')).join('\n') + '\n';

async function setup(workdir, independent, symlinked) {
  const repo = independent ? workdir + '-base' : symlinked ? workdir + '-physical' : workdir;
  await fs.mkdir(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  for (const [index, file] of files.entries()) {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), 'return ' + (index + 1) + '\n');
  }
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=UI Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
  if (independent) git(repo, 'worktree', 'add', '-b', 'fixture', workdir);
  if (symlinked) await fs.symlink(repo, workdir, 'junction');
  await fs.writeFile(path.join(workdir, files[0]), 'return 10\n');
  await fs.writeFile(path.join(workdir, files[1]), 'return 11\n');
  await fs.unlink(path.join(workdir, files[2]));
  return repo;
}

async function bridge(page, workdir) {
  await page.exposeFunction('fixtureFileOperation', async (op, request) => {
    if (op === 'stat' && request.canonicalDirectory === true) {
      assert.equal(request.relPath, '');
      const physical = await fs.realpath(workdir);
      assert.ok(request.workdir === workdir || request.workdir === physical);
      const resolvedPath = await fs.realpath(request.workdir);
      const stat = await fs.stat(resolvedPath);
      assert.ok(stat.isDirectory());
      return { relPath: '', type: 'directory', size: 0, mtimeMs: stat.mtimeMs, resolvedPath };
    }
    assert.equal(request.workdir, workdir);
    const relPath = request.relPath ?? '';
    const target = path.resolve(workdir, relPath);
    assert.ok(target === workdir || target.startsWith(workdir + path.sep));
    const metadata = async (file, rel) => {
      const info = await fs.stat(file);
      return { relPath: rel, type: info.isDirectory() ? 'directory' : 'file', size: info.size, mtimeMs: info.mtimeMs };
    };
    if (op === 'repoRoot') return git(workdir, 'rev-parse', '--show-toplevel').trim();
    if (op === 'diff') return git(workdir, 'diff', '--');
    if (op === 'search') {
      assert.equal(request.query, 'needle');
      const searchId = 'notes';
      const matches = Object.entries(searchFiles).flatMap(([relPath, lines]) =>
        lines.flatMap((lineText, index) => lineText.startsWith(request.query) ? [{
          type: 'match', searchId, relPath, lineNumber: index + 1, lineText,
          submatches: [{ start: 0, end: request.query.length }],
        }] : []));
      return { ok: true, searchId, replay: [...matches, { type: 'end', searchId, truncated: false }] };
    }
    if (op === 'stat') return metadata(target, relPath);
    if (op === 'listAllFiles') return { files: files.slice(0, 2), truncated: false, elapsedMs: 0 };
    if (op === 'listDir') {
      const names = (await fs.readdir(target)).filter(name => name !== '.git');
      return Promise.all(names.map(async name => ({ name, ...await metadata(path.join(target, name), path.join(relPath, name)) })));
    }
    if (op === 'readFile') {
      const content = await fs.readFile(target, 'utf8');
      return { ok: true, data: { ...await metadata(target, relPath), content, truncated: false, resolvedPath: await fs.realpath(target) } };
    }
    if (op === 'writeFile') {
      assert.equal(request.expectedResolvedPath, await fs.realpath(target));
      await fs.writeFile(target, request.content);
      return { ok: true, ...await metadata(target, relPath), resolvedPath: await fs.realpath(target) };
    }
    throw new Error('Unexpected fixture operation ' + op);
  });
}

export default {
  name: 'review-file-locate',
  entry: './fixture.tsx',
  viewport: { width: 1100, height: 720 },
  real: 'TurnChangesCard, ReviewTabBody, sidebar tab store, FileBrowserBody, editor and working-tree Git differences',
  notCovered: 'Production IPC and OS file watcher; the fixture bridges renderer operations to a disposable real Git repository',
  cases: {
    default: { about: 'Locate same-named files from the turn review', data: { workdir: path.join(root, 'repo'), patch } },
    'search-line': { about: 'Locate project search hits in another file and in the open editor', data: { workdir: path.join(root, 'search-line'), patch } },
    'detached-edits': { about: 'Detached last turn with matching files', data: { workdir: path.join(root, 'detached-edits'), patch } },
    'detached-empty': { about: 'Detached last turn with only older edits', data: { workdir: path.join(root, 'detached-empty'), patch } },
    worktree: { about: 'Locate and save files in an independent worktree', data: { workdir: path.join(root, 'worktree'), patch } },
    symlink: { about: 'Locate files when the session uses a symlink to the physical Git repository', data: { workdir: path.join(root, 'symlink'), patch } },
  },
  async check(page, ui) {
    const workdir = ui.data.workdir;
    const repo = await setup(workdir, ui.case === 'worktree', ui.case === 'symlink');
    try {
      if (ui.case === 'search-line') {
        for (const [file, lines] of Object.entries(searchFiles)) await fs.writeFile(path.join(workdir, file), lines.join('\n'));
      }
      await bridge(page, workdir);
      const cardFile = page.getByRole('button').filter({ hasText: files[0] });
      if (ui.case === 'detached-edits' || ui.case === 'detached-empty') {
        await cardFile.click();
        const rows = page.locator('[data-review-file-id]:visible');
        await rows.first().waitFor();
        await page.evaluate(() => {
          const url = new URL(window.location.href);
          url.searchParams.set('sidebarTabWindow', '1');
          window.history.replaceState(null, '', url);
        });
        await page.getByRole('button', { name: await ui.t('rightSidebar.review.sourceDropdownAria') }).click();
        await page.getByText(await ui.t('rightSidebar.review.source.lastTurn'), { exact: true }).click();
        const empty = page.getByRole('button', { name: await ui.t('rightSidebar.review.lastTurnEmpty.action') });
        if (ui.case === 'detached-empty' || ui.role === 'before') {
          await empty.waitFor();
          assert.equal(await rows.count(), 0);
        } else {
          await rows.filter({ hasText: files[0] }).getByText('return 10', { exact: false }).waitFor();
          assert.equal(await rows.count(), 3);
          assert.equal(await empty.count(), 0);
        }
        assert.equal(await page.getByText(await ui.t('rightSidebar.review.errorTitle'), { exact: true }).count(), 0);
        await ui.capture('detached-last-turn');
        return;
      }
      const locate = await ui.t('chat.markdownRenderer.openInSidebarFileBrowser');
      await cardFile.click({ button: 'right' });
      await page.getByRole('menuitem', { name: locate }).waitFor();
      await ui.capture('card-right-click');
      await page.getByRole('menuitem', { name: locate }).click();
      const editor = page.locator('.cm-content:visible');
      await editor.getByText('return 10', { exact: true }).waitFor();
      if (ui.case === 'search-line') {
        const tree = page.getByRole('button', { name: await ui.t('ccAgent.workdirBrowse.projectTree'), exact: true });
        const entry = page.getByRole('button', { name: await ui.t('ccAgent.workdirBrowse.searchPanel.placeholderSearch') });
        assert.equal(await tree.getAttribute('aria-expanded'), 'false');
        await ui.capture('collapsed-search-entry');
        await entry.click();
        const focused = page.locator('[data-workdir-search-input]:visible:focus');
        await focused.waitFor();
        await tree.click();
        await page.keyboard.press(ui.platform === 'darwin' ? 'Meta+Shift+f' : 'Control+Shift+f');
        await focused.waitFor();
        await ui.capture('focused-search');
        await tree.click();
        await tree.click();
        const search = page.getByRole('button', { name: await ui.t('ccAgent.workdirBrowse.searchPanel.searchFiles'), exact: true });
        for (const [index, line] of [140, 3, 2, 140].entries()) {
          await search.click();
          if (index === 0) await page.locator('[data-workdir-search-input]:visible').fill('needle');
          await page.getByTitle('Line ' + line, { exact: true }).click();
          await page.waitForFunction(expected => {
            const hit = document.querySelector('.cm-doc-search-active');
            const bounds = hit?.closest('.cm-scroller')?.getBoundingClientRect();
            const rect = hit?.getBoundingClientRect();
            return hit?.closest('.cm-line')?.textContent === expected && bounds && rect &&
              rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          }, 'needle ' + line);
          await ui.capture(index === 3 ? 'cached-return' : 'search-line-' + line);
        }
        return;
      }
      await ui.capture('card-open-file');
      await cardFile.click();
      await page.locator('[data-review-file-id]').first().waitFor();
      await ui.capture('review');
      const rows = page.locator('[data-review-file-id]:visible');
      assert.equal(await rows.count(), 3);
      const fileRow = (file) => rows.filter({ hasText: file });
      if (ui.role === 'before') {
        assert.equal(await page.getByRole('button', { name: locate }).count(), 0);
        return;
      }
      assert.equal(await fileRow(files[2]).getByRole('button', { name: locate }).count(), 0);
      for (let index = 0; index < 2; index += 1) {
        const file = files[index];
        const previous = 'return ' + (index + 10);
        const next = 'return ' + (index + 20);
        await fileRow(file).getByRole('button', { name: locate }).click();
        await editor.getByText(previous, { exact: true }).waitFor();
        await editor.click();
        await page.keyboard.press(ui.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await page.keyboard.insertText(next + '\n');
        await editor.getByText(next, { exact: true }).waitFor();
        await editor.click({ button: 'right' });
        await page.getByRole('menuitem', { name: await ui.t('ccAgent.workdirBrowse.fileBody.menuSave') }).click();
        await page.getByText(await ui.t('ccAgent.workdirBrowse.fileBody.chip.unsaved'), { exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await fs.readFile(path.join(workdir, file), 'utf8'), next + '\n');
        await ui.capture(index === 0 ? 'game-saved' : 'menu-saved');
        await page.getByRole('button', { name: 'Review tab', exact: true }).click();
        await fileRow(file).waitFor();
      }
      assert.equal(await fs.readFile(path.join(workdir, files[0]), 'utf8'), 'return 20\n');
      assert.equal(await fs.readFile(path.join(workdir, files[1]), 'utf8'), 'return 21\n');
      await assert.rejects(fs.stat(path.join(workdir, files[2])), { code: 'ENOENT' });
      if (ui.case === 'worktree') {
        assert.equal(await fs.readFile(path.join(repo, files[0]), 'utf8'), 'return 1\n');
        assert.equal(await fs.readFile(path.join(repo, files[1]), 'utf8'), 'return 2\n');
        assert.equal(await fs.readFile(path.join(repo, files[2]), 'utf8'), 'return 3\n');
      }
      const actualDiff = git(workdir, 'diff', '--');
      assert.match(actualDiff, /\+return 20/);
      assert.match(actualDiff, /\+return 21/);
      await page.getByRole('button', { name: await ui.t('rightSidebar.review.sourceDropdownAria') }).click();
      await page.getByText(await ui.t('rightSidebar.review.source.unstaged'), { exact: true }).click();
      await fileRow(files[0]).getByText('return 20', { exact: false }).waitFor();
      await fileRow(files[1]).getByText('return 21', { exact: false }).waitFor();
      assert.equal(await fileRow(files[2]).getByRole('button', { name: locate }).count(), 0);
      await ui.capture('live-review');
      if (ui.case === 'symlink') {
        assert.notEqual(workdir, await fs.realpath(workdir));
        assert.equal(await fs.realpath(workdir), git(workdir, 'rev-parse', '--show-toplevel').trim());
      }
      await fileRow(files[0]).getByRole('button', { name: locate }).click();
      await editor.getByText('return 20', { exact: true }).waitFor();
      await ui.capture('live-review-open-file');
      if (ui.case === 'symlink') {
        await editor.click();
        await page.keyboard.press(ui.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await page.keyboard.insertText('return 22\n');
        await editor.getByText('return 22', { exact: true }).waitFor();
        await editor.click({ button: 'right' });
        await page.getByRole('menuitem', { name: await ui.t('ccAgent.workdirBrowse.fileBody.menuSave') }).click();
        await page.getByText(await ui.t('ccAgent.workdirBrowse.fileBody.chip.unsaved'), { exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await fs.readFile(path.join(repo, files[0]), 'utf8'), 'return 22\n');
        assert.equal(await fs.readFile(path.join(repo, files[1]), 'utf8'), 'return 21\n');
        await page.getByRole('button', { name: 'Review tab', exact: true }).click();
        await fileRow(files[0]).getByRole('button', { name: locate }).waitFor();
        await page.getByRole('button', { name: await ui.t('rightSidebar.review.refreshGitData'), exact: true }).first().click();
        await fileRow(files[0]).getByText('return 22', { exact: false }).waitFor();
        await ui.capture('symlink-live-saved');
      }
    } finally {
      await fs.rm(workdir, { recursive: true, force: true });
      if (repo !== workdir) await fs.rm(repo, { recursive: true, force: true });
    }
  },
};
