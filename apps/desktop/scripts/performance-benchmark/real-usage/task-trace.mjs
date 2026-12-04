import path from 'node:path';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export async function closeTaskReport(page) {
  const dialog = page
    .locator('[role=alertdialog]:visible,[role=dialog]:visible')
    .filter({ hasText: '性能报告' });
  if ((await dialog.count()) === 1) {
    await dialog.getByRole('button', { name: '关闭', exact: true }).click({ timeout: 5000 });
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
  }
}
async function closeOwnedTaskReport(page, cmd, start, end, save) {
  const receipt = {
    reportId: start.reportId,
    status: 'failed',
    stage: 'stop-owner',
    clicked: false,
    hidden: false,
  };
  try {
    assert(end?.reportId === start.reportId && end?.phase === 'ready');
    receipt.stage = 'dialog';
    // The ready event opens this result dialog. Do not select a previous report,
    // a generic Close control, or an arbitrary modal covering the task UI.
    const dialog = page.getByRole('alertdialog', { name: '性能报告', exact: true });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await dialog.count(), 1);
    const close = dialog.getByRole('button', { name: '关闭', exact: true });
    assert.equal(await close.count(), 1);
    receipt.stage = 'state-owner';
    const current = await cmd('state');
    assert(current?.reportId === start.reportId && current?.phase === 'ready');
    receipt.stage = 'click';
    await close.click({ timeout: 5000 });
    receipt.clicked = true;
    receipt.stage = 'hidden';
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
    receipt.hidden = true;
    receipt.status = 'closed';
  } catch {
    // Persist fixed stages only; Playwright errors may contain UI text/paths.
    throw new Error('Owned performance report cleanup failed at ' + receipt.stage);
  } finally {
    await save('task-report-cleanup-' + start.reportId, receipt);
  }
}

export async function recordTurn({ page, profile, save, closeOwnedReport = false }, action) {
  const cmd = (op) => page.evaluate((op) => window.electronAPI.performanceTrace.command(op), op);
  const close = page.locator('button:visible').filter({ hasText: /^关闭$/ });
  if (
    !closeOwnedReport &&
    (await page.getByText('性能报告', { exact: true }).isVisible()) &&
    (await close.count()) === 1
  )
    await close.click();
  const start = await cmd('start-task-chain');
  assert.equal(start.phase, 'recording');
  let receipt,
    actionFailed = false;
  try {
    receipt = await action();
  } catch (error) {
    actionFailed = true;
    throw error;
  } finally {
    let end, traceError, cleanupError;
    try {
      end = await cmd('stop');
      assert(end.reportId === start.reportId && end.phase === 'ready');
      const owners = path.join(profile, 'owners');
      let source;
      for (const owner of await fs.readdir(owners)) {
        const file = path.join(
          owners,
          owner,
          'diagnostics/performance-traces',
          start.reportId,
          'report.json',
        );
        try {
          await fs.access(file);
          assert(!source);
          source = file;
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
      }
      assert(source);
      const bytes = await fs.readFile(source);
      const d = JSON.parse(bytes);
      await save('task-trace-' + start.reportId, {
        reportId: start.reportId,
        receipt: receipt ?? null,
        source,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        partial: d.partial,
        dropped: d.droppedEvents,
        incomplete: d.otel.incompleteSpans,
        droppedSpans: d.otel.droppedSpans,
      });
    } catch (error) {
      traceError = error;
    } finally {
      if (closeOwnedReport) {
        try {
          await closeOwnedTaskReport(page, cmd, start, end, save);
        } catch (error) {
          cleanupError = error;
        }
      }
    }
    // Account cleanup must not replace the original action failure. Its own
    // receipt remains available even when the action or trace archive failed.
    if (!(closeOwnedReport && actionFailed)) {
      if (traceError) throw traceError;
      if (cleanupError) throw cleanupError;
    }
  }
}
