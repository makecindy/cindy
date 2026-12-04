import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { nativeAccountReceipt } from './native-account-receipt.mjs';
import { recordTurn } from './task-trace.mjs';
import { resourceWindow } from './resource-window.mjs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Re-check at the trusted click. The send button can accept a prediction when
// the session switch restores an empty editor, even with a valid route hash.
function guardPairClick(button, { sid, prompt }) {
  const row = window.__benchPair.rows[sid];
  row.clickBlocked = false;
  button.addEventListener('click', event => {
    const editor = button.closest('[data-chat-input-root]')?.querySelector('.ProseMirror[contenteditable="true"]');
    if (!location.hash.endsWith('/' + sid) || editor?.closest('[data-plugin-ui-task]')?.dataset.pluginUiTask !== sid ||
        editor.innerText !== prompt || editor.closest('[data-recommendation-active="true"]')) {
      row.clickBlocked = true;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    row.click = performance.now();
  }, { once: true, capture: true });
}

async function pairInputReceipt({ sid, prompt }) {
  const rows = await window.electronAPI.localDb.messages.list(sid, { limit: 30 });
  const matches = rows.filter(row => row.sessionId === sid && row.role === 'user' &&
    (typeof row.content === 'string' ? row.content : row.content?.text) === prompt);
  return { count: matches.length, clientId: matches.length === 1 ? matches[0].clientId : null };
}

export async function concurrentTurns({
  page,
  browser,
  engine,
  branch,
  openSession,
  profile,
  save,
  route,
  nativeReceipt,
  runId,
  slot,
  saveState,
}) {
  const pair = [branch.child, branch.parent].map((sid) => ({
    sid,
    marker: randomUUID().replaceAll('-', ''),
    attemptId: randomUUID(),
  }));
  const group = randomUUID();
  await page.evaluate(
    ({ pair, engine }) => {
      const rows = {};
      for (const { sid } of pair) rows[sid] = { click: null, terminal: null, outcomes: [] };
      const off = window.electronAPI.maker.onEvent(({ sessionId, event }) => {
        const r = rows[sessionId];
        if (
          !r ||
          r.click === null ||
          event?.source !== engine ||
          event.hostProjection ||
          event.runtimeRecovery ||
          event.turnScope === 'background'
        )
          return;
        const d = event.data ?? {};
        if (event.type === 'done' || (event.type === 'error' && d.isTerminal)) {
          r.terminal = performance.now();
          const failed =
            event.type === 'error' || d.is_error || ['failed', 'error'].includes(d.status);
          const cancelled =
            d.cancelled ||
            d.interrupted ||
            d.stopped ||
            ['cancelled', 'interrupted'].includes(d.status);
          r.outcomes.push(failed ? 'failed' : cancelled ? 'cancelled' : 'success');
        }
      });
      window.__benchPair = { rows, off };
    },
    { pair, engine },
  );
  let trace;
  try {
    await recordTurn(
      {
        page,
        profile,
        save: (name, data) => {
          trace = data;
          save('pair-' + name, data);
        },
      },
      () =>
        resourceWindow(
          { page, browser, save: (_name, data) => save('pair-resources', { ...data, group }) },
          async () => {
            for (const [i, p] of pair.entries()) {
              if (i) await openSession(page, p.sid);
              const composer = page.locator('[data-plugin-ui-task="' + p.sid + '"]:visible [data-chat-input-root]:visible');
              const input = composer.locator('.ProseMirror[contenteditable="true"]:visible');
              await input.waitFor({ state: 'visible', timeout: 8000 });
              const m = p.marker;
              p.prompt = '第一段只写这两段拼接的验收码：' + m.slice(0, 16) + ' 和 ' + m.slice(16) +
                '。然后写二十句有关季节的短句。';
              save('pair-intent-' + i, {
                runId,
                group,
                sid: p.sid,
                attemptId: p.attemptId,
                engine,
                promptSha256: createHash('sha256').update(p.prompt).digest('hex'),
              });
              slot.attempts.push(p.attemptId);
              await saveState();
              const send = composer.getByRole('button', { name: '发送消息', exact: true });
              // Retry only a click that the guard intercepted before dispatch.
              for (let attempt = 0; attempt < 2; attempt++) {
                const before = (await input.innerText()).trim();
                assert(!before || before === p.prompt, 'Pair composer contains an unrelated draft');
                if (!before) await input.fill(p.prompt);
                // Pin the actual element so a remounted button cannot receive an unguarded click.
                const button = await send.elementHandle({ timeout: 8000 });
                try {
                  await button.evaluate(guardPairClick, { sid: p.sid, prompt: p.prompt });
                  await button.click({ timeout: 8000 });
                } finally { await button.dispose(); }
                const receipt = await page.evaluate(sid => window.__benchPair.rows[sid], p.sid);
                if (receipt.click !== null) break;
                assert(receipt.clickBlocked && attempt === 0, 'Pair editor owner or prompt changed before dispatch');
              }
            }
            await page.waitForFunction(
              () => Object.values(window.__benchPair.rows).every((r) => r.terminal !== null),
              null,
              { timeout: 120000 },
            );
            // Verify visible results while recording is active; stopping opens a diagnostic modal.
            for (const [i, p] of pair.entries()) {
              const input = await page.evaluate(pairInputReceipt, { sid: p.sid, prompt: p.prompt });
              assert(input.count === 1 && input.clientId, 'Pair submitted text missing or ambiguous in owned task');
              await openSession(page, p.sid);
              const messages = page.locator(
                '[data-share-session-id="' + p.sid + '"][data-message-client-id]',
              );
              const answer = messages.filter({ hasText: p.marker });
              await answer.first().waitFor({ state: 'visible', timeout: 12000 });
              assert.equal(await answer.count(), 1, 'Ambiguous foreground answer');
              assert.equal(
                await messages.filter({ hasText: pair[1 - i].marker }).count(),
                0,
                'Cross-session answer',
              );
              save('pair-ui-' + i, {
                sid: p.sid,
                attemptId: p.attemptId,
                group,
                engine,
                clientId: await answer.getAttribute('data-message-client-id'),
                inputClientId: input.clientId,
              });
            }
            return group;
          },
        ),
    );
    const rows = await page.evaluate(() => window.__benchPair.rows);
    save('pair-timeline', {
      group,
      pair: pair.map(({ sid, attemptId }) => ({ sid, attemptId })),
      clock: 'renderer performance.now',
      rows,
    });
    assert(
      trace.receipt === group &&
        !trace.partial &&
        !trace.incomplete &&
        !trace.dropped &&
        !trace.droppedSpans,
    );
    const traceBytes = await readFile(trace.source);
    assert.equal(createHash('sha256').update(traceBytes).digest('hex'), trace.sha256);
    const raw = JSON.parse(traceBytes);
    assert.equal(
      raw.otel.resourceSpans
        .flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))
        .filter((s) => s.name === 'task.turn').length,
      2,
    );
    save('pair-otel', raw);
    const intervals = Object.values(rows);
    const overlapMs =
      Math.min(...intervals.map((r) => r.terminal)) - Math.max(...intervals.map((r) => r.click));
    assert(overlapMs > 0, 'Two UI submissions did not overlap');
    for (const [i, p] of pair.entries()) {
      assert.deepEqual(rows[p.sid].outcomes, ['success']);
      const native =
        engine === 'pi'
          ? await nativeReceipt(profile, p.marker)
          : await nativeAccountReceipt(profile, engine, p.marker, 'success');
      if (engine === 'pi') assert(native.provider === 'cindy' && native.stop === 'stop');
      else assert(route?.provider === 'xd' && route.engine === engine && native.engine === engine);
      save('pair-native-' + i, { group, sid: p.sid, marker: p.marker, attemptId: p.attemptId, native });
    }
    return {
      group,
      overlapMs,
      traceSha256: trace.sha256,
      pair: pair.map(({ sid, attemptId }) => ({ sid, attemptId })),
    };
  } finally {
    await page.evaluate(() => {
      window.__benchPair.off();
      delete window.__benchPair;
    });
  }
}
