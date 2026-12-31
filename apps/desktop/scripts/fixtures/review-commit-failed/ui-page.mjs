import assert from 'node:assert/strict';
import companion from '../companion-composer/ui-page.mjs';

const checkOutput = [
  '\u001b[36m[STARTED]\u001b[39m Preparing checks...',
  '[COMPLETED] Preparing checks...',
  '> demo-shop@1.0.0 lint',
  '> eslint src',
  '',
  '/work/demo-shop/src/cart.ts',
  "  12:22  \u001b[31merror\u001b[39m  'sum' is not defined  no-undef",
  '',
  '✖ 1 problem (1 error, 0 warnings)',
  'DEMO_API_TOKEN=demo-placeholder-value',
  'pre-commit check failed (code 1)',
].join('\n');

export default {
  name: 'review-commit-failed',
  entry: './fixture.tsx',
  viewport: { width: 980, height: 620 },
  real: 'ReviewTabBody commit menu, failure notice, ToastContainer, prompt building, composer draft store and ChatInput',
  notCovered: 'Git commit and hook execution (covered by commitOps.git-integration), Agent turn',
  stubs: companion.stubs,
  cases: {
    default: {
      about: 'A long check failure can be handed to the composer without sending it',
      data: { code: 'COMMIT_FAILED', output: checkOutput },
    },
    'switch-task': {
      about: 'A late rejection shows only a background notice and preserves the next session’s draft',
      viewport: { width: 1240, height: 720 },
      data: {
        code: 'COMMIT_FAILED',
        output: Array.from({ length: 60 }, (_, i) => `Cart check ${i + 1} failed`).join('\n'),
        draft: 'Check inventory changes',
      },
    },
    'with-draft': {
      about: 'A short hook message stays visible and handing it over keeps the existing draft',
      data: {
        code: 'COMMIT_FAILED',
        output: 'Commit message must start with a type, such as fix or feat',
        draft: 'Keep this unfinished note',
      },
    },
    blocked: {
      about: 'A commit refused before Git runs offers no Agent action',
      data: { code: 'PRECONDITION_FAILED', output: 'there are no staged changes to commit' },
    },
  },
  async check(page, ui) {
    const review = page.getByTestId('review');
    const composer = page.getByTestId('composer').locator('[contenteditable="true"]');
    await composer.waitFor();
    await review
      .getByRole('button', { name: await ui.t('rightSidebar.review.topAction.label'), exact: true })
      .click();
    const message = page.getByPlaceholder(await ui.t('rightSidebar.review.commit.placeholder'));
    await message.fill('update cart total');
    await page
      .getByRole('menuitem', { name: await ui.t('rightSidebar.review.commit.submit') })
      .first()
      .click();
    const failed = review.getByText(await ui.t('rightSidebar.review.commit.failedTitle'), { exact: true });
    const handOff = review.getByRole('button', {
      name: await ui.t('rightSidebar.review.commit.askAgentFix'),
      exact: true,
    });
    if (ui.case === 'switch-task') {
      if (await message.count()) await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Switch session' }).click();
      const toast = page.locator('[data-toast-id]');
      await toast.waitFor();
      await review.getByText('feature/inventory', { exact: true }).waitFor();
      await composer.getByText('Check inventory changes').waitFor();
      await ui.capture('background');
      assert.equal(await handOff.count(), 0);
      assert.equal(await failed.count(), 0);
      assert.equal(await composer.innerText(), 'Check inventory changes');
      if (ui.role === 'after') {
        assert.equal(await toast.innerText(), await ui.t('rightSidebar.review.commit.backgroundFailed'));
        assert.doesNotMatch(await page.locator('body').innerText(), /Cart check/);
      }
      return;
    }
    if (ui.case === 'blocked') {
      await review.getByText('there are no staged changes to commit').waitFor();
      assert.equal(await handOff.count(), 0);
      await ui.capture('blocked');
      return;
    }
    await failed.waitFor();
    if (await message.count()) await page.keyboard.press('Escape');
    await message.waitFor({ state: 'detached' });
    if (ui.case === 'with-draft') {
      await review.getByText('Commit message must start with a type', { exact: false }).waitFor();
    }
    await ui.capture('failed');
    await handOff.click();
    await handOff.waitFor({ state: 'detached' });
    const promptStart = (await ui.t('rightSidebar.review.commit.agentPrompt')).split('\n')[0];
    await composer.getByText(promptStart, { exact: false }).waitFor();
    const text = await composer.innerText();
    if (ui.case === 'with-draft') {
      assert.ok(text.indexOf('Keep this unfinished note') < text.indexOf(promptStart));
      assert.match(text, /Commit message must start with a type/);
    } else {
      assert.match(text, /'sum' is not defined/);
      assert.doesNotMatch(text, /STARTED|COMPLETED|demo-placeholder-value|\u001b/);
    }
    assert.equal(await page.locator('body').getAttribute('data-sent'), null);
    await failed.waitFor();
    await ui.capture('handed-off');
  },
};
