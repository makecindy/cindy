export default {
  name: 'model-speed',
  entry: './model-speed-fixture.tsx',
  viewport: { width: 360, height: 500 },
  real: 'ModelConfigFlyout, EffortQuickMenu (slider + speed row), SpeedIcon, themes and translations',
  notCovered: 'Account entitlement, live model requests, database persistence and native mobile controls',
  cases: {
    default: { about: 'GPT-6 Astra: catalog reasoning levels and Ultrafast speed' },
    sol: { about: 'GPT-6.1 Sol: catalog reasoning levels and Ultrafast speed' },
    'third-party-speed': { about: '#13496: a supplier declaration leaves the Standard/Fast toggle available' },
    'remote-context': { about: '#9501: remote 1M is not replaced by local same-model 272K' },
  },
  async check(page, ui) {
    // Speed is a labelled segmented row under the reasoning slider: Standard / Fast (/ Ultrafast).
    const speedOption = async (mode) => page.getByRole('radiogroup', { name: await ui.t('newChat.modelSelector.speed.label'), exact: true })
      .getByRole('radio', { name: await ui.t(`newChat.modelSelector.speed.${mode}`), exact: true });
    const pick = async (mode) => {
      const option = await speedOption(mode);
      await option.click();
      await page.waitForFunction((node) => node.getAttribute('aria-checked') === 'true', await option.elementHandle());
    };
    if (ui.case === 'third-party-speed') {
      const standard = await speedOption('standard');
      await standard.waitFor();
      if (await standard.getAttribute('aria-checked') !== 'true') throw Error('Expected Standard initially');
      if (await (await speedOption('ultrafast')).count() !== 0) throw Error('A Fast-only model must not offer Ultrafast');
      await pick('fast');
      await ui.capture('fast');
      await pick('standard');
      return;
    }
    if (ui.case === 'remote-context') {
      const expected = await ui.t('newChat.modelSelector.meta.context', { value: '1M' });
      if (!(await page.locator('main').innerText()).includes(expected)) {
        throw new Error('Remote context window was replaced by local metadata');
      }
      await ui.capture('remote-context');
      return;
    }
    await (await speedOption('ultrafast')).waitFor();
    await ui.capture('speed-menu');
    await pick('standard');
    await pick('fast');
    await pick('ultrafast');
    const slider = page.getByRole('slider');
    await slider.focus();
    await slider.press('End');
    if (await slider.getAttribute('aria-valuetext') !== 'Ultra') throw new Error('Catalog Ultra reasoning level was lost');
    await page.mouse.click(8, 8);
    await slider.hover();
    await ui.capture('ultra-reasoning');
  },
};
