export default {
  name: 'session-history-search',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 360 },
  real: 'Session history search input, keyword matching, preview list and focus request',
  notCovered: 'Database reads, desktop shortcut routing and original message viewport',
  stubs: {
    'src/renderer/lib/makerTransport': `export async function listMessagesFor(sessionId) {
      return [['48', 'assistant', 'Morning observatory report'], ['21', 'user', 'Night observatory request']]
        .map(([id, role, content]) => ({ id, clientId: 'client-' + id, role, sessionId, content, createdAt: new Date(Number(id)).toISOString() }));
    }
    export async function aroundMessagesFor() { return []; }`,
    'src/renderer/lib/makerChatStore':
      'export const mapServerMessages = rows => [...rows].reverse();',
  },
  cases: { default: { about: 'Two speakers match the same keyword' } },
  async check(page) {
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
