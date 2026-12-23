import assert from 'node:assert/strict';
export default {
  name: 'llamacpp-native-arch',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'Production llama.cpp provider detail, download meter, buttons and locale strings',
  notCovered: 'Real runtime replacement, GitHub release lookup and GPU detection; status comes from fixtures',
  cases: {
    default: { about: 'x64 llama.cpp on an ARM64 Windows machine offers the ARM64 build and keeps downloaded models' },
    installing: { about: 'Switching shows install progress and cancel instead of the prompt' },
    native: { about: 'A native runtime shows no switch prompt' },
  },
  async check(page, ui) {
    const description = await ui.t('settings.providers.llamacpp.nativeArch.description');
    const action = await ui.t('settings.providers.llamacpp.nativeArch.action');
    await page.getByPlaceholder('owner/model-GGUF').waitFor();
    if (ui.case === 'default') {
      await page.getByText(description, { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: action }).isEnabled(), true);
    } else if (ui.case === 'installing') {
      await page.getByText(description, { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: action }).count(), 0);
      await page.getByRole('button', { name: await ui.t('settings.providers.local.installCancel') }).waitFor();
    } else {
      assert.equal(await page.getByText(description, { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: action }).count(), 0);
    }
  },
};
