import assert from 'node:assert/strict';
export default {
  name: 'task-move',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 720 },
  real: 'Continue-on-another-computer dialog, the source task banner states and the move dividers',
  notCovered: 'Actual device transport, packing and the target computer. Uses fixture devices and move states.',
  stubs: {
    'src/renderer/components/chat/GhostToolCard':
      'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/features/bots/BotCollaborationCard': 'export const BotTaskCard = () => null; export const BotSessionTaskCard = () => null; export const BotSessionTaskMessageTrace = () => null;',
    'src/renderer/features/learn/LearnStatusCard': 'export const LearnStatusCard = () => null;',
  },
  cases: {
    default: { about: 'Dialog for a running task: one computer can take it, the others say why not, bindings listed' },
    idle: { about: 'Dialog for an idle task: no wait/stop choice', data: { running: false } },
    'relay-blocked': { about: 'Self-hosted relay prevents attachment upload', data: { running: false, refusal: 'MIGRATION_RELAY_BLOCKED' } },
    'narrow-relay': { about: 'Attachment refusal above the actions at 320px', data: { running: false, refusal: 'MIGRATION_RELAY_BLOCKED' }, viewport: { width: 320, height: 720 } },
    'peer-refused': { about: 'The destination declined the task', data: { running: false, refusal: 'MIGRATION_PEER_REJECTED' } },
    'no-space': { about: 'The destination needs more space', data: { running: false, refusal: 'MIGRATION_NO_SPACE' } },
    'borrowed-model': { about: 'The chosen computer has no model for the task, so the original computer keeps providing it', data: { running: false, picked: 'codex' } },
    asleep: { about: 'A sleeping computer that is woken up before the task moves', data: { running: false, picked: 'mini', wakeable: true } },
    waking: { about: 'Waiting for the sleeping computer to come online, can still be cancelled', data: { running: false, picked: 'mini', wakeable: true, waking: true } },
    queued: { about: 'A task with queued messages moves once they are done', data: { queued: true } },
    'waiting-for': { about: 'Waiting for queued messages, for another task in the folder, and checking an unclear arrival', data: { view: 'waiting-for' }, viewport: { width: 580, height: 420 } },
    'menu-asleep': { about: 'Move submenu with a sleeping computer that can be chosen', data: { view: 'menu', wakeable: true } },
    'queued-along': { about: 'An idle task takes its waiting messages along', data: { running: false, queued: true } },
    'leaves-rebuildable': { about: 'A large project moves without dependencies and build output', data: { running: false, leaves: 'rebuildable' } },
    'leaves-files': { about: 'Only the conversation moves when the project cannot be sent', data: { running: false, leaves: 'files' } },
    changes: { about: 'Dialog for a Git project: only the code changes go, into the same repository there', data: { running: false, changesOnly: true }, viewport: { width: 760, height: 1000 } },
    banners: { about: 'Waiting, moving with progress, moved with paused bindings, failed with size detail, and moved without everything, and the dividers', data: { view: 'banners' }, viewport: { width: 760, height: 1040 } },
    'wait-failures': { about: 'Move interrupted after the turn by an offline peer, maintenance or revoked access', data: { view: 'wait-failures' }, viewport: { width: 580, height: 510 } },
    'cancel-refused': { about: 'Keep it here refused during maintenance or without a known reason', data: { view: 'cancel-refused' }, viewport: { width: 580, height: 390 } },
    narrow: { about: 'Banners and dividers at 320px', data: { view: 'banners' }, viewport: { width: 320, height: 1400 } },
    'narrow-dialog': { about: 'Dialog at 320px', viewport: { width: 320, height: 720 } },
    menu: { about: 'Move submenu: projects on this computer, then the other computers (offline one disabled)', data: { view: 'menu' } },
    'running-here': { about: 'Moving a running task to another project on the same computer: wait for this turn or stop it now', data: { view: 'running-here' } },
    'waiting-in-chat': { about: 'Full conversation view with header inline chip and unobstructed content', data: { view: 'waiting-in-chat' }, viewport: { width: 1280, height: 800 } },
    'crowded-header': { about: 'Crowded header with project, bot chip, branch, two PRs, right sidebar and pending move chip', data: { view: 'waiting-in-chat', crowded: true }, viewport: { width: 1280, height: 800 } },
    'narrow-running-here': { about: 'The same question at 320px', data: { view: 'running-here' }, viewport: { width: 320, height: 720 } },
    picked: { about: 'Dialog opened from the Move menu for a computer that cannot take the task: it stays chosen with its reason', data: { picked: 'old' } },
  },
  async ready(page) {
    const view = await page.evaluate(() => document.querySelector('[data-fixture-view]')?.getAttribute('data-fixture-view'));
    if (view === 'cancel-refused') {
      await page.locator('[data-task-move-banner="confirming"]').nth(1).waitFor();
      return;
    }
    if (view === 'menu') {
      const move = page.locator('[role="menuitem"][aria-haspopup]').first();
      await move.hover();
      await move.press('ArrowRight');
      await page.getByRole('menuitem', { name: /Studio/ }).waitFor();
      return;
    }
    if (view === 'waiting-in-chat') {
      await page.locator('[data-pending-task-move-chip]').waitFor();
      return;
    }
    if (view === 'running-here') {
      await page.getByRole('alertdialog').or(page.getByRole('dialog')).first().waitFor();
      return;
    }
    if (view === 'picked') {
      await page.locator('[role="radio"]:not([disabled])').first().waitFor();
      return;
    }
    await page.locator('[data-task-move-banner="failed"], [data-task-move-banner="confirming"], [role="radio"][aria-checked="true"]').first().waitFor();
    if (view === 'refusal') {
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: /Studio/ }).click();
      await dialog.getByRole('alert').waitFor();
    }
  },
  async check(page, ui) {
    if (ui.data.view === 'cancel-refused') {
      const banners = page.locator('[data-task-move-banner="confirming"]');
      for (const [index, reason] of ['MIGRATION_HOST_NOT_READY', 'MIGRATION_OUTCOME_UNKNOWN'].entries()) {
        const banner = banners.nth(index);
        const keep = banner.getByRole('button', { name: await ui.t('taskMove.banner.keepHere') });
        await keep.click();
        await banner.getByText(await ui.t('taskMigration.errors.' + reason), { exact: true }).waitFor();
        assert.equal(await keep.isEnabled(), true);
      }
      return;
    }
    if (ui.data.view === 'menu') {
      await page.getByText(await ui.t('taskMove.otherComputers'), { exact: true }).waitFor();
      const item = async (name) => page.getByRole('menuitem', { name: await ui.t('taskMove.toComputer', { name }) });
      assert.equal(await (await item('Studio')).isEnabled(), true);
      assert.equal(await (await item('Mac mini')).getAttribute('aria-disabled'), ui.data.wakeable ? null : 'true');
      assert.equal(await (await item('MacBook Air')).getAttribute('aria-disabled'), 'true');
      assert.equal(await (await item('MacBook Pro')).count(), 0);
      assert.equal(await (await item('iPhone')).count(), 0);
      return;
    }
    if (ui.data.view === 'waiting-in-chat') {
      const chip = page.locator('[data-pending-task-move-chip]');
      await chip.waitFor();
      const cancel = chip.getByRole('button', { name: await ui.t('taskMove.banner.cancel'), exact: true });
      assert.equal(await cancel.count(), 1);
      const [headerBox, chipBox, cancelBox] = await Promise.all([
        page.locator('header').boundingBox(),
        chip.boundingBox(),
        cancel.boundingBox(),
      ]);
      assert.ok(headerBox && chipBox && cancelBox);
      assert.ok(chipBox.x + chipBox.width <= headerBox.x + headerBox.width + 1);
      assert.ok(cancelBox.x + cancelBox.width <= chipBox.x + chipBox.width + 1);
      return;
    }
    if (ui.data.view === 'running-here') {
      const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).first();
      await dialog.getByText(await ui.t('taskMove.dialog.running'), { exact: true }).waitFor();
      await dialog.getByText(await ui.t('taskMove.running.description', { name: 'website' }), { exact: true }).waitFor();
      for (const label of [await ui.t('taskMove.running.wait'), await ui.t('taskMove.dialog.whenRunning.stop')])
        assert.equal(await dialog.getByRole('button', { name: label, exact: true }).count(), 1, label);
      return;
    }
    if (ui.data.view === 'waiting-for') {
      assert.equal(await page.locator('[data-task-move-banner="waiting"]').count(), 2);
      for (const key of ['waitingQueue', 'waitingDirectory', 'confirming'])
        await page.getByText(await ui.t('taskMove.banner.' + key, { name: 'Studio' }), { exact: true }).waitFor();
      return;
    }
    if (ui.data.picked === 'mini') {
      const dialog = page.getByRole('dialog');
      const row = dialog.getByRole('radio', { name: /Mac mini/ });
      assert.equal(await row.getAttribute('aria-checked'), 'true');
      await row.getByText(await ui.t('taskMove.wakes'), { exact: true }).waitFor();
      const start = dialog.getByRole('button', { name: await ui.t('taskMove.dialog.start', { name: 'Mac mini' }) });
      assert.equal(await start.isEnabled(), true);
      if (!ui.data.waking) return;
      await start.click();
      await dialog.getByRole('button', { name: await ui.t('taskMove.dialog.waking', { name: 'Mac mini' }) }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: await ui.t('taskMigration.cancel'), exact: true }).isEnabled(), true);
      return;
    }
    if (ui.data.picked === 'codex') {
      const dialog = page.getByRole('dialog');
      assert.equal(await dialog.getByRole('radio', { name: /Build box/ }).getAttribute('aria-checked'), 'true');
      await dialog.getByText(await ui.t('taskMove.dialog.borrowsModel', { name: 'Build box', source: 'MacBook Pro' }), { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: await ui.t('taskMove.dialog.start', { name: 'Build box' }) }).isEnabled(), true);
      return;
    }
    if (ui.data.picked) {
      const dialog = page.getByRole('dialog');
      const computers = dialog.getByRole('radiogroup', { name: await ui.t('taskMove.dialog.device') });
      await computers.getByText(await ui.t('taskMove.dialog.unavailable.upgrade')).waitFor();
      assert.equal(await computers.getByRole('radio', { checked: true }).count(), 0);
      const start = dialog.getByRole('button', { name: await ui.t('taskMove.dialog.choose') });
      assert.equal(await start.isEnabled(), false);
      return;
    }
    if (ui.data.view === 'wait-failures') {
      const interrupted = page.locator('[data-task-move-banner="interrupted"]');
      for (const reason of ['MIGRATION_TARGET_UNREACHABLE', 'MIGRATION_HOST_NOT_READY']) {
        const banner = interrupted.filter({ hasText: await ui.t('taskMigration.errors.' + reason) });
        for (const action of ['retry', 'keepHere'])
          assert.equal(await banner.getByRole('button', { name: await ui.t('taskMove.banner.' + action) }).count(), 1);
      }
      const failed = page.locator('[data-task-move-banner="failed"]');
      assert.ok((await failed.innerText()).includes(await ui.t('taskMigration.errors.MIGRATION_ACCESS_REVOKED')));
      assert.equal(await failed.getByRole('button', { name: await ui.t('taskMove.banner.dismiss') }).count(), 1);
      return;
    }
    if (ui.data.view === 'banners') {
      for (const [kind, count] of Object.entries({ waiting: 1, moving: 1, moved: 2, failed: 1 }))
        assert.equal(await page.locator(`[data-task-move-banner="${kind}"]`).count(), count, kind);
      const moved = page.locator('[data-task-move-banner="moved"]').first();
      const partialBanner = page.locator('[data-task-move-banner="moved"]').nth(1);
      await partialBanner.locator('button[aria-expanded]').click();
      const partial = await partialBanner.innerText();
      for (const key of ['taskMove.left.rebuildable', 'taskMigration.skippedReasons.MIGRATION_FILE_UNREADABLE'])
        assert.ok(partial.includes(await ui.t(key)), key);
      assert.match(await moved.innerText(), /Group report/);
      assert.ok(!(await moved.innerText()).includes(await ui.t('taskMove.bindingReasons.failed')));
      assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '42');
      assert.equal(await page.getByRole('separator').count(), 5);
      return;
    }
    const dialog = page.getByRole('dialog');
    const offline = dialog.getByRole('button', { name: await ui.t('taskMove.dialog.offlineCount', { count: 2 }) });
    assert.equal(await offline.getAttribute('aria-expanded'), 'false');
    assert.equal(await dialog.getByRole('radio', { name: /iPhone|Chrome|Mac mini/ }).count(), 0);
    const wait = await ui.t('taskMove.dialog.whenRunning.wait');
    assert.equal(await dialog.getByRole('radio', { name: wait }).count(), ui.data.running === false || ui.data.queued ? 0 : 1);
    if (ui.data.queued)
      await dialog.getByText(await ui.t('taskMove.dialog.' + (ui.data.running === false ? 'queuedAlong' : 'queued')), { exact: true }).waitFor();
    await dialog.getByText(await ui.t('taskMove.bindings.scheduleNamed', { name: 'Nightly' }), { exact: true }).waitFor();
    await dialog.getByText(await ui.t('taskMove.bindings.scheduleNamed', { name: 'Group report' }), { exact: true }).waitFor();
    const start = dialog.getByRole('button', { name: await ui.t('taskMove.dialog.start', { name: 'Studio' }) });
    assert.equal(await start.isEnabled(), true);
    if (ui.data.leaves)
      await dialog.getByText(await ui.t('taskMove.dialog.' + (ui.data.leaves === 'files' ? 'leavesFiles' : 'leavesRebuildable')), { exact: true }).waitFor();
    if (ui.data.refusal) {
      const alert = dialog.getByRole('alert');
      assert.equal(await alert.innerText(), await ui.t('taskMigration.errors.' + ui.data.refusal));
      const visible = await alert.evaluate(element => new Promise(resolve => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve(entry.intersectionRatio);
        });
        observer.observe(element);
      }));
      assert.ok(visible > 0.99, 'Show the refusal without scrolling');
    }
    if (ui.data.changesOnly) {
      await dialog.getByText(await ui.t('taskMigration.sameRepository'), { exact: true }).waitFor();
      await dialog.getByText(await ui.t('taskMigration.sameRepositoryHint'), { exact: true }).waitFor();
      const summary = (await ui.t('taskMigration.changesSummary', { count: 5, size: '\u0000' })).split('\u0000')[0];
      await dialog.getByText(summary, { exact: false }).waitFor();
    }
  },
};
