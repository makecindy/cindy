export default {
  name: 'model-advanced', entry:'./model-advanced-fixture.tsx',
  viewport:{width:1000,height:800},
  real:'ModelAdvancedDrawer, ModelPriceOverrideDialog, buildUnionRows, bundled per-engine reasoning metadata, preference writes, themes and translations',
  notCovered:'Account entitlement, live model calls and persistent quote storage; quote API, host context result and speed availability use fixtures',
  cases:{
    'byok-upstream':{about:'An upstream-locked BYOK model shows the eligibility requirement in place of plugin settings'},
    'byok-bound':{about:'BYOK model with a built-in engine and an available enterprise-bound plugin engine'},
    'byok-plugin-only-list':{about:'Plugin-only BYOK list facts, discount and the shared model access switch'},
    'byok-plugin-only':{about:'Plugin-only BYOK model with an unavailable local engine and a settings action'},
    pricing:{about:'Inline API price editing through the unchanged quote API'},
    'pricing-narrow':{about:'Inline API prices at phone width', viewport:{width:320,height:800}},
    'pricing-switch':{about:'The model dialog holds its geometry while the next harness quote is pending', viewport:{width:1200,height:1200}},
    'custom-reasoning':{about:'Custom model without declared reasoning levels offers automatic, two manual presets and omission'},
    'ollama-context':{about:'A context override on a local Ollama endpoint says the server window is not enlarged'},
    'image-unknown':{about:'Undeclared image input: two explicit choices, no default'},
    'image-unsupported':{about:'Unsupported catalog default restores inheritance'},
    'image-mixed':{about:'Different engine defaults require an explicit common choice'},
    'image-inherited':{about:'Mixed override provenance with the same effective image capability'},
    default:{about:'GPT-6 Astra with Codex Ultrafast entitlement'},
    'claude-400k':{about:'Claude Opus 4.6 defaults to 400K with 400K / 700K / 1M quick presets'},
    'gpt-presets':{about:'GPT-6 Astra defaults to 272K with 272K / 525K / 1.05M quick presets and single-line current caption'},
    narrow:{about:'Model compaction at phone width', viewport:{width:320,height:800}},
    sol:{about:'GPT-6.1 Sol with Codex Ultrafast entitlement'},
    'legacy-sol':{about:'GPT-6 Sol reasoning metadata'},
    unavailable:{about:'Account has not enabled Ultrafast'},
    'third-party-speed':{about:'#13496: supplier-declared Ultrafast unavailable on this Codex connection'},
    'owner-repair':{about:'Same-owner generation change recovers an in-flight image capability save'},
  },
  async check(page,ui) {
    if (ui.case === 'ollama-context') {
      const input = page.getByRole('textbox', { name: await ui.t('settings.providers.models.advanced.contextLimitAria') });
      await input.fill('32768');
      await input.blur();
      if (ui.role !== 'before') await page.getByText(await ui.t('settings.providers.models.advanced.contextLimitOllamaNote')).waitFor();
      return;
    }
    if (ui.case === 'custom-reasoning') {
      if (ui.role === 'before') return;
      await page.getByText(await ui.t('settings.providers.models.advanced.reasoningUnknownHint')).waitFor();
      const trigger = page.getByRole('combobox', { name: await ui.t('newChat.modelSelector.effortLabel'), exact: true });
      await trigger.click();
      await page.getByRole('option', { name: await ui.t('settings.providers.models.advanced.reasoningOmit') }).waitFor();
      if (await page.getByRole('option').count() !== 4) throw Error('Missing manual reasoning choices');
      await ui.capture('reasoning-options');
      await page.getByRole('option').nth(1).click();
      const defaults = page.getByText(await ui.t('settings.providers.models.advanced.defaultEffort'), { exact: true });
      await defaults.waitFor();
      await ui.capture('reasoning-enabled');
      await trigger.click();
      await page.getByRole('option', { name: await ui.t('settings.providers.connection.modelTypeAutomatic'), exact: true }).click();
      await defaults.waitFor({ state: 'hidden' });
      await page.getByText(await ui.t('settings.providers.models.advanced.reasoningUnknownHint')).waitFor();
      return;
    }
    if (ui.case === 'byok-plugin-only-list') {
      if (ui.role === 'before') return;
      const name = 'Sonnet 5.5 · Droid';
      const toggle = checked => page.getByRole('switch', { name, checked, exact: true });
      const configure = page.getByRole('button', { name: await ui.t('settings.providers.models.advanced.openAria', { name }), exact: true });
      const dialog = page.getByRole('dialog');
      const row = page.getByText(name, { exact: true }).locator('..');
      await row.locator('[data-discount-badge]').getByText('↓60%').waitFor();
      if (ui.viewport.width >= 960) {
        for (const [fact, value] of [
          ['context', '200,000'], ['input-price', '¥5.6'], ['output-price', '¥28'], ['effort', await ui.t('effortLevels.high')],
        ]) {
          await row.locator(`[data-model-fact="${fact}"]`).getByText(value, { exact: true }).waitFor();
        }
      }
      await toggle(true).click();
      await toggle(false).waitFor();
      await configure.click();
      await dialog.getByRole('button', { name: await ui.t('settings.providers.models.enableModel'), exact: true }).click();
      await toggle(true).waitFor();
      await configure.click();
      await dialog.getByRole('button', { name: await ui.t('settings.providers.models.disableModel'), exact: true }).click();
      await toggle(false).waitFor();
      await toggle(false).click();
      await toggle(true).waitFor();
      await page.mouse.move(0, 0);
      return;
    }
    if (ui.case.startsWith('byok-')) {
      const name = ['byok-plugin-only', 'byok-upstream'].includes(ui.case) ? 'Sonnet 5.5 · Droid' : 'Sonnet 5.5';
      await page.getByRole('button', { name: await ui.t('settings.providers.models.advanced.openAria', { name }) }).click();
      const dialog = page.getByRole('dialog');
      const row = dialog.getByRole('group', { name: 'Factory Droid', exact: true });
      await row.getByText(await ui.t('newChat.pluginEngines.byokEnterpriseManaged')).waitFor();
      if (ui.case === 'byok-upstream') {
        await row.getByText(await ui.t('newChat.modelSelector.upstreamApplication.pluginSettingsLocked')).waitFor();
        if (await dialog.getByRole('button', { name: await ui.t('pluginUi.settings'), exact: true }).count())
          throw new Error('A locked supplier cannot open plugin settings');
        await ui.capture('locked-engine-support');
        return;
      }
      await row.locator('img').waitFor();
      if (await row.getByRole('switch').count()) throw new Error('The enterprise plugin row must be read-only');
      if (ui.case === 'byok-plugin-only') {
        const settings = row.getByRole('button', { name: await ui.t('pluginUi.settings'), exact: true });
        await settings.waitFor();
        await row.getByText('Droid 尚未登录', { exact: false }).waitFor();
        const box = await settings.boundingBox();
        const width = await page.evaluate(() => window.innerWidth);
        if (!box || box.height < 36 || box.width < 36 || box.x < 0 || box.x + box.width > width)
          throw new Error('Plugin settings is too small or clipped');
        if (await dialog.getByRole('switch').count()) throw new Error('Plugin-only models have no built-in engine switches');
        for (const section of ['capability', 'pricing', 'identity'])
          await dialog.getByRole('heading', { name: await ui.t(`settings.providers.models.advanced.${section}`) }).waitFor();
        await dialog.getByText(/^¥1\s*\//).waitFor();
        await dialog.getByText(/^¥2\s*\//).waitFor();
        await dialog.getByRole('button', { name: await ui.t('settings.providers.models.disableModel') }).waitFor();
      } else {
        await dialog.getByRole('switch', { name: /Claude Code/ }).waitFor();
      }
      await ui.capture('engine-support');
      return;
    }
    if (ui.case === 'claude-400k' || ui.case === 'gpt-presets') {
      const presets = page.locator('[data-context-limit-presets]');
      await presets.waitFor();
      const section = presets.locator('xpath=ancestor::section[1]');
      await section.scrollIntoViewIfNeeded();
      await ui.capture(`${ui.case}-default`);
      await ui.capture(`${ui.case}-section-default`, { locator: section });
      const [first, mid, max] = ui.case === 'claude-400k'
        ? ['400000', '700000', '1000000']
        : ['272000', '525000', '1050000'];
      const btnDefault = page.locator(`[data-context-limit-preset="${first}"]`);
      const btnMid = page.locator(`[data-context-limit-preset="${mid}"]`);
      const btnMax = page.locator(`[data-context-limit-preset="${max}"]`);
      if (await btnDefault.getAttribute('aria-pressed') !== 'true') throw Error('Default preset is not active');
      if (await btnMid.count() !== 1 || await btnMax.count() !== 1) throw Error('Mid / Max presets missing');
      const contextInput = section.getByRole('textbox', { name: await ui.t('settings.providers.models.advanced.contextLimitAria') });
      await contextInput.fill('600000');
      await btnDefault.click();
      if (await contextInput.inputValue() !== first) throw Error('Default preset did not discard the pending input');
      await btnMax.click();
      await page.waitForFunction((target) => document.querySelector(`[data-context-limit-preset="${target}"]`)?.getAttribute('aria-pressed') === 'true', max);
      await ui.capture(`${ui.case}-section-max`, { locator: section });
      await btnDefault.click();
      await page.waitForFunction((target) => document.querySelector(`[data-context-limit-preset="${target}"]`)?.getAttribute('aria-pressed') === 'true', first);
      return;
    }
    if (ui.case === 'third-party-speed') {
      const speed = page.getByText(await ui.t('newChat.modelSelector.speed.ultrafast'), { exact: true });
      const row = speed.locator('..');
      await row.scrollIntoViewIfNeeded();
      await ui.capture('ultrafast-availability', { locator: row });
      if (ui.role === 'before') return;
      const expected = await ui.t('settings.providers.models.advanced.ultrafastDeclaredUnavailable');
      if (!(await row.textContent())?.includes(expected)) {
        throw Error('Model details do not explain the difference between the supplier declaration and availability');
      }
      return;
    }
    if (ui.case.startsWith('pricing')) {
      const price = page.getByRole('region', { name: await ui.t('settings.providers.models.advanced.pricing'), exact: true });
      const inputName = { name: await ui.t('settings.providers.models.priceOverride.input'), exact: true };
      const textInput = price.getByRole('textbox', inputName);
      const input = ui.role === 'before' ? textInput.or(price.getByRole('spinbutton', inputName)) : textInput;
      await input.waitFor();
      await page.waitForFunction(label => document.querySelector('input[aria-label="' + label + '"]')?.value === '1.2', await ui.t('settings.providers.models.priceOverride.input'));
      await price.scrollIntoViewIfNeeded();
      await ui.capture('pricing-initial', { locator: price });
      if (ui.case === 'pricing-switch') {
        const dialog = page.getByRole('dialog');
        const current = price.getByRole('radio', { checked: true });
        const next = price.getByRole('radio', { checked: false }).first();
        const nextName = await next.textContent();
        await next.scrollIntoViewIfNeeded();
        const before = await dialog.boundingBox();
        await next.click();
        await price.locator('[data-model-price-input]:disabled').first().waitFor();
        const pending = await dialog.boundingBox();
        if (!before || !pending || before.y !== pending.y || before.height !== pending.height) {
          throw new Error('The dialog resized while waiting for the harness quote');
        }
        if (await current.textContent() === nextName || await input.inputValue() !== '1.2') {
          throw new Error('The selected harness and its quote changed before the new quote loaded');
        }
        await ui.capture('pricing-switch-pending', { locator: price });
        await ui.emit('priceLoadFinished');
        await price.getByRole('radio', { name: nextName, checked: true }).waitFor();
        if (await input.inputValue() !== '2.4' || await input.isDisabled()) {
          throw new Error('The new quote did not replace the previous harness quote');
        }
        await ui.capture('pricing-switch-ready', { locator: price });
        return;
      }
      await input.fill('-1');
      await price.getByRole('heading', { name: await ui.t('settings.providers.models.advanced.pricing'), exact: true }).first().click();
      if (await input.inputValue() !== '1.2') throw Error('Invalid price was not restored');
      await input.fill('0');
      await page.keyboard.press('Enter');
      if (await input.inputValue() !== '0') throw Error('Enter submitted the inline field');
      await page.keyboard.press('Escape');
      const reset = price.getByRole('button', { name: await ui.t('settings.providers.models.priceOverride.resetShort'), exact: true });
      await reset.click();
      if (await input.inputValue() !== '1.2') throw Error('Reset did not restore the reference quote');
      await ui.capture('pricing-reset', { locator: price });
      return;
    }
    const ultra=page.getByRole('radio',{name:await ui.t('effortLevels.ultra'),exact:true});
    await ultra.waitFor();
    const clipped=await ultra.evaluate(el=>{
      const group=el.closest('[role=radiogroup]');
      const box=el.getBoundingClientRect(), bounds=group.getBoundingClientRect();
      return box.left<bounds.left || box.right>bounds.right || group.scrollWidth>group.clientWidth+1;
    });
    await ui.capture('initial');
    if(clipped) throw Error('Reasoning options are clipped or require horizontal scrolling');
    await ultra.click();
    if(await ultra.getAttribute('aria-checked')!=='true') throw Error('Ultra default was not saved');
    const speed = page.getByText(await ui.t('newChat.modelSelector.speed.ultrafast'), {exact:true});
    const capability = await speed.locator('..').textContent();
    const expected = ['unavailable', 'legacy-sol'].includes(ui.case) ? 'unsupported' : 'supported';
    if (!capability?.includes(await ui.t(`settings.providers.models.advanced.${expected}`))) {
      throw Error('Ultrafast capability does not match the account');
    }
    await ui.capture('ultra-selected');
    const imageInput = page.getByRole('combobox', { name: await ui.t('settings.providers.models.advanced.imageInput'), exact: true });
    const knownDefault = !['image-unknown', 'image-mixed', 'image-inherited'].includes(ui.case);
    if (ui.case === 'image-inherited' && !(await imageInput.textContent()).includes(await ui.t('settings.providers.models.advanced.supported'))) throw Error('Mixed override provenance must show its common effective capability');
    const defaultSupported = ui.case !== 'image-unsupported';
    const label = async supported => {
      const value = await ui.t('settings.providers.models.advanced.' + (supported ? 'supported' : 'unsupported'));
      return knownDefault && supported === defaultSupported
        ? await ui.t('settings.providers.models.advanced.imageInputDefault', { value }) : value;
    };
    await imageInput.scrollIntoViewIfNeeded();
    await imageInput.click();
    if (await page.locator('[role=option]:not([data-disabled])').count() !== 2) throw Error('Image input must have exactly two choices');
    await ui.capture('image-input-options');
    await page.getByRole('option', { name: await label(false), exact: true }).click();
    if (ui.case === 'owner-repair') {
      if (!(await imageInput.isDisabled())) throw Error('In-flight image save should disable the control');
      await page.evaluate(() => window.__uiPage.emit('authChanged', {}));
      await page.waitForFunction(label => {
        const button = [...document.querySelectorAll('[role=combobox]')].find(el => el.getAttribute('aria-label') === label);
        return button && !button.disabled;
      }, await ui.t('settings.providers.models.advanced.imageInput'));
      await ui.capture('image-input-owner-recovered');
    }
    if (!(await imageInput.textContent()).includes(await ui.t('settings.providers.models.advanced.unsupported'))) throw Error('Explicit image input false was not shown');
    await imageInput.click();
    await page.getByRole('option', { name: await label(true), exact: true }).click();
    if (!(await imageInput.textContent()).includes(await ui.t('settings.providers.models.advanced.supported'))) throw Error('Image input true was not shown');
    await imageInput.click();
    await ui.capture('image-input-selected');
    await page.keyboard.press('Escape');
    const compaction = page.locator('[data-model-compaction]');
    await compaction.locator('summary').click();
    const thumb = compaction.getByRole('slider');
    await thumb.focus();
    await ui.capture('compaction-slider');
    for (let step = 0; step < 10; step += 1) {
      const before = await thumb.getAttribute('aria-valuenow');
      await thumb.press('ArrowLeft');
      await page.waitForFunction(
        (prev) => document.querySelector('[data-model-compaction] [role="slider"]')?.getAttribute('aria-valuenow') !== prev,
        before,
      );
    }
    await page.waitForFunction(() => document.querySelector('[data-model-compaction] span.tabular-nums')?.textContent?.trim() === '80%');
    await compaction.scrollIntoViewIfNeeded();
    await ui.capture('model-compaction');
    await ui.capture('model-compaction-closeup', { locator: compaction });
    await compaction.getByRole('button', { name: await ui.t('settings.providers.models.advanced.compaction.restoreAria'), exact: true }).click();
    const nativeValue = await ui.t('settings.providers.models.advanced.compaction.nativeValue');
    await page.waitForFunction((text) => document.querySelector('[data-model-compaction] span.tabular-nums')?.textContent?.trim() === text, nativeValue);
    await compaction.scrollIntoViewIfNeeded();
    await ui.capture('default-compaction');
    await ui.capture('default-compaction-closeup', { locator: compaction });
    const grip = await thumb.boundingBox();
    const track = await compaction.locator('.cindy-slider').boundingBox();
    const y = grip.y + grip.height / 2;
    await page.mouse.move(grip.x + grip.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width / 2, y, { steps: 4 });
    await page.mouse.move(track.x + (track.width * 40) / 45, y, { steps: 4 });
    await page.mouse.up();
    await compaction.getByText(await ui.t('settings.defaults.customizedBadge'), { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-model-compaction] span.tabular-nums')?.textContent?.trim() === '90%');
    await ui.capture('returned-compaction-closeup', { locator: compaction });
  },
};
