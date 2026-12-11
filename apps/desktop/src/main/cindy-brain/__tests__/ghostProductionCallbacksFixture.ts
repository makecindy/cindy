import { inspectMarketCommit, sourceArchiveOptions } from '../pluginSourceReplacementCore.js';
import { inspectLocalPluginInstall, inspectLocalPluginUpdate } from '../localPluginPackageCore.js';
import { stopRuntimeForUpdate, trackUpdateRelease } from '../pluginUpdateRecoveryCore.js';
import { getGhostGrantConfirmBridge } from '../ghostGrantConfirmBridge.js';
import { assertConfirmedGhostUninstallOwner } from '../confirmedGhostUninstall.js';
import { ghostUninstallPackageOptions, runGhostUninstall, runGhostUninstallInApprovalLock } from '../ghostUninstallCore.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { PluginLifecycleInvalidated, PluginRetirement } from '../pluginRetirement.js';
import fs from 'node:fs';
import ts from 'typescript';
import { assertGhostEngineInterruptionConsent, verifyGhostPackageApproval } from '../ghostInstallConsent.js';
import { setPluginEnabled } from '../pluginEnableService.js';
import { createGhostExecutionPipe } from '../executionPipe.js';
import { setTaskChangeListener } from '../../localDb/taskEvents.js';
import { ghostInstallTargetContext, resolveForgeInstallTarget } from '../ghostInstallTarget.js';
import { ghostInstallApprovalToken } from '../../../shared/ghost.js';
import { isReusableSavedSecret } from '../../../shared/pluginAccountReuse.js';
import { withPluginSchedulerApproval } from '../pluginSchedulerApproval.js';
import { clearStalePluginPageActivityOnKeyChange } from '../pluginSessionInstallationKey.js';
import {
  parsePluginStoragePart,
  parsePluginInstallRelId,
  isValidPluginInstallRelId,
  pluginInstallStoragePart,
  findInstalledGhostForDeliveryTarget,
  LOCAL_PLUGIN_NAMESPACE,
  isOrganizationPluginNamespace,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
  isPluginInstanceKey,
  resolvePluginInstanceQuery,
} from '../../../shared/pluginIdentity.js';
import {
  availableGhostsIn,
  findGhostForInstanceIdIn,
  findGhostTargetForInstanceIdIn,
  isGhostAvailableForSessionIn,
  listAvailableGhostsFrom,
  listInstalledGhostsForOwner,
} from '../ghostAvailability.js';
import { createTrustedBundledIdMatcher } from '../builtinGhostProvisioner.js';

const productionIdentityDeps = {
  inspectLocalPluginInstall, inspectLocalPluginUpdate, inspectMarketCommit, sourceArchiveOptions,
  stopRuntimeForUpdate,
  trackUpdateRelease,
  assertConfirmedGhostUninstallOwner,
  ghostUninstallPackageOptions,
  runGhostUninstall,
  runGhostUninstallInApprovalLock,
  throwIpcError,
  isHostClientMode: () => false,
  notifyHostRosterChanged: () => {},
  ghostInstallApprovalToken,
  isReusableSavedSecret,
  withPluginSchedulerApproval,
  desktopPluginHostToolReaders: {},
  requestPluginHostToolCall: async () => ({ isError: true, content: [{ type: 'text', text: '{"ok":false,"errorCode":"HOST_NOT_READY"}' }] }),
  createGhostExecutionPipe,
  setTaskChangeListener,
  setPluginEnabled,
  parsePluginStoragePart,
  parsePluginInstallRelId,
  isValidPluginInstallRelId,
  pluginInstallStoragePart,
  findInstalledGhostForDeliveryTarget,
  LOCAL_PLUGIN_NAMESPACE,
  isOrganizationPluginNamespace,
  assertGhostEngineInterruptionConsent,
  verifyGhostPackageApproval,
  ghostInstallTargetContext,
  resolveForgeInstallTarget,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
  isPluginInstanceKey,
  resolvePluginInstanceQuery,
  availableGhostsIn,
  findGhostForInstanceIdIn,
  findGhostTargetForInstanceIdIn,
  isGhostAvailableForSessionIn,
  listAvailableGhostsFrom,
  listInstalledGhostsForOwner,
  createTrustedBundledIdMatcher,
  libraryRestartRequiredReason: (): string | null => null,
  clearStalePluginPageActivityOnKeyChange,
  getPluginSessionCleanupKey: (): string | undefined => undefined,
  getPluginSessionInstallationKey: (): string | undefined => undefined,
  pluginPageActivityCleaner: null as ((pluginId: string, sourceKey: string) => Promise<void>) | null,
  setRuntimePluginDefaultsFrom: (): void => {},
  invalidatePluginUsageEnabledSample: (): void => {},
  captureManagedPluginOperation: () => undefined,
  inFlightHostToolCalls: new Map<string, number>(),
  hostToolPollGuardSingleton: null as { clearPlugin: (id: string) => void; clear: () => void } | null,
  getHostToolPollGuard: () => ({
    pace: async () => ({ paced: false, delayMs: 0, suppressInfoLog: false, isIdlePoll: false }),
    clearPlugin: () => {},
    clear: () => {},
  }),
  getGhostIdleReaper: () => ({
    onRuntimeStateChanged: () => {},
    reset: () => {},
    dispose: () => {},
  }),
  noteGhostRuntimeActivity: (): void => {},
  noteGhostAutonomousActivity: (): void => {},
  noteGhostInteractiveActivity: (): void => {},
  getGhostConfirmDialogBridge: () => null,
  getGhostGrantConfirmBridge,
  mobilePluginPages: null,
};

function instanceLookupDeps(deps: Record<string, unknown>): Record<string, unknown> {
  const owner = deps.getActiveDataOwnerPushStamp as (() => unknown) | undefined;
  const gate = new PluginRetirement({ identity: () => ({ owner: JSON.stringify(owner?.() ?? 'fixture'), revision: 'fixture' }),
    invalidate() {}, revoke: async () => {} });
  const result: Record<string, unknown> = { pluginRetirement: gate, retirement: gate, PluginLifecycleInvalidated };
  if (deps.findGhostForInstanceId && !deps.findGhostHostToolTargetForInstanceId) {
    result.findGhostHostToolTargetForInstanceId = deps.findGhostForInstanceId;
  }
  const availableGhosts = deps.availableGhosts as (() => Array<Parameters<typeof installedGhostStoragePart>[0]>) | undefined;
  if (!availableGhosts) return result;
  return {
    ...result,
    isAppSessionBoundaryPending: () => false,
    isGhostAvailableForActiveSession: () => true,
    getGhostManager: () => ({
      findInstalledInstance: (key: string) =>
        availableGhosts().find((ghost) => installedGhostStoragePart(ghost) === key),
    }),
  };
}

const source = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);

export function createGhostProductionCallbacks<Result>(options: {
  source?: URL;
  functions?: string[];
  variables?: string[];
  callbacks?: Record<string, readonly [callee: string, channel?: string]>;
  initialize?: string;
  transformCallback?: (source: string) => string;
}): (deps: Record<string, unknown>) => Result {
  const productionAst = options.source
    ? ts.createSourceFile(options.source.pathname, fs.readFileSync(options.source, 'utf8'), ts.ScriptTarget.Latest, true)
    : ast;
  const { functions = [], variables = [], callbacks = {} } = options;
  const names = [...functions, ...variables, ...Object.keys(callbacks)];
  if (new Set(names).size !== names.length) throw new Error('Duplicate production export names');
  const declarations = new Map<string, string>();
  const record = (name: string, declaration: string) => {
    if (declarations.has(name)) throw new Error('Duplicate production declaration: ' + name);
    declarations.set(name, declaration);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && functions.includes(node.name.text)) {
      record(node.name.text, node.getText(productionAst).replace(/^export /, ''));
    }
    if (ts.isVariableDeclaration(node) && variables.includes(node.name.getText(productionAst))) {
      record(node.name.getText(productionAst), 'const ' + node.getText(productionAst) + ';');
    }
    if (ts.isCallExpression(node)) {
      for (const [name, [callee, channel]] of Object.entries(callbacks)) {
        if (node.expression.getText(productionAst) !== callee) continue;
        const firstArgument = node.arguments[0];
        if (channel !== undefined && (!firstArgument || !ts.isStringLiteral(firstArgument) ||
            firstArgument.text !== channel)) continue;
        const callback = node.arguments[channel === undefined ? 0 : 1];
        if (!callback) throw new Error('Production callback missing: ' + name);
        const text = callback.getText(productionAst);
        record(name, 'const ' + name + ' = ' + (options.transformCallback?.(text) ?? text) + ';');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(productionAst);
  const missing = names.filter((name) => !declarations.has(name));
  if (missing.length) throw new Error('Production declarations missing: ' + missing.join(', '));
  const compiled = ts.transpileModule(
    (options.initialize ?? '') + '\n' + [...declarations.values()].join('\n'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  return (deps) => {
    const merged = { ...productionIdentityDeps, ...instanceLookupDeps(deps), ...deps };
    return new Function(
      'deps', 'const {' + Object.keys(merged).filter(name => !names.includes(name)).join(',') + '} = deps;' + compiled +
        ';return {' + names.join(',') + '};',
    )(merged) as Result;
  };
}
