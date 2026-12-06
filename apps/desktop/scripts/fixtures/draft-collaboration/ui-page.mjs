import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import composer from '../companion-composer/ui-page.mjs';

const routePath = 'apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx';
const engine = {
  key: 'fixture-antigravity:agy', providerId: 'acp-plugin:fixture-antigravity:agy',
  ghostId: 'fixture-antigravity', harnessId: 'agy', name: 'Antigravity',
  availability: { state: 'available' },
  models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: [], defaultEffort: null }],
  permissionModes: [{ id: 'default', displayName: 'Default' }], defaultPermissionMode: 'default',
};
const active = { providerId: engine.providerId, modelId: 'gemini-4-neon' };

// Execute the route's actual JSX prop, rather than duplicating its visibility/policy
// conditions. Only its JSON-safe display result crosses into the browser fixture.
function collaboration(sourceText, { enabled = false, policy = {}, plugin = true } = {}) {
  const source = ts.createSourceFile(routePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const expressions = [];
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'ChatInput') {
      for (const prop of node.attributes.properties) {
        if (ts.isJsxAttribute(prop) && prop.name.getText(source) === 'collaboration'
          && prop.initializer && ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
          expressions.push(prop.initializer.expression.getText(source));
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(expressions.length, 1, 'The draft must have one ChatInput collaboration contract');
  const code = ts.transpileModule(`(${expressions[0]})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const control = runInNewContext(code, {
    collabPolicyEligible: true, activePluginEngine: plugin ? { engine, modelId: active.modelId } : null,
    effectiveCollab: { enabled, worker: 'codex' }, collabPolicy: { enabled: true, ...policy },
    patchCollab() {}, setCreateWorkerOpen() {}, t: key => key,
  });
  return control ? JSON.parse(JSON.stringify(control)) : null;
}

const current = readFileSync(new URL('../../../src/renderer/features/cc-agent/NewMakerDraftRoute.tsx', import.meta.url), 'utf8');
const data = (options = {}, source = current) => ({
  draftContract: true, headerNewTask: true, showRuntimeControls: true,
  draftCollaboration: collaboration(source, options),
  draftPicker: options.plugin === false ? null : { engines: [engine], active },
});
const stubs = { ...composer.stubs };
delete stubs['src/renderer/components/new-chat/ExtraDirsButton'];
delete stubs['src/renderer/components/new-chat/AtMentionPanel'];
const cases = {
  default: { about: '#15848: Antigravity draft exposes the real collaboration menu and requests Worker configuration', data: data() },
  enabled: { about: 'The existing checked menu turns collaboration off', data: data({ enabled: true }) },
  loading: { about: 'Unready policy keeps the real collaboration item visible and disabled', data: data({ policy: { loading: true } }) },
  disabled: { about: 'Disabled policy retains its explanation', data: data({ policy: { enabled: false } }) },
  builtin: { about: 'The built-in Codex draft retains the same collaboration menu', data: data({ plugin: false }) },
};
// Optional, explicit old-source comparison; normal CI/main runs never depend on a
// hard-coded historical commit or require a deep Git checkout.
if (process.env.CINDY_DRAFT_UI_BASE_SHA) {
  assert.match(process.env.CINDY_DRAFT_UI_BASE_SHA, /^[a-f0-9]{40}$/i, 'The comparison requires an explicit commit SHA');
  const oldSource = execFileSync('git', ['show', `${process.env.CINDY_DRAFT_UI_BASE_SHA}:${routePath}`], { encoding: 'utf8' });
  cases.baseline = { about: `Original JSX contract at ${process.env.CINDY_DRAFT_UI_BASE_SHA}`, data: data({}, oldSource) };
}

export default {
  name: 'draft-collaboration', entry: '../companion-composer/companion-composer-fixture.tsx',
  viewport: { width: 760, height: 600 }, stubs, cases,
  real: 'ChatInput, ExtraDirsButton, MorphPopover, AtMentionPanel and the actual NewMakerDraftRoute collaboration JSX expression; original themes/translations',
  notCovered: 'Full draft-route lifecycle, discovery/authentication, the Worker configuration form, ACP process/protocol, real team creation and Worker reports. Catalog and confirmed Worker configuration are synthetic ports; no model or team is started.',
  async check(page, ui) {
    const label = await ui.t('newChat.collaboration.modeLabel');
    const control = ui.data.draftCollaboration;
    const reason = control?.disabledReason ? await ui.t(control.disabledReason) : null;
    const trigger = page.getByRole('button', { name: await ui.t('extraDirs.menuAria'), exact: true });
    async function menuItem() {
      if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
      const panel = page.getByRole('group', { name: await ui.t('extraDirs.menuAria'), exact: true });
      await panel.waitFor();
      return panel.getByRole('menuitemcheckbox', { name: reason ? `${label}: ${reason}` : label, exact: true });
    }
    const item = await menuItem();
    if (!control) {
      assert.equal(await item.count(), 0, 'Old plugin draft omitted the collaboration checkbox');
      await ui.capture('menu');
      return;
    }
    await item.waitFor();
    assert.equal(await item.getAttribute('aria-checked'), String(control.enabled));
    assert.equal(await item.getAttribute('aria-disabled'), control.disabled ? 'true' : null);
    if (reason) {
      assert.equal(await item.getAttribute('aria-label'), `${label}: ${reason}`);
      await item.locator('..').hover();
      await page.getByRole('tooltip').filter({ hasText: reason }).waitFor();
    }
    await ui.capture('menu');
    if (!control.disabled) {
      await item.click();
      assert.equal(await page.getByTestId('draft-worker-config-requests').textContent(), control.enabled ? '0' : '1');
      assert.equal(await (await menuItem()).getAttribute('aria-checked'), String(!control.enabled));
      await ui.capture('toggled');
    }
    assert.equal(await page.getByTestId('sent').textContent(), '', 'Menu interaction must never dispatch a model message');
  },
};
