// One controlled operation on the production editor. No text or key value is exported.
export function armComposerInput({ attempt, expectedText }) {
  if (window.__composerInputStages || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid input attempt');
  const nodes = document.querySelectorAll('.ProseMirror[role="textbox"][contenteditable="true"]');
  if (nodes.length !== 1 || nodes[0].textContent === expectedText) throw new Error('Expected unique editor with a different initial value');
  const editor = nodes[0], times = {}, eventEntries = [];
  let dom = null;
  const names = ['keydown','beforeinput','input','compositionstart','compositionupdate','compositionend'];
  const onEvent = e => {
    if (!e.isTrusted) return;
    (times[e.type] ??= []).push({ at:e.timeStamp, target:e.target });
  };
  for (const name of names) editor.addEventListener(name,onEvent,true);
  const mutations = new MutationObserver(() => {
    if (dom === null && editor.isConnected && editor.textContent === expectedText) dom = performance.now();
  });
  mutations.observe(editor,{ childList:true,subtree:true,characterData:true });
  const supported = PerformanceObserver.supportedEntryTypes.includes('event');
  const keep = entries => {
    for (const e of entries) if (e.target && editor.contains(e.target) && names.includes(e.name))
      eventEntries.push({ target:e.target, name:e.name, start:e.startTime, processingStart:e.processingStart,
        processingEnd:e.processingEnd, duration:e.duration, interactionId:e.interactionId ?? null });
  };
  const timing = supported ? new PerformanceObserver(list=>keep(list.getEntries())) : null;
  timing?.observe({type:'event',durationThreshold:16});
  window.__composerInputStages = { finish() {
    if (timing) keep(timing.takeRecords());
    timing?.disconnect(); mutations.disconnect();
    for (const name of names) editor.removeEventListener(name,onEvent,true);
    delete window.__composerInputStages;
    const stages = Object.fromEntries(names.map(name => {
      const events = times[name] ?? [];
      if (!events.length) return [name,null];
      return [name, events.map(({at,target}) => {
        const matched = eventEntries.filter(e => e.target === target && e.name === name && e.start === at);
        const entry = matched.length === 1 && events.filter(x => x.at === at && x.target === target).length === 1 ? matched[0] : null;
        return { atMs:at, toExpectedDomMs:dom !== null && dom >= at ? dom-at : null,
          inputDelayMs:entry ? entry.processingStart - at : null,
          eventProcessingMs:entry ? entry.processingEnd - entry.processingStart : null,
          roundedEventDurationMs:entry?.duration ?? null, interactionId:entry?.interactionId || null };
      })];
    }));
    return {attempt, eventTimingSupported:supported, stages, eventCounts:Object.fromEntries(names.map(n=>[n,times[n]?.length ?? 0])),  expectedDomAtMs:dom,
      systemImeCandidateMs:null, physicalKeyToDisplayMs:null};
  }};
}
