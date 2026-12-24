import assert from 'node:assert/strict';

export default {
  name: 'shared-task-retention', entry: './fixture.tsx', viewport: { width: 400, height: 256 },
  real: 'Per-task retention controls, input validation, theme and translations',
  notCovered: 'Host availability, network requests and persistence',
  cases: {
    default: { about: 'Retain members for 30 minutes' },
    permanent: { about: 'Retain members indefinitely and disable duration editing' },
  },
  async check(page) {
    assert.equal(await page.getByRole('checkbox').isChecked(), await page.getByRole('spinbutton').isDisabled());
    assert.equal(await page.getByRole('spinbutton').inputValue(), '30');
  },
};
