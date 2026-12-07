import assert from 'node:assert/strict';

export default {
  name: 'mixed-balance',
  entry: './fixture.tsx',
  viewport: { width: 1280, height: 900 },
  real: 'UnifiedModelRail cell and its tooltip, MixedBalanceSummary, the indicator label (mixedBalanceSegments), QuotaHoverCard with the route header, the account in use, the sources and the expiring block; translations and themes',
  notCovered: 'How the balance is read and computed (relationGraph.tsx, covered by routeBalances.test.tsx and the model-groups-overview page); the shell of the task usage indicator (TodaySpendChip: hover timing, focus) is replaced by a plain popover',
  stubs: {},
  cases: {
    default: { about: 'Seven situations of a route or a provider with several accounts: what the picker rail, the group header and the task usage indicator state, and what hovering each shows' },
  },
  async check(page, ui) {
    const scenario = (id) => page.locator(`[data-scenario="${id}"]`);
    const label = async (id) => (await scenario(id).getByTestId('task-usage-trigger').textContent()) ?? '';
    const remaining = (percent) => ui.t('quotaCard.remainingPercent', { percent });
    await scenario('calm').getByTestId('task-usage-mixed').waitFor();
    // Task bottom-right lists per-member remaining percents (no "average", no reset time); >4 members collapse to 3 + "+N".
    assert.ok((await label('calm')).includes('70% · 82% · 64%'), `the label lists each member: ${await label('calm')}`);
    assert.ok((await label('many-expiring')).includes('71% · 64% · 80% · +3'), `>4 members collapse to +N: ${await label('many-expiring')}`);
    assert.ok((await label('pool')).includes('35% · 61%'), `the pool label lists active members: ${await label('pool')}`);
    for (const id of ['calm', 'current-low', 'one-expiring', 'little-expiring', 'many-expiring', 'pool', 'route-low']) {
      assert.doesNotMatch(await label(id), /\d\s*(小时|分钟|天)/, `no countdown on the label of ${id}`);
    }
    // An account running low adds no expiring/rail warning; only its own percentage carries the crit tint in the task indicator.
    assert.equal(await scenario('current-low').getByTestId('task-usage-expiring').count(), 0);
    assert.equal(await scenario('current-low').locator('[data-rail-item] [data-quota-warning], [data-rail-item] [data-pool-reset-soon]').count(), 0);
    assert.deepEqual(
      await scenario('current-low').getByTestId('task-usage-mixed').locator('[class*="quota-bar-crit"]').allTextContents(),
      ['6%'],
    );
    // Every member in route-low (4%, 12%, 5%) carries its own quota level color.
    assert.equal(await scenario('route-low').getByTestId('task-usage-mixed').locator('[class*="quota-bar-crit"]').count(), 2);
    assert.equal(await scenario('route-low').getByTestId('task-usage-mixed').locator('[class*="quota-bar-warn"]').count(), 1);
    // Quota that will still be left when it refills: the same single mark whether it is one share or six. The mark is a
    // small pie whose teal slice is the part still unused (its share of the pool), so a glance tells how much there is to
    // use freely; nothing on the use-freely mark itself is yellow or red: this invites the user to go ahead, it is not an alarm (2026-12-05).
    for (const [id, left] of [['one-expiring', 65], ['little-expiring', 22], ['many-expiring', 70], ['pool', 61]]) {
      const mark = scenario(id).getByTestId('task-usage-expiring');
      assert.equal(await mark.count(), 1);
      assert.equal(await mark.locator('[data-quota-left-pie]').getAttribute('data-quota-left-pie'), String(left));
      // The rail cell's corner mark is the same pie, exactly as large as the dot it replaces (6px, same corner); the
      // pies beside words (indicator, group header, each line of the hover content) share one size, smaller than the text.
      const corner = scenario(id).locator('[data-rail-item] [data-pool-reset-soon] [data-quota-left-pie]');
      assert.equal(await corner.getAttribute('data-quota-left-pie'), String(left));
      const cornerBox = await corner.boundingBox();
      const cellBox = await scenario(id).locator('[data-rail-item]').boundingBox();
      assert.deepEqual([cornerBox.width, cornerBox.height], [6, 6]);
      // right-0.5 top-0.5 of the cell, where the dot sits.
      assert.deepEqual([Math.round(cellBox.x + cellBox.width - cornerBox.x - cornerBox.width), Math.round(cornerBox.y - cellBox.y)], [2, 2]);
      const header = scenario(id).locator('[data-mixed-balance-summary] [data-quota-left-pie]');
      assert.equal(await header.getAttribute('data-quota-left-pie'), String(left));
      assert.equal((await header.boundingBox()).width, 8);
      assert.equal((await mark.locator('[data-quota-left-pie]').boundingBox()).width, 8);
      assert.equal(await mark.locator('[class*="quota-bar-crit"], [class*="quota-bar-warn"]').count(), 0, `nothing yellow or red on expiring mark of ${id}`);
      assert.equal(await scenario(id).locator('[data-rail-item] [class*="quota-bar-crit"], [data-rail-item] [class*="quota-bar-warn"], [data-mixed-balance-summary] [class*="quota-bar-crit"], [data-mixed-balance-summary] [class*="quota-bar-warn"]').count(), 0, `nothing yellow or red on rail/summary of ${id}`);
      if (id === 'little-expiring') {
        assert.deepEqual(await scenario(id).getByTestId('task-usage-mixed').locator('[class*="quota-bar-warn"]').allTextContents(), ['22%']);
        assert.equal(await scenario(id).getByTestId('task-usage-mixed').locator('[class*="quota-bar-crit"]').count(), 0);
      } else {
        assert.equal(await scenario(id).locator('[class*="quota-bar-crit"], [class*="quota-bar-warn"]').count(), 0, `nothing yellow or red on ${id}`);
      }
      assert.equal(await mark.locator('[class*="quota-bar-spare"]').count(), 1, `the pie of ${id} is the use-freely teal`);
      assert.equal(await scenario(id).locator('svg.lucide-hourglass').count(), 0);
    }
    // The corner mark never changes the cell: it is laid over the corner, on a route's cell (which carries the route
    // star beside its brand mark) and on a plain provider's cell alike. Same cell size with or without it, same corner.
    const cellSize = async (id) => { const box = await scenario(id).locator('[data-rail-item]').boundingBox(); return [box.width, box.height]; };
    for (const id of ['calm', 'one-expiring', 'pool']) assert.deepEqual(await cellSize(id), [34, 38], `the rail cell of ${id} keeps its size`);
    assert.equal(await scenario('one-expiring').locator('[data-rail-item] [data-route-source-mark]').count(), 1);
    assert.equal(await scenario('pool').locator('[data-rail-item] [data-route-source-mark]').count(), 0);
    const cornerOf = async (id) => {
      const cell = await scenario(id).locator('[data-rail-item]').boundingBox();
      const pie = await scenario(id).locator('[data-rail-item] [data-quota-left-pie]').boundingBox();
      return [Math.round(pie.x - cell.x), Math.round(pie.y - cell.y), pie.width, pie.height];
    };
    assert.deepEqual(await cornerOf('pool'), await cornerOf('one-expiring'), 'the mark sits in the same corner on both kinds of cell');
    await ui.capture('overview');

    // Hovering the indicator: what the route has left, then the account in use with its own windows, then every source.
    const card = page.getByTestId('quota-hover-card');
    await scenario('current-low').getByTestId('task-usage-trigger').hover();
    await card.waitFor();
    assert.match(await card.getByTestId('mixed-balance-header').textContent(), /Anthropic/);
    const text = (await card.textContent()) ?? '';
    assert.ok(text.includes(await ui.t('modelGroups.balance.current')) && text.includes('ada@example.com'), 'the account in use is named');
    assert.ok(text.includes(await ui.t('quotaCard.fiveHourLabel')), 'the account in use keeps its own windows');
    assert.equal(await card.getByTestId('mixed-balance-members').locator('[title]').count(), 3);
    assert.equal(await card.getByTestId('quota-expiring').count(), 0);
    await ui.capture('card-current-low');
    await page.mouse.move(2, 2);
    await card.waitFor({ state: 'detached' });

    // Many shares expiring: one sentence with the count, the three most urgent, the rest folded into a line.
    await scenario('many-expiring').getByTestId('task-usage-trigger').hover();
    await card.waitFor();
    const block = card.getByTestId('quota-expiring');
    assert.ok(((await block.textContent()) ?? '').includes(await ui.t('modelGroups.balance.expiringTitle', { count: 6 })));
    assert.equal(await block.locator('[data-expiring-time]').count(), 3);
    // Each listed share has its own pie; how soon it refills is words in the same teal, never stepped up to yellow or red.
    assert.deepEqual(await block.locator('[data-quota-left-pie]').evaluateAll((items) => items.map((item) => item.getAttribute('data-quota-left-pie'))), ['80', '71', '77']);
    assert.equal(await block.locator('[data-expiring-time][class*="quota-bar-spare"]').count(), 3);
    assert.equal(await block.locator('[class*="quota-bar-crit"], [class*="quota-bar-warn"]').count(), 0);
    assert.equal((await block.locator('[data-quota-left-pie]').first().boundingBox()).width, 8);
    // No rim: just the track disc and the teal slice over it, both drawn to the outer edge.
    assert.deepEqual(await block.locator('[data-quota-left-pie]').first().locator('circle').evaluateAll((items) => items.map((item) => Number(item.getAttribute('r')) + Number(item.getAttribute('stroke-width') ?? 0) / 2)), [5, 5]);
    assert.ok(((await block.textContent()) ?? '').includes(await ui.t('modelGroups.balance.expiringMore', { count: 3 })));
    assert.match((await block.textContent()) ?? '', /kai@example\.com[\s\S]*ada@example\.com[\s\S]*Studio/, 'the most urgent come first');
    await ui.capture('card-many-expiring');
    await page.mouse.move(2, 2);
    await card.waitFor({ state: 'detached' });

    // The picker rail says the same in its tooltip.
    await scenario('one-expiring').locator('[data-rail-item]').hover();
    const tip = page.locator('[data-mixed-balance]').first();
    await tip.waitFor();
    assert.ok(((await tip.textContent()) ?? '').includes(await remaining(56)));
    assert.equal(await tip.getByTestId('quota-expiring').count(), 1);
    await ui.capture('rail-tip');
  },
};
