import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkIncludes, parseMaestroFlow } from '../../scripts/lib/maestro-contract.mjs';

const name = 'message_selection.yaml';
const source = readFileSync('e2e/maestro/' + name, 'utf8');
const commands = parseMaestroFlow(name, source);
const start = commands.findIndex((step: { longPressOn?: unknown }) => step.longPressOn);
const [press, wait, tap] = commands.slice(start, start + 3);
const parse = (...steps: unknown[]) => parseMaestroFlow(name, 'appId: ${APP_ID}\n---\n' + JSON.stringify(steps));

describe('Maestro selection contract', () => {
  it('accepts the native Copy menu with scalar and multiline selectors', () => {
    expect(parse(press, wait, tap)).toHaveLength(3);
    expect(parse(press, { extendedWaitUntil: { visible: 'Copy' } }, { tapOn: 'Copy' })).toHaveLength(3);
  });

  it.each([
    [press, tap, wait],
    [press, wait],
    [{ longPressOn: { id: 'message.textSelectionModal' } }, wait, tap],
    [press, { extendedWaitUntil: { visible: { text: 'Copy', optional: true } } }, tap],
    [press, wait, { tapOn: { text: 'Copy', when: { platform: 'iOS' } } }],
    [press, wait, { tapOn: { text: 'Copy', optional: true } }],
    [press, wait, { tapOn: 'Copy link' }],
  ])('rejects changed or bypassed steps %#', (...steps) => {
    expect(() => parse(...steps)).toThrow('mandatory markdown');
  });

  it('checks file references inside conditional commands', () => {
    const nested = [{ runFlow: { commands: [{ runFlow: { file: 'child.yaml' } }] } }];
    expect(() => checkIncludes(name, nested, [])).toThrow('child.yaml');
    expect(() => checkIncludes(name, nested, ['child.yaml'])).not.toThrow();
  });

  it('uses the Chinese iOS system menu instead of a message toolbar copy button', () => {
    const localized = 'message_selection_ios_zh.yaml';
    const content = readFileSync('e2e/maestro/' + localized, 'utf8');
    expect(() => parseMaestroFlow(localized, content)).not.toThrow();
    expect(() => parseMaestroFlow(localized, content.replaceAll('拷贝', '复制'))).toThrow('mandatory markdown');
  });
});
