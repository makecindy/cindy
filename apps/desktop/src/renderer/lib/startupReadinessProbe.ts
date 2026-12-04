/** Observe the actual editor DOM after the protected shell has committed. */
export function observeEditableComposer(onReady: () => void, requireInteractive = false): () => void {
  let stopped = false;
  let queued: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const observedRoots = new Set<HTMLElement>();
  const scheduleCheck = () => {
    if (stopped || queued !== undefined) return;
    queued = setTimeout(() => {
      queued = undefined;
      check();
    }, 0);
  };
  const treeObserver = new MutationObserver(scheduleCheck);
  const editorObserver = new MutationObserver(scheduleCheck);
  const check = () => {
    if (stopped) return;
    for (const root of document.querySelectorAll<HTMLElement>('[data-chat-input-root]')) {
      if (!observedRoots.has(root)) {
        observedRoots.add(root);
        editorObserver.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['contenteditable', 'class', 'style', 'hidden', 'aria-disabled'],
        });
      }
      for (const editor of root.querySelectorAll<HTMLElement>('[contenteditable="true"]')) {
        if (!editor.isConnected || editor.getClientRects().length === 0) continue;
        if (requireInteractive) {
          if (document.visibilityState !== 'visible' || editor.getAttribute('aria-disabled') === 'true') continue;
          let hidden = false;
          for (let parent: HTMLElement | null = editor; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (parent.hidden || style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || style.opacity === '0') { hidden = true; break; }
          }
          if (hidden) continue;
          const rect = editor.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= innerHeight) continue;
          const hit = document.elementFromPoint(Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2)), Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2)));
          if (!hit || (hit !== editor && !editor.contains(hit))) continue;
        }
        stop();
        onReady();
        return;
      }
    }
    // A route transition can reveal an already-mounted editor by changing an
    // ancestor outside the composer. Poll only after a composer root exists.
    if (observedRoots.size > 0 && poll === undefined) {
      poll = setInterval(check, 250);
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    treeObserver.disconnect();
    editorObserver.disconnect();
    clearTimeout(queued);
    clearInterval(poll);
    clearTimeout(expiry);
  };
  // A later user login or route change is not a cold-start sample.
  const expiry = setTimeout(stop, 120_000);
  treeObserver.observe(document.body, { childList: true, subtree: true });
  check();
  return stop;
}
