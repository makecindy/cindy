// Run inside the selected Desktop renderer, before the controlled submission.
// The expected final response is one plain-text paragraph with a fresh nonce.
export function armTerminalRowReceipt({attempt, engine, sessionId, marker}) {
  if (window.__terminalRowReceipt || !Number.isSafeInteger(attempt) || attempt < 1 ||
      !['codex','pi','claude-code'].includes(engine) || !sessionId || !/^[a-f0-9]{32}$/.test(marker))
    throw new Error('Invalid terminal observation scope');
  const expected = marker + ' complete';
  let id = null, finalAt = null, domAt = null, alreadyPresent = false, ambiguous = false;
  let finalEvents = 0, visibleAtDom = null;
  const terminals = {done:0, failed:0, cancelled:0};
  function match() {
    if (!id) return null;
    const rows = document.querySelectorAll('[data-scroll-container] [data-message-client-id="' + CSS.escape(id) + '"]');
    if (rows.length > 1) { ambiguous = true; return null; }
    const row = rows[0];
    if (!row || row.closest('[data-message-placeholder],[aria-hidden="true"]')) return null;
    const blocks = row.querySelectorAll('.msg-markdown');
    if (blocks.length !== 1 || blocks[0].textContent.trim() !== expected) return null;
    return {row,block:blocks[0]};
  }
  const observer = new MutationObserver(records => {
    if (finalAt === null || domAt !== null || alreadyPresent || ambiguous) return;
    const found = match();
    if (!found) return;
    const changed = records.some(r => found.block.contains(r.target) ||
      Array.from(r.addedNodes).some(n => n === found.block || n.contains(found.block) || found.block.contains(n)));
    if (!changed) return;
    domAt = performance.now();
    const r = found.block.getBoundingClientRect(), v = found.row.closest('[data-scroll-container]').getBoundingClientRect();
    visibleAtDom = document.visibilityState === 'visible' && r.width > 0 && r.height > 0 &&
      r.top < Math.min(innerHeight,v.bottom) && r.bottom > Math.max(0,v.top) &&
      r.left < Math.min(innerWidth,v.right) && r.right > Math.max(0,v.left);
  });
  observer.observe(document.body,{subtree:true,childList:true,characterData:true});
  const off = window.electronAPI.maker.onEvent(envelope => {
    const e=envelope?.event;
    if (envelope?.sessionId!==sessionId || e?.source!==engine || e.turnScope==='background' || e.hostProjection) return;
    if (e.type==='done') terminals[e.data?.cancelled===true?'cancelled':'done']++;
    else if (e.type==='error' && e.data?.isTerminal===true) terminals.failed++;
    if (e.type!=='text' || e.data?.isFullText!==true || e.data?.isFinal!==true ||
        e.data.text!==expected || !envelope.persistId) return;
    finalEvents++;
    if (id && id!==envelope.persistId) { ambiguous=true; return; }
    if (finalAt!==null) return;
    // Exclude queued mutations from before this final snapshot.
    observer.takeRecords();
    id=envelope.persistId;
    finalAt=performance.now();
    alreadyPresent=!!match();
  });
  window.__terminalRowReceipt={finish() {
    off();observer.disconnect();delete window.__terminalRowReceipt;
    return {attempt,engine,finalEvents,terminals,ambiguous,alreadyPresent:finalAt===null?null:alreadyPresent,
      geomVisibleAtMutation:ambiguous?null:visibleAtDom, finalSnapshotToExpectedRowMutationMs:
        !ambiguous && !alreadyPresent && domAt!==null ? domAt-finalAt : null,
      productTerminalToFinalReactCommitMs:null};
  }};
}
