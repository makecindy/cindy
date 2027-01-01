import assert from 'node:assert/strict';

export default {
  name: 'permission-tool-kind',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'PermissionPrompt, Button, Kbd, Tip, official mountPage themes (Light and Dark) and translations',
  notCovered: 'Permission delivery and responses; covered by PermissionPrompt and interaction unit tests',
  cases: {
    default: { about: 'Command, file and browser requests each show their own content' },
  },
  async check(page, ui) {
    const code = page.locator('pre');
    await code.first().waitFor();
    assert.deepEqual(await code.allInnerTexts(), [
      'npm test\n# cwd: /projects/demo',
      '/projects/demo/notes.md',
      'open {"url":"https://example.com"}',
    ]);
    for (const key of ['titleCommand', 'titleFileWrite', 'titleBrowser']) {
      await page.getByText(await ui.t(`newChat.permissionPrompt.${key}`), { exact: true }).waitFor();
    }
    await ui.capture('cards');
  },
};
