// Pick a route offered by the candidate to this account in the new-chat model
// menu. The option anchor identifies the provider; model names alone do not.
export async function chooseAccountRoute(page, engine, triggerOverride, openFreshMenu) {
  // UnifiedModelRow uses agentOptions' brand label. The selected-chat trigger
  // separately says "Claude Code"; it is not the row's triple title.
  const label = { pi: 'Pi', codex: 'Codex', 'claude-code': 'Claude' }[engine];
  const capsule = engine === 'claude-code' ? 'cc' : engine;
  const trigger =
    triggerOverride ?? page.locator('[data-chat-input-root] button[aria-label^="选择模型"]');
  const openMenu = () => openFreshMenu ? openFreshMenu(trigger) : trigger.click();
  await openMenu();
  const all = page.getByRole('button', { name: '全部', exact: true });
  if (await all.isVisible()) await all.click();
  const rows = page.locator(
    '[role="option"][data-unified-anchor^="model::xd::"]:visible:not([aria-disabled="true"]):not([aria-label])',
  );
  await rows
    .first()
    .waitFor({ timeout: 8000 })
    .catch((error) => {
      if (error.name !== 'TimeoutError') throw error;
    });
  const total = await rows.count();
  const match = rows.filter({ has: page.locator('[data-unified-triple][title^="' + label + '"]') });
  let anchor = (await match.count())
    ? await match.first().getAttribute('data-unified-anchor')
    : null;
  for (let i = 0; !anchor && i < total; i++) {
    const row = rows.nth(i);
    if ((await row.getAttribute('aria-keyshortcuts')) !== 'ArrowLeft') continue;
    const candidateAnchor = await row.getAttribute('data-unified-anchor');
    await row.focus();
    await row.press('ArrowLeft');
    const panel = page.getByTestId('unified-model-config-flyout');
    await panel.waitFor();
    const option = panel.locator('[data-engine-capsule="' + capsule + '"]');
    if ((await option.count()) && (await option.isEnabled())) {
      await option.click();
      if (await panel.isVisible()) await page.keyboard.press('Escape');
      anchor = candidateAnchor;
    } else await row.hover();
  }
  if (!anchor) {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    return { engine, provider: 'xd', offered: false, visibleAccountRows: total };
  }
  // Capsule changes may reorder/remount rows. Never keep an nth() locator as
  // identity, or wait on a pointer target moving with the configuration flyout.
  // Enter is the row's normal product activation path; no force click or DOM dispatch.
  const selected = page.locator(
    '[role="option"][data-unified-anchor=' +
      JSON.stringify(anchor) +
      ']:visible:not([aria-disabled="true"])',
  );
  if (!(await selected.count())) await openMenu();
  await selected.waitFor({ state: 'visible', timeout: 8000 });
  if ((await selected.count()) !== 1) throw Error('Account route anchor is not unique');
  await selected
    .locator('[data-unified-triple][title^=' + JSON.stringify(label) + ']')
    .waitFor({ state: 'visible', timeout: 8000 });
  await selected.press('Enter', { timeout: 8000 });
  return {
    engine,
    provider: 'xd',
    model: anchor.slice('model::xd::'.length),
    offered: true,
    visibleAccountRows: total,
  };
}

const startupNotices = [
  { kind: 'interrupted-tasks', title: /^(继续上次中断的任务|繼續上次中斷的任務|Resume interrupted sessions)$/, later: /^(暂不继续|暫不繼續|Not now)$/ },
  { kind: 'previous-exit', title: /^(Cindy 上次意外退出了|Cindy 上次意外結束了|Cindy exited unexpectedly)$/, later: /^(暂不处理|暫不處理|Not now)$/ },
];

// Keep the already identified physical element through the Radix exit animation.
// Accessible-name locators can stop matching as soon as the next portal hides
// this alert from assistive technology, while its overlay still intercepts input.
async function deferStartupNotice(alert, notice, assertOwner, assertSoleModal, remaining) {
  const physical = await alert.elementHandle({timeout: Math.min(5000,remaining())});
  if (!physical) throw Error('Startup notice detached before defer');
  try {
    const later = alert.getByRole('button', {name: notice.later, exact: true});
    if (await later.count() !== 1) throw Error('Startup recovery defer action unavailable');
    const button = await later.elementHandle({timeout: Math.min(5000,remaining())});
    if (!button) throw Error('Startup recovery defer action detached');
    try {
      if (!await physical.evaluate((el, control) => el.contains(control), button))
        throw Error('Startup recovery notice changed before defer');
      await assertSoleModal();
      await assertOwner();
      await button.click({timeout: Math.min(5000,remaining())});
    } finally {
      await button.dispose();
    }
    await physical.waitForElementState('hidden', {timeout: Math.min(5000,remaining())});
    await assertOwner();
  } finally {
    await physical.dispose();
  }
}

// A reload resets InterruptedTasksResumeDialog's renderer-local handled-owner
// set. It may mount *after* the history and editor, when the brand cover exits.
// Read only the same candidates as the product. Never continue an unrelated task.
export async function deferReopenedInterruptedTasks(page, sid, priorId) {
  const hasCandidates = await page.evaluate(async owner => {
    if (!location.hash.endsWith('/'+owner)) throw Error('Reopened session owner changed');
    const api = window.electronAPI.localDb.sessions;
    const candidates = await api.interruptedResumeCandidates();
    for (let i = 0; i < candidates.length; i += 32) {
      const rows = await api.getMany(candidates.slice(i,i+32).map(c => c.sessionId));
      if (rows.length) return true;
    }
    return false;
  },sid);
  const notice = startupNotices.find(n => n.kind === 'interrupted-tasks');
  const alert = page.getByRole('alertdialog', {name:notice.title});
  const modals = page.locator('[role="alertdialog"]:visible,[role="dialog"]:visible');
  if (!hasCandidates && !await alert.count()) {
    if (await modals.count()) throw Error('Unrecognized modal before reopened task');
    return {expected:false,deferred:false};
  }
  await alert.waitFor({state:'visible',timeout:15000});
  if (await modals.count() !== 1 || await alert.count() !== 1 ||
    !await page.evaluate(owner => location.hash.endsWith('/'+owner),sid))
    throw Error('Reopened recovery prompt or owner is ambiguous');
  const later = alert.getByRole('button',{name:notice.later,exact:true});
  if (await later.count() !== 1) throw Error('Reopened recovery defer action unavailable');
  const hiddenOwner = await page.evaluate(id => {
    const rows = [...document.querySelectorAll('[data-scroll-container] [data-message-client-id]')]
      .filter(r => r.dataset.messageClientId === id);
    const hidden = rows.length === 1 ? rows[0].closest('[aria-hidden="true"]') : null;
    return {uniquePriorRow:rows.length === 1, hidden:Boolean(hidden), appRoot:Boolean(hidden && hidden === document.getElementById('root')),
      radixIsolation:hidden?.getAttribute('data-aria-hidden') === 'true'};
  },priorId);
  await later.click({timeout:5000});
  await alert.waitFor({state:'hidden',timeout:5000});
  if (await modals.count()) throw Error('Another modal covers the reopened task');
  return {expected:hasCandidates,deferred:true,hiddenOwner};
}

// Each physical account task starts from the product's normal new-task page.
// Leaving a retained task does not grant ownership of it or modify its content.
export async function beginFreshAccountTask(page, { onDiagnostic = () => {}, onMenuDiagnostic = () => {}, timeoutMs = 20000 } = {}) {
  const diagnostic = {
    schema: 'cindy-account-new-task-entry-v1',
    phase: 'inspect',
    completed: false,
    snapshots: [],
    deferredStartupNotices: [],
  };
  const newName = /^(新建|New)$/;
  const sidebar = page.locator('[data-plugin-ui-element="sidebar"]');
  const header = page.locator('[data-plugin-ui-element="header"]');
  const allNew = sidebar
    .getByRole('button', { name: newName, exact: true })
    .filter({ visible: true });
  // The primary action now also has a right-click menu. aria-haspopup alone
  // no longer separates it from the teammate creation menu. A real role is
  // required so mounted, aria-hidden controls behind a modal cannot match.
  const active = ':not([disabled]):not([aria-disabled="true"]):not(.pointer-events-none *):not(.opacity-0 *)';
  const marked = sidebar.getByRole('button').and(sidebar.locator('button[data-task-action="new-task"]' + active));
  const legacy = allNew.and(sidebar.locator(
    'button:not([data-task-action]):not([data-sidebar-section="teammates"] *)' +
    ':has(> svg.lucide-circle-plus)' + active,
  ));
  const create = marked.or(legacy).filter({ visible: true });
  const modal = page.locator('[role="dialog"]:visible,[role="alertdialog"]:visible');
  const editor = page.locator('[data-chat-input-root] [contenteditable="true"]:visible');
  const expand = header
    .getByRole('button', { name: /^(展开侧边栏|Expand Sidebar)$/, exact: true })
    .filter({ visible: true });
  const modalState = () => modal.evaluateAll((nodes, patterns) => nodes.slice(0, 8).map(el => {
    const ids = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
    const title = ids.length ? ids.map(id => document.getElementById(id)?.textContent || '').join(' ').trim()
      : (el.getAttribute('aria-label') || '').trim();
    const state = el.getAttribute('data-state');
    return {role: el.getAttribute('role'), state: ['open', 'closed'].includes(state) ? state : 'unspecified',
      ariaHidden: Boolean(el.closest('[aria-hidden="true"]')),
      kind: patterns.find(([_, pattern]) => new RegExp(pattern).test(title))?.[0] || 'unknown'};
  }), startupNotices.map(n => [n.kind, n.title.source]));
  const assertModalCount = async expected => {
    const count = await modal.count();
    if (count === expected) return;
    diagnostic.conflictingModalCount = count;
    diagnostic.conflictingModals = await modalState();
    throw Error(expected === 1 ? 'Ambiguous modal before opening new task' : 'Modal covers task entry');
  };
  const snapshot = async () => {
    const route = await page.evaluate(() => location.hash);
    const expansion = await expand.evaluateAll(nodes => ({
      count:nodes.length, collapsed:nodes.length === 1 && nodes[0].getAttribute('aria-expanded') === 'false'
    }));
    const s = {
      modals: await modalState(),
      routeClass: /\/cc-agent\/new(?:[?#]|$)/.test(route)
        ? 'new-draft'
        : /\/cc-agent\/[a-f\d-]{36}(?:[?#]|$)/.test(route)
          ? 'task'
          : 'other',
      visibleNewCount: await page
        .getByRole('button', { name: newName, exact: true })
        .filter({ visible: true })
        .count(),
      sidebarNewCount: await allNew.count(),
      taskNewCount: await create.count(),
      candidates: await allNew.evaluateAll((elements) =>
        elements.slice(0, 12).map((el) => ({
          circlePlus: !!el.querySelector(':scope > svg.lucide-circle-plus'),
          labelSpan: !!el.querySelector(':scope > span.leading-none'),
          popup:
            el.getAttribute('aria-haspopup') === 'menu'
              ? 'menu'
              : el.hasAttribute('aria-haspopup')
                ? 'other'
                : 'none',
          teammateSection: !!el.closest('[data-sidebar-section="teammates"]'),
          inactivePointerAncestor: !!el.closest('.pointer-events-none'),
          zeroOpacityAncestor: !!el.closest('.opacity-0'),
          disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
        })),
      ),
      candidatesOmitted: Math.max(0, (await allNew.count()) - 12),
      expandCount: expansion.count,
      expandMarkedCollapsed: expansion.collapsed,
      collapseCount: await header
        .getByRole('button', { name: /^(收起侧边栏|Collapse Sidebar)$/, exact: true })
        .filter({ visible: true })
        .count(),
    };
    diagnostic.snapshots.push(s);
    return s;
  };
  try {
    const before = await page.evaluate(() => location.hash);
    const previousSid = before.match(/\/cc-agent\/([a-f\d-]{36})/)?.[1] ?? null;
    const isDraft = hash => /^#?\/cc-agent\/new(?:[?#]|$)/.test(hash);
    let draft = isDraft(before) ? before : null;
    let newSent = false;
    let expanded = false;
    let deadline = performance.now() + timeoutMs;
    const remaining = () => {
      const left = Math.ceil(deadline - performance.now());
      if (left <= 0) throw Error('Task entry deadline reached at ' + diagnostic.phase);
      return left;
    };
    const waitForChange = () => new Promise(resolve => setTimeout(resolve, Math.min(50, remaining())));
    const assertOwner = async () => {
      const route = await page.evaluate(() => location.hash);
      if (draft !== null ? route === draft : route === before) return;
      if (draft === null && newSent && isDraft(route)) { draft = route; return; }
      throw Error('Task entry owner changed');
    };
    const drainNotices = async () => {
      let handled = false;
      for (;;) {
        remaining();
        await assertOwner();
        if (!await modal.count()) return handled;
        await assertModalCount(1);
        const previousPhase = diagnostic.phase;
        diagnostic.phase = 'startup-notice';
        let known = false;
        for (const notice of startupNotices) {
          const alert = page.getByRole('alertdialog', { name: notice.title });
          if (await alert.count() !== 1) continue;
          if (diagnostic.deferredStartupNotices.includes(notice.kind))
            throw Error('Ambiguous or repeated startup recovery choice');
          await deferStartupNotice(alert, notice, assertOwner, () => assertModalCount(1), remaining);
          diagnostic.deferredStartupNotices.push(notice.kind);
          known = true;
          break;
        }
        if (!known) {
          diagnostic.conflictingModalCount = await modal.count();
          diagnostic.conflictingModals = await modalState();
          throw Error('Unrecognized modal covers task entry');
        }
        handled = true;
        diagnostic.phase = previousPhase;
      }
    };
    // A modal can arrive while Playwright checks actionability. Observe the
    // real pointer click on this exact control before deciding whether retry
    // could duplicate a product action. The observer never dispatches events.
    const clickOwned = async (target, label) => {
      await drainNotices();
      const handles = await target.elementHandles();
      try {
        if (!handles.length) return false;
        if (handles.length !== 1) throw Error('Expected unique ' + label);
        const control = handles[0];
        const witness = await control.evaluateHandle(el => {
          let dispatched = false;
          const listen = event => { if (event.isTrusted) dispatched = true; };
          el.addEventListener('click', listen, true);
          return {seen:() => dispatched, close:() => el.removeEventListener('click', listen, true)};
        });
        try {
          if (await drainNotices()) return false;
          await assertOwner();
          try {
            await control.click({timeout:Math.min(1000, remaining()), noWaitAfter:true});
          } catch (error) {
            if (await witness.evaluate(w => w.seen())) return true;
            if (error.name !== 'TimeoutError' && !/not attached/i.test(error.message)) throw error;
            // A verified non-dispatch may wait for the UI again within
            // the same deadline. A modal or route conflict fails closed.
            await drainNotices();
            return false;
          }
          if (await witness.evaluate(w => w.seen())) return true;
          if (await drainNotices()) return false;
          throw Error('No trusted click observed on ' + label);
        } finally {
          try { await witness.evaluate(w => w.close()); } finally { await witness.dispose(); }
        }
      } finally { await Promise.all(handles.map(handle => handle.dispose())); }
    };
    await snapshot();
    for (;;) {
      remaining();
      await drainNotices();
      if (draft === null) {
        if (newSent) {
          diagnostic.phase = 'new-route';
        } else {
          diagnostic.phase = 'new-control';
          const count = await create.count();
          if (count > 1) throw Error('Expected unique product New task control');
          if (count === 1) {
            diagnostic.phase = 'new-click';
            newSent = await clickOwned(create, 'product New task control');
            if (newSent) diagnostic.newActionDispatched = true;
            continue;
          }
          if (!expanded && await expand.evaluateAll(nodes => nodes.length === 1 && nodes[0].getAttribute('aria-expanded') === 'false')) {
            diagnostic.phase = 'expand-sidebar';
            expanded = await clickOwned(expand, 'sidebar expansion control');
            continue;
          }
        }
        await waitForChange();
        continue;
      }
      diagnostic.phase = 'empty-draft';
      const draftState = await editor.evaluateAll(nodes => ({
        count:nodes.length, empty:nodes.length === 1 && !(nodes[0].innerText ?? nodes[0].textContent).trim()
      }));
      diagnostic.visibleEditorCount = draftState.count;
      if (!draftState.count) { await waitForChange(); continue; }
      diagnostic.draftEmpty = draftState.empty;
      if (await drainNotices()) continue;
      if (!diagnostic.draftEmpty) throw Error('New task draft is not uniquely empty');
      const final = await snapshot();
      if (final.routeClass !== 'new-draft') throw Error('New draft route changed before completion');
      if (await drainNotices()) continue;
      break;
    }
    diagnostic.phase = 'complete';
    diagnostic.completed = true;
    let menuAttempt = 0;
    const openModelMenu = async trigger => {
      deadline = performance.now() + timeoutMs;
      diagnostic.phase = 'model-menu';
      menuAttempt++;
      try {
        while (!await clickOwned(trigger, 'fresh draft model menu')) await waitForChange();
        diagnostic.phase = 'complete';
      } finally {
        await onMenuDiagnostic(menuAttempt, {phase:diagnostic.phase, opened:diagnostic.phase === 'complete',
          deferredStartupNotices:[...diagnostic.deferredStartupNotices],
          conflictingModals:diagnostic.conflictingModals});
      }
    };
    return { previousSid, newDraftConfirmed:true, entry:'product-new-task-control', openModelMenu };
  } finally {
    // Even a zero/multiple match or timeout must leave a body-free receipt.
    if (!diagnostic.completed) {
      try {
        await snapshot();
      } catch {
        diagnostic.finalInspectionUnavailable = true;
      }
    }
    await onDiagnostic(diagnostic);
  }
}
