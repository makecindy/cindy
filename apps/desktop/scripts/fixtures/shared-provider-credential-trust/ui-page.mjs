import assert from 'node:assert/strict';

export default {
  name: 'shared-provider-credential-trust',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 360 },
  real: 'PermissionPrompt, Button, Kbd, Tip, official mountPage themes (Light and Dark) and translations',
  notCovered: 'Main-process persistence and remote-agent execution; covered by plumbing, roundtrip, providerShareRuntime, and interactionResolveOrigin unit tests',
  cases: {
    default: { about: 'Shared provider credential prompt with inline trust strip' },
    narrow: { about: 'Narrow desktop split pane wrapping check', viewport: { width: 410, height: 420 } },
  },
  async check(page, ui) {
    const strip = page.locator('[data-testid="shared-provider-trust-strip"]');
    await strip.waitFor();
    const trustBtn = strip.getByRole('button', {
      name: await ui.t('newChat.sharedProviderCredential.trustAction'),
      exact: true,
    });
    await trustBtn.waitFor();
    await ui.capture('prompt');
    await page.keyboard.press('Control+Enter');
    await trustBtn.click();
    const answers = await page.evaluate(() => window.sharedProviderTrustFixtureAnswers);
    assert.deepEqual(answers, [
      {
        behavior: 'allow',
        updatedPermissions: [{ type: 'providerShareCredentialSessionApproval', destination: 'session' }],
        decisionClassification: 'user_permanent',
      },
      {
        behavior: 'allow',
        updatedPermissions: [{ type: 'providerShareCredentialTrustShare', destination: 'localSettings' }],
        decisionClassification: 'user_permanent',
      },
    ]);
  },
};
