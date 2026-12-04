export const COMPANION_SCENARIOS = ['companion-open', 'companion-switch', 'companion-scroll', 'companion-stream'];

/** Run inside the benchmark renderer. All measured completion points are visible DOM outcomes. */
export async function measureCompanion(scenario) {
  const fixture = window.__companionPerformance;
  const { historyRows, scrollSteps, scrollStepPx, increments, intervalMs } = fixture.workload;
  const phases = [];
  const frames = [];
  const longTasks = [];
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const settle = async () => { await frame(); await frame(); };
  const waitFor = async (predicate, failure) => {
    const deadline = performance.now() + 8000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error(failure);
      await frame();
    }
    await settle();
  };
  const transcript = () => document.querySelector('[data-scroll-container]');
  const row = (id) => document.querySelector(`[data-message-client-id="${id}"]`);
  const open = async (target) => {
    fixture.open(target);
    await waitFor(
      () => transcript() && row(`fixture-${target}-${historyRows}`)?.textContent.includes(fixture.lastLine(target))
        && document.querySelector('[contenteditable="true"]'),
      `Companion ${target} did not render its expected history and composer`,
    );
  };
  // Initial route preparation is outside the scroll/switch/stream measurement window.
  if (scenario !== 'companion-open') await open(scenario === 'companion-switch' ? 'alpha' : 'beta');

  const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
    ? new PerformanceObserver(list => longTasks.push(...list.getEntries().map(entry => entry.duration))) : null;
  observer?.observe({ type: 'longtask' });
  const start = performance.now();
  let previousFrame;
  let frameHandle;
  const tick = (ts) => {
    if (previousFrame !== undefined) frames.push(ts - previousFrame);
    previousFrame = ts;
    frameHandle = requestAnimationFrame(tick);
  };
  frameHandle = requestAnimationFrame(tick);
  let mountedRows = null;
  let expandedHistory = null;
  const streamEmittedAt = [];
  const streamCommittedAt = [];
  let streamObserver = null;
  const operationDurationsMs = [];
  try {
    if (scenario === 'companion-open' || scenario === 'companion-switch') {
      await open(scenario === 'companion-open' ? 'alpha' : 'beta');
      if (scenario === 'companion-switch' && row(`fixture-alpha-${historyRows}`)) {
        throw new Error('Previous companion history is still mounted');
      }
      operationDurationsMs.push(performance.now() - start);
    } else if (scenario === 'companion-scroll') {
      const scroll = transcript();
      if (scroll.scrollHeight <= scroll.clientHeight) throw new Error('Companion transcript is not scrollable');
      const before = scroll.scrollTop;
      mountedRows = scroll.querySelectorAll('[data-message-client-id]').length;
      const earliestBefore = scroll.querySelector('[data-message-client-id]')?.dataset.messageClientId;
      for (let i = 0; i < scrollSteps; i++) {
        const at = performance.now();
        // MessageStream uses wheel intent to leave follow mode before processing scroll.
        scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -scrollStepPx, bubbles: true }));
        scroll.scrollTop = Math.max(0, scroll.scrollTop - scrollStepPx);
        await frame();
        operationDurationsMs.push(performance.now() - at);
      }
      await waitFor(() => scroll.querySelector('[data-message-client-id]')?.dataset.messageClientId !== earliestBefore,
        'MessageStream did not expand the rendered history window');
      expandedHistory = scroll.querySelectorAll('[data-message-client-id]').length > mountedRows;
      if (!expandedHistory) throw new Error('MessageStream did not mount earlier history rows');
      if (Math.abs(scroll.scrollTop - before) < 1) throw new Error('Companion scrolling did not move');
    } else if (scenario === 'companion-stream') {
      // Observe the real message row's DOM commits without waiting after every
      // synthetic event, which would serialize the stream and change its load.
      const captureCommits = () => {
        const content = row('fixture-live-reply')?.textContent ?? '';
        const at = performance.now();
        for (let i = 1; i <= increments; i++) {
          if (streamEmittedAt[i] !== undefined && streamCommittedAt[i] === undefined &&
              content.includes(`Fixture live increment ${i}.`)) streamCommittedAt[i] = at;
        }
      };
      streamObserver = new MutationObserver(captureCommits);
      streamObserver.observe(document.body, { childList: true, characterData: true, subtree: true });
      for (let i = 1; i <= increments; i++) {
        streamEmittedAt[i] = performance.now();
        if (fixture.emit(i, false) < 1) throw new Error('No production stream subscriber');
        if (i === 1 || i === increments) {
          await waitFor(
            () => row('fixture-live-reply')?.textContent.includes(`Fixture live increment ${i}.`),
            'Live increment did not reach the message row',
          );
        }
        if (i === 1) phases.push({ name: 'first-increment', startMs: start, endMs: performance.now() });
        if (i < increments) await new Promise(resolve => setTimeout(resolve, intervalMs));
      }
      fixture.emit(increments, true);
      fixture.finish();
      await settle();
      captureCommits();
      const finalText = row('fixture-live-reply')?.textContent ?? '';
      if (document.querySelectorAll('[data-message-client-id="fixture-live-reply"]').length !== 1) {
        throw new Error('Stream completion did not retain exactly one message row');
      }
      for (let i = 1; i <= increments; i++) {
        if (finalText.split(`Fixture live increment ${i}.`).length !== 2) {
          throw new Error('Stream completion lost or duplicated an increment');
        }
      }
      if (Array.from({ length: increments }, (_, index) => streamCommittedAt[index + 1]).some(at => at === undefined)) {
        throw new Error('Synthetic increment did not reach a DOM commit');
      }
      operationDurationsMs.push(performance.now() - start);
    } else {
      throw new Error('Unknown companion performance scenario');
    }
    const end = performance.now();
    phases.push({ name: 'action', startMs: start, endMs: end });
    await new Promise(resolve => setTimeout(resolve, 0));
    return {
      startEpochMs: performance.timeOrigin + start,
      durationMs: end - start,
      phases: phases.map(phase => ({
        name: phase.name, startMs: phase.startMs - start, endMs: phase.endMs - start,
      })),
      operationDurationsMs,
      streamDomCommitLatencyMs: streamEmittedAt.slice(1).map((at, index) => streamCommittedAt[index + 1] - at),
      streamDomCommitBatchCount: new Set(streamCommittedAt.slice(1)).size,
      frameIntervalsMs: frames,
      longTaskDurationsMs: observer ? [...longTasks, ...observer.takeRecords().map(entry => entry.duration)] : [],
      longTaskSupported: observer !== null,
      domNodeCounts: [document.querySelectorAll('*').length],
      documentVisible: document.visibilityState === 'visible',
      mountedRows,
      expandedHistory,
      workload: fixture.workload,
    };
  } finally {
    streamObserver?.disconnect();
    cancelAnimationFrame(frameHandle);
    observer?.disconnect();
  }
}
