export default {
  name: 'web-search-settings',
  entry: './fixture.tsx',
  viewport: { width: 900, height: 560 },
  real: 'LinkOpenSection, WebSearchEngineRow, shared Select/Input/Button, DefaultOverrideControls and the shared web-search template validation',
  notCovered: 'Main-process persistence, IPC authorization and the native context menu; covered by web-search-settings-store, selectionContextMenu and WebSearchEngineRow unit tests',
  cases: {
    default: { about: 'Bing preset by default; no custom address field' },
    custom: { about: 'A saved custom search address, marked customized with a restore action' },
  },
  async check(page, ui) {
    if (ui.case !== 'default') return;
    const card = page.locator('#settings-web-search-engine');
    await card.waitFor();
    // Choose Custom: the address field appears, nothing is saved until it passes validation.
    await card.getByRole('combobox').click();
    await page.getByRole('option', { name: await ui.t('settings.webSearch.options.custom'), exact: true }).click();
    const input = page.getByRole('textbox', { name: await ui.t('settings.webSearch.custom.ariaLabel'), exact: true });
    await input.waitFor();
    await ui.capture('custom-empty', { locator: card });
    await input.fill('javascript:alert(1)//%s');
    await page.getByRole('button', { name: await ui.t('settings.webSearch.custom.save'), exact: true }).click();
    await page.getByText(await ui.t('settings.webSearch.custom.errors.unsupported-protocol'), { exact: true }).waitFor();
    await ui.capture('custom-invalid', { locator: card });
    await input.fill('https://duckduckgo.com/?q=%s');
    await page.getByRole('button', { name: await ui.t('settings.webSearch.custom.save'), exact: true }).click();
    await page.getByRole('button', { name: await ui.t('settings.defaults.restore'), exact: true }).waitFor();
    await ui.capture('custom-saved', { locator: card });
  },
};
