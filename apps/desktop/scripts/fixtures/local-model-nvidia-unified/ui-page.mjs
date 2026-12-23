import assert from 'node:assert/strict';
export default {
  name: 'local-model-nvidia-unified',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 900 },
  real: 'Production Ollama and llama.cpp provider details, shared recommendation logic, bundled local model catalog and locale strings',
  notCovered: 'Real nvidia-smi output, model loading, system-memory fallback behavior and generation speed; hardware comes from fixtures',
  cases: {
    default: { about: '128 GB N1X reporting 62.5 GiB default VRAM recommends within VRAM and states the basis' },
    'llamacpp-64': { about: 'Hypothetical 64 GB N1X with a 32 GB VRAM split marks larger models as borrowing system memory' },
    'ollama-128': { about: 'Ollama list on the 128 GB N1X shows the VRAM basis' },
    'ollama-64': { about: 'Ollama list on the hypothetical 64 GB split marks system-memory overflow instead of a memory error' },
  },
  async check(page, ui) {
    const overflow = (await ui.t('settings.providers.local.systemMemoryOverflow', { total: 64 })).split('（')[0].split(' (')[0];
    await page.getByText('NVIDIA RTX Spark N1X', { exact: false }).first().waitFor();
    if (ui.case.endsWith('64')) {
      if (ui.case.startsWith('ollama')) {
        await page.getByRole('textbox').first().fill('Nemotron');
      }
      await page.getByText(overflow, { exact: false }).first().waitFor();
    } else {
      assert.equal(await page.getByText(overflow, { exact: false }).count(), 0);
    }
  },
};
