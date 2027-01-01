import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(__dirname, '../../../../../..');
const hostSrc = path.join(repo, 'apps/host/src');
const hostAgent = path.join(hostSrc, 'agent');
const desktopMain = path.join(repo, 'apps/desktop/src/main');
const desktopIndex = path.join(desktopMain, 'maker-host/index.ts');
const piHostFile = path.join(desktopMain, 'maker-host/pi-host.ts');
const read = (file: string) => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');

function between(source: string, from: string, to: string, keepBlank = false): string {
  const start = source.indexOf(from);
  assert.ok(start >= 0, from);
  const end = source.indexOf(to, start);
  assert.ok(end > start, to);
  return source.slice(start, end).split('\n').map(line => line.trim())
    .filter(line => (keepBlank || line) && !line.startsWith('//')).join('\n');
}

function call(source: string, start: string): string {
  const at = source.indexOf(start);
  assert.ok(at >= 0, `${start} not found`);
  let depth = 0;
  let end = at;
  for (let i = at + start.length - 1; i < source.length; i++) {
    if ('({['.includes(source[i])) depth += 1;
    if (')}]'.includes(source[i])) depth -= 1;
    if (depth === 0) { end = i + 1; break; }
  }
  return source.slice(at, end).replace(/\/\/[^\n]*/g, '').replace(/\s+/g, '').replace(/,([)\]}])/g, '$1');
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
  return node;
}

function staticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (!ts.isComputedPropertyName(name)) return null;
  const key = unwrapExpression(name.expression);
  return ts.isStringLiteral(key) || ts.isNumericLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key) ? key.text : null;
}

function mayWriteProperty(prop: ts.ObjectLiteralElementLike, name: string): boolean {
  if (ts.isSpreadAssignment(prop)) {
    const source = unwrapExpression(prop.expression);
    return !ts.isObjectLiteralExpression(source) || source.properties.some(entry => mayWriteProperty(entry, name));
  }
  const key = prop.name && staticPropertyName(prop.name);
  return key == null || key === name;
}

function replyScopeWiringProblem(source: string): string | null {
  const tree = ts.createSourceFile('main.ts', source, ts.ScriptTarget.Latest, true);
  const imported = (module: string, name: string) => {
    for (const statement of tree.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
        || statement.moduleSpecifier.text !== module) continue;
      const bindings = statement.importClause?.namedBindings;
      const element = bindings && ts.isNamedImports(bindings)
        ? bindings.elements.find(item => (item.propertyName ?? item.name).text === name) : undefined;
      if (element) return element.name.text;
    }
    return null;
  };
  const constants = new Map<string, ts.Expression>();
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const)) {
      constants.set(node.name.text, node.initializer);
    }
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const resolve = (node: ts.Expression): ts.Expression => {
    for (const seen = new Set<string>(); ;) {
      node = unwrapExpression(node);
      if (ts.isIdentifier(node) && constants.has(node.text) && !seen.has(node.text)) {
        seen.add(node.text);
        node = constants.get(node.text)!;
      } else return node;
    }
  };
  const callTo = (node: ts.Expression, name: string | null): node is ts.CallExpression =>
    !!name && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
  const registry = imported('./assembly/manifest.js', 'createHostReplyScopes');
  const context = imported('./assembly/context.js', 'createHostAssemblyContext');
  const routes = calls.filter(call => callTo(call, 'createSkillhubHostIpcRoute'));
  if (routes.length !== 1) return `expected one Host IPC route, found ${routes.length}`;
  const deps = routes[0].arguments[0] && resolve(routes[0].arguments[0]);
  if (!deps || !ts.isObjectLiteralExpression(deps)) return 'the route deps are not an object literal';
  const property = (name: string) => deps.properties.filter(prop => prop.name && staticPropertyName(prop.name) === name);
  const scopes = property('captureReplyScope');
  if (scopes.length !== 1) return `expected one captureReplyScope, found ${scopes.length}`;
  const [scopeProp] = scopes;
  const scope = ts.isShorthandPropertyAssignment(scopeProp) ? resolve(scopeProp.name)
    : ts.isPropertyAssignment(scopeProp) ? resolve(scopeProp.initializer) : null;
  if (!scope || !callTo(scope, registry) || scope.arguments.length !== 1) {
    return 'captureReplyScope is not createHostReplyScopes(<assembly context>) alone';
  }
  if (deps.properties.slice(deps.properties.indexOf(scopeProp) + 1).some(prop => mayWriteProperty(prop, 'captureReplyScope'))) {
    return 'a later route dependency may override captureReplyScope';
  }
  const [bindings] = property('bindings');
  const bindingsCall = bindings && ts.isPropertyAssignment(bindings) ? resolve(bindings.initializer) : null;
  if (!bindingsCall || !callTo(bindingsCall, 'createHostIpcBindings') || bindingsCall.arguments.length !== 2) {
    return 'the route bindings do not receive the assembly context';
  }
  const ctx = resolve(scope.arguments[0]);
  if (ctx !== resolve(bindingsCall.arguments[1])) return 'the reply scopes use another context than the manifest families';
  if (!callTo(ctx, context)) return 'the assembly context is not built by createHostAssemblyContext';
  return null;
}

it('checks account-scoped plugin reads before any other window dispatch', () => {
  const dispatch = between(read(path.join(desktopMain, 'bootstrap-electron.ts')), 'const routed = registerHostIpcProxies({', 'admit: {');
  expect(dispatch.replace(/\s+/g, '')).toContain('asyncinvoke(event,entry,args,document){if(isAccountScopedPluginRead(entry.channel)){'
    + 'returndeliverPluginRead(document.signal,()=>isAppSessionBoundaryPending()||authManager.getAuthState().ownerBoundaryPending'
    + '?null:projectWindowOwnerStamp(),()=>ipcProxy.invoke(entry,args,document));}');
});

it('gates every legacy-only provider share registration on the one cutover flag and uses the cutover nowhere else', () => {
  const entry = read(path.join(desktopMain, 'bootstrap-electron.ts'));
  expect(entry.split('\n').map(line => line.trim()).filter(line => /\bproviderShare\./.test(line))).toEqual([
    'if (providerShare.handles(entry.channel)) {',
    'return providerShare.proxy.invoke(event, entry.channel, args, document, wireArgs => ipcProxy.invoke(entry, wireArgs, document));',
    'if (providerShare.windows.route(channel, payload, ownerStamp)) return;',
    'registerProviderShareIpc({ hostClientMode, legacyRetired: providerShare.legacyRetired });',
    'if (!providerShare.legacyRetired) {',
    "if (process.platform === 'darwin' && !providerShare.legacyRetired) wakeReceivedShareRefresh(() => !getPowerSleepTime().suspended && net.isOnline());",
    "if (!providerShare.legacyRetired) onQuit('provider-share-usage', flushProviderShareUsageStore, 'post-async');",
  ]);
  for (const call of ['configureSharedImageAccess({', 'configureRemoteDecisionsAccess(', 'configureRemoteUtilityTextAccess(', "onQuit('provider-share-usage'", 'wakeReceivedShareRefresh(() =>']) {
    expect(entry.split(call).length - 1, call).toBe(1);
  }
  const block = between(entry, '  if (!providerShare.legacyRetired) {\n', '\n  }\n');
  expect(block).toContain('configureSharedImageAccess({');
  expect(block).toContain('configureRemoteDecisionsAccess(');
  expect(block).toContain('configureRemoteUtilityTextAccess(');
});

it('gates every legacy-only provider group registration on the one cutover flag and uses the cutover nowhere else', () => {
  const entry = read(path.join(desktopMain, 'bootstrap-electron.ts'));
  expect(entry.split('createProviderGroupDesktopCutover(').length - 1).toBe(1);
  expect(entry.split('\n').map(line => line.trim()).filter(line => /\bproviderGroup\./.test(line))).toEqual([
    'if (providerGroup.receivePush(channel, payload, ownerStamp)) return;',
    'if (!providerGroup.hostOwnsGroups) registerProviderGroupIpc({ reshare: providerGroupReshare });',
    "registerProviderGroupRemoteHandler(providerGroup.remoteHandlerOptions(() => providerGroupReshare.kick('group')));",
    'if (!providerGroup.hostOwnsGroups) registerProviderGroupReshare();',
  ]);
  for (const call of ['registerProviderGroupIpc(', 'registerProviderGroupRemoteHandler(', 'registerProviderGroupReshare(']) {
    expect(entry.split(call).length - 1, call).toBe(1);
  }
  const pgDir = path.join(desktopMain, 'provider-group');
  const cutoverDesktop = read(path.join(pgDir, 'providerGroupCutover.desktop.ts'));
  expect(cutoverDesktop).not.toMatch(/providerShare(?:RosterSave|WindowPush|WindowDispatch|HostProxy|Cutover)/);
  expect(cutoverDesktop).toContain('canDeliverHostGroupChangedToWindow(');
  const predicate = read(path.join(pgDir, 'hostOwnedGroup.desktop.ts'));
  expect(predicate).not.toMatch(/from ['"]electron['"]/);
  expect(predicate).toContain('isProviderGroupHostOwned(isHostClientMode(), HOST_IPC_ENTRIES)');

  const store = read(path.join(pgDir, 'store.ts'));
  const bindings = read(path.join(pgDir, 'bindings.desktop.ts'));
  const fastPolicy = read(path.join(pgDir, 'fastPolicyStore.ts'));
  const sessionPrefs = read(path.join(pgDir, 'sessionPrefs.ts'));
  const coolingStore = read(path.join(pgDir, 'coolingStore.ts'));
  const registration = read(path.join(pgDir, 'remoteRegistration.ts'));

  expect(store).toMatch(/hostOwnedGroupWrite\(isDesktopProviderGroupHostOwned/);
  for (const name of ['updateProviderGroup', 'completeProviderGroupBindingCleanup', 'completeProviderGroupReshareCleanup']) {
    expect(store, name).toMatch(new RegExp(`${name}\\b[^\\n]*groupWrite\\(`));
  }
  expect(store).toMatch(/writeProviderGroup = hostOwnedGroupWrite\(isDesktopProviderGroupHostOwned, desktopSubscriptionMutation\(view\.writeProviderGroup\)\)/);
  expect(bindings).toMatch(/hostOwnedGroupWrite\(isDesktopProviderGroupHostOwned/);
  for (const name of ['markProviderGroupReleased', 'pruneProviderGroupBindings']) {
    expect(bindings, name).toMatch(new RegExp(`${name}\\b[^\\n]*groupWrite\\(`));
  }
  expect(bindings).toMatch(/writeProviderGroupBinding = hostOwnedGroupWrite\(isDesktopProviderGroupHostOwned, desktopSubscriptionMutation\(bindings\.writeProviderGroupBinding\)\)/);
  expect(fastPolicy).toMatch(/hostOwnedGroupWrite\(hostOwned,/);
  expect(fastPolicy.match(/barred\(createOverrideSettingsFile</g)?.length).toBe(2);
  expect(fastPolicy.match(/\}\), hostOwned\);/g)?.length).toBe(2);
  expect(fastPolicy).toMatch(/hostOwned:\s*isDesktopProviderGroupHostOwned/);
  expect(sessionPrefs).toMatch(/const updateAtomically = hostOwnedGroupWrite\(\s*isDesktopProviderGroupHostOwned,/);
  expect(coolingStore).toMatch(/export const writeProviderGroupCooling = hostOwnedGroupWrite\(\s*isDesktopProviderGroupHostOwned,/);
  expect(read(path.join(pgDir, 'runtime.ts'))).toMatch(/writeCooling:\s*\(value,\s*recovered\)\s*=>\s*\{\s*void writeProviderGroupCooling\(value,\s*undefined,\s*recovered\)\.catch\(/);
  expect(registration).toMatch(/rebalanceDecision:\s*hostOwnedGroupWrite\(isDesktopProviderGroupHostOwned,/);
  expect(registration).toMatch(/rebalancePreference:\s*hostOwnedGroupWrite\(isDesktopProviderGroupHostOwned,/);
  for (const kept of [
    'replaceReportedUsage:',
    "raw.action === 'receive-share'",
    'handleProviderManagementRequest(raw, options)',
    'continuity.handle(controller, raw)',
  ]) {
    expect(registration, kept).toContain(kept);
  }
});

it('wires cindy-media:chat-attachments-clear in host proxy while keeping embedded handler intact', () => {
  const bootstrap = read(path.join(desktopMain, 'bootstrap-electron.ts'));
  const proxyStart = bootstrap.indexOf('const routed = registerHostIpcProxies({');
  const proxyEnd = bootstrap.indexOf('claimProxiedChannels(ipcMain,', proxyStart);
  assert.ok(proxyStart > 0 && proxyEnd > proxyStart);
  const proxyBlock = bootstrap.slice(proxyStart, proxyEnd);
  expect(proxyBlock).toContain("if (entry.channel === 'cindy-media:chat-attachments-clear')");
  expect(proxyBlock).toContain('runHostChatAttachmentsClear(args, {');
  expect(proxyBlock).toContain('projectWindowOwnerStamp()');
  expect(proxyBlock).toContain('ipcProxy.invoke(entry, [], document)');
  expect(proxyBlock).not.toContain('getActiveAppSession().dataOwnerId');
  const embeddedStart = bootstrap.indexOf("ipcMain.handle('cindy-media:chat-attachments-clear'");
  expect(embeddedStart).toBeGreaterThan(proxyEnd);
});

describe('Host owner-scoped desktop events', () => {
  it('forwards active owner events only outside account transitions', () => {
    const bootstrap = read(path.join(desktopMain, 'bootstrap-electron.ts'));
    expect(bootstrap).toMatch(
      /if \(isHostActiveOwnerPush\(channel\)\) \{\s*if \(!authManager\.getAuthState\(\)\.ownerBoundaryPending\) deliverPluginPush\(channel, payload, ownerStamp\);\s*return;/,
    );
  });
});

describe('remote text production wiring', () => {
  it('passes the explicit local model entry to Desktop remote hosting', () => {
    const install = call(read(desktopIndex), 'installRemoteAgentHost(');
    expect(install).toMatch(/getTextGenerator:\(\)=>requestExplicitUtilityText[,}]/);
  });

  it('resolves the current Host one-shot port when remote hosting requests it', () => {
    const hosting = call(read(path.join(hostSrc, 'main.ts')), 'createHostBuiltinRemoteHosting(');
    expect(hosting).toMatch(/getOneShot:\(\)=>agentGraph\?\.autoReview\.oneShot[,}]/);
    expect(hosting).toContain('holdGeneration:inputQueue.profileHoldGeneration');
    expect(hosting).toContain('assertAccepting:()=>maintenance.assertAccepting()');
    expect(hosting).toContain('assertWritable:assertHostIpcWritable');
  });
});

describe('remote reserve production wiring', () => {
  it('lets Desktop and Host load the model catalog before giving up on a saved reserve', () => {
    expect(call(read(desktopIndex), 'installRemoteAgentHost(')).toMatch(/refreshModelCatalog:\(\)=>refreshAutoModelGroupRoutes\(\)[,}]/);
    expect(call(read(path.join(hostSrc, 'main.ts')), 'createHostBuiltinRemoteHosting('))
      .toContain('requireInheritedReserve:id=>requireInheritedAutoReservePercent(id,()=>hostModelGroups.refresh())');
  });
});

describe('Host main.ts wiring', () => {
  it('resumes interrupted invitations only after credentials and chat connections are attached', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    const at = (text: string) => {
      const index = main.indexOf(text);
      assert.ok(index >= 0 && main.indexOf(text, index + 1) < 0, text);
      return index;
    };
    const attached = at('\n  completeLiveStartup({ credentials,');
    assert.ok(at('\n  productionOwner = startHostProductionOwnerWithLocalGroupRooms(') < attached);
    assert.ok(at('\n  resumeCompanionInvitations();\n}') > attached);
  });

  it('leaves worktree reconciliation to the profile monitor after input release', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    const monitor = call(main, 'createHostProfileCoexistenceMonitor(');
    const input = call(monitor, 'input:createHostProfileHoldInput(');
    const holdInput = between(read(path.join(hostAgent, 'profile-coexistence.ts')),
      'export function createHostProfileHoldInput(', 'export function createHostProfileCoexistenceMonitor(');
    assert.match(input, /releaseDesktopHold/);
    assert.doesNotMatch(input, /reconcileForCurrentOwner/);
    assert.doesNotMatch(holdInput, /reconcileForCurrentOwner/);
    assert.match(monitor, /reconcileWorktreesAfterRelease:\(\)=>hostWorktreeProvisioning\?\.reconcileForCurrentOwner\(\)/);
  });

  it('builds the desktop and Host plugin controls from the same factory', () => {
    const desktop = read(path.join(desktopMain, 'cindy-brain/runtimePluginHost.desktop.ts'));
    const host = read(path.join(hostSrc, 'plugins/runtime.ts'));
    assert.match(desktop, /import \{ createRuntimePluginHost, [^\n]+ from '\.\/runtimePluginHostCore\.js'/);
    assert.match(host, /import \{ createRuntimePluginHost, [^\n]+ from '\.\.\/\.\.\/\.\.\/desktop\/src\/main\/cindy-brain\/runtimePluginHostCore\.js'/);
    assert.match(desktop, /return createRuntimePluginHost\(/);
    assert.match(host, /const taskPlugins = createRuntimePluginHost\(/);
  });

  it('runs Host video settlement recovery on the plugin runtime lifecycle and restarts it when model access changes', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    const runtime = read(path.join(hostSrc, 'plugins/runtime.ts'));
    assert.ok(main.includes('listProviders.noteCredentialStatus(status);\n      plugins?.noteModelAccessChanged();'));
    assert.equal(main.split('settlement.st').length - 1, 0, 'main.ts leaves the settlement lifecycle to the plugin runtime');
    for (const point of [
      'desktopPause = pause;\n    options.cindyVideos?.settlement.stop();',
      'taskOrigins.reset(true);\n        options.cindyVideos?.settlement.start();',
      'async function dispose() {\n    closed = true;\n    options.cindyVideos?.settlement.stop();',
      'options.cindyVideos?.settlement.start();\n  return {\n',
      'if (!closed && !desktopPause && !restoring) options.cindyVideos?.settlement.start();',
    ]) assert.ok(runtime.includes(point), point);
    const teardown = main.slice(main.indexOf('const stopPlugins = plugins?.close();'));
    assert.ok(teardown.indexOf('const stopPlugins = plugins?.close();') < teardown.indexOf('closeStorage?.()'), 'plugin dispose stops settlement before storage closes');
  });

  it('registers platform providers once through the shared Host tools list', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    assert.equal(main.split('hostTools.providers.push(...platformTools.providers);').length - 1, 1);
    const registration = call(main, 'pluginGateway.prepareMcpProviders(');
    assert.equal(registration.split('...hostTools.providers').length - 1, 1);
    assert.equal(registration.includes('platformTools.providers'), false);
  });

  it('begins every owner boundary through runOwnerBoundary, before its teardown', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    const shutdown = read(path.join(hostSrc, 'finish-host-shutdown.ts'));
    assert.equal(main.split('runOwnerBoundary(ownerBoundary, {').length - 1, 2);
    assert.equal(shutdown.split('runOwnerBoundary(boundary, {').length - 1, 1);
    assert.equal(main.split('ownerBoundary.begin()').length - 1, 1, 'the only direct begin is the HTTP logout dep');
    const logout = main.slice(main.indexOf('  logout: async () => {'), main.indexOf('  listSessions: async'));
    const logoutBoundary = logout.indexOf('runOwnerBoundary(ownerBoundary, {');
    assert.ok(logoutBoundary > 0);
    assert.ok(logout.indexOf('await beginHostOwnerHandoff()') > 0 && logout.indexOf('await beginHostOwnerHandoff()') < logoutBoundary);
    for (const teardown of ['disposeOwnerRuntime', 'logoutHostSession(', 'withCrossProcessLock(']) {
      assert.ok(logout.indexOf(teardown) > logoutBoundary, `${teardown} runs inside the logout boundary`);
    }
    assert.ok(logout.indexOf('dispose: disposeOwnerRuntime') < logout.indexOf('afterDispose:'), 'sign out after dispose');
    assert.ok(logout.indexOf('logoutHostSession(') > logout.indexOf('afterDispose:'));
    const invalidate = main.slice(main.indexOf('function invalidateHostSession('), main.indexOf('const serverApi = '));
    const invalidateBoundary = invalidate.indexOf('runOwnerBoundary(ownerBoundary, {');
    assert.ok(invalidateBoundary > 0);
    for (const teardown of ['beginHostOwnerHandoff()', 'pauseOwnerRequests()', 'interactionBroker.dispose()', 'disposeOwnerRuntime']) {
      assert.ok(invalidate.indexOf(teardown) > invalidateBoundary, `${teardown} runs inside the invalidation boundary`);
    }
    const stop = main.slice(main.indexOf('const runDrain = (owner: HostStopOwner): Promise<void> => {'), main.indexOf('const hostStop = wireHostWindowsShutdown('));
    const stopWiring = call(main, 'wireHostWindowsShutdown(');
    assert.ok(stopWiring.includes(',runDrain,') || stopWiring.includes('{runDrain,') || stopWiring.includes(',runDrain}'));
    const stopBoundary = call(stop, 'finishHostShutdown(');
    assert.ok(stopBoundary.startsWith('finishHostShutdown(ownerBoundary,server,{'));
    assert.ok(stopBoundary.includes('handoff:()=>beginHostOwnerHandoff()'));
    const prepare = call(stopBoundary, 'prepare:asyncerrors=>{');
    assert.ok(stop.indexOf('const remoteDesktopClosed = hostRemoteDesktop?.close(remoteDesktopCloseLimitMsForStop(owner));') < stop.indexOf('finishHostShutdown('));
    assert.ok(prepare.includes('constsettled=awaitPromise.allSettled([startup,remoteDesktopClosed,'), 'a clean exit waits for remote desktop to finish writing');
    assert.ok(prepare.includes("errors.push(...settled.filter(result=>result.status==='rejected').map(result=>result.reason));"));
    const dispose = call(stopBoundary, 'dispose:async()=>{');
    const reap = dispose.indexOf('reapCodexToolTreesSync();');
    const closing = dispose.indexOf('for(constcloseof[disposeOwnerRuntime,providerShareCutover.close,providerGroupCutover.close]){try{awaitclose();}');
    assert.ok(reap > 0 && closing > reap, 'the account runtime stops first, then sharing, then the group it runs on, all before the sign-out is committed');
    assert.equal(stopBoundary.split('disposeOwnerRuntime').length - 1, 1);
    const shutdownBoundary = call(shutdown, 'runOwnerBoundary(');
    assert.ok(shutdownBoundary.startsWith('runOwnerBoundary(boundary,{beforeDispose:async()=>{'));
    assert.ok(call(shutdownBoundary, 'beforeDispose:async()=>{').includes('server.stopAccepting(ports.handoff(),stopOptions)'));
    assert.ok(shutdownBoundary.endsWith('dispose:ports.dispose})'));
    const windowsShutdown = read(path.join(hostSrc, 'assembly/windows-shutdown.ts'));
    assert.ok(windowsShutdown.includes('shutdown: () => options.runDrain(owner),'));
    assert.ok(windowsShutdown.includes('return options.runDrain(WINDOWS_SHUTDOWN_OWNER);'));
    const handoff = main.slice(main.indexOf('async function beginHostOwnerHandoff('), main.indexOf('const reportSkillRecoveryError'));
    assert.match(handoff, /beginAppSessionBoundary\(\);[\s\S]*await withNativeSkillHandoff\(/);
    const server = read(path.join(hostSrc, 'server.mjs'));
    const httpLogout = server.slice(server.indexOf('  const logout = () => {'), server.indexOf('  const server = createServer('));
    assert.ok(httpLogout.indexOf('deps.beginOwnerBoundaryStop?.()') > 0);
    assert.ok(httpLogout.indexOf('deps.beginOwnerBoundaryStop?.()') < httpLogout.indexOf('deps.platformClient?.()?.close()'));
  });

  it('gives shared places back before the account boundary begins and before the device link is taken away', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    const handoff = main.slice(main.indexOf('async function beginHostOwnerHandoff('), main.indexOf('const reportSkillRecoveryError'));
    const handoffAfterReturn = call(handoff, 'withPlacesReturned(');
    assert.ok(handoffAfterReturn.startsWith("withPlacesReturned(agentGraph?.sharedModelTasks,'handoff',async()=>{"));
    assert.ok(handoffAfterReturn.includes('beginAppSessionBoundary();'));
    assert.equal(handoff.split('beginAppSessionBoundary(').length - 1, 1);
    const teardown = main.slice(main.indexOf('async function disposeOwnerRuntimeWithMaintenance('));
    const linkAfterReturn = call(teardown, 'withPlacesReturned(');
    assert.ok(linkAfterReturn.startsWith("withPlacesReturned(agentGraph?.sharedModelTasks,'close',async()=>{"));
    assert.ok(linkAfterReturn.includes('providerShareCutover.retire()'));
    assert.ok(linkAfterReturn.indexOf('providerShareCutover.retire()') < linkAfterReturn.indexOf('deviceLink=null;'));
    assert.ok(linkAfterReturn.includes('deviceLink=null;'));
    assert.ok(teardown.indexOf('withPlacesReturned(') < teardown.indexOf('deviceLink = null;'));
  });

  it('loads boot-env first and boot-settings right after it', () => {
    const imports = read(path.join(hostSrc, 'main.ts')).split('\n').filter(line => line.startsWith('import '));
    assert.deepEqual(imports.slice(0, 2), ["import './boot-env.js';", "import './boot-settings.js';"]);
    assert.equal(imports[2], "import './boot-cli.js';");
  });

  it('builds every Cindy auth client on hostAuthFetch', () => {
    for (const [file, count] of [['main.ts', 2], ['login-cli.mjs', 1]] as const) {
      const source = read(path.join(hostSrc, file));
      assert.equal(source.split('new CindyAuthClient(').length - 1, count, file);
      assert.equal(source.split('fetch: (input, init) => hostAuthFetch(input, init),').length - 1, count, file);
      assert.equal(source.includes('globalThis.fetch'), false, file);
    }
    const main = read(path.join(hostSrc, 'main.ts'));
    assert.ok(main.includes("import { resolveAccountUser as readHostAccountUser } from './auth/resolve-account-user.js';"));
    assert.match(main, /return readHostAccountUser\(\{[\s\S]*?\n    fetch: hostAuthFetch,\n  \}\);/);
    const account = read(path.join(hostSrc, 'auth/resolve-account-user.ts'));
    assert.equal(account.split('new runtime.CindyAuthClient(').length - 1, 1);
    assert.equal(account.split("fetch: (input, init) => options.fetch(input, init, init?.method === 'GET' ? onProfileDispatch : undefined),").length - 1, 1);
    assert.equal(account.includes('globalThis.fetch'), false);
    const helper = read(path.join(hostSrc, 'auth-fetch.mjs'));
    assert.ok(helper.includes('export const hostAuthFetch = hostOutbound.outboundFetch;'));
  });

  it('reads the macOS system proxy settings at startup, with the system scutil', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    assert.ok(main.includes("import { describeHostOutboundProxy, describeOutboundProxyLine, startHostSystemProxySettings, stopHostSystemProxySettings, useHostManualProxySettings } from './outbound-proxy.ts';\n"));
    assert.equal(main.split('startHostSystemProxySettings()').length - 1, 1);
    assert.ok(main.includes("let proxyWarmup = command === 'login' || command === 'pi' ? startProxy() : undefined;\nif (serving) useHostManualProxySettings();\n"));
    assert.ok(main.includes("\nif (managedPhase === 'preflight') {\n  profileOccupancy.release();\n  serviceLease.release();\n  process.exit(1);\n}\ncutoverSignal = profileOccupancy.signal;\nproxyWarmup = startProxy();\n"));
    assert.equal(main.split('startProxy()').length - 1, 2);
    const checks = ['.managedServe(', 'await captureCutoverStartup(', 'await startHostProfileCutover(', '\nproxyWarmup = startProxy();\n'].map(step => main.indexOf(step));
    assert.deepEqual(checks, checks.filter(at => at > 0).sort((a, b) => a - b));
    assert.ok(main.includes("} else if (command === 'login') {\n  try {\n    await proxyWarmup;\n    if (unattended) await assertUnattendedDesktopIdle(unattended);\n    await runLoginCommand(process.argv.slice(3));"));
    assert.ok(main.includes("} else if (command === 'pi') {\n  try {\n    await proxyWarmup;\n    const dataDir = resolveHostDataDir();"));
    assert.match(main, /const openSavedAccount = async \(\) => \{\n(?:    \/\/[^\n]*\n)*    await new Promise<void>\(resolve => setImmediate\(resolve\)\);\n    await proxyWarmup;\n    if \(shuttingDown\) return;\n    let owner = /);
    const rules = read(path.join(hostSrc, 'macos-system-proxy.ts'));
    assert.ok(rules.includes("const SCUTIL_PATH = '/usr/sbin/scutil';\n"));
    assert.equal(rules.split('execFile(').length - 1, 1);
    assert.ok(rules.includes("    execFile(SCUTIL_PATH, ['--proxy'], {\n"));
  });

  it('binds the runtime selection slots once at top level and cleans a deleted task', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    assert.equal(main.split('bindHostSessionRuntimeHooks(').length - 1, 1, 'one call');
    const bind = main.indexOf('\nbindHostSessionRuntimeHooks(runtimeSelection);\n');
    assert.ok(bind > main.indexOf('\nconst runtimeSelection = createHostRuntimeSelection({\n'), 'a top-level call after the runtime selection');
    const remove = main.slice(main.indexOf('  deleteSession: lockSessionRoute(async (sessionId: string) => {'));
    const body = remove.slice(0, remove.indexOf('\n  }),\n'));
    assert.ok(body.indexOf("cleanupSessionRuntimeForTerminalStatus(sessionId, 'deleted');") > body.indexOf('await sessionStorage.delete(sessionId);'));
  });

  it('attaches the Pi packages to the Maker and closes them on teardown', () => {
    assert.ok(read(path.join(hostAgent, 'runtime.ts')).includes('  piPackages.attachMaker(maker);\n'));
    assert.ok(read(path.join(hostSrc, 'main.ts')).includes('    await attempt(() => agentGraph?.piPackages.close());\n'));
  });

  it('reaps the Codex tool trees on exit only, before the Maker shutdown, and follows the cc-debug switch', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    const bootstrap = read(path.join(desktopMain, 'bootstrap-electron.ts'));
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.(ts|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) sources.push(file);
      }
    };
    walk(hostSrc);
    const callers = sources.filter(file => read(file).includes('reapCodexToolTreesSync('));
    assert.deepEqual(callers, [path.join(hostSrc, 'main.ts')]);
    assert.equal(main.split('reapCodexToolTreesSync(').length - 1, 1);
    const stop = main.slice(main.indexOf('const runDrain = (owner: HostStopOwner): Promise<void> => {'), main.indexOf('const hostStop = wireHostWindowsShutdown('));
    const stopWiring = call(main, 'wireHostWindowsShutdown(');
    assert.ok(stopWiring.includes(',runDrain,') || stopWiring.includes('{runDrain,') || stopWiring.includes(',runDrain}'));
    assert.ok(stop.includes('reapCodexToolTreesSync();'));
    const ownerStop = stop.indexOf('for (const close of [disposeOwnerRuntime,');
    assert.ok(ownerStop > 0 && stop.indexOf('reapCodexToolTreesSync();') < ownerStop);
    const dispose = main.slice(main.indexOf('async function disposeOwnerRuntime('));
    assert.equal(dispose.slice(0, dispose.indexOf('\n}\n')).includes('reapCodexToolTreesSync'), false);
    assert.match(bootstrap, /onQuit\(\s*'reap-codex-tool-trees',\s*\(\) => {\s*reapCodexToolTreesSync\(\);\s*},\s*'sync',\s*\);/);
    const tailer = "setCcDebugTailingEnabled(process.env.XDT_CC_DEBUG_NET === '1');";
    assert.ok(bootstrap.includes(tailer));
    assert.ok(main.indexOf(tailer) > main.indexOf("initLogger({ userDataDir: profileDir, isPackaged: true, logDir: path.join(profileDir, 'logs') });"));
  });

  it('gives the input queue the gateway key rejection entry', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    assert.ok(main.includes('  reportAgentCindyGatewayKeyRejected: () => modelAccess?.reportCurrentKeyRejected(),\n'));
  });

  it('sends the catalog writes and the unknown mark to the shared active catalog', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    assert.ok(main.includes('    setXdGatewayModels(models, options);\n'));
    assert.ok(main.includes('  markModelsUnknown: () => markXdGatewayModelAccessUnknown(),\n'));
    assert.ok(main.includes('  readModels: () => getXdGatewayModels(),\n'));
    assert.ok(main.includes('const parsed = parseModelsSyncPayload(payload);'));
  });

  it('gives Claude the MCP duplicate choices built from the plugin gateway reads', () => {
    const main = read(path.join(hostSrc, 'main.ts'));
    assert.ok(main.includes('ownerMcpDuplicates = createHostMcpDuplicateChoices(pluginGateway.customMcp,'));
    assert.ok(main.includes('resolveLocalMcpDuplicateChoices: ownerMcpDuplicates.resolveLocalMcpDuplicateChoices,'));
    assert.ok(main.includes('getMcpDuplicates: () => ownerMcpDuplicates,'));
    const desktop = read(desktopIndex);
    assert.ok(desktop.includes("import { resolveLocalMcpDuplicateChoices } from './mcp-duplicate-preferences.js';"));
    assert.ok(desktop.includes('    const claudeAgent = new ClaudeCodeAgent({\n      resolveLocalMcpDuplicateChoices,\n'));
  });

  it('hands every credential status the model access publishes to the provider catalog', () => {
    const access = call(read(path.join(hostSrc, 'main.ts')), 'modelAccess = createHostModelAccess(');
    const publish = access.slice(access.indexOf('publish:status=>'), access.indexOf(',onKeyChanged:'));
    assert.ok(publish.startsWith('publish:status=>{'), 'the publish callback');
    assert.ok(publish.includes("eventHub.publish({type:'plugin_push',channel:MODEL_ACCESS_STATUS_CHANNEL,payload:status,ownerStamp:getActiveDataOwnerPushStamp()});"));
    assert.ok(publish.includes('listProviders.noteCredentialStatus(status);'));
  });

  it('hands the IPC route the reply-scope registry built with the assembly context', () => {
    assert.equal(replyScopeWiringProblem(read(path.join(hostSrc, 'main.ts'))), null);
  });

  it('distinguishes legal reply-scope wiring from missing, changed, or overwritten wiring', () => {
    const wired = 'captureReplyScope: createHostReplyScopes(hostAssemblyContext),';
    const source = [
      "import { createHostReplyScopes } from './assembly/manifest.js';",
      "import { createHostAssemblyContext } from './assembly/context.js';",
      'const hostAssemblyContext = createHostAssemblyContext({});',
      'const ipcRoute = createSkillhubHostIpcRoute({',
      wired,
      'bindings: createHostIpcBindings({}, hostAssemblyContext),',
      '});',
    ].join('\n');
    const legal = {
      baseline: source,
      'line breaks': source.replace(wired, 'captureReplyScope: createHostReplyScopes(\n    hostAssemblyContext,\n  ),'),
      'an import alias': source.replace('import { createHostReplyScopes }', 'import { createHostReplyScopes as replyScopeRegistry }')
        .replace(wired, 'captureReplyScope: replyScopeRegistry(hostAssemblyContext),'),
      'a local constant': source.replace(wired, 'captureReplyScope: hostReplyScopes,')
        .replace('const ipcRoute = ', 'const hostReplyScopes = createHostReplyScopes(hostAssemblyContext);\nconst ipcRoute = '),
      'an earlier spread with the same key': source.replace(wired, '...otherDeps,\n...({ captureReplyScope: () => undefined }),\n' + wired),
      'a later spread with unrelated keys': source.replace(wired, wired + '\n...({ ...{ instanceId }, ["readOwner"]: readOwner } as const),'),
    };
    for (const [name, variant] of Object.entries(legal)) assert.equal(replyScopeWiringProblem(variant), null, name);
    const broken = {
      removed: source.replace(wired, ''),
      chained: source.replace(wired, 'captureReplyScope: channel => createHostReplyScopes(hostAssemblyContext)(channel) ?? undefined,'),
      'extra claims': source.replace(wired, 'captureReplyScope: createHostReplyScopes(hostAssemblyContext, [], []),'),
      'another context': source.replace(wired, 'captureReplyScope: createHostReplyScopes(createHostAssemblyContext({})),'),
      'a later spread with the same key': source.replace(wired, wired + '\n...({ captureReplyScope: () => undefined }),'),
      'a later nested spread with the same key': source.replace(wired, wired + '\n...({ ...{ ["captureReplyScope"]: () => undefined } }),'),
      'a later spread from an unknown source': source.replace(wired, wired + '\n...otherDeps,'),
      'a later spread with an unknown key': source.replace(wired, wired + '\n...({ [dependencyName]: () => undefined }),'),
    };
    for (const [name, variant] of Object.entries(broken)) assert.notEqual(replyScopeWiringProblem(variant), null, name);
  });
});

describe('Host engine assembly (runtime.ts) against the desktop construction sites', () => {
  it('has the three Claude lines, the credential mode switch arguments and the usage bridge', () => {
    const desktop = read(desktopIndex);
    const host = read(path.join(hostAgent, 'runtime.ts'));
    for (const line of [
      'claudeAllowedTools: getDesktopClaudeReadOnlyAllowedTools(),',
      'registerClaudeSubagentTask: (task) => claudeSubagentUsageBridge.registerTask(task),',
      'getClaudeSubagentTaskUsage: (taskId, sdkId) => claudeSubagentUsageBridge.getTaskUsage(taskId, sdkId),',
    ]) {
      assert.equal(desktop.split(line).length - 1, 1, `desktop: ${line}`);
      assert.equal(host.split(line).length - 1, 1, `host: ${line}`);
    }
    const args = (source: string) => {
      const start = source.indexOf('await prepareLocalCodexCredentialModeSwitch({');
      const body = source.slice(start, source.indexOf('});', start));
      return [...body.matchAll(/^\s+(\w+)(?::|,)/gm)].map(m => m[1]);
    };
    assert.deepEqual(args(desktop), ['maker', 'isSessionInTurn', 'hostKey', 'fromMode', 'fromModeEffective', 'toMode']);
    assert.deepEqual(args(host), args(desktop));
    const core = read(path.join(desktopMain, 'maker-host/anthropicCompatProxyHostCore.ts'));
    assert.ok(core.includes('createClaudeSubagentUsageResponseObserver(),'));
    assert.ok(core.includes('createClaudeSubagentUsageRequestTransform(),'));
  });

  it('checks explicit Claude subagent models with the Host gateway key and provider views', () => {
    const runtime = read(path.join(hostAgent, 'runtime.ts'));
    assert.ok(runtime.includes([
      '    resolveClaudeSubagentModelAccess: createHostClaudeSubagentModelAccess({',
      '      readGatewayKey: () => options.gateway?.credential ?? null,',
      '      listProviderViews: () => config.publicViews(Boolean(options.gateway?.credential)),',
      '    }),',
    ].join('\n')));
    assert.ok(read(desktopIndex).includes('      resolveClaudeSubagentModelAccess: resolveDesktopClaudeSubagentModelAccess,\n'));
  });

  it('composes the Claude hooks as the desktop, line for line', () => {
    const desktop = read(desktopIndex);
    const host = read(path.join(hostAgent, 'runtime.ts'));
    const asHost = (text: string) => text.replaceAll('desktopMakerLogger', 'LOGGER').replaceAll('getPluginRegistry()', 'createPluginRegistry()');
    for (const start of ['sharedCommandGate(', 'sharedCodexCommandGate(', 'mergeClaudeHooks(']) {
      assert.equal(call(host, start), asHost(call(desktop, start)), start);
    }
  });

  it('resolves Pi models, descriptors and the global context home with the desktop lines', () => {
    const runtime = read(path.join(hostAgent, 'runtime.ts'));
    const desktop = read(desktopIndex);
    const piHost = read(piHostFile);
    const desktopModels = between(desktop, 'resolvePiRuntimeModels: () =>', 'mcpProviders: piMcpProviders,', true).replaceAll('getDesktopSelectableCatalog()', 'modelContext.getSelectableCatalog()');
    const hostModels = between(runtime, 'resolvePiRuntimeModels: () =>', 'registerPiProxySession: claudeProxy?.registerPiProxySession,', true);
    assert.equal(hostModels, desktopModels, 'the three model resolvers are the desktop lines');
    assert.equal(between(runtime, 'resolvePiGlobalContextHome: (remoteHostId) => {', '        },', true),
      between(piHost, 'resolvePiGlobalContextHome: (remoteHostId) => {', '    },', true));
  });

  it('keeps the Pi cache compatibility store in the desktop profile file, with the desktop lines', () => {
    const runtime = read(path.join(hostAgent, 'runtime.ts'));
    const piHost = read(piHostFile);
    assert.equal(between(runtime, 'resolvePiNativeCompatStorePath:', 'resolvePiNativeProviders:', true),
      between(piHost, 'resolvePiNativeCompatStorePath:', 'getManagedSkills:', true)
        .replaceAll("app.getPath('userData')", 'options.userDataDir')
        .replaceAll('readPiNativeCompatOverride(providerId', 'piNativeCompatOverrides.readPiNativeCompatOverride(providerId'));
    assert.ok(runtime.includes('const piNativeCompatOverrides = createPiNativeCompatOverridesStore({ app: { getPath: () => options.userDataDir } });'));
    assert.ok(runtime.includes("import { createPiNativeCompatOverridesStore } from '../../../desktop/src/main/maker-host/piNativeCompatOverridesStoreCore.js';"));
  });

  it('formats the Pi startup hint and dialog strings with the desktop lines', () => {
    const runtime = read(path.join(hostAgent, 'runtime.ts'));
    const piHost = read(piHostFile);
    assert.equal(between(runtime, 'formatPiStartupCloudFileHint: (file) =>', '\n        }),').trim(),
      between(piHost, 'formatPiStartupCloudFileHint: (file) =>', '\n    }),').trim());
    assert.ok(runtime.includes('const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);'));
  });

  it('takes the OpenAI subscription predicate for Pi from the Codex account service', () => {
    const runtime = read(path.join(hostAgent, 'runtime.ts'));
    assert.ok(runtime.includes('    isOpenAiSubscriptionProviderId: id => config.codexAccounts.isOpenAiSubscriptionProviderId(id),\n'));
  });

  it('reads the Codex auth token with the desktop createCodexAuthTokenReader body and three ports', () => {
    const desktop = read(desktopIndex);
    const host = read(path.join(hostAgent, 'codex-token-reader.ts'));
    const shape = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean).join('\n');
    const start = desktop.indexOf('      createCodexAuthTokenReader: (providerId) => {\n');
    assert.ok(start >= 0);
    const desktopBody = desktop.slice(desktop.indexOf('\n', start) + 1, desktop.indexOf('\n      },\n', start));
    const hostStart = host.indexOf('  return (providerId?: string) => {\n');
    const hostBody = host.slice(host.indexOf('\n', hostStart) + 1, host.indexOf('\n  };\n}', hostStart));
    assert.equal(shape(hostBody), shape(desktopBody)
      .replace('desktopCodexAuthAdapter.getState(', 'codexAuthAdapter.getState(')
      .replace('desktopCodexAuthAdapter.readOneShotCreds(providerId)', 'readOneShotCreds(providerId)')
      .replace('_codexAgent !== codexAgent', '!isCodexAgentCurrent()')
      .replaceAll('getActiveAuthRealm()', 'readAuthRealm()'));
    const runtime = read(path.join(hostAgent, 'runtime.ts'));
    for (const line of ['createCodexAuthTokenReader: createHostCodexAuthTokenReader({', 'codexAuthAdapter: codexAuth,',
      'readOneShotCreds: providerId => options.codexRuntime?.native.readOneShotCreds(providerId) ?? null,',
      'isCodexAgentCurrent: () => options.codexRuntime?.isCurrent() ?? false,', 'readAuthRealm: () => options.readAuthRealm?.() ?? null,']) {
      assert.ok(runtime.includes(line), line);
    }
  });

  it('registers the Codex smart subagent routes with the desktop lines', () => {
    const desktop = read(desktopIndex);
    const host = read(path.join(hostAgent, 'codex-runtime.ts'));
    const lines = (text: string, from: string, to: string) => {
      const start = text.indexOf(from);
      assert.ok(start >= 0, from);
      const end = text.indexOf(to, start);
      assert.ok(end > start, to);
      return text.slice(start, end).split('\n').map(line => line.trim()).filter(Boolean).join('\n');
    };
    const from = '...(subagentRoute ? { subagentRoute } : {}),';
    assert.equal(lines(host, from, 'getCodexSubagentIdentity:'), lines(desktop, from, 'getCodexSubagentIdentity:').replace(/\}\),$/, '});\n},'));
  });

  it('invalidates Codex with only the context maker-core reports, and the account service predicate', () => {
    const source = (rel: string) => ts.createSourceFile(rel, read(path.join(repo, rel)), ts.ScriptTarget.ESNext, true);
    const members = (type: ts.TypeNode | undefined) => (type && ts.isTypeLiteralNode(type)
      ? type.members.map(member => member.name!.getText()).sort() : null);
    let core: string[] | null = null;
    let host: string[] | null = null;
    const visit = (node: ts.Node) => {
      if (ts.isMethodSignature(node) && node.name.getText() === 'invalidate' && node.parameters.length === 2) core = members(node.parameters[1]!.type);
      if (ts.isVariableDeclaration(node) && node.name.getText() === 'invalidateNative' && node.initializer && ts.isArrowFunction(node.initializer)) {
        host = members(node.initializer.parameters[1]?.type);
      }
      ts.forEachChild(node, visit);
    };
    visit(source('packages/maker-core/src/interfaces/auth-adapter.ts'));
    visit(source('apps/host/src/agent/codex-runtime.ts'));
    assert.deepEqual(core, ['credentialAttribution', 'credentialGeneration', 'providerId']);
    assert.deepEqual(host, core);
    assert.ok(read(path.join(hostAgent, 'codex-runtime.ts'))
      .includes("isCodexAccountProvider: id => id !== 'openai' && options.config.codexAccounts.isCodexAccountProvider(id),"));
  });

  it('takes the worktree lease with the desktop start-hook lines, before the shared Skill links', () => {
    const host = read(path.join(hostAgent, 'start-options.ts'));
    const desktop = read(desktopIndex);
    const block = (source: string, from: string) => {
      const start = source.indexOf(from);
      assert.ok(start >= 0, from);
      const end = source.indexOf('}', source.indexOf('assertPrecreatedSessionNotCancelled(sessionId);', start));
      return source.slice(start, end + 1).split('\n').map(line => line.trim()).join('\n');
    };
    const desktopBlock = block(desktop, 'if (!createOpts.remoteHostId && createOpts.workingDir) {\n            const lease');
    const hostBlock = block(host, 'if (!createOpts.remoteHostId && createOpts.workingDir) {')
      .replace('hostWorktreeRuntimeLeases.acquireWorktreeRuntimeLease(', 'acquireWorktreeRuntimeLease(')
      .replace('hostPrecreatedCancellation.assertPrecreatedSessionNotCancelled(', 'assertPrecreatedSessionNotCancelled(');
    assert.equal(hostBlock, desktopBlock);
    const prepare = host.slice(host.indexOf('async function prepareStartOptions('), host.indexOf('async function onBeforeStart('));
    assert.ok(prepare.indexOf('acquireWorktreeRuntimeLease(') < prepare.indexOf('prepareSharedProjectSkillLinks('));
    const desktopPrepare = desktop.slice(desktop.indexOf('const createOpts = opts as MakerSessionCreateOpts;'));
    assert.ok(desktopPrepare.indexOf('acquireWorktreeRuntimeLease(') < desktopPrepare.indexOf('prepareSharedProjectSkillLinks('));
    const warn = "'worktree runtime lease release postponed', { sessionId, code: (error as NodeJS.ErrnoException).code }";
    assert.equal(desktop.split(warn).length - 1, 3);
    assert.equal(host.split(warn).length - 1, 1);
  });
});

describe('Host copies of desktop expressions', () => {
  it('redacts permission request tool input with the desktop expression', () => {
    const shape = (text: string) => text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('//')).join(' ');
    const desktop = read(path.join(desktopMain, 'maker-ipc/register.ts'));
    const host = read(path.join(hostAgent, 'interactions.mjs'));
    const cut = (text: string, from: string, to: string) => { const start = text.indexOf(from); assert.ok(start >= 0, from); return text.slice(start, text.indexOf(to, start)); };
    assert.equal(shape(cut(host, 'request.kind === \'permission\'', ': request;')),
      shape(cut(desktop, "req.kind === 'permission'", ': req;')).replaceAll('...req,', '...request,').replaceAll('req.', 'request.').replace(' as Record<string, unknown>', ''));
  });

  it('pins the desktop generated-image readSource that the Host copy follows', () => {
    const desktop = read(path.join(desktopMain, 'maker-ipc/register.ts'));
    const text = between(desktop, 'readSource: async (_sessionId, image, session) => {', 'setGeneratedImageRecovery((sessionId)');
    const fingerprint = createHash('sha256').update(text).digest('hex');
    expect(fingerprint, 'register.ts readSource changed: compare apps/host/src/agent/generated-images.ts readSource '
      + '(release table section 7, item 31), then update this fingerprint').toBe(
      '0cb159a4a79191099771e36a47a9157da6d63ad9f41d1221c8d60130e139536f');
  });

  it('starts a live generated-image delivery with the desktop function, line for line', () => {
    const signature = 'function deliverCodexGeneratedImage(sessionId: string, event: AgentEvent): Promise<readonly AgentEvent[]> {';
    const desktop = between(read(path.join(desktopMain, 'maker-ipc/register.ts')), signature, '\nfunction broadcastSyntheticToolEvent(');
    const host = between(read(path.join(hostAgent, 'generated-images.ts')), signature, '\n  function retry(');
    assert.ok(desktop.split('\n').length > 8);
    expect(host, 'compare apps/host/src/agent/generated-images.ts with register.ts deliverCodexGeneratedImage '
      + '(release table section 7, item 32)').toBe(desktop.replaceAll('generatedImageDelivery.start(', 'delivery.start('));
  });

  it('pins the desktop silent-stop terminal scheduling that the Host copy follows', () => {
    const text = between(read(path.join(desktopMain, 'maker-ipc/sessionTurnObserver.ts')), 'const isSilentStop =',
      'if (isCurrentGeneration) deps.silentStopTurnLeaseGate.supersede(session.id);');
    const fingerprint = createHash('sha256').update(text).digest('hex');
    expect(fingerprint, 'sessionTurnObserver.ts silent-stop terminal changed: compare apps/host/src/agent/silent-stop.ts schedule '
      + '(release table section 7, item 36), then update this fingerprint').toBe(
      'c5c91ef223262768c2b9dd12b137e0a70a82711985cc8618646a03c3488bae0b');
  });

  it('pins the desktop silent-stop decision timing that the Host copy follows', () => {
    const text = between(read(path.join(desktopMain, 'maker-ipc/sessionEventPreparation.ts')), 'const carriesSilentStop =',
      '}, SILENT_STOP_DECISION_DELAY_MS);');
    const fingerprint = createHash('sha256').update(text).digest('hex');
    expect(fingerprint, 'sessionEventPreparation.ts silent-stop branch changed: compare apps/host/src/agent/silent-stop.ts decideLater '
      + 'and the silent-stop done in turn-executor.mjs (release table section 7, item 36), then update this fingerprint').toBe(
      '26b5e363262ad7e18d1b5f2cc350fe39a6b158ea4af6519ae54e7a290e1f887e');
  });

  it('starts the Pi subagent runner with the desktop entry, except the ready frame, the channel, the watchdog and the idle exit', () => {
    const lines = (file: string) => read(file).split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('//'));
    const desktop = lines(path.join(desktopMain, 'cindy-brain/piSubagentRunnerProcess.ts'));
    const host = lines(path.join(hostAgent, 'pi-subagent-runner-process.cts'));
    assert.deepEqual(desktop.filter(line => !host.includes(line)), [
      "import { exitWhenEventLoopIdle } from './utilityProcessIdleExit.js';",
      'interface ParentPortLike {',
      'postMessage(message: unknown): void;',
      'const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;',
      "if (!parentPort) throw new Error('PI Subagent runner process is missing parentPort');",
      "parentPort.postMessage({ type: 'ready' });",
      'try {',
      "Object.defineProperty(process, 'parentPort', {",
      'configurable: true,',
      'value: undefined,',
      '} catch {',
      'exitWhenEventLoopIdle();',
    ]);
    assert.deepEqual(host.filter(line => !desktop.includes(line)), [
      "import { startParentWatchdog } from './pi-subagent-parent-watchdog.cjs';",
      'const send = process.send?.bind(process);',
      'const hostPid = process.ppid;',
      "if (!send) throw new Error('PI Subagent runner process is missing its IPC channel');",
      "send({ type: 'ready' }, (error: Error | null) => {",
      'if (error) throw error;',
      'process.disconnect?.();',
      'startParentWatchdog({',
      'parentPid: hostPid,',
      'onParentGone: () => {',
      'setTimeout(() => process.exit(1), 5_000);',
      "process.kill(process.pid, 'SIGTERM');",
      '},',
    ]);
  });

  it('keeps the /learn capture parity copy equal to what register.ts passes', () => {
    const after = (text: string, start: string, end: string) => {
      const from = text.indexOf(start);
      assert.ok(from >= 0, start);
      const to = text.indexOf(end, from + start.length);
      assert.ok(to > from, end);
      return text.slice(from + start.length, to).split('\n').map(line => line.trim()).filter(Boolean).join('\n');
    };
    const register = read(path.join(desktopMain, 'maker-ipc/register.ts'));
    const desktopDeps = after(register, 'captureCindyLearnInvocation: createCindyLearnInvocationCapture({', '\n    }),\n    createDbMessage:');
    const copied = after(read(path.join(desktopMain, 'learn-host/__tests__/hostLearnCaptureParity.test.ts')), '  desktop = createCindyLearnInvocationCapture({', '\n  }) as Capture;');
    assert.ok(desktopDeps.length > 0);
    assert.equal(copied, desktopDeps);
  });

  it('keeps the cindy_memory caller checks line for line with the desktop closures', () => {
    const fn = (file: string, pick: (node: ts.Node) => ts.Node | undefined) => {
      const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.ESNext, true);
      const found: (ts.ArrowFunction | ts.FunctionDeclaration)[] = [];
      const visit = (node: ts.Node) => {
        const hit = pick(node);
        if (hit && (ts.isArrowFunction(hit) || ts.isFunctionDeclaration(hit))) found.push(hit);
        ts.forEachChild(node, visit);
      };
      visit(source);
      assert.equal(found.length, 1, file);
      const [hit] = found;
      const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('//'));
      return { params: hit.parameters.map(p => p.getText(source)).join(', '), body: lines(hit.body!.getText(source)) };
    };
    const named = (node: ts.Node, name: string) => (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isFunctionDeclaration(node))
      && node.name?.getText() === name;
    const desktopFile = path.join(desktopMain, 'mcp-integrations/mcp-providers.ts');
    const hostFile = path.join(hostAgent, 'memory-mcp-ports.ts');

    const desktopAccess = fn(desktopFile, node => named(node, 'withAccountDataAccess') && ts.isVariableDeclaration(node) ? node.initializer : undefined);
    const hostAccess = fn(hostFile, node => named(node, 'hostAccountDataAccess') ? node : undefined);
    assert.ok(desktopAccess.body.length > 10);
    assert.equal(hostAccess.params, desktopAccess.params);
    assert.deepEqual(hostAccess.body, desktopAccess.body);

    const desktopSearch = fn(desktopFile, node => named(node, 'searchSessions') && ts.isPropertyAssignment(node) ? node.initializer : undefined);
    const hostSearch = fn(hostFile, node => ts.isReturnStatement(node) && node.parent.parent && named(node.parent.parent, 'createHostSessionSearch')
      ? node.expression : undefined);
    const search = new Map([
      ['const hits = await searchSessionsWithBotScopeCore(query, opts, {', 'const hits = await searchSessionsWithBotScope(query, opts, {'],
      ['botAccountWide: await input.readsAccountHistory(opts.callerSessionId),', 'botAccountWide: await botReadsAccountHistory(opts.callerSessionId),'],
    ]);
    assert.ok(desktopSearch.body.length > 10);
    assert.equal(hostSearch.params, desktopSearch.params);
    assert.deepEqual(hostSearch.body.filter(line => line !== 'readDeviceId: input.deviceId,').map(line => search.get(line) ?? line), desktopSearch.body);
  });

  it('refuses the tokens the subscription bridge would renew, with the bridge\'s own margin', () => {
    const bridge = /^const REFRESH_MARGIN_SEC = (\d+);$/m.exec(read(path.join(desktopMain, 'maker-host/codexLoginRenewalCore.ts')))?.[1];
    const host = /^export const BRIDGE_REFRESH_MARGIN_SEC = (\d+);$/m.exec(read(path.join(hostAgent, 'codex-runtime.ts')))?.[1];
    assert.ok(bridge, 'REFRESH_MARGIN_SEC is declared in codexLoginRenewalCore.ts');
    assert.ok(host, 'BRIDGE_REFRESH_MARGIN_SEC is declared in apps/host/src/agent/codex-runtime.ts');
    assert.equal(host, bridge, `桥的续期提前量是 ${bridge} 秒，Host 的 BRIDGE_REFRESH_MARGIN_SEC 是 ${host} 秒：两边要一起改`);
  });

  it('refuses the xAI tokens the Grok service would renew, with the service\'s own margin', () => {
    const service = /^const REFRESH_MARGIN_SEC = (\d+);$/m.exec(read(path.join(desktopMain, 'maker-host/grok-oauth-login.ts')))?.[1];
    const host = /^export const GROK_REFRESH_MARGIN_SEC = (\d+);$/m.exec(read(path.join(hostAgent, 'xai-held-login.ts')))?.[1];
    assert.ok(service, 'REFRESH_MARGIN_SEC is declared in grok-oauth-login.ts');
    assert.ok(host, 'GROK_REFRESH_MARGIN_SEC is declared in apps/host/src/agent/xai-held-login.ts');
    assert.equal(host, service, `Grok 服务的续期提前量是 ${service} 秒，Host 的 GROK_REFRESH_MARGIN_SEC 是 ${host} 秒：两边要一起改`);
  });
});

describe('shared turn files moved out of register.ts', () => {
  const autoResumeHooksSource = read(path.join(desktopMain, 'maker-ipc/interruptedTurnAutoResumeHooks.ts'));
  const silentStopTurnEndSource = read(path.join(desktopMain, 'maker-ipc/silentStopTurnEnd.ts'));

  it('keeps a scheduler auto-resume owned until dispatch and fails it when discarded', () => {
    const scheduleStart = autoResumeHooksSource.indexOf('autoResumeBookkeeping.schedule(');
    const scheduleEnd = autoResumeHooksSource.indexOf('onUnconfirmedAutoResumeTurn:', scheduleStart);
    expect(scheduleStart).toBeGreaterThan(-1);
    expect(scheduleEnd).toBeGreaterThan(scheduleStart);
    const scheduleHook = autoResumeHooksSource.slice(scheduleStart, scheduleEnd);
    expect(scheduleHook).not.toMatch(/clearSchedulerAutoResumePending\s*\(/);
    expect(scheduleHook).toMatch(/\(attempt\)\s*=>\s*\{\s*return\s*\(async/);
    expect(scheduleHook).not.toMatch(/void\s*\(async\s*\(\)\s*=>/);

    const ownerDiscardedStart = autoResumeHooksSource.indexOf('onResumableTurnErrorDiscarded: (');
    const ownerDiscardedEnd = autoResumeHooksSource.indexOf('onResumableTurnError: (', ownerDiscardedStart);
    expect(autoResumeHooksSource.slice(ownerDiscardedStart, ownerDiscardedEnd)).toMatch(
      /deferredOwner:\s*options\.owner/,
    );
  });

  it('keeps the auto-resume hooks\' attempt, rebuild and unconfirmed-turn steps', () => {
    expect(autoResumeHooksSource).toContain('if (!attempt.isCurrent()) {');
    expect(autoResumeHooksSource).toContain('const resumeReason = autoResumeReasonForSignals(signals);');
    expect(autoResumeHooksSource).toContain('if (isContinuationOnlyAutoResumeReason(resumeReason)) {');
    expect(autoResumeHooksSource).toContain(
      'pendingContinuationOnlyAutoResumeRebuilds.set(runtimeSession, decision.attemptToken);',
    );
    expect(autoResumeHooksSource).toContain('autoResumeBookkeeping.abandonUnconfirmedPersistedResume(');
  });

  it('preserves the product clock before a silent-stop continuation can emit running', () => {
    const start = silentStopTurnEndSource.indexOf('export async function handleSilentStopTurnEndWithPorts(');
    const continuation = silentStopTurnEndSource.slice(start);
    const first = continuation.indexOf('productTurnWallClockTracker.preserveForContinuation(session.id);');
    const second = continuation.indexOf('await session.sendHostTurnContinuation(');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(second);
  });

  it('routes silent-stop continuation through the Desktop owner binding', () => {
    const registerSource = read(path.join(desktopMain, 'maker-ipc/register.ts'));
    const start = registerSource.indexOf('async function handleSilentStopTurnEnd(');
    const end = registerSource.indexOf('function isFencedStaleSessionTerminal(', start);
    expect(registerSource.slice(start, end)).toContain(
      'await handleDesktopSilentStopTurnEnd(session, doneAt, turnLeaseId, turnOrigin, {',
    );
    expect(registerSource).toContain('handleSilentStopTurnEnd(runtime, doneAt, turnLeaseId, origin, { mode, dataOwnerId })');
  });

  it('binds the reserved generation via the extracted helper and rolls back on send failure', () => {
    const start = silentStopTurnEndSource.indexOf('export async function handleSilentStopTurnEndWithPorts(');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = silentStopTurnEndSource.indexOf('\n}\n', start);
    expect(end).toBeGreaterThan(start);
    const resumeBlock = silentStopTurnEndSource.slice(start, end);
    expect(resumeBlock).toContain('bindSilentStopContinuationGeneration(session.id');
    expect(resumeBlock).toContain('binding.sendOpts.onTurnReserved(reserved);');
    expect(resumeBlock.match(/binding\.rollbackBinding\(\);/g)).toHaveLength(2);
  });
});

describe('runtime selection moved out of register.ts', () => {
  const registerSource = read(path.join(desktopMain, 'maker-ipc/register.ts'));
  const runtimeSelectionApplySource = read(path.join(desktopMain, 'maker-ipc/sessionRuntimeSelectionApply.ts'));

  it('uses the same guard before every automatic same-engine mutation can write or reconcile', () => {
    const start = runtimeSelectionApplySource.indexOf('  const handleSetModel = async (');
    const body = runtimeSelectionApplySource.slice(start, runtimeSelectionApplySource.indexOf('      const routeExplicit =', start));
    expect(body).toMatch(/internalOptions.source !== 'user' &&\s*!canApplyAutomaticRuntimeSelection\(sessionId, internalOptions.expectedGeneration\)/);
    expect(body).toContain('return { deferred: false, superseded: true };');
  });

  it('rejects SSH account switching before deferring or replacing the running route', () => {
    const guard = runtimeSelectionApplySource.indexOf("throwIpcError('INVALID_PARAMS', 'This provider requires local execution')");
    expect(guard).toBeGreaterThan(-1);
    expect(runtimeSelectionApplySource.slice(guard - 450, guard)).toContain('runtimeStatus.remoteHostId');
    expect(runtimeSelectionApplySource.slice(guard - 300, guard)).toContain('isLocalOnlyProviderForAgent');
    expect(runtimeSelectionApplySource.indexOf('const deferLockedSelection =', guard)).toBeGreaterThan(guard);
    expect(runtimeSelectionApplySource.indexOf('const previousRuntime =', guard)).toBeGreaterThan(guard);
  });

  it('assigns the input coordinator holder before the pending credential switch service is assembled', () => {
    const assigned = registerSource.indexOf('\n  agentInputCoordinatorHolder = ');
    const assembled = registerSource.indexOf('const pendingCredentialSwitchService = createPendingCredentialSwitchService({');
    expect(assigned).toBeGreaterThan(-1);
    expect(assembled).toBeGreaterThan(assigned);
  });

  it('assigns each runtime-selection holder once in register.ts', () => {
    for (const holder of ['contextOverflowRolloverHolder', 'pendingCredentialSwitchHolder', 'agentInputCoordinatorHolder']) {
      const assignments = registerSource.match(new RegExp(`(^|[^.\\w])${holder}\\s*=(?!=)`, 'gm')) ?? [];
      expect(assignments, holder).toHaveLength(1);
    }
    const handler = registerSource.indexOf('registerSessionSetModelHandler(makerSessionRegistry, {');
    expect(handler).toBeGreaterThan(-1);
    for (const holder of ['contextOverflowRolloverHolder', 'pendingCredentialSwitchHolder', 'agentInputCoordinatorHolder']) {
      const assigned = registerSource.indexOf(`\n  ${holder} = `);
      expect(assigned, holder).toBeGreaterThan(-1);
      expect(assigned, holder).toBeLessThan(handler);
    }
  });
});

describe('event types the desktop pipeline acts on, classified for the Host', () => {
  const EVENT_TYPE_PARITY: Record<string, { host?: string; gaps?: string[]; platform?: string }> = {
    account_usage: { gaps: ['row 13 (Codex account_usage snapshot)'] },
    agent_task_update: { host: 'turn-executor.mjs noteBackgroundActivity; history.event (sessionEventStreamCore, shared)' },
    'codex/usage_receipt': {
      host: 'usage-recording.ts records account_usage receipts via the shared sessionCodexTurnUsageCore.ts',
    },
    compact_boundary: { host: 'turn-executor.mjs wireNotes.compact' },
    done: {
      host: 'turn-executor.mjs finish: flush, Codex plan, change record, Git savepoint, turn end',
      gaps: ['A9 turn-end seal', 'A10 last activity', 'A13 list preview and pinned summary', 'checkpoint 4 and 5 (auto-resume)'],
    },
    error: {
      host: 'turn-executor.mjs finish: error row, Codex plan failure, change record partial, Git abort; context recovery claim; claudeOpusPlanTerminalErrorData (sessionEventPreparationSteps.ts, shared)',
      gaps: ['checkpoint 4 (terminal to the coordinator first, auto-resume)'],
    },
    image: { host: 'turn-executor.mjs deliverCodexGeneratedImage (agent/generated-images.ts over the shared generatedImageDelivery.ts)' },
    interaction_dismissed: { host: 'turn-executor.mjs handleInteractionDismissedEvent (sessionEventPreparationSteps.ts, shared), in or out of a turn' },
    interaction_request: { host: 'interactions.mjs scoped pending interaction and push' },
    plan_mode_changed: { host: 'turn-executor.mjs persistAgentPlanModeChange (shared persistAgentPlanModeChangeWith)' },
    status: {
      host: 'turn-executor.mjs context snapshot (shared), background activity',
      gaps: ['smaller difference: running=false alone does not write the turn end time'],
    },
    text: { host: 'history.event (sessionEventStreamCore, shared); turn-executor.mjs routeStandaloneTextEvent (sessionEventPreparationSteps.ts, shared)' },
    thinking: { host: 'history.event (sessionEventStreamCore, shared)' },
    tool_result: { host: 'history.event (sessionEventStreamCore, shared)' },
    tool_result_full: { host: 'history.event (sessionEventStreamCore, shared)' },
    tool_use: { host: 'history.event (sessionEventStreamCore, shared)' },
    turn_diff: { host: 'turn-executor.mjs noteTurnDiffEvent, not published' },
  };

  function eventTypesIn(source: string, name: string): Set<string> {
    const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const found = new Set<string>();
    const isTypeAccess = (node: ts.Node) => ts.isPropertyAccessExpression(node) && node.name.text === 'type';
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
        if (isTypeAccess(node.left) && ts.isStringLiteral(node.right)) found.add(node.right.text);
        if (isTypeAccess(node.right) && ts.isStringLiteral(node.left)) found.add(node.left.text);
      }
      if (ts.isSwitchStatement(node) && isTypeAccess(node.expression)) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) found.add(clause.expression.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }

  it('every event type the pipeline acts on is in the table, and every table entry is still acted on', () => {
    const ipc = path.join(desktopMain, 'maker-ipc');
    const register = read(path.join(ipc, 'register.ts'));
    const wiredStart = register.indexOf('const emitWiredSessionEvent');
    expect(wiredStart, 'emitWiredSessionEvent in register.ts').toBeGreaterThan(-1);
    const wired = register.slice(wiredStart, register.indexOf('\n  };\n', wiredStart) + 5);
    const acted = new Set<string>();
    for (const file of ['sessionEventPreparation.ts', 'sessionEventPreparationSteps.ts', 'sessionEventDelivery.ts', 'sessionEventTerminal.ts']) {
      for (const type of eventTypesIn(read(path.join(ipc, file)), file)) acted.add(type);
    }
    for (const type of eventTypesIn(wired, 'emitWiredSessionEvent')) acted.add(type);
    expect([...acted].sort()).toEqual(Object.keys(EVENT_TYPE_PARITY).sort());
    for (const [type, entry] of Object.entries(EVENT_TYPE_PARITY)) {
      expect(Boolean(entry.host || entry.gaps?.length || entry.platform), `${type} is classified`).toBe(true);
    }
  });
});

describe('the Host\'s grouping of AgentDeps ports by the engines that read them', () => {
  const coreAgents = path.join(repo, 'packages/maker-core/src/agents');
  const ENGINES = { 'claude-code': 'claude', codex: 'codex', pi: 'pi' } as const;
  type Engine = (typeof ENGINES)[keyof typeof ENGINES];
  const BAGS: Record<string, Engine[]> = {
    PORTS_ONLY_CODEX_READS: ['codex'],
    PORTS_ONLY_PI_READS: ['pi'],
    PORTS_ONLY_CLAUDE_READS: ['claude'],
    PORTS_ONLY_CLAUDE_AND_PI_READ: ['claude', 'pi'],
    PORTS_ONLY_CLAUDE_AND_CODEX_READ: ['claude', 'codex'],
  };

  function readsIn(file: string): Set<string> {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const isDeps = (node: ts.Expression) => (ts.isIdentifier(node) && node.text === 'deps')
      || (ts.isPropertyAccessExpression(node) && node.name.text === 'deps' && node.expression.kind === ts.SyntaxKind.ThisKeyword);
    const names = new Set<string>();
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && isDeps(node.expression)) names.add(node.name.text);
      if (ts.isVariableDeclaration(node) && node.initializer && isDeps(node.initializer) && ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const key = element.propertyName ?? element.name;
          if (ts.isIdentifier(key)) names.add(key.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return names;
  }
  function files(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(full);
      return entry.name.endsWith('.ts') && !entry.name.includes('.test.') ? [full] : [];
    });
  }
  function optionalAgentDepsPorts(): string[] {
    const file = path.join(coreAgents, 'base-agent.ts');
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const decl = source.statements.find((node): node is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(node) && node.name.text === 'AgentDeps');
    assert.ok(decl, 'AgentDeps');
    return decl.members.filter(member => member.questionToken && member.name && ts.isIdentifier(member.name))
      .map(member => (member.name as ts.Identifier).text);
  }
  function hostBags(): Record<string, string[]> {
    const file = path.join(hostAgent, 'agent-deps-engines.ts');
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const bags: Record<string, string[]> = {};
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        let init: ts.Expression = node.initializer;
        while (ts.isSatisfiesExpression(init) || ts.isAsExpression(init)) init = init.expression;
        if (ts.isObjectLiteralExpression(init)) {
          bags[node.name.text] = init.properties.map(property => (property.name as ts.Identifier).text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return bags;
  }

  it('matches the engines that read each port in maker-core', () => {
    const ports = optionalAgentDepsPorts();
    const sources = [
      { engines: ['claude', 'codex', 'pi'] as Engine[], files: [path.join(coreAgents, 'base-agent.ts'), ...files(path.join(coreAgents, 'shared'))] },
      ...Object.entries(ENGINES).map(([dir, engine]) => ({ engines: [engine] as Engine[], files: files(path.join(coreAgents, dir)) })),
    ].map(entry => ({ ...entry, reads: new Set(entry.files.flatMap(file => [...readsIn(file)])) }));
    const readers = new Map<string, Set<Engine>>(ports.map(port =>
      [port, new Set(sources.filter(source => source.reads.has(port)).flatMap(source => source.engines))]));
    const expected: Record<string, string[]> = Object.fromEntries(Object.entries(BAGS).map(([bag, engines]) => [bag,
      ports.filter(port => { const set = readers.get(port)!; return set.size === engines.length && engines.every(e => set.has(e)); }).sort()]));
    const actual = Object.fromEntries(Object.entries(hostBags()).map(([bag, keys]) => [bag, [...keys].sort()]));
    expect(actual).toEqual(expected);
    expect(ports.filter(port => readers.get(port)!.size === 0)).toEqual([]);
  });
});

describe('the desktop builds one instance of each usage pricing factory', () => {
  const desktopSrc = path.join(repo, 'apps/desktop/src');
  const FACTORIES: Record<string, string> = {
    createModelPricing: 'main/usage/modelPricing.ts',
    createAccountCurrencyStore: 'main/usage/accountCurrencyStore.ts',
  };
  const names = Object.keys(FACTORIES);

  function productionFiles(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['__tests__', '__mocks__', 'node_modules'].includes(entry.name)) productionFiles(full, out);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)
        && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
    return out;
  }

  it('calls createModelPricing and createAccountCurrencyStore once each, at the top level of their shells', () => {
    const calls: Record<string, string[]> = Object.fromEntries(names.map(name => [name, []]));
    const strays: string[] = [];
    for (const file of productionFiles(desktopSrc)) {
      const text = read(file);
      if (!names.some(name => text.includes(name))) continue;
      const rel = path.relative(desktopSrc, file).split(path.sep).join('/');
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
        /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node, inFunction: boolean) => {
        if (ts.isIdentifier(node) && names.includes(node.text)) {
          const parent = node.parent;
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          if ((ts.isCallExpression(parent) && parent.expression === node)
            || (ts.isPropertyAccessExpression(parent) && parent.name === node
              && ts.isCallExpression(parent.parent) && parent.parent.expression === parent)) {
            calls[node.text].push(inFunction ? `${rel}:${line} (inside a function)` : rel);
          } else if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent))
            && (parent.propertyName === undefined || parent.propertyName.text === parent.name.text)) {
          } else if (!(ts.isFunctionDeclaration(parent) && parent.name === node) && !ts.isTypeQueryNode(parent)) {
            strays.push(`${rel}:${line} ${parent.getText(source).split('\n')[0]}`);
          }
        }
        ts.forEachChild(node, child => visit(child, inFunction || ts.isFunctionLike(node)));
      };
      visit(source, false);
    }
    expect(strays, 'a factory renamed or passed on as a value').toEqual([]);
    for (const name of names) expect(calls[name], name).toEqual([FACTORIES[name]]);
  });
});

describe('Host macOS system proxy rules', () => {
  it('follows the Electron version the desktop ships', () => {
    const rules = read(path.join(hostSrc, 'macos-system-proxy.ts'));
    const declared = /^export const CHROMIUM_RULES_ELECTRON_VERSION = '([^']+)';$/m.exec(rules)?.[1];
    assert.ok(declared, 'CHROMIUM_RULES_ELECTRON_VERSION is declared in apps/host/src/macos-system-proxy.ts');
    const desktop = JSON.parse(read(path.join(repo, 'apps/desktop/package.json')));
    const electron = desktop.devDependencies?.electron ?? desktop.dependencies?.electron;
    assert.equal(declared, electron,
      `apps/desktop/package.json 的 Electron 是 ${electron}，apps/host/src/macos-system-proxy.ts 的 `
      + `CHROMIUM_RULES_ELECTRON_VERSION 是 ${declared}：改这个常量，并等 macOS 系统代理比对 `
      + '(.github/workflows/macos-system-proxy-compare.yml) 在这个 PR 上通过');
  });
});

let hostImportGraphResult: Promise<string[]> | undefined;

function hostImportGraph(): Promise<string[]> {
  return hostImportGraphResult ??= (async () => {
    const scripts = fs.readdirSync(path.join(repo, 'apps/host/scripts')).filter(name => name.endsWith('.e2e.mjs')).sort()
      .map(name => `apps/host/scripts/${name}`);
    const result = await build({
      absWorkingDir: repo, bundle: true, write: false, metafile: true, splitting: true, platform: 'node', format: 'esm',
      target: 'node22', outdir: path.join(os.tmpdir(), 'cindy-host-graph-unused'), logLevel: 'silent',
      entryPoints: ['apps/host/src/main.ts', 'apps/host/src/plugins/node-worker.ts', 'apps/host/src/agent/pi-subagent-runner-process.cts',
        'apps/desktop/src/main/cindy-brain/libraryDbWorker.ts', 'apps/desktop/src/main/cindy-brain/ghostSnapshotWorkerProcess.ts', ...scripts],
      plugins: [{ name: 'host-graph', setup(builder) {
        builder.onResolve({ filter: /\?raw$/ }, () => ({ path: 'raw', namespace: 'raw' }));
        builder.onLoad({ filter: /.*/, namespace: 'raw' }, () => ({ contents: '', loader: 'text' }));
        builder.onResolve({ filter: /^[^./]/ }, args => (isBuiltin(args.path)
          || !(args.path.startsWith('@cindy/') || /^cindy-tools(\/|$)/.test(args.path) || args.path.startsWith('#'))
          ? { path: args.path, external: true } : undefined));
      } }],
    });
    return Object.keys(result.metafile.inputs).filter(file => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(file));
  })();
}

it('loads official hook logic without its desktop assembly', async () => {
  const graph = await hostImportGraph();
  expect(graph).toContain('apps/desktop/src/main/hook-control/session-runner.ts');
  expect(graph.filter(file => /\/hook-control\/.*\.desktop\.ts$/.test(file))).toEqual([]);
}, 60_000);

it('keeps Host IM pause and resume wired outside worktree reconciliation', async () => {
  const main = read(path.join(hostSrc, 'main.ts'));
  const monitor = between(main, 'async function startProfileCoexistence(', '\nconst eventHub = createEventHub();');
  const input = call(call(main, 'createHostProfileCoexistenceMonitor('), 'input:createHostProfileHoldInput(');
  const release = between(read(path.join(hostAgent, 'profile-coexistence.ts')), 'async releaseDesktopHold() {', '\n    },');
  expect(input).toContain('asyncmayRelease(){awaittelegramPausing;');
  expect(input).toContain('releaseDesktopHold:()=>inputQueue.releaseDesktopHold()');
  expect(release).toContain('if (!await ports.mayRelease()) return false;\nreturn ports.queue.releaseDesktopHold();');
  expect(release).not.toContain('reconcileForCurrentOwner');
  expect(monitor).toContain('reconcileWorktreesAfterRelease: () => hostWorktreeProvisioning?.reconcileForCurrentOwner()');
  expect(monitor).toContain('telegram?.start();');
  expect(main).toContain('await attempt(() => telegram?.close());');
  const graph = await hostImportGraph();
  expect(graph).toContain('apps/desktop/src/main/im/feishu/adapterCore.ts');
  expect(graph).toContain('apps/desktop/src/main/im/discord/adapterCore.ts');
  expect(graph.filter(file => /\/im\/(?:feishu|discord)\/.*\.desktop\.ts$/.test(file))).toEqual([]);
}, 60_000);

describe('Host Chromium proxy helper (row 28, 28c)', () => {
  const worker = () => read(path.join(hostSrc, 'chromium-proxy-worker.cjs'));
  const launcher = () => read(path.join(hostSrc, 'chromium-proxy.ts'));
  const TEST_SWITCHES = ['use-mock-keychain', 'proxy-pac-url', 'no-proxy-server', 'proxy-server', 'CINDY_PROXY_WORKER_TEST_CONFIG'];

  it('starts the helper the production way: no switch, no test configuration', () => {
    const source = launcher();
    assert.equal(source.split('spawnImpl(').length - 1, 1);
    assert.ok(source.includes('child = spawnImpl(found.binary, [found.script], {\n        env: helperEnv(profile), stdio:'));
    assert.ok(source.includes("if (SYSTEM_ENV.has(key.toUpperCase())) env[key] = value;"));
    const production = fs.readdirSync(hostSrc, { recursive: true }).map(String)
      .filter(file => /\.(ts|mts|cts|mjs|cjs|js)$/.test(file) && !/\.test\.|[\\/]loaders[\\/]/.test(file) && file !== 'chromium-proxy-worker.cjs')
      .map(file => path.join(hostSrc, file));
    for (const file of [...production, path.join(repo, 'apps/host/scripts/build.mjs')]) {
      const text = read(file);
      for (const name of TEST_SWITCHES) assert.equal(text.includes(name), false, `${path.relative(repo, file)} mentions ${name}`);
    }
    assert.equal(worker().split('process.env.CINDY_PROXY_WORKER_TEST_CONFIG').length - 1, 1);
  });

  it('the helper asks an in-memory session and keeps off the keychain, windows and ports', () => {
    const source = worker();
    assert.ok(source.includes("  const candidate = session.fromPartition('cindy-proxy-helper', { cache: false });\n"));
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const banned of ['persist:', 'defaultSession', 'safeStorage', 'requestSingleInstanceLock', 'BrowserWindow', 'loadURL',
      'createServer', "require('node:http')", "require('node:net')", 'appendSwitch']) {
      assert.equal(code.includes(banned), false, banned);
    }
    assert.ok(source.includes('app.disableHardwareAcceleration();\n'));
    assert.ok(source.includes("app.setPath('userData', profile);\n"));
    assert.ok(source.includes("lines.on('close', () => app.quit());\n"));
    assert.ok(source.includes("  if (!ses) return send({ id: request.id, error: 'not_ready' });\n"));
    const ready = between(source, '  await candidate.setProxy(', "  send({ ready: true, pid: process.pid });");
    assert.deepEqual(ready.split('\n').filter(line => !line.startsWith('//')), [
      "await candidate.setProxy(testConfig ? JSON.parse(testConfig) : { mode: 'system' });",
      'await candidate.forceReloadProxyConfig();',
      'await candidate.resolveProxy(READINESS_PROBE);',
      'ses = candidate;',
    ]);
  });

  it('ships the npm Electron, with cookie encryption off', async () => {
    const build = read(path.join(repo, 'apps/host/scripts/build.mjs'));
    assert.ok(build.includes("    const executable = desktopRequire('electron');\n"));
    assert.ok(build.includes("    await fs.copyFile(path.join(host, 'src/chromium-proxy-worker.cjs'), path.join(bin, 'chromium-proxy-worker.cjs'));\n"));
    const hostFiles = fs.readdirSync(path.join(repo, 'apps/host'), { recursive: true }).map(String)
      .filter(file => !file.includes('node_modules') && /\.(ts|mts|cts|mjs|cjs|js|json)$/.test(file));
    for (const file of hostFiles) assert.equal(read(path.join(repo, 'apps/host', file)).includes('flipFuses'), false, file);
    let executable: string | null = null;
    try { executable = createRequire(path.join(repo, 'apps/desktop/package.json'))('electron') as string; } catch { executable = null; }
    if (!executable || !fs.existsSync(executable)) return;
    const fuses = await import('@electron/fuses');
    const wire = await fuses.getCurrentFuseWire(process.platform === 'darwin' ? path.resolve(executable, '../../..') : executable);
    expect(String.fromCharCode(wire[fuses.FuseV1Options.EnableCookieEncryption] as number), 'EnableCookieEncryption').toBe('0');
  });
});

describe('network modules the Host loads, classified for the Host', () => {
  const NETWORK = new Set(['http', 'https', 'net', 'tls', 'http2', 'dgram', 'undici', 'ws']);
  const bare = (name: string) => name.replace(/^node:/, '');

  function networkUses(file: string, text: string): string[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const uses = new Set<string>();
    let declaresFetch = false;
    let fetchReferences = 0;
    let qualifiedFetches = 0;
    let socketConstructors = 0;
    let fetchCalls = 0;
    let networkCalls = 0;
    const workerSources = new Map<string, ts.Expression>();
    for (const statement of sf.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer) workerSources.set(name.text, initializer);
      }
    }
    const declares = (n: ts.Node): n is ts.ParameterDeclaration | ts.VariableDeclaration | ts.BindingElement | ts.FunctionDeclaration =>
      ts.isParameter(n) || ts.isVariableDeclaration(n) || ts.isBindingElement(n) || ts.isFunctionDeclaration(n);
    const visit = (n: ts.Node, importedNames: Set<string>, inWorker = false): void => {
      if (ts.isTypeNode(n)) return;
      if (!inWorker && ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Worker') {
        const [input, options] = n.arguments ?? [];
        if (input && options && ts.isObjectLiteralExpression(options) && options.properties.some(property =>
          ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
          && property.name.text === 'eval' && property.initializer.kind === ts.SyntaxKind.TrueKeyword)) {
          const source = ts.isIdentifier(input) ? workerSources.get(input.text) : input;
          if (source && (ts.isStringLiteral(source) || ts.isNoSubstitutionTemplateLiteral(source))) {
            visit(ts.createSourceFile(file + '.worker.js', source.text, ts.ScriptTarget.Latest, true), new Set(), true);
          }
        }
      }
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && NETWORK.has(bare(n.moduleSpecifier.text))) {
        const clause = n.importClause;
        const typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.every(element => element.isTypeOnly)));
        if (!typeOnly) {
          uses.add(`imports ${bare(n.moduleSpecifier.text)}`);
          if (clause?.name) importedNames.add(clause.name.text);
          if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) importedNames.add(clause.namedBindings.name.text);
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) if (!element.isTypeOnly) importedNames.add(element.name.text);
          }
        }
      }
      if (ts.isCallExpression(n) && n.arguments[0] && ts.isStringLiteral(n.arguments[0]) && NETWORK.has(bare(n.arguments[0].text))
        && ((ts.isIdentifier(n.expression) && n.expression.text === 'require') || n.expression.kind === ts.SyntaxKind.ImportKeyword)) {
        uses.add(`imports ${bare(n.arguments[0].text)}`);
        if (inWorker && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) importedNames.add(n.parent.name.text);
      }
      if (declares(n) && n.name && ts.isIdentifier(n.name) && n.name.text === 'fetch') declaresFetch = true;
      if (ts.isIdentifier(n) && n.text === 'fetch') {
        const p = n.parent;
        const name = (ts.isPropertyAccessExpression(p) && p.name === n)
          || ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isPropertySignature(p)
            || ts.isPropertyDeclaration(p)) && p.name === n)
          || ts.isTypeQueryNode(p) || ts.isQualifiedName(p) || (declares(p) && p.name === n) || (ts.isBindingElement(p) && p.propertyName === n);
        if (!name) fetchReferences++;
      }
      if (ts.isPropertyAccessExpression(n) && n.name.text === 'fetch' && ts.isIdentifier(n.expression)
        && ['globalThis', 'global'].includes(n.expression.text)) qualifiedFetches++;
      if (ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression) && n.argumentExpression.text === 'fetch'
        && ts.isIdentifier(n.expression) && ['globalThis', 'global'].includes(n.expression.text)) qualifiedFetches++;
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'WebSocket') socketConstructors++;
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'fetch') fetchCalls++;
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        let base: ts.Expression = n.expression;
        while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) base = base.expression;
        if (ts.isIdentifier(base) && importedNames.has(base.text)) networkCalls++;
      }
      ts.forEachChild(n, child => visit(child, importedNames, inWorker));
    };
    visit(sf, new Set());
    const fetchUses = qualifiedFetches + (declaresFetch ? fetchCalls : fetchReferences);
    if (fetchUses) uses.add(`fetch ×${fetchUses}`);
    if (socketConstructors) uses.add(`new WebSocket ×${socketConstructors}`);
    if (networkCalls) uses.add(`network API calls ×${networkCalls}`);
    return [...uses].sort();
  }

  it('classifies every network module the Host loads, with exactly what it uses', async () => {
    const { HOST_NETWORK_MODULES } = await import(pathToFileURL(path.join(hostSrc, 'host-network-modules.ts')).href) as
      { HOST_NETWORK_MODULES: Record<string, { uses: readonly string[]; route: string; reason: string }> };
    const found = new Map<string, string[]>();
    for (const file of await hostImportGraph()) {
      if (/^apps\/host\/scripts\//.test(file)) continue;
      const uses = networkUses(file, read(path.join(repo, file)));
      if (uses.length) found.set(file, uses);
    }
    const table = new Map(Object.entries(HOST_NETWORK_MODULES).map(([file, row]) => [file, [...row.uses].sort()]));
    expect([...found.keys()].filter(file => !table.has(file)).sort(), 'network modules missing from apps/host/src/host-network-modules.ts').toEqual([]);
    expect([...table.keys()].filter(file => !found.has(file)).sort(), 'entries whose module opens no connection any more').toEqual([]);
    for (const [file, uses] of found) expect(table.get(file), file).toEqual(uses);
    const keys = Object.keys(HOST_NETWORK_MODULES);
    expect(keys, 'sorted').toEqual([...keys].sort());
    for (const [file, row] of Object.entries(HOST_NETWORK_MODULES)) {
      expect(['resolver', 'injected', 'loopback', 'no-connection', 'same-as-desktop'], file).toContain(row.route);
      expect(row.reason.length, file).toBeGreaterThan(10);
    }
  }, 60_000);
});

describe('module-level port setters the Host loads, classified for the Host', () => {
  const tableFile = path.join(hostSrc, 'desktop-module-setters.ts');
  const SETTER = /^(set|register|bind|configure|install|init)[A-Z]/;
  const MUTATORS = new Set(['set', 'push', 'add', 'unshift', 'splice', 'delete', 'clear']);
  type Entry = { status: string; where?: string; reason?: string };

  function settersIn(file: string): { setters: string[]; containers: string[] } {
    const sf = ts.createSourceFile(file, read(path.join(repo, file)), ts.ScriptTarget.Latest, true);
    const exported = new Set<string>();
    for (const statement of sf.statements) {
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) exported.add((element.propertyName ?? element.name).text);
    }
    const isExported = (node: ts.Statement) => !!ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    const slots = new Map<string, boolean>();
    const functions: Array<{ name: string; node: ts.Node }> = [];
    const containers: string[] = [];
    const unwrap = (n: ts.Expression | undefined): ts.Expression | undefined => {
      while (n && (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isParenthesizedExpression(n)
        || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n))) n = n.expression;
      return n;
    };
    for (const statement of sf.statements) {
      const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name) slots.set(clause.name.text, false);
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) slots.set(named.name.text, false);
      if (named && ts.isNamedImports(named)) for (const element of named.elements) if (!element.isTypeOnly) slots.set(element.name.text, false);
    }
    const bindingNames = (name: ts.BindingName): string[] => (ts.isIdentifier(name) ? [name.text]
      : name.elements.flatMap(element => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name))));
    for (const statement of sf.statements) {
      if (ts.isVariableStatement(statement)) {
        const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const declaration of statement.declarationList.declarations) {
          const init = unwrap(declaration.initializer);
          if (ts.isIdentifier(declaration.name)) {
            const name = declaration.name.text;
            const isFunction = !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
            if (isFunction && (isExported(statement) || exported.has(name))) {
              functions.push({ name, node: init! });
              continue;
            }
            const emptyContainer = !!init && ((ts.isNewExpression(init) && ts.isIdentifier(init.expression)
              && /^(Map|Set|WeakMap|WeakSet)$/.test(init.expression.text) && !init.arguments?.length)
              || (ts.isArrayLiteralExpression(init) && init.elements.length === 0));
            if (isExported(statement) && isConst && emptyContainer) containers.push(name);
          }
          for (const name of bindingNames(declaration.name)) slots.set(name, !isConst);
        }
      } else if (ts.isFunctionDeclaration(statement) && statement.name && (isExported(statement) || exported.has(statement.name.text))) {
        functions.push({ name: statement.name.text, node: statement });
      }
    }
    const isAssignment = (kind: ts.SyntaxKind) => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
    const isSlotTarget = (raw: ts.Expression | undefined): boolean => {
      const n = unwrap(raw);
      if (!n) return false;
      if (ts.isIdentifier(n)) return slots.get(n.text) === true;
      if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        const target = unwrap(n.expression);
        return !!target && ts.isIdentifier(target) && slots.has(target.text);
      }
      return false;
    };
    const moduleFunctions = new Map<string, ts.Node>();
    for (const statement of sf.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) moduleFunctions.set(statement.name.text, statement);
      if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
        const init = unwrap(declaration.initializer);
        if (ts.isIdentifier(declaration.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)))
          moduleFunctions.set(declaration.name.text, init);
      }
    }
    const writesMemo = new Map<string, boolean>();
    const writesSlot = (node: ts.Node, path: Set<string>): { writes: boolean; partial: boolean } => {
      let writes = false;
      let partial = false;
      const visit = (n: ts.Node): void => {
        if (writes) return;
        if (ts.isBinaryExpression(n) && isAssignment(n.operatorToken.kind) && isSlotTarget(n.left)) writes = true;
        if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
          && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) && isSlotTarget(n.operand)) writes = true;
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const callee = n.expression;
          if (ts.isIdentifier(callee.expression) && MUTATORS.has(callee.name.text) && slots.has(callee.expression.text)) writes = true;
          if (ts.isIdentifier(callee.expression) && callee.expression.text === 'Object' && callee.name.text === 'assign') {
            const target = unwrap(n.arguments[0]);
            if (target && ts.isIdentifier(target) && slots.has(target.text)) writes = true;
          }
        }
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && moduleFunctions.has(n.expression.text)) {
          const helper = n.expression.text;
          if (path.has(helper)) partial = true;
          else if (writesMemo.has(helper)) writes ||= writesMemo.get(helper)!;
          else {
            const result = writesSlot(moduleFunctions.get(helper)!, new Set([...path, helper]));
            if (result.writes || !result.partial) writesMemo.set(helper, result.writes);
            else partial = true;
            writes ||= result.writes;
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(node);
      return { writes, partial };
    };
    const setters = functions
      .filter(({ name, node }) => SETTER.test(name) && !/ForTest|ForTesting|^__/.test(name) && writesSlot(node, new Set([name])).writes)
      .map(({ name }) => name);
    return { setters, containers };
  }

  function bindsIn(file: string, name: string, inFunction?: string): boolean {
    const source = ts.createSourceFile(file, read(path.join(repo, file)), ts.ScriptTarget.Latest, true);
    const named = (n: ts.Node): ts.Node | undefined =>
      (ts.isFunctionDeclaration(n) && n.name?.text === inFunction)
      || (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === inFunction && n.initializer)
        ? n : ts.forEachChild(n, named);
    const sf = inFunction ? named(source) : source;
    if (!sf) return false;
    const isName = (n: ts.Node) => (ts.isIdentifier(n) && n.text === name) || (ts.isPropertyAccessExpression(n) && n.name.text === name);
    const isNullish = (n: ts.Node) => n.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(n) && n.text === 'undefined');
    let binds = false;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ((isName(n.expression) && !(n.arguments.length > 0 && n.arguments.every(isNullish))) || n.arguments.some(isName)
        || (ts.isPropertyAccessExpression(n.expression) && MUTATORS.has(n.expression.name.text) && isName(n.expression.expression)))) binds = true;
      if ((ts.isShorthandPropertyAssignment(n) && n.name.text === name) || (ts.isPropertyAssignment(n) && isName(n.initializer))) binds = true;
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return binds;
  }

  function table(): Array<{ key: string; entry: Entry; oneLine: boolean }> {
    const sf = ts.createSourceFile(tableFile, read(tableFile), ts.ScriptTarget.Latest, true);
    let literal: ts.ObjectLiteralExpression | undefined;
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'DESKTOP_MODULE_SETTERS'
        && n.initializer && ts.isObjectLiteralExpression(n.initializer)) literal = n.initializer;
      ts.forEachChild(n, visit);
    };
    visit(sf);
    assert.ok(literal, 'DESKTOP_MODULE_SETTERS not found');
    const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line;
    return literal.properties.map(property => {
      assert.ok(ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name) && ts.isObjectLiteralExpression(property.initializer),
        `unexpected entry ${property.getText(sf)}`);
      const entry: Entry = { status: '' };
      for (const field of property.initializer.properties) {
        assert.ok(ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) && ts.isStringLiteral(field.initializer));
        (entry as Record<string, string>)[field.name.text] = field.initializer.text;
      }
      return { key: property.name.text, entry, oneLine: line(property.getStart(sf)) === line(property.getEnd()) };
    });
  }

  it('classifies every setter the Host loads, and only those', async () => {
    const graph = await hostImportGraph();
    const texts = new Map(graph.map(file => [file, read(path.join(repo, file))]));
    const collected = new Set<string>();
    for (const file of graph) {
      if (!/^(apps\/desktop\/src|packages\/[^/]+\/src)\//.test(file) || /\/(_generated|vendor)\//.test(file)) continue;
      const { setters, containers } = settersIn(file);
      for (const name of setters) collected.add(`${file}#${name}`);
      for (const name of containers) {
        const mutation = new RegExp(`\\b${name}\\.(set|add|delete|clear|push|splice|unshift)\\(`);
        if ([...texts].some(([other, text]) => other !== file && mutation.test(text))) collected.add(`${file}#${name}`);
      }
    }
    const rows = table();
    const keys = rows.map(row => row.key);
    expect([...collected].filter(key => !keys.includes(key)).sort(), 'setters missing from desktop-module-setters.ts').toEqual([]);
    expect(keys.filter(key => !collected.has(key)), 'entries whose setter is gone').toEqual([]);
  }, 60_000);

  async function hostCallersOf(file: string, fn: string): Promise<string[]> {
    const callers: string[] = [];
    for (const other of await hostImportGraph()) {
      if (other === file || !/^apps\/host\/src\//.test(other)) continue;
      const text = read(path.join(repo, other));
      if (!text.includes(fn)) continue;
      const sf = ts.createSourceFile(other, text, ts.ScriptTarget.Latest, true);
      let calls = false;
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ((ts.isIdentifier(n.expression) && n.expression.text === fn)
          || (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === fn))) calls = true;
        if (!calls) ts.forEachChild(n, visit);
      };
      visit(sf);
      if (calls) callers.push(other);
    }
    return callers;
  }

  it('keeps the table sorted, one entry per line, each status with its evidence', async () => {
    const rows = table();
    const keys = rows.map(row => row.key);
    expect(keys).toEqual([...keys].sort());
    expect(rows.filter(row => !row.oneLine).map(row => row.key)).toEqual([]);
    for (const { key, entry } of rows) {
      expect(['bound', 'pending', 'not-applicable', 'internal'], key).toContain(entry.status);
      expect(entry.reason ?? '', key).not.toMatch(/\bto be (assigned|decided|added)\b/i);
      if (entry.status === 'bound') {
        expect(entry.where, key).toMatch(/^apps\/host\//);
        const [whereFile, whereFunction] = entry.where!.split('#');
        expect(bindsIn(whereFile, key.split('#')[1], whereFunction), `${key} not bound in ${entry.where}`).toBe(true);
        if (whereFunction) expect((await hostCallersOf(whereFile, whereFunction)).length, `${entry.where} is never called`).toBeGreaterThan(0);
      } else {
        expect(entry.reason?.trim(), key).toBeTruthy();
        expect(entry.reason, key).not.toMatch(/release table[^)]*\bline\s*\d/);
        expect(entry.reason, key).not.toMatch(/\.(ts|tsx|mts|cts|js|mjs|cjs):\d/);
        if (entry.status === 'pending') expect(entry.reason, key).toMatch(/\brow \w+|[甲乙]/);
      }
    }
  }, 60_000);
});

describe('desktop modules the Host loads that read the build region, classified for the Host', () => {
  const tableFile = path.join(hostSrc, 'desktop-region-readers.ts');
  const REGION_CONSTANTS = new Set(['CURRENT_CINDY_REGION', 'CURRENT_APP_ID']);
  const REGION_ENV = /^(VITE_)?CINDY_AUTH_REGION$/;

  function fallbacksIn(file: string): string[] {
    const sf = ts.createSourceFile(file, read(path.join(repo, file)), ts.ScriptTarget.Latest, true);
    const found = new Set<string>();
    const isRegion = (n: ts.Expression) => ts.isStringLiteralLike(n) && (n.text === 'cn' || n.text === 'global');
    const enclosing = (n: ts.Node): string => {
      for (let at: ts.Node | undefined = n.parent; at; at = at.parent) {
        if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) return at.name.getText(sf);
        if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && ts.isVariableDeclaration(at.parent)) return at.parent.name.getText(sf);
      }
      return '<module>';
    };
    const visit = (n: ts.Node): void => {
      if (ts.isConditionalExpression(n) && isRegion(n.whenTrue) && isRegion(n.whenFalse)
        && (n.whenTrue as ts.StringLiteralLike).text !== (n.whenFalse as ts.StringLiteralLike).text
        && ts.isBinaryExpression(n.condition) && n.condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        && isRegion(n.condition.right) && (n.condition.right as ts.StringLiteralLike).text === (n.whenTrue as ts.StringLiteralLike).text) {
        found.add(`${enclosing(n)}:realm-fallback`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return [...found];
  }

  function readsIn(file: string): string[] {
    const sf = ts.createSourceFile(file, read(path.join(repo, file)), ts.ScriptTarget.Latest, true);
    const found = new Set<string>();
    const isEnv = (n: ts.Expression) => /^(import\.meta\.env|process\.env)$/.test(n.getText(sf).replace(/\?/g, ''));
    const visit = (n: ts.Node): void => {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)
        && /(^|\/)brandRegion(\.(js|ts))?$/.test(n.moduleSpecifier.text)) {
        const named = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause;
        if (named && ts.isNamespaceImport(named)) found.add('*');
        if (named && (ts.isNamedImports(named) || ts.isNamedExports(named))) {
          for (const element of named.elements) {
            const name = (element.propertyName ?? element.name).text;
            if (REGION_CONSTANTS.has(name)) found.add(name);
          }
        }
        if (ts.isExportDeclaration(n) && !n.exportClause) found.add('*');
      }
      if (ts.isPropertyAccessExpression(n) && REGION_ENV.test(n.name.text) && isEnv(n.expression)) found.add('env');
      if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)
        && REGION_ENV.test(n.argumentExpression.text) && isEnv(n.expression)) found.add('env');
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return [...found];
  }

  function table(): Array<{ key: string; host: string; oneLine: boolean }> {
    const sf = ts.createSourceFile(tableFile, read(tableFile), ts.ScriptTarget.Latest, true);
    let literal: ts.ObjectLiteralExpression | undefined;
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'DESKTOP_REGION_READERS'
        && n.initializer && ts.isObjectLiteralExpression(n.initializer)) literal = n.initializer;
      ts.forEachChild(n, visit);
    };
    visit(sf);
    assert.ok(literal, 'DESKTOP_REGION_READERS not found');
    const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line;
    return literal.properties.map(property => {
      assert.ok(ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name) && ts.isObjectLiteralExpression(property.initializer),
        `unexpected entry ${property.getText(sf)}`);
      let host = '';
      for (const field of property.initializer.properties) {
        assert.ok(ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) && field.name.text === 'host'
          && ts.isStringLiteral(field.initializer), `unexpected field in ${property.name.text}`);
        host = field.initializer.text;
      }
      return { key: property.name.text, host, oneLine: line(property.getStart(sf)) === line(property.getEnd()) };
    });
  }

  it('lists every region reader the Host loads, and only those', async () => {
    const collected = new Set<string>();
    for (const file of await hostImportGraph()) {
      const text = read(path.join(repo, file));
      if (/^apps\/host\/src\//.test(file) && /['"`]cn['"`]/.test(text)) for (const what of fallbacksIn(file)) collected.add(`${file}#${what}`);
      if (!/^(apps\/desktop\/src|packages\/[^/]+\/src)\//.test(file) || /\/(_generated|vendor)\//.test(file)) continue;
      if (/brandRegion|CINDY_AUTH_REGION/.test(text)) for (const what of readsIn(file)) collected.add(`${file}#${what}`);
    }
    const keys = table().map(row => row.key);
    expect([...collected].filter(key => !keys.includes(key)).sort(), 'region readers missing from desktop-region-readers.ts').toEqual([]);
    expect(keys.filter(key => !collected.has(key)), 'entries that no longer read the region').toEqual([]);
  }, 60_000);
});

describe('Desktop provider writers', () => {
  const source = (file: string) => read(path.resolve(hostSrc, '../../desktop/src/main', file + '.ts'));
  const group = (name: string) => source('provider-group/' + name);

  it('share the subscription writer for settings, remote decisions, reshare and binding mutations', () => {
    for (const name of ['ipc', 'reshareRuntime']) assert.match(group(name), /withWriter: withDesktopSubscriptionWriter/);
    assert.match(group('commandDispatchCore'), /return ports.withWriter\(run\)/);
    assert.match(group('management'), /'manage-group' \? withDesktopSubscriptionWriter\(execute\)/);
    assert.equal(group('remoteRegistration').match(/=> withDesktopSubscriptionWriter\(/g)?.length, 2);
    assert.match(group('store'), /desktopSubscriptionMutation\(view.writeProviderGroup\)/);
    assert.match(group('bindings.desktop'), /desktopSubscriptionMutation\(bindings.writeProviderGroupBinding\)/);
    assert.match(source('subscription-accounts/service'), /return withDesktopSubscriptionWriter\(execute\)/);
    assert.match(source('subscription-accounts/existingLogins'), /attach: .* => withDesktopSubscriptionWriter\(/);
  });

  it('route every provider file write through the drainable barrier', () => {
    for (const name of ['sessionPrefs', 'coolingStore']) assert.doesNotMatch(group(name), /await store\.updateAtomic\(|return store\.updateAtomic\(\(/);
    for (const file of ['subscription-accounts/store', 'subscription-accounts/apiKeyMembers']) {
      assert.doesNotMatch(source(file), /await store\.updateAtomic\(/);
      assert.match(source(file), /runDesktopProviderWork\(\(\) => store\.updateAtomic\(\.\.\.args\)\)/);
    }
    assert.match(group('ipc'), /runDesktopProviderWork\(\(\) => dispatch\(raw\)\)/);
    assert.match(group('remoteRegistration'), /handle: \(controller, raw\) => runDesktopProviderWork\(/);
    assert.match(group('management'), /await runDesktopProviderWork\(/);
    assert.match(source('subscription-accounts/runtime'), /requireProviderIdle\('subscription'/);
    assert.match(group('reshareRuntime'), /requireProviderIdle\('reshare'/);
    const writer = source('subscription-accounts/quotaWriterCore');
    assert.match(writer, /side === 'desktop' \? holdDesktopProviderWork\(\)/);
    assert.match(writer, /if \(side === 'desktop'\) assertDesktopProviderOpen\(\)/);
  });

  it('cover placement, repair, plugin engine, usage sequence, account hold and fast policy files with the same barrier', () => {
    for (const file of ['subscription-accounts/placement', 'plugin-engine-accounts/store']) {
      assert.doesNotMatch(source(file), /await (file|store)\.updateAtomic\(/);
      assert.match(source(file), /runDesktopProviderWork\(\(\) => (file|store)\.updateAtomic\(\.\.\.args\)\)/);
    }
    assert.match(source('subscription-accounts/upgradeSplitRepair'), /runDesktopProviderWork\(\(\) => file\.updateAtomic\(/);
    for (const name of ['usageSeqStore', 'localOpenAiAccountsCore']) assert.match(group(name), /runDesktopProviderWork\(\(\) => store\.updateAtomic\(/);
    assert.match(group('coolingStore'), /runDesktopProviderWork\(\(\) => pluginEngineAccountStore\.updateAtomic\(/);
    const fast = group('fastPolicyStore');
    assert.equal(fast.match(/createOverrideSettingsFile</g)?.length, fast.match(/barred\(createOverrideSettingsFile</g)?.length);
    assert.match(source('subscription-accounts/service'), /isPluginEngineProviderIdShape\(command\.providerId\)\) return runDesktopProviderWork\(execute\)/);
    assert.doesNotMatch(source('subscription-accounts/runtime'), /function currentRuntime\(\): OwnerRuntime \{\n\s*assertDesktopProviderOpen/);
    const shared = new Set(['provider-group/storeCore.ts', 'provider-group/bindings.ts']);
    const unguarded: string[] = [];
    for (const root of ['provider-group', 'subscription-accounts', 'plugin-engine-accounts']) {
      const dir = path.resolve(hostSrc, '../../desktop/src/main', root);
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.ts') || shared.has(`${root}/${name}`)) continue;
        const text = read(path.join(dir, name));
        if (/createOverrideSettingsFile[<(]/.test(text) && !/from '(\.\.\/provider-group)?\.?\/?writeBarrierCore\.js'/.test(text)) unguarded.push(`${root}/${name}`);
      }
    }
    assert.deepEqual(unguarded, []);
  });

  it('wire the Host group rule and group device admission only when the group device dispatch is injected, and main.ts injects none', () => {
    const runtime = read(path.join(hostSrc, 'agent/runtime.ts'));
    assert.equal(runtime.match(/isHostGroupAssigned\(/g)?.length, 1);
    assert.match(runtime, /\.\.\.\(options\.providerGroupDevices && options\.readProviderGroupBinding\n\s+\? \{ isGroupAssigned:/);
    assert.match(runtime, /options\.providerGroupDevices\?\.admitsDevice\(id, opts\.agentDeviceId\) === true/);
    assert.match(runtime, /const remoteTaskStarter = sharedModelTasks\?\.startDeviceAgentSession \?\? deviceStarter;/);
    assert.match(runtime, /startDeviceAgentSession: remoteTaskStarter && \(options\.providerGroupDevices\?\.guardStarter \?\? \(starter => starter\)\)\(remoteTaskStarter\),/);
    assert.equal(runtime.match(/\?\.guardStarter\b/g)?.length, 1, 'one guard outside both the computer and the share starter');
    assert.doesNotMatch(read(path.join(hostSrc, 'main.ts')), /providerGroupDevices/);
  });

  const toPosix = (file: string) => file.replaceAll('\\', '/');

  function readHostProductionFiles(): Map<string, string> {
    const files = (fs.readdirSync(hostSrc, { recursive: true }) as string[])
      .map(toPosix)
      .filter(file => /\.(ts|mts|cts|mjs|cjs|js)$/.test(file) && !/\.test\.|(^|\/)test-support\/|(^|\/)node_modules\//.test(file))
      .sort();
    return new Map(files.map(file => [file, read(path.join(hostSrc, file))]));
  }

  function resolveHostImport(fromFile: string, spec: string): string {
    if (!spec.startsWith('.')) return spec;
    return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec)).replace(/\.[cm]?[jt]s$/, '');
  }

  function collectHostValueImports(file: string, text: string): { raw: string[]; resolved: string[] } {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
    const raw: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
        const clause = n.importClause;
        const bindings = clause?.namedBindings;
        const typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!bindings && ts.isNamedImports(bindings)
          && bindings.elements.every(element => element.isTypeOnly)));
        if (!typeOnly) raw.push(n.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && !n.isTypeOnly) {
        raw.push(n.moduleSpecifier.text);
      } else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) {
        for (const arg of n.arguments) if (ts.isStringLiteralLike(arg)) raw.push(arg.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return { raw, resolved: raw.map(spec => resolveHostImport(file, spec)) };
  }

  function normalizeHostFiles(rawFiles: ReadonlyMap<string, string>): Map<string, string> {
    return new Map([...rawFiles.entries()].map(([file, text]) => [toPosix(file), text]));
  }

  type HostImportGraphEntry = { file: string; raw: string[]; resolved: string[] };
  const RELEVANT_HOST_IMPORT = /provider-group|owner-lifecycle/;
  const parsedHostImports = new Map<string, { text: string; raw: string[]; resolved: string[] }>();

  function buildHostImportGraph(files: Map<string, string>): HostImportGraphEntry[] {
    return [...files.entries()].map(([file, text]) => {
      if (!RELEVANT_HOST_IMPORT.test(text)) return { file, raw: [], resolved: [] };
      const cached = parsedHostImports.get(file);
      if (cached && cached.text === text) return { file, raw: cached.raw, resolved: cached.resolved };
      const parsed = collectHostValueImports(file, text);
      if (!cached) parsedHostImports.set(file, { text, ...parsed });
      return { file, ...parsed };
    });
  }

  const MAIN_GROUP_CUTOVER = /^(const providerGroupCutover = createHostProviderGroupCutover\(\{\n(?: {2}\S.*\n)+\})\);$/m;

  function hostDormantOwnerReachabilityProblem(files: Map<string, string>, graph: HostImportGraphEntry[]): string | null {
    const importersOf = (target: string, fallback: RegExp) => graph
      .filter(({ raw, resolved }) => resolved.includes(target) || raw.some(name => fallback.test(name)))
      .map(({ file }) => file).sort();
    const ownerImporters = importersOf('assembly/provider-group-owner', /(^|\/)provider-group-owner(\.[cm]?[jt]s)?$/);
    if (JSON.stringify(ownerImporters) !== JSON.stringify(['assembly/provider-group/provider-group-host.ts'])) {
      return `provider-group-owner value importers must be only the dormant host factory, got ${JSON.stringify(ownerImporters)}`;
    }
    const ownerCallers = [...files.entries()]
      .filter(([file, text]) => file !== 'assembly/provider-group-owner.ts'
        && /\b(wireHostProviderGroupOwner|createHostProviderGroupStore)\b/.test(text))
      .map(([file]) => file).sort();
    if (JSON.stringify(ownerCallers) !== JSON.stringify(['assembly/provider-group/provider-group-host.ts'])) {
      return `provider-group-owner factory callers must be only the dormant host factory, got ${JSON.stringify(ownerCallers)}`;
    }
    const cutover = 'assembly/provider-group/provider-group-cutover.ts';
    const hostImporters = importersOf('assembly/provider-group/provider-group-host', /(^|\/)provider-group-host(\.[cm]?[jt]s)?$/);
    if (JSON.stringify(hostImporters) !== JSON.stringify([cutover])) {
      return `provider-group-host must be imported only by the cutover, got ${JSON.stringify(hostImporters)}`;
    }
    const hostCallers = [...files.entries()]
      .filter(([file, text]) => file !== 'assembly/provider-group/provider-group-host.ts'
        && /\b(createHostProviderGroupHost|hostProviderGroupOwnerSources)\b/.test(text))
      .map(([file]) => file).sort();
    if (JSON.stringify(hostCallers) !== JSON.stringify([cutover])) {
      return `provider-group-host must be called only by the cutover, got ${JSON.stringify(hostCallers)}`;
    }
    const cutoverSource = files.get(cutover) ?? '';
    if (!/const host = evidence\.entries\.some\(entry => entry\.channel === GROUP_COMMAND\) \? createHostProviderGroupHost\(\) : null;/.test(cutoverSource)
      || (cutoverSource.match(/\bcreateHostProviderGroupHost\(/g)?.length ?? 0) !== 1
      || !/^const PRODUCTION: HostProviderGroupCutoverEvidence = \{ entries: HOST_IPC_ENTRIES, executionGate: \{ open: \(\) => true \} \};$/m.test(cutoverSource)
      || !/^ {2}evidence: HostProviderGroupCutoverEvidence = PRODUCTION,$/m.test(cutoverSource)) {
      return 'the cutover must build the group owner once, only when the contract declares the group command, and open it by the product contract alone';
    }
    const cutoverUsers = [...files.entries()]
      .filter(([file, text]) => file !== cutover && /\bcreateHostProviderGroupCutover\b|\/provider-group-cutover(\.[cm]?[jt]s)?['"]/.test(text))
      .map(([file]) => file).sort();
    if (JSON.stringify(cutoverUsers) !== JSON.stringify(['main.ts'])
      || !MAIN_GROUP_CUTOVER.test(files.get('main.ts') ?? '')
      || (files.get('main.ts')?.match(/\bcreateHostProviderGroupCutover\(/g)?.length ?? 0) !== 1) {
      return `main.ts alone builds the group cutover, once and with the product's own evidence, got ${JSON.stringify(cutoverUsers)}`;
    }
    const familyImporters = importersOf('assembly/provider-group/provider-group', /(^|\/)provider-group\/provider-group(\.[cm]?[jt]s)?$/);
    const familyUsers = JSON.stringify(['assembly/provider-group/provider-group-host.ts', 'assembly/wiring/provider-group.ts']);
    if (JSON.stringify(familyImporters) !== familyUsers) {
      return `the provider-group family helper must be imported only by the host factory and the production wiring, got ${JSON.stringify(familyImporters)}`;
    }
    const familyCallers = [...files.entries()]
      .filter(([file, text]) => file !== 'assembly/provider-group/provider-group.ts'
        && /\b(registeredHostProviderGroupOwner|registerHostProviderGroupOwner)\b/.test(text))
      .map(([file]) => file).sort();
    if (JSON.stringify(familyCallers) !== familyUsers) {
      return `the provider-group family must be used only by the host factory and the production wiring, got ${JSON.stringify(familyCallers)}`;
    }
    const wiringImporters = importersOf('assembly/wiring/provider-group', /(^|\/)wiring\/provider-group(\.[cm]?[jt]s)?$/);
    if (JSON.stringify(wiringImporters) !== JSON.stringify(['assembly/wiring/index.ts'])
      || (files.get('assembly/wiring/index.ts') ?? '').split('...wireProviderGroup(ports),').length !== 2) {
      return 'the production wiring must hand the provider-group family to the channel exactly once';
    }
    const lifecycleImporters = importersOf('assembly/provider-group/owner-lifecycle', /(^|\/)owner-lifecycle(\.[cm]?[jt]s)?$/);
    if (JSON.stringify(lifecycleImporters) !== JSON.stringify([
      cutover,
      'assembly/provider-group/provider-group-host.ts',
      'assembly/provider-group/provider-group.ts',
    ])) {
      return `dormant owner-lifecycle importers must stay within assembly/provider-group, got ${JSON.stringify(lifecycleImporters)}`;
    }
    const main = files.get('main.ts') ?? '';
    if (/provider-group-owner|provider-group-host|provider-group-share-read|createHostGroupShareRead|wireHostProviderGroupOwner|createHostProviderGroupStore|createHostProviderGroupHost|registeredHostProviderGroupOwner|wireProviderGroup\b/.test(main)) {
      return 'main.ts must not reference dormant provider-group owner, host factory, or share-read';
    }
    return null;
  }

  function hostGroupShareReadProblem(rawFiles: ReadonlyMap<string, string>): string | null {
    const files = normalizeHostFiles(rawFiles);
    const graph = buildHostImportGraph(files);
    const loaders = [...files.entries()]
      .filter(([file, text]) => file !== 'assembly/provider-group-share-read.ts'
        && /provider-group-share-read(\.[cm]?[jt]s)?['"]|\bcreateHostGroupShareRead\b/.test(text))
      .map(([file]) => file).sort();
    if (JSON.stringify(loaders) !== JSON.stringify(['assembly/provider-group-owner.ts', 'assembly/shared-model-source.ts'])) {
      return `group share read loaders must be only assembly/provider-group-owner.ts and assembly/shared-model-source.ts, got ${JSON.stringify(loaders)}`;
    }
    const sharedModels = files.get('assembly/shared-model-source.ts') ?? '';
    if (/provider-group-(?!share-read)|provider-group\//.test(sharedModels)) {
      return 'assembly/shared-model-source.ts may load only the share read, never the dormant group owner or its runtime';
    }
    const reachability = hostDormantOwnerReachabilityProblem(files, graph);
    if (reachability) return reachability;
    const shareRead = files.get('assembly/provider-group-share-read.ts') ?? '';
    if (/\bagentNet\s*[:(]|guestPrefs|guestEvents/.test(shareRead)) {
      return 'the read-only port wires Agent-Net route writes, real removal retries, or guest events';
    }
    return null;
  }

  function hostGroupStorageProblem(rawFiles: ReadonlyMap<string, string>): string | null {
    const files = normalizeHostFiles(rawFiles);
    const main = files.get('main.ts') ?? '';
    const cutover = files.get('assembly/provider-group/provider-group-cutover.ts') ?? '';
    if (!/const storage = host\?\.storage \?\? createHostGroupStorage\(\(\) => null\);/.test(cutover)
      || (cutover.match(/\bcreateHostGroupStorage\(/g)?.length ?? 0) !== 1) {
      return 'the cutover must use the storage of the group owner, or one read-only storage with () => null while there is no owner';
    }
    if (!/^const \{ groups: hostProviderGroups, bindings: hostProviderBindings \} = providerGroupCutover\.storage;$/m.test(main)) {
      return 'main.ts must read groups and bindings from the cutover';
    }
    if (/createHostGroupStorage\(|createProviderGroupStore\(|createProviderGroupBindings\(|createHostProviderGroupStore\(|createHostProviderGroupHost\(|wireHostProviderGroupOwner\(/.test(main)) {
      return 'main.ts must not build raw group stores or dormant owner storage';
    }
    const graph = buildHostImportGraph(files);
    const storageImporters = graph
      .filter(({ raw, resolved }) => resolved.includes('assembly/provider-group-storage')
        || raw.some(name => /(^|\/)provider-group-storage(\.[cm]?[jt]s)?$/.test(name)))
      .map(({ file }) => file).sort();
    const storageUsers = JSON.stringify(['assembly/provider-group-owner.ts', 'assembly/provider-group/provider-group-cutover.ts']);
    if (JSON.stringify(storageImporters) !== storageUsers) {
      return `only the group owner and the cutover may import provider-group-storage, got ${JSON.stringify(storageImporters)}`;
    }
    const storageCallers = [...files.entries()]
      .filter(([file, text]) => file !== 'assembly/provider-group-storage.ts' && /\bcreateHostGroupStorage\(/.test(text))
      .map(([file]) => file).sort();
    if (JSON.stringify(storageCallers) !== storageUsers) {
      return `only the group owner and the cutover may call createHostGroupStorage, got ${JSON.stringify(storageCallers)}`;
    }
    const ownerSource = files.get('assembly/provider-group-owner.ts') ?? '';
    if ((ownerSource.match(/\bcreateHostGroupStorage\(/g)?.length ?? 0) !== 1
      || !/const storage = createHostGroupStorage\(writer\.policy\);/.test(ownerSource)) {
      return 'assembly/provider-group-owner.ts must call createHostGroupStorage(writer.policy) exactly once';
    }
    const reachability = hostDormantOwnerReachabilityProblem(files, graph);
    if (reachability) return reachability;
    const rawImporters = graph
      .filter(({ raw }) => raw.some(name => /\/provider-group\/(storeCore|bindings|store|bindings\.desktop)(\.[cm]?[jt]s)?$/.test(name)))
      .map(({ file }) => file).sort();
    if (JSON.stringify(rawImporters) !== JSON.stringify(['assembly/provider-group-storage.ts'])) {
      return `raw group store and bindings must be reached only inside assembly/provider-group-storage.ts, got ${JSON.stringify(rawImporters)}`;
    }
    const storage = files.get('assembly/provider-group-storage.ts') ?? '';
    if (!/acquireSubscriptionWriter\('host', current\)/.test(storage)) {
      return 'assembly/provider-group-storage.ts must acquire the host subscription writer';
    }
    for (const name of ['completeProviderGroupBindingCleanup', 'completeProviderGroupReshareCleanup']) {
      if (!new RegExp(`${name}: guarded\\(store\\.${name}\\)`).test(storage)) return `missing guarded store.${name}`;
    }
    for (const name of ['writeProviderGroupBinding', 'markProviderGroupReleased', 'pruneProviderGroupBindings']) {
      if (!new RegExp(`${name}: guarded\\(raw\\.${name}\\)`).test(storage)) return `missing guarded raw.${name}`;
    }
    return null;
  }

  const HOST_SHARE_BOUNDARY_USERS: Record<string, readonly string[]> = {
    'provider-share-boundary': ['assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-cutover.ts'],
    createHostProviderShareBoundary: ['assembly/provider-share-boundary.ts', 'assembly/provider-share-cutover.ts'],
    providerShareBoundaryCore: ['assembly/provider-share-boundary.ts'],
    onDesktopSettingsCommitted: [
      'assembly/device-link-settings-observation-runtime.ts', 'assembly/provider-share-boundary.ts',
      'assembly/provider-share-cutover-production.ts', 'assembly/provider-share-cutover.ts',
      'assembly/settings-observation-links.ts', 'device-link/settingsObservationLinksCore.ts', 'main.ts',
    ],
    onHostMainWindowConnected: [
      'assembly/remote-desktop.ts', 'assembly/settings-observation-links.ts', 'ipc/document-lifetime.ts',
    ],
    createHostProviderShareCutover: ['assembly/provider-share-cutover-production.ts', 'assembly/provider-share-cutover.ts'],
    wireHostProviderShareCutover: ['assembly/provider-share-cutover-production.ts', 'main.ts'],
    createHostShareGuestExecution: ['assembly/provider-share-guest-execution.ts', 'assembly/shared-model-tasks.ts'],
  };

  function hostShareBoundaryProblem(rawFiles: ReadonlyMap<string, string>): string | null {
    const files = normalizeHostFiles(rawFiles);
    for (const [name, allowed] of Object.entries(HOST_SHARE_BOUNDARY_USERS)) {
      const users = [...files.entries()].filter(([, text]) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(text)).map(([file]) => file).sort();
      if (JSON.stringify(users) !== JSON.stringify(allowed)) return `${name} must be reached only through the sharing cutover, got ${JSON.stringify(users)}`;
    }
    const main = files.get('main.ts') ?? '';
    const passed = 'onDesktopSettingsCommitted: hostSettingsObservation.onDesktopSettingsCommitted,';
    if (main.split('onDesktopSettingsCommitted').length !== 3 || !main.includes(passed)) return 'main.ts only hands the settings commits to the sharing cutover';
    if (main.split('wireHostProviderShareCutover(').length !== 2) return 'main.ts builds the sharing cutover once';
    if (/\bevidence\b/.test(files.get('assembly/provider-share-cutover-production.ts') ?? '')) return 'production sharing takes its evidence from the contract and the release alone';
    return null;
  }

  it('keep the Host share boundary supply, its two sources and the one share execution behind the sharing cutover', () => {
    const files = readHostProductionFiles();
    assert.equal(hostShareBoundaryProblem(files), null);
    const windowsPaths = new Map([...files.entries()].map(([file, text]) => [file.replaceAll('/', '\\'), text]));
    assert.equal(hostShareBoundaryProblem(windowsPaths), null, 'Windows path separators must normalize identically');
    const mutations: Record<string, [file: string, added: string]> = {
      'main builds the supply': ['main.ts', "import { createHostProviderShareBoundary } from './assembly/provider-share-boundary.js';"],
      'main loads the supply without naming it': ['main.ts', "import * as supply from './assembly/provider-share-boundary.js';"],
      'main subscribes to desktop settings commits': ['main.ts', 'hostSettingsObservation.onDesktopSettingsCommitted(() => {});'],
      'another module listens for the main window': ['assembly/wiring/index.ts', "import { onHostMainWindowConnected } from '../../ipc/document-lifetime.js';"],
      'main opens sharing with evidence of its own': ['assembly/provider-share-cutover-production.ts', 'const evidence = { entries: [], release: () => null };'],
      'main builds a second sharing cutover': ['main.ts', 'void wireHostProviderShareCutover(hostWiringServices, null as never);'],
      'the sharing cutover keeps a share execution of its own': ['assembly/provider-share-cutover.ts', "import { createHostShareGuestExecution } from './provider-share-guest-execution.js';"],
      'another module builds the core': ['assembly/provider-group-wiring.ts', "import { createShareBoundary } from '../agent/wave4/providerShareBoundaryCore.js';"],
    };
    for (const [name, [file, added]] of Object.entries(mutations)) {
      assert.ok(files.has(file), file);
      assert.notEqual(hostShareBoundaryProblem(new Map(files).set(file, `${files.get(file)}\n${added}\n`)), null, name);
    }
  });

  it('keep the Host group share read read-only, loaded by the dormant group owner and shared model tasks alone', () => {
    const files = readHostProductionFiles();
    assert.equal(hostGroupShareReadProblem(files), null);
    const windowsPaths = new Map([...files.entries()].map(([file, text]) => [file.replaceAll('/', '\\'), text]));
    assert.equal(hostGroupShareReadProblem(windowsPaths), null, 'Windows path separators must normalize identically');
    const mutate = (file: string, update: (text: string) => string) => {
      const copy = new Map(files);
      copy.set(file, update(copy.get(file) ?? ''));
      return copy;
    };
    const mutations: Record<string, Map<string, string>> = {
      'main imports share-read': mutate('main.ts', text => `import { createHostGroupShareRead } from './assembly/provider-group-share-read.js';\n${text}`),
      'active assembly calls createHostGroupShareRead': mutate('assembly/provider-group-wiring.ts', text => `${text}\ncreateHostGroupShareRead;`),
      'main imports dormant top-level host factory': mutate('main.ts', text => `import { createHostProviderGroupHost } from './assembly/provider-group/provider-group-host.js';\n${text}`),
      'main opens the groups with evidence of its own': mutate('main.ts', text => text.replace(MAIN_GROUP_CUTOVER, '$1, { entries: [{ channel: "provider-group:command" }] });')),
      'main builds a second cutover': mutate('main.ts', text => `${text}\nvoid createHostProviderGroupCutover();`),
      'another module builds the cutover': mutate('assembly/wiring/index.ts', text => `import { createHostProviderGroupCutover } from '../provider-group/provider-group-cutover.js';\n${text}`),
      'the cutover builds the owner while the contract is silent': mutate('assembly/provider-group/provider-group-cutover.ts', text => text.replace('evidence.entries.some(entry => entry.channel === GROUP_COMMAND) ? ', 'true ? ')),
      'main imports dormant owner directly': mutate('main.ts', text => `import { wireHostProviderGroupOwner } from './assembly/provider-group-owner.js';\n${text}`),
      'production wiring drops the group family': mutate('assembly/wiring/index.ts', text => text.replace('    ...wireProviderGroup(ports),\n', '')),
      'main reads the group owner past the wiring': mutate('main.ts', text => `import { wireProviderGroup } from './assembly/wiring/provider-group.js';\n${text}`),
      'shared model tasks load the dormant owner': mutate('assembly/shared-model-source.ts', text => `import { wireHostProviderGroupOwner } from './provider-group-owner.js';\n${text}`),
      'shared model tasks load the group storage': mutate('assembly/shared-model-source.ts', text => `import { createHostGroupStorage } from './provider-group-storage.js';\n${text}`),
      'share-read wires guestEvents': mutate('assembly/provider-group-share-read.ts', text => `${text}\nvoid guestEvents;`),
    };
    for (const [name, mutated] of Object.entries(mutations)) {
      assert.notEqual(hostGroupShareReadProblem(mutated), null, name);
    }
  });

  it('keep Host provider group writes behind one storage assembly', () => {
    const files = readHostProductionFiles();
    assert.equal(hostGroupStorageProblem(files), null);
    const windowsPaths = new Map([...files.entries()].map(([file, text]) => [file.replaceAll('/', '\\'), text]));
    assert.equal(hostGroupStorageProblem(windowsPaths), null, 'Windows path separators must normalize identically');
    const mutate = (file: string, update: (text: string) => string) => {
      const copy = new Map(files);
      copy.set(file, update(copy.get(file) ?? ''));
      return copy;
    };
    const mutations: Record<string, Map<string, string>> = {
      'another module imports provider-group-storage': mutate('assembly/provider-group-wiring.ts', text => `import { createHostGroupStorage } from './provider-group-storage.js';\n${text}`),
      'main builds a second group storage': mutate('main.ts', text => `${text}\ncreateHostGroupStorage(() => null);`),
      'the cutover passes a live writer policy': mutate('assembly/provider-group/provider-group-cutover.ts', text => text.replace('createHostGroupStorage(() => null);', 'createHostGroupStorage(() => activePolicy);')),
      'the cutover ignores the storage of the owner': mutate('assembly/provider-group/provider-group-cutover.ts', text => text.replace('host?.storage ?? ', '')),
      'main reads groups from somewhere else': mutate('main.ts', text => text.replace('= providerGroupCutover.storage;', '= otherStorage;')),
      'main activates dormant host factory': mutate('main.ts', text => `import { createHostProviderGroupHost } from './assembly/provider-group/provider-group-host.js';\n${text}`),
      'main activates dormant owner directly': mutate('main.ts', text => `import { createHostProviderGroupStore } from './assembly/provider-group-owner.js';\n${text}`),
      'dormant owner builds a second group storage': mutate('assembly/provider-group-owner.ts', text => `${text}\ncreateHostGroupStorage(() => null);`),
      'another module imports raw storeCore': mutate('assembly/provider-group-wiring.ts', text => `import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.js';\n${text}`),
    };
    for (const [name, mutated] of Object.entries(mutations)) {
      assert.notEqual(hostGroupStorageProblem(mutated), null, name);
    }
  });
});
