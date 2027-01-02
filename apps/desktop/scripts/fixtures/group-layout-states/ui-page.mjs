import assert from 'node:assert/strict';
import group from '../group-control/ui-page.mjs';

export default {
  ...group,
  name: 'group-layout-states',
  entry: '../group-control/group-control-fixture.tsx',
  cases: {
    ...Object.fromEntries(Object.entries(group.cases).filter(([name]) => !['settings', 'division', 'share-pending', 'read-receipts-thread'].includes(name))),
    'task-statuses': { ...group.cases.bubbles, about: 'All six posted task states, long title and waiting detail inside a narrow group pane' },
    ...Object.fromEntries(['proposed', 'failed', 'done', 'stopped', 'dismissed', 'superseded'].map(state => [`division-${state}`, {
      ...group.cases['division-waiting'], about: `Work plan ${state}, long step descriptions and narrow-pane controls`,
    }])),
  },
  async check(page, ui) {
    const planState = /^division-(proposed|failed|done|stopped|dismissed|superseded)$/.exec(ui.case)?.[1];
    if (planState || ui.case === 'task-statuses') {
      await page.evaluate(async ({ planState }) => {
        const { group } = await window.electronAPI.maker.getBotGroup('fixture-group');
        if (planState) {
          const plan = group.plans[0];
          plan.status = planState === 'failed' ? 'waiting' : planState;
          plan.currentStep = planState === 'done' ? 1 : 0;
          plan.steps = plan.steps.map((step, i) => ({ ...step,
            task: `${i + 1}. 核对长内容、状态与进度，确认操作入口仍然可见。`.repeat(5),
            status: planState === 'done' ? 'done' : planState === 'failed' && i === 0 ? 'failed' : 'pending',
          }));
          group.openPlan = ['proposed', 'failed'].includes(planState) ? {
            ...group.openPlan, status: plan.status, currentStep: plan.currentStep,
            currentStepStatus: plan.steps[plan.currentStep].status,
          } : null;
        } else {
          const source = group.messages.find(message => message.task);
          group.messages = ['started', 'waiting', 'completed', 'failed', 'cancelled', 'timed-out'].map((state, i) => ({
            ...source, id: `task-${state}`, sequence: i + 1, content: '',
            task: { ...source.task, state, title: '这是一项名称很长的群内任务，用于检查省略与状态展示。'.repeat(5),
              summary: 'WaitingForOwnerConfirmation_'.repeat(18) },
          }));
        }
        window.__uiPage.emit('botGroupChanged', { groupId: group.id, change: 'messages' });
      }, { planState });
      if (planState) await page.locator(`[data-testid="bot-group-plan"][data-plan-status="${planState === 'failed' ? 'waiting' : planState}"]`).waitFor();
      else await page.locator('[data-testid="bot-group-task"][data-state="timed-out"]').waitFor();
    } else await group.check.call(this, page, ui);
    const subject = page.locator('[data-ui-page-subject]');
    const timeline = page.getByTestId('bot-group-timeline');
    const { data } = this.cases[ui.case];
    const work = page.getByTestId('bot-group-work');
    const expandable = page.locator('[data-teammate-process]:not([data-expandable="false"])');
    if (data.workRemote && data.workState) await expandable.first().waitFor();
    const firstHasNoDetails = data.workNoStart || ['queued', 'unknown'].includes(data.workState);
    for (const [index, row] of (await work.all()).entries()) {
      const processRow = row.locator('[data-teammate-process]');
      assert.equal(await processRow.count(), 1, 'Each execution has a process row');
      const isStatic = Boolean(data.threadWork || (index === 0 && firstHasNoDetails));
      assert.equal(await processRow.getAttribute('data-expandable') === 'false', isStatic, 'Only work without details has a static process row');
      assert.equal(await processRow.locator(':scope > button').count(), isStatic ? 0 : 1, 'Only expandable rows have a disclosure button');
    }
    if (await expandable.count()) {
      const toggle = expandable.first().locator(':scope > button');
      if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Process details are open for the narrow layout checks');
    }
    for (const width of [540, 400]) {
      await subject.evaluate((el, width) => {
        el.style.height = `${el.getBoundingClientRect().height}px`;
        el.style.width = `${width}px`;
        el.style.maxWidth = '100%';
        el.style.flex = 'none';
      }, width);
      if (data.replyComposer) {
        const input = subject.getByRole('textbox');
        if (ui.case === 'reply-composer') {
          await input.fill(`Reply at ${width}px`);
          assert.equal(await input.inputValue(), `Reply at ${width}px`);
        } else {
          assert.deepEqual(await input.locator('ol[start="7"] > li').allTextContents(), ['第一项', '第二项续行']);
          assert.deepEqual(await input.locator('ul > li').allTextContents(), ['无序第一项', '无序第二项续行']);
        }
        const geometry = await subject.evaluate(el => {
          const limit = el.getBoundingClientRect();
          return { overflow: el.scrollWidth - el.clientWidth,
            outside: [...el.querySelectorAll('textarea, [role="textbox"], li, button')].filter(node => {
              const r = node.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && (r.left < limit.left - 1 || r.right > limit.right + 1);
            }).length };
        });
        assert.ok(geometry.overflow <= 1 && geometry.outside === 0,
          `Reply input and controls must fit ${width}px: ${JSON.stringify(geometry)}`);
        await ui.capture(`narrow-${width}-reply`);
        continue;
      }
      await page.waitForFunction(() => {
        const timeline = document.querySelector('[data-testid="bot-group-timeline"]');
        const main = timeline.closest('main');
        const width = main.getBoundingClientRect().width;
        return Math.abs(timeline.firstElementChild.getBoundingClientRect().width - Math.min(914, width - (width < 700 ? 40 : 100))) < 1;
      });
      if (ui.case === 'topic-mode-v2-slowmode') {
        const divider = timeline.getByTestId('bot-group-chat-mode-divider');
        await ui.capture(`divider-${width}`, { locator: divider });
        assert.ok(await divider.evaluate(el => el.scrollWidth <= el.clientWidth + 1),
          `Chat mode divider must fit its column at ${width}px`);
        const badge = timeline.getByTestId('bot-group-topic-locked-badge');
        assert.ok(await badge.evaluate(el => {
          const header = el.parentElement.getBoundingClientRect();
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.left >= header.left - 1 && box.right <= header.right + 1;
        }), `Locked badge must fit the topic header at ${width}px`);
      }
      if (ui.case === 'reaction-hover') {
        const row = timeline.locator('[data-bot-group-message-id="hover-stacked"]');
        const more = row.getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true });
        if (width === 540) {
          await page.mouse.move(0, 0);
          await more.focus();
          assert.equal(await row.locator('.chat-bubble-layout').getAttribute('data-narrow-toolbar'), 'side');
        }
        const position = await more.evaluate(async button => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const pane = button.closest('main').getBoundingClientRect();
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return { focused: document.activeElement === button, reachable: button.contains(hit),
            width: box.width, offset: box.right - pane.right };
        });
        if (width === 400) await ui.capture('resized-actions', { locator: row });
        assert.ok(position.focused && position.reachable && position.width > 0 && position.offset <= 1,
          `Focused action must stay in the resized chat pane: ${JSON.stringify(position)}`);
      }
      if (data.threadWork || ui.case === 'thread-follow') {
        const previews = await timeline.locator('[data-thread-variant="in-bubble"]').evaluateAll(buttons =>
          buttons.map(button => button.scrollWidth - button.clientWidth));
        if (width === 400 && ui.case === 'thread-follow') {
          await ui.capture('resized-preview', { locator: timeline.locator('[data-bot-group-message-id="a1"]') });
        }
        assert.ok(previews.length > 0 && previews.every(overflow => overflow <= 1),
          `Thread preview contents must fit their buttons at ${width}px: ${JSON.stringify(previews)}`);
      }
      const geometry = await timeline.evaluate(el => {
        const main = el.closest('main'), limit = main.getBoundingClientRect();
        const violations = [...main.querySelectorAll('[data-testid="bot-group-bubble"], [data-testid="bot-group-self-bubble"], [data-testid="bot-group-plan"], [data-testid="bot-group-task"], [data-teammate-process], [data-bot-task-card], .chat-bubble-toolbar')].flatMap(node => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (r.left < limit.left - 1 || r.right > limit.right + 1)
            ? [{ node: node.getAttribute('data-testid') ?? node.className, width: r.width, left: r.left - limit.left, right: r.right - limit.right }] : [];
        });
        const card = main.querySelector('[data-testid="bot-group-arrangement"]');
        const overflowNodes = el.scrollWidth > el.clientWidth + 1 ? [...el.querySelectorAll('*')].flatMap(node => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && (r.left < limit.left - 1 || r.right > limit.right + 1)
            ? [{ tag: node.tagName, className: node.className, text: node.textContent?.slice(0, 40), left: r.left-limit.left, right: r.right-limit.right }] : [];
        }).slice(0, 12) : [];
        return { overflow: el.scrollWidth - el.clientWidth, violations, overflowNodes,
          column: el.firstElementChild.getBoundingClientRect().width, card: card?.getBoundingClientRect().width };
      });
      await timeline.evaluate(el => { el.scrollTop = 0; });
      await ui.capture(`narrow-${width}-top`);
      await timeline.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await ui.capture(`narrow-${width}-bottom`);
      const coveredReceipts = await timeline.locator('[data-testid="read-receipt"]').evaluateAll(marks => marks.flatMap(mark => {
        const row = mark.closest('[data-bot-group-message-id]');
        const toolbar = row.querySelector('.chat-bubble-toolbar');
        if (!toolbar) return [];
        const m = mark.getBoundingClientRect(), a = toolbar.getBoundingClientRect();
        return m.left < a.right && m.right > a.left && m.top < a.bottom && m.bottom > a.top
          ? [row.getAttribute('data-bot-group-message-id')] : [];
      }));
      assert.deepEqual(coveredReceipts, [], `Read receipts must stay clear of the toolbar at ${width}px`);
      if (ui.case === 'read-receipts-mask') {
        const hoverIssues = [];
        for (const id of ['mk-short-read', 'mk-short-sent', 'mk-long']) {
          const row = page.locator(`[data-bot-group-message-id="${id}"]`);
          await row.scrollIntoViewIfNeeded();
          await page.mouse.move(0, 0);
          await row.hover({ position: { x: 5, y: 5 } });
          await page.waitForFunction((msgId) => {
            const el = document.querySelector(`[data-bot-group-message-id="${msgId}"] [data-bot-group-message-actions]`);
            return el && Number(getComputedStyle(el).opacity) > 0.9;
          }, id);
          const hover = await row.evaluate((r, msgId) => {
            const layoutEl = r.querySelector('.chat-bubble-layout');
            const layout = layoutEl.getBoundingClientRect();
            const bubble = r.querySelector('[data-testid="bot-group-self-bubble"]').getBoundingClientRect();
            const bar = r.querySelector('[data-bot-group-message-actions]').getBoundingClientRect();
            const mark = r.querySelector('[data-testid="read-receipt"]').getBoundingClientRect();
            const timeline = document.querySelector('[data-testid="bot-group-timeline"]').getBoundingClientRect();
            const geo = {
              id: msgId,
              mode: layoutEl.dataset.narrowToolbar ?? 'none',
              barWidth: Math.round(bar.width),
              barHeight: Math.round(bar.height),
              insideX: bar.left >= timeline.left - 1 && bar.right <= timeline.right + 1,
              insideLayoutX: bar.left >= layout.left - 1 && bar.right <= layout.right + 1,
              insideRowY: bar.top >= bubble.top - 1 && bar.bottom <= bubble.bottom + 1,
              overlapReceipt: !(bar.right <= mark.left || bar.left >= mark.right || bar.bottom <= mark.top || bar.top >= mark.bottom),
            };
            const problems = [];
            if (geo.mode === 'none') problems.push('fallback');
            if (geo.barHeight > 36) problems.push('wrapped');
            if (!geo.insideX || !geo.insideLayoutX || !geo.insideRowY) problems.push('outside');
            if (geo.overlapReceipt) problems.push('receipt');
            return { geo, problems };
          }, id);
          if (hover.problems.length) hoverIssues.push({ ...hover.geo, problems: hover.problems });
        }
        await page.mouse.move(0, 0);
        assert.deepEqual(hoverIssues, [], `Masked self hover toolbars stay single-row, anchored and clear of read receipts at ${width}px`);
      }
      assert.ok(geometry.overflow <= 1 && geometry.violations.length === 0,
        `${ui.case} at ${width}px must keep content and controls in its pane: ${JSON.stringify(geometry)}`);
      if (geometry.card && geometry.column <= 480) assert.ok(geometry.card >= geometry.column - 39,
        `A narrow queue card must not reserve an unused toolbar gutter: ${JSON.stringify(geometry)}`);
    }
    if (ui.case === 'read-receipts-mask') {
      const row = timeline.locator('[data-bot-group-message-id="mk-short-sent"]');
      const more = row.getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true });
      await page.mouse.move(0, 0);
      await more.focus();
      await more.press('Enter');
      const menu = page.getByRole('menu');
      await menu.waitFor();
      await subject.evaluate(el => { el.style.width = '500px'; });
      const placement = await row.evaluate(async el => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const layout = el.querySelector('.chat-bubble-layout');
        const toolbar = layout.querySelector('.chat-bubble-toolbar');
        const bubble = layout.querySelector('[data-testid="bot-group-self-bubble"]').getBoundingClientRect();
        const box = toolbar.getBoundingClientRect();
        return {
          active: el.querySelector('article').matches(':hover, :focus-within'),
          expanded: !!toolbar.querySelector('[aria-haspopup="menu"][aria-expanded="true"]'),
          placement: layout.dataset.narrowToolbar,
          fitsBeside: box.width > bubble.width && box.right <= bubble.left && box.left >= layout.getBoundingClientRect().left - 1,
        };
      });
      assert.ok(await menu.evaluate(el => el.contains(el.ownerDocument.activeElement)));
      assert.deepEqual(placement, { active: false, expanded: true, placement: 'side', fitsBeside: true });
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
    }
  },
};
