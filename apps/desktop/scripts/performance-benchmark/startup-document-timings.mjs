// Call page.evaluate(readStartupDocumentTimings) on the owned top-level target.
// Only fixed stage labels and timing fields leave the document.
export function readStartupDocumentTimings(documentWindow = window) {
  const { performance, location } = documentWindow;
  if (documentWindow.top !== documentWindow) throw new Error('Expected the main document');
  const navEntries = performance.getEntriesByType('navigation');
  const nav = navEntries.length === 1 ? navEntries[0] : null;
  const positive = n => Number.isFinite(n) && n > 0 ? n : null;
  const interval = (a,b) => positive(a) !== null && positive(b) !== null && b >= a ? b - a : null;
  const rows = { dispatch: [], mainEntry: [], app: [] };
  for (const e of performance.getEntriesByType('resource')) {
    const u = new URL(e.name,location.href);
    if ((u.search && !/^\?t=\d+$/.test(u.search)) || u.origin !== location.origin || !['http:','https:'].includes(u.protocol)) continue;
    const stage = /^\/(?:src\/renderer\/)?index\.tsx$/.test(u.pathname) ? 'dispatch' :
      /^\/(?:src\/renderer\/)?main-entry\.tsx$/.test(u.pathname) ? 'mainEntry' :
      /^\/(?:src\/renderer\/)?App\.tsx$/.test(u.pathname) ? 'app' : null;
    if (!stage) continue;
    rows[stage].push({ initiator: ['script','link','fetch'].includes(e.initiatorType) ? e.initiatorType : 'other',
      fetchStartMs: positive(e.fetchStart), responseEndMs: positive(e.responseEnd),
      requestToFirstByteMs: interval(e.requestStart,e.responseStart), bodyReceiveMs: interval(e.responseStart,e.responseEnd),
      httpStatus: positive(e.responseStatus), moduleEvaluationMs: null, viteTransformMs: null });
  }
  const resources = Object.fromEntries(Object.entries(rows).map(([key,v])=>[key,v.length ? v : null]));
  return { timeOriginEpochMs:performance.timeOrigin, navigationCount:navEntries.length,
    navigationType:nav?.type ?? null, domInteractiveMs:positive(nav?.domInteractive),
    domContentLoadedEndMs:positive(nav?.domContentLoadedEventEnd), loadEventEndMs:positive(nav?.loadEventEnd),
    documentRequestToFirstByteMs:interval(nav?.requestStart,nav?.responseStart),
    documentBodyReceiveMs:interval(nav?.responseStart,nav?.responseEnd),
    firstContentfulPaintMs:positive(performance.getEntriesByName('first-contentful-paint','paint')[0]?.startTime),
    resources, osColdDisk:null, physicalPresentationMs:null };
}

/** Match the driver-owned main PID, native window, renderer PID and document across the read. */
export async function readBoundStartupDocument(electronApp, page, expectedMainPid) {
  if (!Number.isSafeInteger(expectedMainPid) || expectedMainPid <= 0) throw new Error('Expected launch PID');
  let win;
  try {
    win = await electronApp.browserWindow(page);
    const identify = () => win.evaluate(w => ({ mainPid:process.pid, windowId:w.id, rendererPid:w.webContents.getOSProcessId() }));
    const before = await identify();
    if (before.mainPid !== expectedMainPid || before.rendererPid <= 0) return {reason:'launch-pid-mismatch', timings:null};
    const origin = await page.evaluate(()=>performance.timeOrigin);
    const timings = await page.evaluate(readStartupDocumentTimings);
    const lastOrigin = await page.evaluate(()=>performance.timeOrigin);
    const after = await identify();
    if (before.windowId !== after.windowId || before.rendererPid !== after.rendererPid ||
        before.mainPid !== after.mainPid || origin !== timings.timeOriginEpochMs || origin !== lastOrigin)
      return {reason:'target-changed',timings:null};
    return { reason:null, ...before, timings };
  } catch { return {reason:'target-unavailable',timings:null}; }
  finally { await win?.dispose().catch(()=>{}); }
}


/** For an isolated Desktop already attached via Playwright connectOverCDP. */
export async function readStartupDocumentOverCdp(browser, page, { mainPid, targetId }) {
  if (!Number.isSafeInteger(mainPid) || mainPid <= 0 || !targetId) throw new Error('Expected launcher Main PID and selected target ID');
  let root, tab;
  try {
    root = await browser.newBrowserCDPSession();
    tab = await page.context().newCDPSession(page);
    const snapshot = async () => {
      const [processes,target,tree] = await Promise.all([root.send('SystemInfo.getProcessInfo'),
        tab.send('Target.getTargetInfo'),tab.send('Page.getFrameTree')]);
      const parents = processes.processInfo.filter(p=>p.type === 'browser');
      return { mainPid:parents.length === 1 ? parents[0].id : null,
        targetId:target.targetInfo.type === 'page' ? target.targetInfo.targetId : null,
        loaderId:tree.frameTree.frame.loaderId };
    };
    const before = await snapshot();
    if (before.mainPid !== mainPid || before.targetId !== targetId || !before.loaderId)
      return { reason:'cdp-identity-mismatch',timings:null };
    const timings = await page.evaluate(readStartupDocumentTimings);
    const after = await snapshot();
    if (before.mainPid !== after.mainPid || before.targetId !== after.targetId || before.loaderId !== after.loaderId)
      return { reason:'cdp-document-changed',timings:null };
    return { reason:null, ...before, timings };
  } catch { return {reason:'cdp-target-unavailable',timings:null}; }
  finally { await Promise.allSettled([tab?.detach(),root?.detach()]); }
}
