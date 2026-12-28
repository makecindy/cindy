import assert from 'node:assert/strict';

export default {
  name: 'permission-session-scope',
  entry: './fixture.tsx',
  viewport: { width: 860, height: 420 },
  real: 'PermissionPrompt session grant button, its tooltip, translations and themes',
  notCovered: 'Synthetic permission request; the agent, rule enforcement and mobile or island prompts are not exercised',
  cases: { default: { about: 'A file edit request whose session grant covers one folder' } },
  async check(page, ui) {
    const folder = '/Users/demo/projects/site';
    const button = page.getByRole('button', { name: new RegExp(folder) });
    const scope = await ui.t('newChat.permissionPrompt.scopeEditFolder', { path: folder });
    assert.ok((await button.textContent()).includes(scope));
    await button.hover();
    await page.getByRole('tooltip').first().waitFor();
    assert.ok((await page.getByRole('tooltip').first().textContent()).includes(scope));
    await ui.capture('session-scope-hint');
  },
};
