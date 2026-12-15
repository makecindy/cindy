import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../');

describe('custom auxiliary chain does not hit the session agent', () => {
  it('Help only allows the session oneShot fallback for the automatic chain', () => {
    const source = readFileSync(path.join(root, 'maker-ipc/helpOperationsCore.ts'), 'utf8');
    expect(source.match(/await askOnce\(/g)?.length).toBe(2);
    expect(source).toContain('const chain = ports.readAuxiliaryChain();');
    expect(source.match(/chain\.source === 'auto'/g)?.length).toBe(1);
    expect(source).not.toContain('isAuxiliaryModelCustomized');
    expect(source).toContain('await ports.maker.oneShot(target.agentKind, prompt');
    expect(source).toContain('const ownerScopeKey = ports.readOwnerScopeKey();');
    expect(source).toContain('const auxiliaryChainSnapshot = ports.readAuxiliaryChain().snapshot;');
    expect(source).toContain('&& ports.readOwnerScopeKey() === scopeKey');
    expect(source).toContain('&& ports.readAuxiliaryChain().snapshot === chainSnapshot;');
    expect(source).toContain('beforeDispatch: async () => isCurrent(),');
    expect(source).toContain('beforeDispatch: beforeSessionAgentDispatch');
    expect(source).toContain('await ports.isAgentOneShotRouteDisabled(target.agentKind');
  });

  it('pinned-card summaries skip agent oneShot when the auxiliary list is customized', () => {
    const source = readFileSync(path.join(root, 'sessionTaskSummaryCore.ts'), 'utf8');
    expect(source).toContain('const chain = ports.readAuxiliaryChain();');
    expect(source).toContain("chain.source !== 'auto' ||");
    expect(source).not.toContain('isAuxiliaryModelCustomized');
    expect(source).toContain('await ports.oneShot(agentKind, prompt');
    expect(source).toContain('const isCurrent = () => isScopeCurrent(scope, chain.snapshot);');
    expect(source).toContain('const beforeSessionAgentDispatch = async (route?: { model?: string }) =>');
    expect(source).toContain('beforeDispatch: beforeSessionAgentDispatch');
    expect(source).toContain('ports.isAgentOneShotRouteDisabled(agentKind, route?.model)');
    const disabledCheck = source.indexOf('ports.isAgentOneShotRouteDisabled(agentKind, route?.model)');
    const ownerRecheck = source.indexOf('return isCurrent();', disabledCheck);
    expect(ownerRecheck).toBeGreaterThan(disabledCheck);
  });

  it('voice refinement pins the effective auxiliary chain for the whole run', () => {
    const source = readFileSync(path.join(root, 'voice-input/index.ts'), 'utf8');
    expect(source).toContain('const auxiliaryChainSnapshot = getEffectiveAuxiliaryModelChainSnapshot();');
    expect(source.match(/assertVoiceInputOwnerScopeCurrent\(ownerScopeKey, auxiliaryChainSnapshot\)/g)?.length).toBe(3);
    expect(source).toMatch(/beforeDispatch:\s*\(\)\s*=>\s*\{\s*if\s*\(admission\.cancelled\)\s*throw new Error\('voice input cancelled'\);\s*if\s*\(hybridAsr\?\.getStatus\(\)\.cloudFailed\)\s*throw new Error\('cloud voice service unavailable'\);\s*assertVoiceInputOwnerScopeCurrent\(ownerScopeKey\);\s*\}/);
  });

  it('dictionary learning uses the same owner and chain dispatch guard', () => {
    const source = readFileSync(path.join(root, 'voice-input/index.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(source).toContain(`const advisorClient = new DictionaryLearningTextModelClient(
      (prompt, requestOptions) => requestUtilityText(getMaker(), prompt, requestOptions),
      () => assertVoiceInputOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot),
    );`);
    expect(source).toContain(`const result = await advisor.advise(adviceInput);
    assertVoiceInputOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot);
    const recordResult = voiceInputDataStore.recordDictionaryLearningActions(result.actions);`);
  });
});
