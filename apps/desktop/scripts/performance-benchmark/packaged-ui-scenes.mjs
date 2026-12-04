import { listenFetchLoopback } from '../../../../packages/maker-core/scripts/performance/fetch-loopback.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readdir, readFile, realpath, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { publishHistoryTrace } from './packaged-history-chromium.mjs';
import { readStartupDocumentOverCdp } from './startup-document-timings.mjs';
import { installForegroundTurnReply } from './foreground-turn-reply.mjs';
import {requirePackageForeground,packageForegroundFailure} from './packaged-foreground-gate.mjs';
import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';
import { fixturePrompt, makeFixtureHandler } from './s2-local-fixture-http.mjs';
import { installS2Signals } from './s2-runtime-signals.mjs';
import { ownedIdle } from './s2-owned-idle.mjs';

const digest = (data) => createHash('sha256').update(data).digest('hex');
export function historyLoad(rows = 1800) {
  const bodies = Array.from({ length: rows }, (_, i) => 'History fixture row ' + (i + 1) + '.');
  return {
    rows,
    bodyBytes: bodies.reduce((n, s) => n + Buffer.byteLength(s), 0),
    generatorSha256: digest(JSON.stringify(bodies)),
    bodies,
  };
}
async function recording(ctx, kind, action) {
  const { page, l, save } = ctx;
  const cmd = (op) => page.evaluate((op) => window.electronAPI.performanceTrace.command(op), op);
  const start = await cmd(kind);
  assert(
    start.phase === 'recording' && /^(GLOBAL|CN)-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(start.reportId),
    'start-recording',
  );
  let report, rawSha256, otelSha256, chromiumArtifact;
  try {
    await action();
  } finally {
    const stop = await cmd('stop');
    assert(stop.phase === 'ready' && start.reportId === stop.reportId, 'stop-recording');
    const root = path.join(l.profileDir, 'owners'),
      matches = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name, 'diagnostics', 'performance-traces', stop.reportId);
      try {
        for (const name of ['report.json', 'otel-traces.json']) {
          const f = path.join(dir, name);
          assert(path.relative(f, await realpath(f)) === '', 'trace-realpath');
        }
        matches.push({dir, files: await Promise.all(
          ['report.json', 'otel-traces.json'].map(name => readFile(path.join(dir, name))),
        )});
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    assert(matches.length === 1, 'export-count');
    const [raw, otel] = matches[0].files;
    await save('run1-report', raw);
    await save('run1-otel', otel);
    rawSha256 = digest(raw);
    otelSha256 = digest(otel);
    report = JSON.parse(raw);
    assert(
      report.reportId === stop.reportId &&
        report.partial === false &&
        report.coverage?.otel?.status === 'complete' &&
        report.droppedEvents === 0 &&
        report.otel.droppedSpans === 0 &&
        report.otel.incompleteSpans === 0,
      'incomplete-report',
    );
    assert.deepEqual(report.otel.resourceSpans, JSON.parse(otel).resourceSpans);
    if (l.sceneId === 'package-history' && kind === 'start') {
      chromiumArtifact = await publishHistoryTrace(matches[0].dir, ctx.out, report);
      ctx.addChromiumSource(chromiumArtifact);
    }
  }
  return { report, rawSha256, otelSha256, chromiumArtifact };
}
const allSpans = (r) => r.otel.resourceSpans.flatMap((x) => x.scopeSpans.flatMap((y) => y.spans));
export function observeHistoryRoute({ sid, tag, rows }) {
  return new Promise((resolve, reject) => {
    const expected = new Map(
      Array.from({ length: rows }, (_, i) => [
        tag + '-' + (i + 1),
        'History fixture row ' + (i + 1) + '.',
      ]),
    );
    const selector = '[data-scroll-container] [data-message-client-id]';
    if (
      [...document.querySelectorAll(selector)].some((el) =>
        expected.has(el.dataset.messageClientId),
      )
    )
      return reject(Error('fixture-already-mounted'));
    const timeOrigin = performance.timeOrigin;
    let first = null,
      firstDomAt = null,
      t0;
    const finish = (ok, v) => {
      clearTimeout(timer);
      observer.disconnect();
      ok ? resolve(v) : reject(Error(v));
    };
    const inspect = () => {
      if (location.hash !== '#/cc-agent/' + sid) return;
      const mounted = [],
        visible = [];
      for (const el of document.querySelectorAll(selector)) {
        const id = el.dataset.messageClientId;
        if (
          !expected.has(id) ||
          el.closest('[data-message-placeholder]') ||
          !el.textContent.includes(expected.get(id))
        )
          continue;
        mounted.push(id);
        const a = el.getBoundingClientRect(),
          b = el.closest('[data-scroll-container]').getBoundingClientRect();
        if (
          !el.closest('[aria-hidden=true]') &&
          a.width &&
          a.height &&
          a.top < Math.min(innerHeight, b.bottom) &&
          a.bottom > Math.max(0, b.top) &&
          a.left < Math.min(innerWidth, b.right) &&
          a.right > Math.max(0, b.left)
        )
          visible.push(id);
      }
      if (new Set(mounted).size !== mounted.length) return finish(false, 'duplicate-mounted-id');
      const at = performance.now();
      if (mounted.length) firstDomAt ??= at;
      if (!visible.length) return;
      first ??= { at, mounted, visible, visibility: document.visibilityState };
      // F2 measures the first visible history row. The last seeded row may be
      // outside the virtualized viewport; its absence is a separate null field.
      finish(true, {
        t0,
        timeOrigin,
        firstDomAt,
        first,
        lastAt: visible.includes(tag + '-' + rows) ? at : null,
        mounted,
        visible,
        sessionId: sid,
      });
    };
    const observer = new MutationObserver(inspect);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    const timer = setTimeout(() => finish(false, 'visible-history-timeout'), 20000);
    t0 = performance.now();
    location.hash = '/cc-agent/' + sid;
  });
}
async function history(ctx) {
  const { page, save, l } = ctx,
    load = historyLoad(),
    tag = randomUUID(),
    providerId = 'local-' + randomBytes(12).toString('hex'),
    model = 'fixed-' + randomBytes(12).toString('hex');
  ctx.stage?.('history-seed');
  const sid = await page.evaluate(
    async ({ bodies, tag, providerId, model }) => {
      const db = window.electronAPI.localDb;
      const provider = await window.electronAPI.maker.createCustomProvider({
        id: providerId,
        name: 'Candidate history fixture',
        auth: { method: 'none' },
        runtimes: { codex: {
          baseUrl: 'http://127.0.0.1:9/codex/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: model, name: 'History fixture' }],
        } },
      }, {});
      if (!provider.ok) throw Error('provider-create');
      const session = await db.sessions.create({
        title: 'F2 ' + tag,
        agentKind: 'codex',
        model,
        providerId,
        workspaceKind: 'dialogue',
      });
      if (!session?.id) throw Error('session-create');
      for (const [i, content] of bodies.entries()) {
        const clientId = tag + '-' + (i + 1),
          role = i % 2 ? 'assistant' : 'user';
        const m = await db.messages.create(session.id, { clientId, role, content });
        if (m.clientId !== clientId || m.role !== role || m.content !== content)
          throw Error('seed-write');
      }
      return session.id;
    },
    { bodies: load.bodies, tag, providerId, model },
  );
  let dom;
  ctx.stage?.('history-record');
  const { report, rawSha256, otelSha256, chromiumArtifact } = await recording(ctx, 'start', async () => {
    try {
      dom = await page.evaluate(observeHistoryRoute, { sid, tag, rows: load.rows });
    } catch (error) {
      await save('history-dom-diagnostic', await page.evaluate(() => ({
        hash: location.hash,
        documentVisible: document.visibilityState === 'visible',
        documentFocused: document.hasFocus(),
        routeMatches: location.hash.startsWith('#/cc-agent/'),
        scrollContainers: document.querySelectorAll('[data-scroll-container]').length,
        taskPanes: [...document.querySelectorAll('[data-plugin-ui-task]')].map((el) => ({
          sessionId: el.getAttribute('data-plugin-ui-task'),
          hidden: !!el.closest('[aria-hidden=true]'),
          inert: !!el.closest('[inert]'),
          width: el.getBoundingClientRect().width,
          height: el.getBoundingClientRect().height,
        })),
        messageNodes: document.querySelectorAll('[data-message-client-id]').length,
        visibleMessageNodes: [...document.querySelectorAll('[data-message-client-id]')]
          .filter((el) => el.getClientRects().length > 0).length,
        fixtureBodyNodes: [...document.querySelectorAll('[data-message-client-id]')]
          .filter((el) => /History fixture row \d+\./.test(el.textContent)).length,
        fixtureIdNodes: [...document.querySelectorAll('[data-message-client-id]')]
          .filter((el) => /^[0-9a-f-]+-\d+$/.test(el.getAttribute('data-message-client-id') || '')).length,
        fixtureNestedInScroll: [...document.querySelectorAll('[data-scroll-container] [data-message-client-id]')]
          .filter((el) => /History fixture row \d+\./.test(el.textContent)).length,
        viewportIntersection: [...document.querySelectorAll('[data-scroll-container] [data-message-client-id]')]
          .filter((el) => /History fixture row \d+\./.test(el.textContent))
          .slice(0, 5).map((el) => {
            const a = el.getBoundingClientRect();
            const b = el.closest('[data-scroll-container]').getBoundingClientRect();
            const hidden = el.closest('[aria-hidden=true]');
            return { inWindow: a.width > 0 && a.height > 0 && a.top < innerHeight && a.bottom > 0,
              inScroll: a.top < b.bottom && a.bottom > b.top,
              hidden: !!hidden,
              hiddenAtLayout: !!hidden?.hasAttribute('data-layout-node-id'),
              inert: !!el.closest('[inert]'),
              width: a.width, height: a.height, top: a.top, scrollTop: b.top,
              placeholder: !!el.closest('[data-message-placeholder]') };
          }),
      })));
      throw error;
    }
    await save('run1-renderer', dom);
    // The visible-row timestamp above is already fixed. Keep the same recording
    // open briefly so concurrent first-session Skill queries can close rather
    // than turning an otherwise complete DB route into a truncated export.
    // This grace is outside the measured route-to-DOM interval.
    if (ctx.postVisibleSettleMs !== 0)
      await new Promise((resolve) => setTimeout(resolve, 5000));
  });
  const spans = allSpans(report),
    views = spans.filter((s) => s.name === 'local-db:messages:view');
  const pages = spans.filter(
    (s) =>
      s.name === 'db.history.page' &&
      views.some((v) => v.traceId === s.traceId && v.spanId === s.parentSpanId),
  );
  const passed =
    dom.first.visibility === 'visible' &&
    views.length > 0 &&
    pages.length > 0 &&
    pages.every((s) => s.status.code === 1);
  // One view and one direct Reader child must finish inside the observed route-to-DOM window.
  // Later pagination cannot provide the initial route's duration.
  const start = dom.timeOrigin + dom.t0, end = dom.timeOrigin + dom.firstDomAt;
  const timed=s=>/^\d+$/.test(s?.startTimeUnixNano) && /^\d+$/.test(s?.endTimeUnixNano) && BigInt(s.endTimeUnixNano)>=BigInt(s.startTimeUnixNano);
  const beforeDom = views.filter(v=>timed(v) && Number(BigInt(v.startTimeUnixNano))/1e6 >= start &&
    Number(BigInt(v.endTimeUnixNano))/1e6 <= end && v.status.code === 1);
  const children = beforeDom.length === 1 ? pages.filter(s=>s.parentSpanId===beforeDom[0].spanId && s.traceId===beforeDom[0].traceId) : [];
  const reader = children.length===1 && timed(children[0]) && !report.partial && report.coverage?.otel?.status==='complete' &&
    report.droppedEvents + report.otel.droppedSpans + report.otel.incompleteSpans === 0 ? children[0] : null;
  const duration = span => Number(BigInt(span.endTimeUnixNano)-BigInt(span.startTimeUnixNano))/1e6;
  await save('index', {
    runId: l.runId,
    sceneId: l.sceneId,
    rows: load.rows,
    count: load.rows,
    revision: l.sourceRevision,
    bodyBytes: load.bodyBytes,
    generatorSha256: load.generatorSha256,
    status: passed ? 'passed' : 'incomplete',
    attempts: [
      {
        name: 'run1',
        chromiumArtifact,
        status: passed ? 'passed' : 'incomplete',
        rawSha256,
        otelSha256,
        routeToFirstDomMs: dom.firstDomAt === null ? null : dom.firstDomAt - dom.t0,
        rendererInvokeMs: null,
        responseToFirstDomMs: null,
        mainIpcMs: reader ? duration(beforeDom[0]) : null,
        readerMs: reader ? duration(reader) : null,
        readerAttributes: reader ? Object.fromEntries(reader.attributes.filter(a=>a.key.startsWith('db.history.') && Number.isFinite(a.value.doubleValue)).map(a=>[a.key,a.value.doubleValue])) : null,
        initialRouteTrace: reader ? {traceId:reader.traceId,ipcSpanId:beforeDom[0].spanId,readerSpanId:reader.spanId} : null,
        reportId: report.reportId,
        sessionId: sid,
        routeToFirstVisibleRowMs: dom.first.at - dom.t0,
        routeToLastRowInViewportMs: dom.lastAt === null ? null : dom.lastAt - dom.t0,
        mounted: dom.mounted.length,
        visible: dom.visible.length,
        viewSpans: views.map((s) => s.spanId),
        readerSpans: pages.map((s) => s.spanId),
        firstUncursoredCall: null,
        returnedFirstPageIds: null,
      },
    ],
    scope:
      'warm local connection; first mount of seeded session; route to visible DOM; 5s post-visible recording grace outside route metric; packaged calls are not intercepted',
  });
  return passed;
}
async function startup({ l, page, browser, save }) {
  const tab = await page.context().newCDPSession(page);
  let target;
  try {
    target = (await tab.send('Target.getTargetInfo')).targetInfo.targetId;
  } finally {
    await tab.detach();
  }
  const documentReceipt = await readStartupDocumentOverCdp(browser, page, {
    mainPid: l.mainPid,
    targetId: target,
  });
  const editor = page.locator('[data-chat-input-root] [contenteditable=true]:visible');
  await editor.first().waitFor({ timeout: 15000 });
  assert((await editor.count()) === 1, 'editable-identity');
  const gate = await editor.evaluate((el) => {
    const hidden = el.closest('[aria-hidden=true]');
    const inert = el.closest('[inert]');
    const disabled = el.closest('[aria-disabled=true]');
    const r = el.getBoundingClientRect();
    return {
      hash: location.hash,
      contentEditable: el.isContentEditable,
      hidden: !!hidden,
      hiddenAtLayout: !!hidden?.hasAttribute('data-layout-node-id'),
      inert: !!inert,
      disabled: !!disabled,
      rect: { width: r.width, height: r.height, top: r.top, left: r.left },
      documentFocused: document.hasFocus(),
      welcomeDialog: [...document.querySelectorAll('[role=dialog]')].some((dialog) =>
        !!dialog.getClientRects().length && dialog.textContent?.includes('欢迎使用 Cindy')),
    };
  });
  await save('startup-editor-gate', gate);
  const info = await editor.evaluate((el) => ({
    editable:
      el.isContentEditable && !el.closest('[inert],[aria-hidden=true],[aria-disabled=true]'),
    documentVisible: document.visibilityState === 'visible',
    atEpochMs: performance.timeOrigin + performance.now(),
    timeOrigin: performance.timeOrigin,
  }));
  const ms = info.atEpochMs - Date.parse(l.launchUtc);
  const passed =
    !documentReceipt.reason &&
    info.timeOrigin === documentReceipt.timings.timeOriginEpochMs &&
    info.editable &&
    info.documentVisible &&
    ms >= 0;
  await save('index', {
    runId: l.runId,
    sceneId: l.sceneId,
    documentReceipt,
    editor: info,
    launchToObservedEditableUpperMs: passed ? ms : null,
    firstEditableAtMs: null,
    scope: 'first driver observation after attach/local-mode; upper bound includes setup',
  });
  return passed;
}
function isolatedSdk(l) {
  const s = l.sdkIsolation,
    home = path.join(path.dirname(l.profileDir), 'os-home');
  return (
    !!s &&
    s.ambientProviderCredentialsInherited === false &&
    ['home', 'HOME', 'USERPROFILE'].every((k) => s[k] === home) &&
    Object.entries({
      CODEX_HOME: '.codex',
      PI_CODING_AGENT_DIR: '.pi',
      CLAUDE_CONFIG_DIR: '.claude',
    }).every(([k, v]) => s[k] === path.join(home, v))
  );
}
async function reply(ctx) {
  const { l, page, out, save, native } = ctx;
  assert(isolatedSdk(l), 'sdk-home-isolation');
  const engine = l.sceneId === 'package-reply-pi' ? 'pi' : l.sceneId === 'package-reply-claude' ? 'claude-code' : 'codex',
    model = 'fixed-' + randomBytes(12).toString('hex'),
    providerId = 'local-' + randomBytes(12).toString('hex'),
    marker = randomBytes(16).toString('hex');
  const attemptId = randomUUID(),
    prompt = fixturePrompt(attemptId),
    key = randomBytes(16).toString('hex');
  const slot = {
      row: { engine, intended: 'success', requests: 0 },
      attemptId,
      prompt,
      marker,
      receipts: [],
    },
    requests = [];
  const server = createServer(makeFixtureHandler(model, () => slot, requests));
  const port = await listenFetchLoopback(server);
  const url = 'http://127.0.0.1:' + port + '/' + engine + (engine === 'claude-code' ? '' : '/v1');
  const workspace = path.join(out, 'workspace');
  let ui = null,
    terminalSignals = [],
    sid,
    armed = false,
    dispatch = 'not-started',
    endState;
  try {
    await mkdir(workspace);
    ctx.stage?.('reply-provider-and-session');
    sid = await page.evaluate(
      async ({ url, model, providerId, workspace, engine }) => {
        const api = window.electronAPI,
          m = { id: model, name: 'Fixed local response' };
        const result = await api.maker.createCustomProvider(
          {
            id: providerId,
            name: 'Candidate local fixture',
            auth: { method: 'none' },
            runtimes: { [engine]: { baseUrl: url, wireProtocol: engine === 'claude-code' ? 'anthropic-messages' : 'openai-chat', models: [m] } },
          },
          {},
        );
        if (!result.ok) throw Error('provider-create');
        const p = (await api.maker.listProviders()).providers.find((p) => p.id === providerId),
          r = p?.routing?.[engine];
        if (
          !p?.connected ||
          p.suspended ||
          !r ||
          r.disabled ||
          r.upstream !== url ||
          r.authStrategy !== 'none' ||
          !p.models?.[engine]?.some((x) => x.id === model && !x.disabled)
        )
          throw Error('route-proof');
        const s = await api.localDb.sessions.create({
          title: 'B1 candidate',
          agentKind: engine === 'claude-code' ? 'cc' : engine,
          model,
          providerId,
          workingDir: workspace,
          permissionMode: 'default',
        });
        if (!s?.id || s.providerId !== providerId || s.model !== model || s.agentKind !== (engine === 'claude-code' ? 'cc' : engine))
          throw Error('session-route');
        location.hash = '/cc-agent/' + s.id;
        return s.id;
      },
      { url, model, providerId, workspace, engine },
    );
    await page.waitForFunction(
      (id) =>
        location.hash === '#/cc-agent/' + id && !!document.querySelector('[data-scroll-container]'),
      sid,
      { timeout: 12000 },
    );
    await page.bringToFront();
    await page.evaluate(() => window.focus());
    const focusReceipt = ctx.focus?.() ?? { attempted: false, focused: false };
    await save('foreground-setup', focusReceipt);
    const clientId = randomUUID();
    ctx.stage?.('reply-record');
    const { report, rawSha256, otelSha256 } = await recording(ctx, 'start-task-chain', async () => {
      const before = await requirePackageForeground({
        read:async()=>({native:native(),domFocused:await page.evaluate(()=>document.hasFocus())}),
        focus:async()=>{await page.bringToFront();await page.evaluate(()=>window.focus());ctx.focus?.();},
        save:receipt=>save('foreground-dispatch-gate',receipt),
      });
      await page.evaluate(installForegroundTurnReply, {
        sessionId: sid,
        engine,
        marker,
        attempt: 1,
      });
      await page.evaluate(installS2Signals, { sid, engine });
      armed = true;
      dispatch = 'unknown';
      await page.evaluate(
        async ({ sid, model, providerId, workspace, clientId, text, engine }) => {
          await window.electronAPI.maker.input.enqueue(sid, {
            clientId,
            text,
            persistedContent: text,
            model,
            permissionMode: 'default',
            workingDir: workspace,
            chatMessage: { clientId, role: 'user', content: text },
            createOpts: {
              agentKind: engine,
              model,
              providerId,
              workingDir: workspace,
              permissionMode: 'default',
            },
          });
        },
        { sid, model, providerId, workspace, clientId, text: prompt, engine },
      );
      dispatch = 'acknowledged';
      await page.waitForFunction(() => window.__foregroundTurnReply.domSeen(), null, {
        timeout: 25000,
      });
      const afterDom = native();
      await page.waitForFunction(() => window.__s2Live.signals.length > 0, null, {
        timeout: 25000,
      });
      // Element Timing entries can arrive after native terminal; wait only for the synthetic paragraph.
      await page
        .waitForFunction(
          () =>
            performance
              .getEntriesByType('element')
              .some((e) => e.identifier === 'benchmark-reply-1'),
          null,
          { timeout: 3000 },
        )
        .catch(() => {});
      ui = await page.evaluate(() => window.__foregroundTurnReply.finish());
      terminalSignals = await page.evaluate(() => {
        const s = window.__s2Live;
        s.off();
        delete window.__s2Live;
        return s.signals;
      });
      armed = false;
      const after = native();
      Object.assign(ui, {
        observationKey: key,
        nativeBefore: before,
        nativeAfterDom: afterDom,
        nativeAfter: after,
        foregroundSampledPresentationMs:
          before.handle === after.handle &&
          after.focused &&
          after.visible &&
          !after.minimized &&
          ui.visibleAtDom &&
          ui.focusAtDom &&
          ui.inViewport &&
          !ui.visibilityChanges
            ? ui.submitToMarkerPresentationMs
            : null,
      });
      await save('run1-renderer', ui);
    });
    const bound = bindIsolatedRecording(
      { attempt: 1, engine, stoppedReportId: report.reportId, observationKey: key },
      report,
      ui,
    );
    const turn = readTurn(bound, report),
      spans = allSpans(report);
    const sdk = spans.filter(
      (s) =>
        s.name === 'agent.sdk_turn.' + engine &&
        s.status.code === 1 &&
        s.traceId === bound.traceId &&
        s.parentSpanId === bound.turnSpanId,
    );
    const primary = requests.filter(
      (x) => x.scope === 'primary' && x.attemptId === attemptId && x.status === 200,
    );
    endState = await ownedIdle(page, sid);
    const domProof =
      ui?.observationKey === key &&
      ui?.attempt === 1 &&
      ui?.engine === engine &&
      ui?.submitted === true &&
      ui?.ambiguous === false &&
      ui?.focusAtDom === true &&
      ui?.visibleAtDom === true &&
      ui?.inViewport === true &&
      ui?.visibilityChanges === 0 &&
      ui?.nativeBefore?.handle === ui?.nativeAfterDom?.handle &&
      ui?.nativeBefore?.visible === true &&
      ui?.nativeBefore?.focused === true &&
      ui?.nativeBefore?.minimized === false &&
      ui?.nativeAfterDom?.visible === true &&
      ui?.nativeAfterDom?.focused === true &&
      ui?.nativeAfterDom?.minimized === false &&
      Number.isFinite(ui?.submitToMarkerDomMs) &&
      ui.submitToMarkerDomMs >= 0;
    const passed =
      endState.settled &&
      turn.terminal === 'success' &&
      terminalSignals.length === 1 &&
      terminalSignals[0] === 'success' &&
      sdk.length === 1 &&
      primary.length === 1 &&
      domProof;
    await save('index', {
      kind: 'cindy-package-reply-v1',
      runId: l.runId,
      sceneId: l.sceneId,
      sid,
      attemptId,
      clientId,
      dispatch,
      turn,
      terminalSignals,
      endState,
      domProof,
      reason:passed?null:packageForegroundFailure(ui),
      firstDomMs: domProof ? ui.submitToMarkerDomMs : null,
      presentationMs: bound.foreground?.ms ?? null,
      primaryRequestCount: primary.length,
      sdkCount: sdk.length,
      rawSha256,
      otelSha256,
      foregroundMs: bound.foreground?.ms ?? null,
      passed,
    });
    return passed;
  } finally {
    if (armed)
      await page
        .evaluate(() => {
          window.__s2Live?.off();
          delete window.__s2Live;
          window.__foregroundTurnReply?.finish();
        })
        .catch(() => {});
    await save('server-receipts', { attemptId, dispatch, requests });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
export async function runPackageScene(ctx) {
  if (ctx.l.sceneId === 'package-history') return history(ctx);
  if (ctx.l.sceneId === 'package-startup') return startup(ctx);
  return reply(ctx);
}
