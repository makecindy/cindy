export default {
  name: 'bot-capabilities', entry: './capabilities-fixture.tsx', viewport: { width: 640, height: 1400 },
  real: 'BotCapabilitySettings groups (core, learned, local skills, built-in tools, MCP, permissions), folding, BotSkillPage core/learned pages and standard switches',
  notCovered: 'Teammate runtime, prompt and tool gating, persistence, remote computers and the phone page; covered by vitest and the isolated Desktop.',
  cases: {
    official: { about: 'Official skills inherit local activation; personal skills stay opt-in' },
    'mcp-retry': { about: 'Project teammate learned skills stay searchable when its MCP catalog fails and recovers' },
    default: { about: 'All groups with the owner’s real skills and tools; unfold the local skills' },
    core: { about: 'Core skill page with the plain-language summary and the original text' },
    learned: { about: 'A learned skill page with its switch, content, edit and delete' },
    payload: { about: 'Search finds a folded plugin by display name and the user can grant or revoke it', viewport: { width: 640, height: 1536 } },
    empty: { about: 'No learned skills yet' },
    'mcp-unavailable': { about: 'Learned skills remain available while the MCP catalog is unavailable and after retry' },
  },
  async ready(page) { await page.getByRole('switch').first().waitFor(); },
  async check(page, ui) {
    if (ui.case === 'mcp-retry') {
      const alert = page.getByRole('alert').filter({ hasText: await ui.t('bots.capabilities.mcpLoadFailed') });
      await alert.waitFor();
      const search = page.getByPlaceholder(await ui.t('bots.capabilities.search'));
      await search.fill('review-personal');
      const skill = page.getByRole('switch', { name: 'review-personal-memory' });
      await skill.waitFor();
      await page.getByRole('switch', { name: 'diagnose-moviepilot-missing-episodes' }).waitFor({ state: 'hidden' });
      await ui.capture('search-during-failure');
      await page.getByRole('button', { name: await ui.t('bots.retry') }).click();
      await page.getByText(await ui.t('bots.capabilities.loading'), { exact: true }).waitFor({ state: 'hidden' });
      await alert.waitFor({ state: 'hidden' });
      await skill.waitFor();
      await ui.capture('recovered');
    }
    if (ui.case === 'default') {
      await page.getByRole('button', { name: await ui.t('bots.capabilities.showRest', { count: 8 }) }).first().click();
      await page.getByRole('switch', { name: 'x-ops' }).waitFor();
      await ui.capture('unfolded');
    }
    if (ui.case === 'payload') {
      const group = title => page.locator('fieldset').filter({ has: page.getByText(title, { exact: true }) });
      const main = group(await ui.t('runtimePlugins.companionPayloadTitle'));
      const delegations = group(await ui.t('runtimePlugins.companionDelegationPayloadTitle'));
      const plugin = main.getByRole('switch', { name: 'Context Folder' });
      const delegationPlugin = delegations.getByRole('switch', { name: 'Context Folder' });
      const search = page.getByPlaceholder(await ui.t('bots.capabilities.search'));
      await main.getByRole('switch', { name: 'Example plugin 0' }).waitFor();
      await plugin.waitFor({ state: 'hidden' });
      const searchFor = value => search.evaluate((input, query) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, query);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
      await searchFor('context folder');
      await main.getByRole('switch', { name: 'Example plugin 0' }).waitFor({ state: 'hidden' });
      const off = plugin.and(page.locator('[aria-checked="false"]'));
      await off.waitFor();
      await plugin.dispatchEvent('click');
      await plugin.and(page.locator('[aria-checked="true"]')).waitFor();
      await delegationPlugin.and(page.locator('[aria-checked="false"]')).waitFor();
      await delegationPlugin.dispatchEvent('click');
      await delegationPlugin.and(page.locator('[aria-checked="true"]')).waitFor();
      await ui.capture('granted');
      await plugin.dispatchEvent('click');
      await off.waitFor();
      await delegationPlugin.and(page.locator('[aria-checked="true"]')).waitFor();
      await searchFor('plugin that does not exist');
      await page.getByText(await ui.t('bots.capabilities.empty')).waitFor();
      await searchFor('context folder');
      await delegationPlugin.and(page.locator('[aria-checked="true"]')).waitFor();
    }
    if (ui.case === 'mcp-unavailable') {
      const learned = page.getByRole('switch', { name: 'review-personal-memory' });
      const retry = page.getByRole('button', { name: await ui.t('bots.retry') });
      await retry.waitFor();
      await learned.waitFor();
      await ui.capture('learned-with-retry');
      await retry.click();
      await retry.waitFor({ state: 'hidden' });
      await learned.waitFor();
    }
    if (ui.case === 'core' || ui.case === 'learned') {
      const name = ui.case === 'core' ? await ui.t('bots.capabilities.core.name') : 'review-personal-memory';
      await page.getByRole('button', { name: new RegExp(name) }).first().click();
      if (ui.case === 'core') {
        await page.getByText(await ui.t('bots.capabilities.core.raw')).click();
        await page.getByText('teammate-guide', { exact: false }).first().waitFor();
      }
      if (ui.case === 'learned') await page.getByRole('button', { name: await ui.t('bots.capabilities.learned.edit') }).waitFor();
      await ui.capture('page');
    }
  },
};
