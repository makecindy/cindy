import assert from 'node:assert/strict';

export default {
  name: 'im-permission-recovery',
  entry: './fixture.tsx',
  viewport: { width: 520, height: 220 },
  real: 'ErrorMessageCard, localized permission guidance and model selector action',
  notCovered: 'Channel delivery and model selection after opening the picker',
  cases: {
    default: { about: 'Switch engines after a channel permission mismatch' },
    readonly: { about: 'Read-only history', viewport: { width: 320, height: 300 } },
  },
  async check(page, ui) {
    assert.ok(await page.getByText(await ui.t('chat.errorBanner.turnPolicyUnsupported'), { exact: true }).isVisible());
    const action = page.getByRole('button', { name: await ui.t('chat.errorBanner.chooseAnotherModel'), exact: true });
    if (ui.case === 'readonly') return assert.equal(await action.count(), 0);
    await action.click();
    assert.equal(await page.locator('[data-picked]').getAttribute('data-picked'), 'true');
  },
};
