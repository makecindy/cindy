import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import composer from '../companion-composer/ui-page.mjs';

const path = new URL('../../../src/renderer/features/cc-agent/NewMakerDraftRoute.tsx', import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const guards = [];
function visit(node) {
  if (ts.isIfStatement(node)) {
    const expression = node.expression.getText(source);
    if (expression.includes('modelGroupAtSend') && expression.includes('isExcludedDraftFallback(')) guards.push(expression);
  }
  ts.forEachChild(node, visit);
}
visit(source);
assert.equal(guards.length, 1);
const browserGuard = `({ providers, sendBaseRoute, modelGroupRoute, isExcludedDraftFallback, catalogDeviceId = null }) => {
  const modelGroupAtSend = true;
  const routedTo = modelGroupRoute.outcome === 'routed' ? modelGroupRoute.route : null;
  const effectiveRemoteHostId = null;
  const modelGroupOwner = null;
  return (${guards[0]});
}`;

export default {
  name: 'model-groups-draft-fallback',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 420 },
  real: 'Production ChatInput, smart-route picker and draft fallback guard from NewMakerDraftRoute',
  notCovered: 'Full application task creation, provider billing, credentials and model replies. A synthetic provider records where the draft would dispatch.',
  stubs: composer.stubs,
  cases: {
    default: { about: 'A different model on the same sole credits account cannot rescue the draft' },
    'different-provider': { about: 'An available model on another provider still accepts the draft', data: { different: true } },
    'explicit-account': { about: 'The existing explicit account exclusion still blocks the draft', data: { explicitAccount: true } },
    'opted-in': { about: 'An opted-in source still accepts the draft as credits fallback', data: { optedIn: true } },
    'remote-exhausted': { about: 'An exhausted same-account remote subscription cannot rescue the draft', data: { remote: true } },
    'remote-ready': { about: 'An ordinary same-account remote subscription with quota can route the draft', data: { remote: true, quotaReady: true } },
  },
  async check(page, ui) {
    await page.evaluate(`window.checkDraftFallback = ${browserGuard}`);
    const editor = page.locator('.ProseMirror[contenteditable="true"]');
    await editor.fill('Fixture message');
    await page.getByRole('button', { name: await ui.t('newChat.sendButton.send'), exact: true }).click();
    const unavailable = ui.data.explicitAccount || ui.case === 'remote-exhausted' || ui.case === 'default' && ui.role !== 'before';
    const expected = unavailable ? await ui.t('newChat.modelSelector.source.emptyTitle')
      : ui.data.different ? 'spare' : ui.data.optedIn ? 'openai · creditsFallback' : ui.data.remote ? 'openai · only' : 'openai';
    const outcome = page.getByTestId('draft-routing-outcome');
    await outcome.getByText(expected, { exact: true }).waitFor();
    if (unavailable) assert.equal(await editor.textContent(), 'Fixture message');
    await ui.capture('draft-submit');
  },
};
