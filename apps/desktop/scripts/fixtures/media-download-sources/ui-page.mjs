import assert from 'node:assert/strict';

const P = 'settings.mediaDownloadSources';
const SAVED = ['images-example.com', 'video-example.net'];

export default {
  name: 'media-download-sources',
  entry: './fixture.tsx',
  viewport: { width: 800, height: 420 },
  real: 'MediaDownloadSourcesSection, shared domain validation, settings rows, Input, Button, themes and translations',
  notCovered: 'Settings page navigation, IPC and file persistence, and the download confirmation card (covered by unit tests)',
  cases: {
    default: { about: 'Add a domain from a pasted link, see why an IP address is refused, then remove a domain', data: { hosts: SAVED } },
    empty: { about: 'No trusted domain yet', data: {} },
    unavailable: { about: 'The list cannot be loaded', data: { unavailable: true } },
    narrow: { about: 'Copy, field and long domains fit a 360px column', data: { hosts: [...SAVED, 'a-rather-long-domain-name-for-generated-media-example.org'], narrow: true }, viewport: { width: 400, height: 620 } },
  },
  async check(page, ui) {
    if (ui.case === 'unavailable') {
      assert.equal(await page.getByRole('button', { name: await ui.t(`${P}.retry`), exact: true }).count(), 1);
      return;
    }
    const field = page.getByLabel(await ui.t(`${P}.inputLabel`), { exact: true });
    const add = page.getByRole('button', { name: await ui.t(`${P}.add`), exact: true });
    assert.equal(await add.isDisabled(), true);
    if (ui.case !== 'default') return;
    await field.fill('127.0.0.1');
    await add.click();
    await page.getByRole('alert').waitFor();
    await ui.capture('invalid');
    await field.fill('https://new-example.org/result.png?sig=1');
    await add.click();
    await page.getByText('new-example.org', { exact: true }).waitFor();
    assert.equal(await field.inputValue(), '');
    await ui.capture('added');
    await page.getByRole('button', { name: (await ui.t(`${P}.removeHost`)).replace('{{host}}', SAVED[0]), exact: true }).click();
    await page.getByText(SAVED[0], { exact: true }).waitFor({ state: 'detached' });
  },
};
