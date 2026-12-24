export default {
  name: 'model-categories',
  entry: './model-categories-fixture.tsx',
  viewport: { width: 760, height: 900 },
  real: 'UnifiedModelList, shared mode classification, management filters/groups and localized labels',
  notCovered: 'Live catalog delivery and Decisions API execution; all models are fixture data',
  cases: {
    'managed-media': { about: 'An enterprise media-only directory shows its discounted unit price without personal switches' },
    default: { about: 'Decision, rerank, OCR and image editing alongside image, video and speech models' },
    'two-axes': { about: 'Chat models have a picker-visibility switch and a 已隐藏 group; function-type models have one enable switch and stay in place when off' },
  },
  async check(page, ui) {
    if (ui.case === 'managed-media') {
      await page.getByText('Seedream-Image-v5.5', { exact: true }).waitFor();
      if (await page.getByText(await ui.t('settings.providers.models.capabilityGroupHint')).count())
        throw new Error('Managed media incorrectly describes personal visibility controls');
      if (await page.getByRole('switch').count()) throw new Error('Managed media is read-only');
      if (await page.getByText(/8[.,]00/).count() !== 6) throw new Error('Missing discounted media prices');
      await ui.capture('managed-media');
      return;
    }
    for (const name of ['Jev', 'Reranker', 'Document OCR', 'Image Editor', 'Seedream']) {
      await page.getByText(name, { exact: true }).first().waitFor();
    }
    for (const name of ['Jev', 'Reranker']) {
      const toggle = page.getByRole('switch', { name, exact: true });
      await toggle.waitFor();
      if (!await toggle.isEnabled()) throw new Error(`${name} switch is unavailable`);
      const before = await toggle.getAttribute('aria-checked');
      for (const checked of [before === 'true' ? 'false' : 'true', before]) {
        await toggle.click();
        await page.waitForFunction(({ name, checked }) =>
          Array.from(document.querySelectorAll('[role="switch"]')).find(node =>
            node.getAttribute('aria-label') === name)?.getAttribute('aria-checked') === checked,
        { name, checked });
      }
    }
    if (ui.case === 'two-axes') {
      const reranker = page.getByRole('switch', { name: 'Reranker', exact: true });
      await reranker.click();
      await page.waitForFunction(() => Array.from(document.querySelectorAll('[role="switch"]'))
        .find(node => node.getAttribute('aria-label') === 'Reranker')?.getAttribute('aria-checked') === 'false');
      await page.getByText(await ui.t('settings.providers.models.hiddenGroup'), { exact: true }).waitFor();
      await ui.capture('two-axes');
      return;
    }
    await ui.capture('categories');
  },
};
