async function expectMatch(page, message, section, count, total) {
  await page.locator('[data-session-history-search]').getByText(
    new RegExp('^' + count + '\\s*/\\s*' + total + '$'),
  ).waitFor();
  await page.waitForFunction(({ message, section, total }) => {
    const viewport = document.querySelector('[data-fixture-history-viewport]');
    const body = viewport.querySelector('[data-message-client-id="' + message + '"]');
    const bounds = viewport.getBoundingClientRect();
    const groups = [...CSS.highlights.values()].map((highlight) => [...highlight]);
    return groups.some((ranges) => ranges.length === total && ranges.every((range) =>
      body.contains(range.startContainer) && range.toString().toLowerCase() === 'observatory',
    )) && groups.some(([range, ...rest]) => {
      if (!range || rest.length || !body.contains(range.startContainer)) return false;
      const paragraph = range.startContainer.parentElement.closest('p');
      const rect = range.getBoundingClientRect();
      return range.toString().toLowerCase() === 'observatory' &&
        paragraph?.textContent.includes(section) && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    });
  }, { message, section, total });
}

async function checkMatches(page) {
  const search = page.locator('[data-session-history-search]');
  const input = search.locator('input[type="text"]');
  await search.dispatchEvent('open-session-history-search');
  await input.fill('observatory');
  await search.getByRole('button', { name: /Morning observatory report/ }).click();
  await expectMatch(page, 'client-48', 'Morning', 1, 3);
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
  await expectMatch(page, 'client-48', 'Morning', 1, 3);
  await input.press('Enter');
  await expectMatch(page, 'client-48', 'Inspect', 2, 3);
  await input.press('Shift+Enter');
  await expectMatch(page, 'client-48', 'Morning', 1, 3);
  await input.press('Enter');
  await expectMatch(page, 'client-48', 'Inspect', 2, 3);
  await input.press('Enter');
  await expectMatch(page, 'client-48', 'Finish', 3, 3);
  await input.press('Enter');
  await expectMatch(page, 'client-21', 'Night', 1, 2);
  await input.press('Shift+Enter');
  await expectMatch(page, 'client-48', 'Finish', 3, 3);
  await input.fill('not-in-fixture');
  await page.waitForFunction(() => CSS.highlights.size === 0);
  await input.fill('observatory');
  await search.getByRole('button', { name: /Morning observatory report/ }).click();
  await expectMatch(page, 'client-48', 'Morning', 1, 3);
  await input.press('Escape');
  await input.waitFor({ state: 'detached' });
  await page.waitForFunction(() => CSS.highlights.size === 0);

  await search.dispatchEvent('open-session-history-search');
  await search.locator('input[type="date"]').first().fill('2026-03-10');
  await search.locator('input[type="date"]').last().fill('2026-03-10');
  await search.getByRole('button', { name: /Night observatory request/ }).click();
  await page.locator('[data-focused-id="client-21"]').waitFor();
  await input.press('Enter');
  await page.locator('[data-focused-id="client-21"]').waitFor();
  await page.waitForFunction(() => CSS.highlights.size === 0);
}

export default {
  name: 'session-history-search',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 360 },
  real: 'Session history search input, keyword matching, preview list, focus request and rendered DOM match ranges',
  notCovered: 'Database reads, desktop shortcut routing and the production virtualized message stream',
  stubs: {
    'src/renderer/lib/makerTransport': `export async function listMessagesFor(sessionId) {
      return [['48', 'assistant', 'Morning observatory report'], ['21', 'user', 'Night observatory request']]
        .map(([id, role, content]) => ({ id, clientId: 'client-' + id, role, sessionId, content, createdAt: new Date(2026, 2, id === "48" ? 11 : 10, 12).toISOString() }));
    }
    export async function aroundMessagesFor() { return []; }`,
    'src/renderer/lib/makerChatStore':
      'export const mapServerMessages = rows => [...rows].reverse();',
  },
  cases: {
    default: { about: 'Two speakers match the same keyword' },
    'body-matches': { about: 'Long body match navigation, composition guard and cleanup' },
  },
  async check(page, ui) {
    if (ui.case === 'body-matches') {
      await checkMatches(page);
      return;
    }
    await page
      .locator('[data-session-history-search]')
      .dispatchEvent('open-session-history-search');
    await page.locator('[data-session-history-search] input[type="text"]').fill('observatory');
    for (const [snippet, id] of [
      ['Night observatory request', '21'],
      ['Morning observatory report', '48'],
    ]) {
      await page.getByRole('button', { name: new RegExp(snippet) }).click();
      await page.locator('[data-focused-id="client-' + id + '"]').waitFor();
    }
  },
};
