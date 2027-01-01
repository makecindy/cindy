import assert from 'node:assert/strict';

export default {
  name: 'sub2api-balance',
  entry: './fixture.tsx',
  viewport: { width: 560, height: 420 },
  real: 'ProviderAccountUsageModule, useProviderAccountUsage, QuotaHoverCard and themes',
  notCovered: 'Synthetic Sub2API response. No live API key, provider request or native Host process.',
  cases: {
    default: { about: 'Shows the Sub2API plan, remaining allowance and used allowance.' },
    narrow: {
      about: 'The Sub2API balance remains readable in a narrow settings pane.',
      viewport: { width: 320, height: 480 },
    },
  },
  async check(page) {
    const card = page.getByTestId('provider-usage-module');
    await card.getByText('Team', { exact: true }).waitFor();
    const text = await card.textContent();
    assert.match(text ?? '', /Sub2API Relay/);
    assert.match(text ?? '', /63/);
    assert.match(text ?? '', /100/);
    assert.match(text ?? '', /37/);
    assert.equal(await card.getByRole('button').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  },
};
