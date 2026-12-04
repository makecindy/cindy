// Install with page.evaluate before emitting synthetic text. Only the known fixture
// row is inspected. The collector returns timing and counts, never DOM text.
export function installReplyElementPresentation({ expectedCount }) {
  if (!Number.isInteger(expectedCount) || expectedCount < 1 || expectedCount > 1000)
    throw new Error('Invalid synthetic increment count');
  if (window.__replyElementPresentation) throw new Error('Collector already active');
  const supported = PerformanceObserver.supportedEntryTypes.includes('element');
  const records = Array.from({ length: expectedCount }, (_, i) => ({
    index: i + 1, emittedMs: null, domMs: null, renderMs: null, presentationMs: null,
    visibleAtDom: null, documentVisibleAtDom: null, focusedAtDom: null,
  }));
  const targets = new Map();
  const seen = new Set();
  let visibilityChanges = 0;
  const onVisibility = () => { visibilityChanges++; };
  document.addEventListener('visibilitychange', onVisibility);
  function inspect() {
    const row = document.querySelector('[data-message-client-id="fixture-live-reply"]');
    if (!row || row.closest('[aria-hidden="true"]')) return;
    for (const element of row.querySelectorAll('p')) {
      if (seen.has(element) || element.hasAttribute('elementtiming')) continue;
      const match = /^Fixture live increment (\d+)\./.exec(element.textContent ?? '');
      if (!match) continue;
      const record = records[Number(match[1]) - 1];
      if (!record || record.emittedMs === null || record.domMs !== null) continue;
      const bounds = element.getBoundingClientRect();
      const root = row.closest('[data-scroll-container]')?.getBoundingClientRect();
      record.domMs = performance.now();
      record.visibleAtDom = !!root && bounds.width > 0 && bounds.height > 0 &&
        bounds.bottom > Math.max(0, root.top) && bounds.top < Math.min(innerHeight, root.bottom) &&
        bounds.right > Math.max(0, root.left) && bounds.left < Math.min(innerWidth, root.right);
      record.documentVisibleAtDom = document.visibilityState === 'visible';
      record.focusedAtDom = document.hasFocus();
      seen.add(element);
      const identifier = 'cindy-fixture-increment-' + record.index;
      targets.set(identifier, { element, record });
      element.setAttribute('elementtiming', identifier);
    }
  }
  function collect(entries) {
    for (const entry of entries) {
      const target = targets.get(entry.identifier);
      if (!target || target.element !== entry.element || target.record.renderMs !== null) continue;
      if (entry.renderTime > 0) target.record.renderMs = entry.renderTime;
      if (entry.presentationTime > 0) target.record.presentationMs = entry.presentationTime;
    }
  }
  const timing = supported ? new PerformanceObserver(list => collect(list.getEntries())) : null;
  timing?.observe({ type: 'element', buffered: true });
  const mutations = new MutationObserver(inspect);
  mutations.observe(document.body, { subtree: true, childList: true, characterData: true });
  window.__replyElementPresentation = {
    mark(index) {
      const record = records[index - 1];
      if (!record || record.emittedMs !== null) throw new Error('Invalid synthetic sequence');
      record.emittedMs = performance.now();
    },
    finish() {
      inspect();
      if (timing) collect(timing.takeRecords());
      timing?.disconnect();
      mutations.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      for (const [id, { element }] of targets)
        if (element.getAttribute('elementtiming') === id) element.removeAttribute('elementtiming');
      delete window.__replyElementPresentation;
      return { supported, visibilityChanges, records };
    },
  };
}
