/** Renderer endpoints share one clock and only accept a current owner's visible body. */
export async function installEngineScoreProbe(page, { key, sid }) {
  await page.evaluate(
    ({ key, sid }) => {
      const s = window[key];
      let observer = null,
        frame = null;
      const stop = () => {
        observer?.disconnect();
        observer = null;
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
      };
      const visible = (node) => {
        if (document.visibilityState !== 'visible' || !node.isConnected) return false;
        for (let p = node; p; p = p.parentElement) {
          const c = getComputedStyle(p);
          if (
            p.hidden ||
            c.display === 'none' ||
            ['hidden', 'collapse'].includes(c.visibility) ||
            Number(c.opacity) === 0
          )
            return false;
        }
        const r = node.getBoundingClientRect(),
          v = node.closest('[data-scroll-container]')?.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.bottom > Math.max(0, v?.top ?? 0) &&
          r.top < Math.min(innerHeight, v?.bottom ?? innerHeight) &&
          r.right > 0 &&
          r.left < innerWidth
        );
      };
      // This attribute is emitted by CCAgentSessionView, not inferred from URL
      // or sidebar selection. Its descendants are the actual owned view.
      s.readScoreViewState = () => {
        let routeMatches = false;
        try {
          const route = decodeURIComponent(location.hash.slice(1).split(/[?#]/)[0]).replace(
            /\/$/,
            '',
          );
          routeMatches =
            route === `/cc-agent/${sid}` ||
            !!(s.owner?.botId && route === `/bots/${s.owner.botId}/session/${sid}`);
        } catch {
          /* An invalid route cannot be ready. */
        }
        const roots = [...document.querySelectorAll(`[data-plugin-ui-task="${CSS.escape(sid)}"]`)];
        const visibleRoots = roots.filter(visible);
        const editors = visibleRoots.flatMap((root) => [
          ...root.querySelectorAll('[data-chat-input-root] [contenteditable="true"]'),
        ]);
        const interactiveEditors = editors.filter((el) => {
          if (!visible(el) || el.getAttribute('aria-disabled') === 'true') return false;
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(
            Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2)),
            Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2)),
          );
          return hit && (hit === el || el.contains(hit));
        });
        const scrolls = visibleRoots
          .flatMap((root) => [...root.querySelectorAll('[data-scroll-container]')])
          .filter(visible);
        return {
          routeMatches,
          ownerSectionCount: roots.length,
          visibleOwnerSectionCount: visibleRoots.length,
          ownedEditorCount: editors.length,
          interactiveOwnedEditorCount: interactiveEditors.length,
          visibleOwnedScrollCount: scrolls.length,
          totalMessageNodeCount: document.querySelectorAll('[data-message-client-id]').length,
          ownedMessageNodeCount: roots.reduce(
            (n, root) => n + root.querySelectorAll('[data-message-client-id]').length,
            0,
          ),
          ownedAggregateCount: (s.messageIds ?? []).reduce(
            (n, id) =>
              n +
              document.querySelectorAll(`[data-message-client-ids~="${CSS.escape(id)}"]`).length,
            0,
          ),
          ready:
            routeMatches &&
            visibleRoots.length === 1 &&
            interactiveEditors.length === 1 &&
            scrolls.length > 0,
        };
      };
      const check = () => {
        const d = s.feedbackProbeDiagnostics;
        if (!s.armed || s.firstVisibleDomAt !== null || !Number.isFinite(s.dispatchAt)) return;
        d.prefixLength = s.feedbackPrefix?.length ?? 0;
        d.messageIdCount = s.messageIds?.length ?? 0;
        d.candidateCount = 0;
        d.visibleCandidateCount = 0;
        d.bodyMismatchCount = 0;
        if (!s.feedbackPrefix) {
          d.lastCheck = 'missing-owned-text-prefix';
          return;
        }
        let route;
        try {
          route = decodeURIComponent(location.hash.slice(1).split(/[?#]/)[0]).replace(/\/$/, '');
        } catch {
          d.lastCheck = 'invalid-route';
          return;
        }
        const owner = s.owner;
        if (
          route !== `/cc-agent/${sid}` &&
          !(owner?.botId && route === `/bots/${owner.botId}/session/${sid}`)
        ) {
          d.lastCheck = 'different-owner-route';
          return;
        }
        d.lastCheck = 'no-new-owned-message-node';
        for (const id of s.messageIds ?? []) {
          if (s.preDispatchMessageIds?.has(id)) continue;
          const nodes = document.querySelectorAll(`[data-message-client-id="${CSS.escape(id)}"]`);
          for (const node of nodes) {
            d.candidateCount++;
            if (!visible(node)) {
              if (!d.visibleCandidateCount) d.lastCheck = 'owned-node-not-visible';
              continue;
            }
            d.visibleCandidateCount++;
            if ((node.innerText ?? '').replace(/\s+/g, ' ').includes(s.feedbackPrefix)) {
              s.firstVisibleDomAt = performance.now();
              s.visibleMessageId = id;
              d.lastCheck = 'visible-owned-body-matched';
              stop();
              return;
            }
            d.bodyMismatchCount++;
            d.lastCheck = 'owned-visible-body-mismatch';
          }
        }
      };
      s.startScoreProbe = () => {
        stop();
        s.preDispatchMessageIds = new Set(
          [...document.querySelectorAll('[data-message-client-id]')].map(
            (node) => node.dataset.messageClientId,
          ),
        );
        s.previousRendererOwnerToken = s.rendererOwnerToken ?? s.previousRendererOwnerToken ?? null;
        Object.assign(s, {
          rendererOwnerToken: null,
          timeOrigin: performance.timeOrigin,
          clockDomain: 'renderer:' + performance.timeOrigin,
          ownerId: sid,
          firstVisibleDomAt: null,
          visibleMessageId: null,
          feedbackPrefix: null,
          messageIds: [],
          terminalAt: null,
          cancelAt: null,
          // Bounded metadata only: no text, route, or additional private IDs.
          feedbackProbeDiagnostics: {
            textEvents: 0,
            ownedTextEvents: 0,
            ownedTextWithPersistId: 0,
            prefixLength: 0,
            messageIdCount: 0,
            preDispatchMessageCount: s.preDispatchMessageIds.size,
            candidateCount: 0,
            visibleCandidateCount: 0,
            bodyMismatchCount: 0,
            lastCheck: 'awaiting-owned-text',
          },
        });
        observer = new MutationObserver(check);
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden'],
        });
        const tick = () => {
          frame = null;
          check();
          if (s.armed && s.firstVisibleDomAt === null) frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
      };
      s.stopScoreProbe = () => {
        // Read the wider DOM once at capture completion, not on each frame.
        if (s.feedbackProbeDiagnostics) s.feedbackProbeDiagnostics.view = s.readScoreViewState();
        stop();
      };
      s.checkScoreProbe = check;
    },
    { key, sid },
  );
}

/** Preparation is recorded separately from dispatch-to-feedback user timing. */
export async function waitForOwnedEngineView(
  page,
  { key, ownerId, timeoutMs = 60000, signal } = {},
) {
  const started = performance.now();
  let last;
  do {
    signal?.throwIfAborted();
    last = await page.evaluate((key) => window[key].readScoreViewState(), key);
    if (last.ready) break;
    if (performance.now() - started >= timeoutMs) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (true);
  return {
    ownerId,
    confirmed: last.ready === true,
    durationMs: performance.now() - started,
    boundary: 'pre-dispatch-exact-route-mounted-owner-view-interactive-composer',
    clockDomain: 'driver:' + performance.timeOrigin,
    diagnostics: last,
  };
}

export function engineRendererEvidence(native, ownerId) {
  return {
    ownerId,
    timeOrigin: native.timeOrigin,
    clockDomain: native.clockDomain,
    dispatchAt: native.dispatchAt,
    firstVisibleDomAt: native.firstVisibleDomAt,
    visibleMessageId: native.visibleMessageId,
    terminalAt: native.terminalAt,
    cancelAt: native.cancelAt,
    nativeOwner: native.nativeOwner,
    turnToken: native.rendererOwnerToken,
    feedbackProbeDiagnostics: native.feedbackProbeDiagnostics,
    boundary: 'dispatch-to-first-visible-owned-text;cancel-to-native-owner-terminal',
  };
}

/** Read only queue state, never persist queued user content or error text. */
export async function captureInputReadiness(page, ownerId) {
  return page.evaluate(async (sid) => {
    const p = await window.electronAPI.maker.input.getProjection(sid);
    return {
      ownerId: p.sessionId,
      turnInProgress: p.turnInProgress,
      pendingCount: p.pendingQueue?.length,
      dispatchClientId: p.queueSnapshot?.dispatchClientId,
      queueHost: p.queueSnapshot?.host ?? null,
      // turnInProgress is the production isDispatchBoundaryBusy union, including
      // queueAbortPending, pending interactions, steers and native runtime busy.
      abortPending: p.turnInProgress === false ? false : null,
      abortBoundary: 'production-dispatch-busy-union',
      recovery: !!p.recovery,
      credentialSwitchWait: !!p.credentialSwitchWait,
      error: !!p.error,
      autoResume: !!p.autoResumePending,
      usageLimitWait: !!p.usageLimitWait,
      queuePaused: p.queuePaused === true,
    };
  }, ownerId);
}
export function inputProjectionReady(p, ownerId) {
  return (
    p?.ownerId === ownerId &&
    p.turnInProgress === false &&
    p.pendingCount === 0 &&
    !!p.queueHost &&
    p.dispatchClientId === null &&
    p.abortPending === false &&
    !p.recovery &&
    !p.credentialSwitchWait &&
    !p.error &&
    !p.autoResume &&
    !p.usageLimitWait &&
    !p.queuePaused
  );
}

export async function waitForInputReady(page, ownerId, { signal, timeoutMs = 3000 } = {}) {
  const deadline = performance.now() + timeoutMs;
  let projection;
  do {
    signal?.throwIfAborted();
    projection = await captureInputReadiness(page, ownerId);
    if (inputProjectionReady(projection, ownerId))
      return { projection, at: performance.now(), confirmed: true };
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (performance.now() < deadline);
  return { projection, at: performance.now(), confirmed: false };
}

/** A real second input queued behind the same active owner, not another owner. */
export async function enqueueOwnedScoreInput(page, { owner, route, clientId }) {
  return page.evaluate(
    async ({ owner, route, clientId }) => {
      const api = window.electronAPI.maker.input,
        sid = owner.sessionId;
      const before = await api.getProjection(sid);
      if (before.sessionId !== sid || before.turnInProgress !== true)
        throw Error('Queue probe requires exact busy owner');
      const text = 'Continue the owned synthetic queue-residence validation.';
      const createOpts = {
        agentKind: route.harness,
        workingDir: owner.workingDir,
        model: route.model,
        permissionMode: route.permissionMode ?? 'default',
        providerId: route.providerId,
        vendorOptions: { providerId: route.providerId },
      };
      const after = await api.enqueue(
        sid,
        {
          clientId,
          text,
          persistedContent: text,
          model: route.model,
          effort: 'medium',
          permissionMode: createOpts.permissionMode,
          workingDir: owner.workingDir,
          vendorOptions: createOpts.vendorOptions,
          chatMessage: {
            clientId,
            role: 'user',
            content: text,
            createdAt: new Date().toISOString(),
          },
          createOpts,
        },
        { sendAtMs: Date.now() },
      );
      return {
        ownerId: sid,
        clientId,
        queuedWhileBusy: before.turnInProgress === true,
        pendingConfirmed:
          after.sessionId === sid && after.pendingQueue.some((x) => x.clientId === clientId),
        protocol: 'second-input-same-active-owner-v1',
      };
    },
    { owner, route, clientId },
  );
}
