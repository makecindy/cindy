import {isPassivePage} from './stdio-left-display.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';

// SDK input acceptance can outlive a UI timeout. This narrower observation is
// meaningful without a terminal and cannot establish provider HTTP or outcome.
export function summarizeClaudeInput(rows, q) {
  const matches = rows.filter(row => {
    const a = row.attributes;
    return row.runId === q.runId && row.buildId === q.buildId && row.scenarioId === q.scenarioId &&
      a?.operationWindowId === q.windowId && a?.captureWindowId === q.windowId &&
      row.processRole === 'main' && row.source === 'claude.sdk-input' && row.eventName === 'request.input-dispatch' &&
      a.engine === 'claude-code' && a.ownerSessionId === q.sid && a.sourceInputSha256 === q.promptSha256 &&
      a.boundary === 'sdk-accepted-user-input-not-http' && a.sourceInputMissingReason === null &&
      row.clockDomain === 'monotonic:' + row.processInstanceId && a.producerId === 'engine:' + row.processInstanceId &&
      [row.operationId,row.attemptId,row.processInstanceId].every(s => typeof s === 'string' && s.length > 0) &&
      ['sourceInputSha256','nativeInputIdSha256','nativeSessionIdSha256','dispatchedTextSha256'].every(k => /^[a-f0-9]{64}$/.test(a[k] ?? ''));
  });
  if (matches.length !== 1) return {status:matches.length ? 'ambiguous' : 'missing',count:matches.length};
  const {operationId,attemptId,processInstanceId,attributes} = matches[0];
  return {status:'accepted',count:1,operationId,attemptId,processInstanceId,
    nativeInputIdSha256:attributes.nativeInputIdSha256,nativeSessionIdSha256:attributes.nativeSessionIdSha256,
    dispatchedTextSha256:attributes.dispatchedTextSha256,boundary:attributes.boundary};
}
export async function run({ page, repo, mode, save, editor, challenge, engine = 'pi' }) {
  const script = (name) =>
    pathToFileURL(path.join(repo, 'apps/desktop/scripts/performance-benchmark', name)).href;
  const { installForegroundTurnReply } = await import(script('foreground-turn-reply.mjs'));
  const { installS2Signals } = await import(script('s2-runtime-signals.mjs'));
  const sid = await page.evaluate(
    () => location.hash.match(/\/(?:cc-agent|bots\/[^/]+\/session)\/([a-f\d-]{36})/)?.[1],
  );
  assert(sid, 'Open a benchmark Pi chat');
  assert.equal((await editor.innerText()).trim(), '');
  const marker = challenge?.marker ?? randomUUID().replaceAll('-', '');
  const supplementaryScope = mode === 'cancel' && challenge?.kind === 'sdk-input-accepted-active-v1'
    ? challenge.kind : null;
  const prompt =
    challenge?.prompt ??
    (mode === 'cancel'
      ? '请直接开始输出。第一段只原样复制下面的完整字符串，不加引号或代码块：' +
        marker +
        '。随后从1至120逐行编号，每行编号后原样写「春天晴朗，夏天温暖，秋天凉爽，冬天安静。」共120行。无需调用工具。'
      : '第一段只写这两个片段拼接后的字符串：' +
        marker.slice(0, 16) +
        ' 和 ' +
        marker.slice(16) +
        '。从第二段开始分段写8句关于四季的短句，不调用工具。');
  if(!isPassivePage(page))await page.bringToFront();
  await editor.fill(prompt);
  await page.evaluate(installForegroundTurnReply, {
    sessionId: sid,
    engine,
    marker,
    attempt: 1,
    requireViewport: true,
  });
  await page.evaluate(
    ({ sid, engine, ownedCommand }) => {
      window.__usageClick = null;
      const start = window.__foregroundTurnReply.start;
      window.__foregroundTurnReply.start = () => {
        const button = document.querySelector(
          '[data-chat-input-root] button[aria-label="发送消息"]',
        );
        button.addEventListener(
          'click',
          () => {
            window.__usageClick = performance.now();
            start();
          },
          { capture: true, once: true },
        );
      };
      window.__usageTerminal = null;
      window.__usageTerminalEnvelopes = [];
      window.__usageTerminalEnvelopeCount = 0;
      window.__usageToolEvents = [];
      window.__usageBeforeStop = null;
      window.__usageStop = null;
      window.__usageOff = window.electronAPI.maker.onEvent(({ sessionId, event }) => {
        if (
          sessionId === sid &&
          event?.source === engine &&
          event.turnScope !== 'background' &&
          !event.runtimeRecovery &&
          !event.hostProjection &&
          window.__usageClick != null &&
          ['tool_use', 'tool_result', 'tool_result_full'].includes(event.type) &&
          typeof event.data?.toolUseId === 'string' &&
          window.__usageToolEvents.length < 128
        ) {
          window.__usageToolEvents.push({
            type: event.type,
            id: event.data.toolUseId,
            at: performance.now(),
            ...(ownedCommand ? { ownedChallengeMatch: event.type === 'tool_use'
              && event.data?.toolName === 'Bash' && event.data?.input?.command === ownedCommand
              && event.data?.input?.run_in_background !== true } : {}),
          });
        }
        if (
          sessionId === sid &&
          event?.source === engine &&
          event.turnScope !== 'background' &&
          !event.runtimeRecovery &&
          !event.hostProjection &&
          (event.type === 'done' || (event.type === 'error' && event.data?.isTerminal))
        ) {
          window.__usageTerminal = performance.now();
          // Preserve the raw event's safe status facts separately from s2's
          // outcome interpretation. Never serialize data/message/error text.
          if (
            window.__usageClick != null &&
            ['pi', 'codex', 'claude-code'].includes(event.source)
          ) {
            window.__usageTerminalEnvelopeCount++;
            if (window.__usageTerminalEnvelopes.length < 16) {
              const data = event.data && typeof event.data === 'object' ? event.data : {};
              const flags = {};
              for (const key of ['cancelled', 'interrupted', 'stopped', 'is_error', 'nativeIsError', 'isTerminal']) {
                const present = Object.prototype.hasOwnProperty.call(data, key);
                const valid = typeof data[key] === 'boolean';
                flags[key] = { present, valid, value: valid ? data[key] : null };
              }
              const enumeration = (key, allowed) => ({
                present: Object.prototype.hasOwnProperty.call(data, key),
                recognized: allowed.includes(data[key]),
                value: allowed.includes(data[key]) ? data[key] : null,
              });
              window.__usageTerminalEnvelopes.push({
                type: event.type,
                source: event.source,
                at: window.__usageTerminal,
                afterStop: window.__usageStop !== null,
                flags,
                status: enumeration('status', ['failed', 'cancelled', 'interrupted']),
                subtype: enumeration('subtype', ['success', 'error_during_execution']),
              });
            }
          }
        }
      });
    },
    { sid, engine, ownedCommand: challenge?.kind === 'owned-tool-wait-v1' ? challenge.command : null },
  );
  // Install terminal listeners before dispatch.

  await page.evaluate(installS2Signals, { sid, engine });
  const send = page.getByRole('button', { name: '发送消息', exact: true });

  const startedUtc = new Date().toISOString();
  let waitStage = 'before-dispatch', stopAt = null,
    status = 'incomplete';
  try {
    for (const role of ['dialog','alertdialog']) {
      if (await page.getByRole(role).filter({visible:true}).count()) throw Error('Candidate modal before dispatch');
    }
    const cancelDeadline = performance.now() + 90000;
    if (supplementaryScope && !await challenge.beforeDispatch({ sid, promptSha256: createHash('sha256').update(prompt).digest('hex') })) {
      status = 'cancel-condition-not-reached';
      return mode + '-' + marker;
    }
    waitStage = 'send-click';
    await send.click();
    if (mode === 'cancel') {
      if (supplementaryScope) {
        if (!await challenge.waitForActive({ page, sid, deadline: cancelDeadline })) {
          status = 'cancel-condition-not-reached';
          return mode + '-' + marker;
        }
      } else {
      waitStage = 'visible-reply-before-stop';
      await page.waitForFunction(
        () => window.__foregroundTurnReply.domSeen() || window.__s2Live.signals.length > 0,
        null,
        {
          timeout: 90000,
        },
      );
      // A fast completed reply cannot be cancelled retroactively. Preserve its
      // real terminal and an explicit unmet condition instead of waiting 90 s.
      if (await page.evaluate(() => window.__s2Live.signals.length > 0)) {
        status = 'cancel-condition-not-reached';
        return mode + '-' + marker;
      }
      if (challenge?.kind === 'owned-tool-wait-v1'
        && !await challenge.waitForActive({ page, sid, deadline: cancelDeadline })) {
        status = 'cancel-condition-not-reached';
        return mode + '-' + marker;
      }
      }
      const stop = page
        .locator('[data-chat-input-root]')
        .getByRole('button', { name: /停止|中止|打断/ });
      waitStage = 'active-stop-control';
      if (!await page.evaluate(expected =>
        location.hash.match(/\/(?:cc-agent|bots\/[^/]+\/session)\/([a-f\d-]{36})/)?.[1] === expected
          && window.__s2Live.signals.length === 0, sid)) {
        status = 'cancel-condition-not-reached';
        return mode + '-' + marker;
      }
      await stop.evaluate(
        (el) =>
          el.addEventListener(
            'click',
            () => {
              window.__usageBeforeStop = window.__foregroundTurnReply.firstParagraph();
              window.__usageStop = performance.now();
            },
            {
              once: true,
              capture: true,
            },
          ),
        undefined,
        { timeout: 4000 },
      );
      await stop.click({ timeout: 4000 });
      stopAt = await page.evaluate(() => window.__usageStop);
    }
    waitStage = mode === 'cancel' ? 'terminal-after-stop' : 'stream-terminal';
    await page.waitForFunction(() => window.__s2Live.signals.length > 0, null, { timeout: 120000 });
    status = 'terminal-observed';
    // A flush can put the first visible paragraph after the engine terminal.
    if (
      mode !== 'cancel' &&
      (await page.evaluate(() => window.__s2Live.signals[0] === 'success'))
    ) {
      await page
        .waitForFunction(() => window.__foregroundTurnReply.domSeen(), null, { timeout: 5000 })
        .catch((e) => {
          if (e.name !== 'TimeoutError') throw e;
        });
    }
  } catch (error) {
    if (error.name === 'TimeoutError') status = 'timed-out';
    throw error;
  } finally {
    const result = await page.evaluate(() => {
      const s = window.__s2Live;
      s.off();
      delete window.__s2Live;
      window.__usageOff();
      return {
        terminalAt: window.__usageTerminal,
        toolEvents: window.__usageToolEvents,
        signals: s.signals,
        beforeStop: window.__usageBeforeStop ?? null,
        click: window.__usageClick,
        ...window.__foregroundTurnReply.finish(),
        terminalEnvelopes: window.__usageTerminalEnvelopes,
        terminalEnvelopeCount: window.__usageTerminalEnvelopeCount,
        terminalEnvelopeDropped:
          window.__usageTerminalEnvelopeCount - window.__usageTerminalEnvelopes.length,
      };
    });
    if (supplementaryScope) result.supplementaryScope = supplementaryScope;
    if (result.persistId && result.signals.length === 1 && result.signals[0] === 'success') {
      result.layoutWindow = await page.evaluate(
        async ({ id, terminal }) => {
          const row = [
            ...document.querySelectorAll('[data-scroll-container] [data-message-client-id]'),
          ].find((r) => r.dataset.messageClientId === id);
          if (!row || !Number.isFinite(terminal) || document.visibilityState !== 'visible')
            return null;
          const snapshots = [];
          return new Promise((resolve) => {
            let raf;
            const timer = setTimeout(() => {
              cancelAnimationFrame(raf);
              resolve(null);
            }, 500);
            function sample() {
              if (!row.isConnected || document.visibilityState !== 'visible') {
                clearTimeout(timer);
                resolve(null);
                return;
              }
              const r = row.getBoundingClientRect();
              snapshots.push([r.x, r.y, r.width, r.height, row.scrollHeight]);
              if (snapshots.length < 3) {
                raf = requestAnimationFrame(sample);
                return;
              }
              clearTimeout(timer);
              resolve(
                r.height > 0 && snapshots.every((s) => s.every((v, i) => v === snapshots[0][i]))
                  ? {
                      frames: 3,
                      terminalToObservationMs: performance.now() - terminal,
                      scope: 'three unchanged foreground row rectangles',
                    }
                  : null,
              );
            }
            raf = requestAnimationFrame(sample);
          });
        },
        { id: result.persistId, terminal: result.terminalAt },
      );
    }
    save(mode + '-' + marker, {
      mode,
      sid,
      startedUtc,
      finishedUtc: new Date().toISOString(),
      promptSha256: createHash('sha256').update(prompt).digest('hex'),
      status,
      ...(mode === 'cancel' ? { workload: challenge?.kind ?? 'visible-marker-numbered-copy-v2' } : {}),
      ...(challenge?.source ? { workloadSource: challenge.source } : {}),
      ...(status === 'timed-out' ? {waitStage} : {}),
      ...(supplementaryScope ? { supplementaryScope } : {}),
      stopAt,
      marker,
      result,
      clock: 'renderer performance.now; capture-phase send click',
    });
  }
  return mode + '-' + marker;
}
