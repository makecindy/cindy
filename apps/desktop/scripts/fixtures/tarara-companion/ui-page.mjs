export default {
  name: 'tarara-companion',
  entry: './fixture.tsx',
  viewport: { width: 480, height: 360 },
  real: 'ComposerPetSlot, Tarara, fieldTyping, useTararaEnabled, Switch',
  notCovered: 'Full settings page, native windows, plugin approval, live message processing',
  cases: { default: { about: 'Toggle the companion and open the action menu' } },
  async check(page, ui) {
    const toggle = page.getByRole('switch');
    const pet = page.locator('[data-pet-hit]');
    if (await pet.count()) throw new Error('Companion should start disabled');
    await toggle.click();
    await pet.waitFor({ state: 'visible' });
    await ui.capture('enabled');
    await pet.click({ button: 'right', position: { x: 48, y: 48 } });
    const nap = page.getByRole('menuitem', { name: await ui.t('settings.appearance.tarara.nap') });
    await nap.waitFor();
    await ui.capture('menu');
    await nap.click();
    await toggle.click();
    await pet.waitFor({ state: 'detached' });
  },
};
