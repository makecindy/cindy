import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const identity = ['-c', 'user.name=UI Fixture', '-c', 'user.email=fixture@example.invalid'];

const before = {
  'src/pages/Home.tsx': [
    'import { Hero } from "../components/Hero";',
    'import { Footer } from "../components/Footer";',
    '',
    'const slogan = "The quickest way to ship your next idea";',
    '',
    'export function Home() {',
    '  const links = ["Plans", "Docs", "Support"];',
    '',
    '  return (',
    '    <>',
    '      <Hero slogan={slogan} />',
    '      <Footer />',
    '    </>',
    '  );',
    '}',
  ],
  'src/api/client.ts': [
    'import { request } from "./request";',
    '',
    'export const client = {',
    '  async getPlans() {',
    '    return request("/plans");',
    '  },',
    '};',
  ],
  'src/lib/format.ts': [
    'const formatter = new Intl.NumberFormat("en-US");',
    '',
    'export function formatPrice(cents: number) {',
    '  return formatter.format(cents / 100);',
    '}',
    '',
    'export function formatDate(iso: string) {',
    '  return new Date(iso).toLocaleDateString("en-US");',
    '}',
    '',
    'export function formatPercent(ratio: number) {',
    '  return `${Math.round(ratio * 100)}%`;',
    '}',
  ],
  'src/legacy/Banner.tsx': [
    'export function Banner() {',
    '  return (',
    '    <div className="banner">Summer sale</div>',
    '  );',
    '}',
  ],
};

const after = {
  'src/pages/Home.tsx': [
    'import { Hero } from "../components/Hero";',
    'import { Footer } from "../components/Footer";',
    '',
    'const slogan = "Ship your next idea in minutes, not weeks";',
    '',
    'export function Home() {',
    '  const links = ["Pricing", "Docs", "Changelog", "Support"];',
    '',
    '  return (',
    '    <>',
    '      <Hero slogan={slogan} />',
    '      <section className="grid gap-4 md:grid-cols-3">',
    '        {links.map((link) => (',
    '          <Card key={link} title={link} description={`Everything about ${link.toLowerCase()} in one place, refreshed by the team every week`} />',
    '        ))}',
    '      </section>',
    '      <Footer />',
    '    </>',
    '  );',
    '}',
  ],
  'src/api/client.ts': [
    'import { request } from "./request";',
    '',
    'export const client = {',
    '  async getPlans() {',
    '    const response = await request("/plans");',
    '    if (!response.ok) throw new Error("Plans unavailable");',
    '    return response.json();',
    '  },',
    '};',
  ],
  'src/utils/format.ts': [
    'const formatter = new Intl.NumberFormat("en-US");',
    '',
    'export function formatPrice(cents: number, currency = "USD") {',
    '  return `${formatter.format(cents / 100)} ${currency}`;',
    '}',
    '',
    'export function formatDate(iso: string) {',
    '  return new Date(iso).toLocaleDateString("en-US");',
    '}',
    '',
    'export function formatPercent(ratio: number) {',
    '  return `${Math.round(ratio * 100)}%`;',
    '}',
  ],
  'docs/launch-checklist.md': [
    '# Launch checklist',
    '',
    '- [ ] Confirm pricing page copy',
    '- [ ] Dry-run the migration on staging',
    '- [ ] Schedule the announcement post',
    '- [ ] Enable the new onboarding for 10% of visitors',
  ],
};

function buildPatches() {
  const root = fs.mkdtempSync(path.join(realpathSync(os.tmpdir()), 'cindy-workdir-changes-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const write = (file, lines) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, lines.join('\n') + '\n');
  };
  try {
    git('init', '-q', '-b', 'main');
    for (const [file, lines] of Object.entries(before)) write(file, lines);
    git('add', '.');
    git(...identity, 'commit', '-q', '-m', 'fixture');
    write('src/api/client.ts', after['src/api/client.ts']);
    git('add', 'src/api/client.ts');
    fs.mkdirSync(path.join(root, 'src/utils'), { recursive: true });
    git('mv', 'src/lib/format.ts', 'src/utils/format.ts');
    write('src/utils/format.ts', after['src/utils/format.ts']);
    git('add', 'src/utils/format.ts');
    write('src/pages/Home.tsx', after['src/pages/Home.tsx']);
    fs.unlinkSync(path.join(root, 'src/legacy/Banner.tsx'));
    write('docs/launch-checklist.md', after['docs/launch-checklist.md']);
    const untracked = spawnSync('git', ['diff', '--no-color', '--no-index', '--', '/dev/null', 'docs/launch-checklist.md'], {
      cwd: root,
      encoding: 'utf8',
    }).stdout;
    return {
      unstaged: git('diff', '--no-color', '--', 'src/pages/Home.tsx', 'src/legacy/Banner.tsx') + untracked,
      staged: git('diff', '--no-color', '--cached', '-M'),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const patches = buildPatches();

export default {
  name: 'workdir-changes',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 760 },
  real: 'WorkdirBrowseSidebar changes toggle and list, FileTabsBar pinned tab, DiffTools, ChangeDiffView, PlainUnifiedDiff side-by-side and unified layouts, themes and translations',
  notCovered: 'Production git-review IPC, the session route, the file body and the OS watcher; review data is the Git output of a disposable repository parsed by the real diff parser',
  cases: {
    default: { about: 'Working-tree and staged changes with a side-by-side diff open', data: { mode: 'changes', patches } },
    drift: { about: 'A task whose latest changes lie in another folder explains where they are', data: { mode: 'drift', patches } },
    clean: { about: 'A clean working tree shows the empty state without a badge', data: { mode: 'clean' } },
    'non-git': { about: 'A folder outside a repository explains why changes are unavailable', data: { mode: 'non-git' } },
  },
  async check(page, ui) {
    const keys = 'ccAgent.workdirBrowse.changes.';
    const text = async (key, values) => ui.t(keys + key, values);
    const toggle = page.getByRole('button', { name: await text('toggle') });
    await toggle.waitFor();
    await ui.capture('tree');
    if (ui.case === 'default') {
      const counted = page.getByRole('button', { name: await text('toggleWithCount', { count: 5 }) });
      await counted.waitFor();
      await ui.capture('tree-badge');
      await counted.click();
    } else if (ui.case === 'drift') {
      await page.getByRole('button', { name: await text('toggleWithCount', { count: 5 }) }).click();
    } else {
      assert.equal(await page.getByRole('button', { name: /changed file/ }).count(), 0);
      await toggle.click();
    }

    if (ui.case !== 'default') {
      const notice = ui.case === 'clean'
        ? page.getByText(await text('emptyTitle'))
        : ui.case === 'drift'
          ? page.getByText(await text('scopeDriftTitle'))
          : page.getByText(await ui.t('rightSidebar.review.disabled.non-git.title'));
      await notice.waitFor();
      if (ui.case === 'drift') {
        await page.getByText('/opt/toolbox', { exact: true }).waitFor();
        await page.getByText(await text('selectFile')).waitFor();
      }
      assert.equal(await page.getByRole('tree').count(), 0);
      await ui.capture('notice');
      return;
    }

    const tree = page.getByRole('tree', { name: await text('title') });
    await tree.waitFor();
    await page.getByText(await text('selectFile')).waitFor();
    const rows = tree.locator('[data-change-key]');
    const groupChanges = tree.getByText(await text('groupChanges'), { exact: true });
    const groupStaged = tree.getByText(await text('groupStaged'), { exact: true });
    assert.equal(await rows.count(), 5);
    assert.deepEqual(await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-change-key'))), [
      'unstaged:docs/launch-checklist.md',
      'unstaged:src/legacy/Banner.tsx',
      'unstaged:src/pages/Home.tsx',
      'staged:src/api/client.ts',
      'staged:src/utils/format.ts',
    ]);
    assert.equal(await page.getByRole('button', { name: await text('exit') }).count(), 1);
    await ui.capture('changes-unselected');

    const home = rows.filter({ hasText: 'Home.tsx' });
    await home.click();
    await page.getByText('Ship your next idea', { exact: false }).first().waitFor();
    await page.getByText(await text('sideModified')).waitFor();
    assert.equal(await home.getAttribute('aria-selected'), 'true');
    await ui.capture('diff-split');

    await page.getByRole('button', { name: await text('viewMode.unified') }).click();
    await page.getByText(await text('sideModified')).waitFor({ state: 'hidden' });
    await ui.capture('diff-unified');

    await page.getByRole('button', { name: await text('viewMode.split') }).click();
    await page.getByRole('button', { name: await text('wordWrap') }).click();
    await page.getByText(await text('sideModified')).waitFor();
    await ui.capture('diff-nowrap');
    await page.getByRole('button', { name: await text('wordWrap') }).click();

    const checklist = rows.filter({ hasText: 'launch-checklist.md' });
    assert.equal((await checklist.textContent())?.trim().at(-1), 'U');
    await checklist.click();
    await page.getByText('Dry-run the migration on staging', { exact: false }).first().waitFor();
    const pinned = page.getByRole('button', { name: await text('closeTab') }).locator('..');
    assert.equal((await pinned.textContent())?.trim().at(-1), 'U');
    await ui.capture('diff-untracked');

    const client = rows.filter({ hasText: 'client.ts' });
    await client.click();
    await page.getByText('Plans unavailable', { exact: false }).first().waitFor();
    await ui.capture('diff-staged');

    const format = rows.filter({ hasText: 'format.ts' });
    await format.click();
    await page.getByText('${formatter.format(cents / 100)} ${currency}', { exact: false }).first().waitFor();
    await ui.capture('diff-staged-rename');

    await groupChanges.click();
    assert.equal(await rows.count(), 2);
    await ui.capture('group-collapsed');

    await groupStaged.click();
    assert.equal(await rows.count(), 0);
    assert.equal(await page.getByText(await text('filterEmpty')).count(), 0);
    assert.equal(await tree.getByRole('treeitem', { expanded: false }).count(), 2);
    await ui.capture('groups-collapsed');
    await groupChanges.click();
    await groupStaged.click();
    assert.equal(await rows.count(), 5);

    await tree.focus();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const keyboardPinned = page.getByRole('button', { name: await text('closeTab') }).locator('..');
    await page.getByText('Summer sale', { exact: false }).first().waitFor();
    assert.match((await keyboardPinned.textContent()) ?? '', /Banner\.tsx.*D$/);
    await ui.capture('keyboard-nav');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await rows.count(), 2);
    await page.keyboard.press('ArrowRight');
    assert.equal(await rows.count(), 5);

    const filter = page.getByRole('textbox', { name: await text('filterPlaceholder') });
    await filter.fill('home');
    assert.equal(await rows.count(), 1);
    await filter.fill('zzz');
    assert.equal(await rows.count(), 0);
    await page.getByText(await text('filterEmpty')).waitFor();
    await ui.capture('filter-empty');
    await filter.fill('client');
    assert.equal(await rows.count(), 1);
    await ui.capture('filtered');
    await filter.fill('');

    await page.getByRole('button', { name: await text('closeTab') }).click();
    await tree.waitFor({ state: 'hidden' });
    const toggleAgain = page.getByRole('button', { name: await text('toggleWithCount', { count: 5 }) });
    await toggleAgain.waitFor();
    assert.equal(await toggleAgain.evaluate((node) => node === document.activeElement), true);
    await toggle.waitFor();
    await ui.capture('back-to-tree');

    await page.getByRole('button', { name: await text('toggleWithCount', { count: 5 }) }).click();
    await tree.waitFor();
    await rows.filter({ hasText: 'Home.tsx' }).click();
    await page.getByText('Ship your next idea', { exact: false }).first().waitFor();
    await page.getByText(await text('sideModified')).waitFor();
    await ui.capture('diff-reopened');
  },
};
