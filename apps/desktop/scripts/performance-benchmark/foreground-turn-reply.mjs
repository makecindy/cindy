// Install in the selected Desktop renderer before dispatch of a controlled task.
// Supply a fresh random marker in that task's requested first reply paragraph.
export function installForegroundTurnReply({ sessionId, engine, marker, attempt, requireViewport=false }) {
  const validMarker = /^[a-f0-9]{32}$/.test(marker) || (['codex', 'claude-code'].includes(engine) && /^FORK-[a-f0-9]{32}$/.test(marker));
  if (window.__foregroundTurnReply || !validMarker || !sessionId ||
      !Number.isSafeInteger(attempt) || attempt <= 0 || !['claude-code', 'codex', 'pi'].includes(engine))
    throw new Error('Invalid task observation scope');
  const rows = () => document.querySelectorAll('[data-scroll-container] [data-message-client-id]');
  const baseline = new Set(Array.from(rows(), r => r.dataset.messageClientId));
  const tails = new Map();
  let submitted = null, persistId = null, target = null, ambiguous = false;
  const cadence = new Map();
  let lastDomText = null;
  let previousDomAt = null;
  let firstDomAt = null;
  let domChanges = 0;
  let ingressGaps = null;
  let ingressDeltaCount = 0;
  let ingressGapOverflow = false;
  const domGapsMs = [];
  function observeRowChange() {
    if (!persistId || ambiguous) return;
    const found = [...rows()].filter(r => r.dataset.messageClientId === persistId);
    if (found.length !== 1 || found[0].closest('[aria-hidden="true"],[data-message-placeholder]')) return;
    const row = found[0], rect = row.getBoundingClientRect();
    const scroll = row.closest('[data-scroll-container]').getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= Math.max(0,scroll.top) || rect.top >= Math.min(innerHeight,scroll.bottom) ||
        rect.right <= Math.max(0,scroll.left) || rect.left >= Math.min(innerWidth,scroll.right)) return;
    const text = row.textContent;
    if (!text.includes(marker) || text === lastDomText) return;
    const at = performance.now();
    if (previousDomAt !== null && domGapsMs.length < 4096) domGapsMs.push(at - previousDomAt);
    firstDomAt ??= at;
    previousDomAt = at; lastDomText = text; domChanges++;
  }
  let ingress = null, dom = null, render = null, presentation = null;
  let focusAtDom = null, visibleAtDom = null, inViewport = null;
  let visibilityChanges = 0;
  let matchedElementEntries = 0;
  let exposedPresentationTime = false;
  const label = 'benchmark-reply-' + attempt;
  const changed = () => { if (submitted !== null) visibilityChanges++; };
  function inspect() {
    if (!persistId || target || ambiguous) return;
    const found = [...rows()].filter(r => r.dataset.messageClientId === persistId);
    if (found.length > 1) { ambiguous = true; return; }
    const row = found[0];
    if (!row || row.closest('[aria-hidden="true"],[data-message-placeholder]')) return;
    const paragraphs = [...row.querySelectorAll('p')].filter(p => p.textContent.includes(marker));
    if (paragraphs.length > 1) { ambiguous = true; return; }
    if (!paragraphs.length) return;
    const el = paragraphs[0];
    dom = performance.now();
    focusAtDom = document.hasFocus();
    visibleAtDom = document.visibilityState === 'visible';
    const box = el.getBoundingClientRect();
    const root = row.closest('[data-scroll-container]').getBoundingClientRect();
    inViewport = box.width > 0 && box.height > 0 && box.top < Math.min(innerHeight, root.bottom) &&
      box.bottom > Math.max(0, root.top) && box.left < Math.min(innerWidth, root.right) && box.right > Math.max(0, root.left);
    if(requireViewport && (!visibleAtDom || !inViewport)){dom=null;return;}
    target = el;
    if (!el.hasAttribute('elementtiming')) el.setAttribute('elementtiming', label);
  }
  function observeEntries(entries) {
    for (const e of entries) {
      if (!target || e.element !== target || e.identifier !== label || !inViewport || !visibleAtDom) continue;
      matchedElementEntries++;
      exposedPresentationTime ||= 'presentationTime' in e;
      if (e.renderTime > 0 && e.renderTime >= submitted) render ??= e.renderTime;
      if (e.presentationTime > 0 && e.presentationTime >= submitted) presentation ??= e.presentationTime;
    }
  }
  const unsubscribe = window.electronAPI.maker.onEvent(envelope => {
    const event = envelope?.event;
    const id = envelope?.persistId;
    if (submitted === null || envelope?.sessionId !== sessionId || !id || baseline.has(id) ||
        event?.source !== engine || event.type !== 'text' || event.turnScope === 'background' ||
        event.runtimeRecovery || event.hostProjection || typeof event.data?.text !== 'string') return;
    if (event.data.text.length && !event.data.isFullText && !event.data.isFinal) {
      if (!cadence.has(id) && cadence.size >= 128) { ambiguous = true; return; }
      let stream = cadence.get(id);
      if (!stream) { stream = { count: 0, previous: null, gaps: [], overflow: false }; cadence.set(id, stream); }
      const at = performance.now();
      if (stream.previous !== null) {
        if (stream.gaps.length < 4096) stream.gaps.push(at - stream.previous);
        else stream.overflow = true;
      }
      stream.previous = at; stream.count++;
    }
    const text = (event.data.isFullText ? '' : tails.get(id) ?? '') + event.data.text;
    if (!tails.has(id) && tails.size >= 128) { ambiguous = true; return; }
    tails.set(id, text.slice(1 - marker.length));
    if (!text.includes(marker)) return;
    if (persistId !== null && persistId !== id) { ambiguous = true; return; }
    persistId = id;
    ingress ??= performance.now();
    inspect();
  });
  const mutations = new MutationObserver(() => { inspect(); observeRowChange(); });
  mutations.observe(document.body, { childList: true, characterData: true, subtree: true });
  if(requireViewport)document.addEventListener('scroll',inspect,true);
  const supported = PerformanceObserver.supportedEntryTypes.includes('element');
  const timing = supported ? new PerformanceObserver(list => observeEntries(list.getEntries())) : null;
  timing?.observe({ type: 'element' });
  document.addEventListener('visibilitychange', changed);
  window.__foregroundTurnReply = {
    markerSeen() { return persistId !== null && ingress !== null && !ambiguous; },
    domSeen() {
      // A restored virtual row can become visible by a geometry/attribute
      // change without any childList, characterData or scroll notification.
      if (requireViewport && dom === null) inspect();
      return dom !== null && !ambiguous;
    },
    firstParagraph() {
      if (ambiguous || !persistId || submitted === null || dom === null) return null;
      return {persistId, engine, inViewport, visibleAtDom, submitToMarkerDomMs:dom - submitted};
    },
    start() {
      if (submitted !== null) throw new Error('Attempt already dispatched');
      submitted = performance.now();
    },
    finish() {
      if (requireViewport && dom === null) inspect();
      let missingParagraph;
      if (requireViewport && dom === null && persistId) {
        const found = [...rows()].filter(r => r.dataset.messageClientId === persistId);
        const row = found.length === 1 ? found[0] : null;
        const p = row ? [...row.querySelectorAll('p')].filter(el => el.textContent.includes(marker)) : [];
        missingParagraph = {rowCount:found.length, placeholder:Boolean(row?.closest('[data-message-placeholder]')),
          ariaHidden:Boolean(row?.closest('[aria-hidden="true"]')), rowContainsMarker:row?.textContent.includes(marker) ?? null,
          matchingParagraphs:p.length, documentVisible:document.visibilityState === 'visible', documentFocused:document.hasFocus()};
      }
      if (timing) observeEntries(timing.takeRecords());
      document.removeEventListener('scroll',inspect,true);
      timing?.disconnect(); mutations.disconnect(); unsubscribe();
      document.removeEventListener('visibilitychange', changed);
      if (target?.getAttribute('elementtiming') === label) target.removeAttribute('elementtiming');
      delete window.__foregroundTurnReply;
      const since = value => ambiguous || submitted === null || value === null ? null : value - submitted;
      const stream = persistId && !ambiguous ? cadence.get(persistId) : null;
      if (stream) { ingressGaps = stream.gaps; ingressDeltaCount = stream.count; ingressGapOverflow = stream.overflow; }
      const streamCadence = !persistId || ambiguous ? null : {
        ingressDeltaCount, ingressGapsMs: ingressGaps ?? [], ingressGapOverflow,
        visibleRowTextChanges: domChanges, domGapsMs, domGapOverflow: domChanges > 4097,
        domIntervalsPerSecond: domChanges > 1 && previousDomAt > firstDomAt ?
          1000 * (domChanges - 1) / (previousDomAt - firstDomAt) : null,
        modelTokenRate: null, physicalFrameRate: null,
      };
      return { attempt, engine, persistId, streamCadence, submitted: submitted !== null, ambiguous, supported, visibilityChanges,
        ...(missingParagraph ? {missingParagraph} : {}),
        elementTiming: { supported, matchedElementEntries, exposedPresentationTime },
        focusAtDom, visibleAtDom, inViewport, submitToMarkerIngressMs: since(ingress),
        submitToMarkerDomMs: since(dom), submitToMarkerRenderMs: since(render),
        submitToMarkerPresentationMs: since(presentation) };
    },
  };
}
