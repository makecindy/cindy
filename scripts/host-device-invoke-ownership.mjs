const entries = [
  ['maker:companion-live:read', '同账号已接纳设备按伙伴归属读取实时状态、回复与历史，发送前复核', 'apps/host/src/assembly/companion-live.ts:40', 'maker-ipc/register.ts'],
  ['maker:companion-cloud:caps', '设备协商交接版本与本机接收能力', 'apps/host/src/device-link.ts:447'],
  ['maker:companion-cloud:targets', '当前主力按可选 botId 列出实际可接收的目标', 'apps/host/src/agent/companion-runtime.ts:932'],
  ['maker:companion-cloud:hand-over', '当前主力按伙伴、目标及忙时策略执行交接', 'apps/host/src/agent/companion-runtime.ts:933'],
  ['maker:companion-cloud:flush', '当前主力按 botId 刷写源伙伴副本', 'apps/host/src/agent/companion-runtime.ts:937'],
  ['git-review:remote-op', '受控设备按原连接、会话可见性及本地或 SSH 工作区提交只读审阅结果',
    'apps/host/src/assembly/device-git-review.ts:91', 'git-review/device-op.ts'],
  ['file-browser:remote-op', '受控设备按原连接、会话可见性和停写状态读写本机工作区文件，访客只到被共享的工作区',
    'apps/host/src/assembly/device-file-browser.ts:30', 'file-browser/device-op.ts'],
  ['maker:composer-draft:get', '设备端按 sessionKey 读取当前账号的草稿和修订', 'apps/host/src/device-link.ts:727'],
];

export const deviceInvokeRules = entries.map(([key, description, location, onlyModule]) => ({
  key, onlyModule, kind: 'invoke', owner: 'C', sub: 'device-link', channel: new RegExp(`^${key}$`),
  reason: `${description}（${location}）`,
}));

export function checkDeviceInvokeOwnership(ts, rows, readSource, protocol, allowlist) {
  function first(node, matches) {
    if (!node) return undefined;
    return matches(node) ? node : ts.forEachChild(node, child => first(child, matches));
  }
  function declaration(file, name) {
    return first(readSource(file), node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  }
  function argumentText(node) {
    while (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
    return node.getText();
  }
  function call(root, callee, args) {
    return first(root, node => ts.isCallExpression(node) && node.expression.getText() === callee
      && (!args || args.length === node.arguments.length && args.every((arg, i) => argumentText(node.arguments[i]) === arg)));
  }
  function prop(node, name) {
    return node?.properties?.find(property => property.name?.text === name);
  }
  function variable(fn, name) {
    for (const statement of fn?.body?.statements ?? []) {
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find(node => node.name.getText() === name);
      if (declaration) return declaration.initializer;
    }
  }
  function registration(root, name, key) {
    return first(root, node => ts.isCallExpression(node) && node.expression.getText() === name
      && node.arguments[0] && ts.isIdentifier(node.arguments[0]) && protocol[node.arguments[0].text] === key)?.arguments[1];
  }

  const main = declaration('apps/host/src/main.ts', 'startDeviceLink');
  const device = declaration('apps/host/src/device-link.ts', 'createHostDeviceLink');
  const options = call(main, 'createHostDeviceLink')?.arguments[0];
  const dispatchPorts = variable(device, 'dispatchPorts')?.arguments?.[0];
  const routed = options && prop(dispatchPorts, 'dispatchLocalInvoke')?.initializer?.text === 'invoke'
    && call(variable(device, 'invoke'), 'registry.dispatch', ['channel', 'args'])
    && call(device, 'createInboundDispatch', ['dispatchPorts']);
  const companion = prop(options, 'companionControl')?.initializer;
  const bind = call(device, 'registerCompanionCloudControl');
  const forward = call(prop(bind?.arguments[0], 'handle'), 'registry.register');
  const assembly = declaration('apps/host/src/agent/companion-assembly.ts', 'createHostCompanionAssembly');
  const wired = routed && variable(device, 'companionControl')?.getText() === 'deps.companionControl'
    && call(main, 'createHostCompanionAssembly') && call(assembly, 'startHostCompanionRuntime')
    && forward?.arguments[0]?.text === 'channel'
    && call(forward.arguments[1], 'handler', ['undefined', '...args']);
  const shared = declaration('apps/desktop/src/main/companion-cloud/control.ts', 'registerCompanionCloudControl');
  const runtime = declaration('apps/host/src/agent/companion-runtime.ts', 'startHostCompanionRuntime');
  const control = first(runtime, node => ts.isMethodDeclaration(node) && node.name?.text === 'control');
  const ports = first(control, node => ts.isReturnStatement(node) && node.expression && ts.isObjectLiteralExpression(node.expression))?.expression;
  const active = call(prop(companion, 'active'), 'companionAssembly?.runtime()?.control', ['access'])
    && call(prop(bind?.arguments[1], 'control'), 'companionControl.active', ['assertAccess']);
  const connected = new Set();
  const caps = protocol.COMPANION_CLOUD_CAPS_CHANNEL;
  if (wired && call(registration(shared, 'registry.handle', caps), 'ports.caps', [])
    && call(prop(bind.arguments[1], 'caps'), 'companionControl.receiveVersion', [])
    && call(prop(companion, 'receiveVersion'), 'companionAssembly?.receiveVersion', [])) connected.add(caps);
  for (const [key, method, sharedArgs, runtimeArgs] of [
    [protocol.COMPANION_CLOUD_TARGETS_CHANNEL, 'transferTargets', ['botId'], ['botId']],
    [protocol.COMPANION_CLOUD_HAND_OVER_CHANNEL, 'transfer', ['botId', 'targetDeviceId', 'companionSwitchOptions(options)'], ['botId', 'target', 'options']],
    [protocol.COMPANION_CLOUD_FLUSH_CHANNEL, 'flushHere', ['botId'], ['botId']],
  ]) {
    if (wired && active && call(registration(shared, 'registry.handle', key), `ports.control()?.${method}`, sharedArgs)
      && call(prop(ports, method), `active.${method}`, runtimeArgs)) connected.add(key);
  }
  const live = protocol.COMPANION_LIVE_CHANNEL;
  const liveOptions = prop(options, 'companionLive')?.initializer;
  const liveMount = call(device, 'assembleCompanionLiveReader');
  const livePorts = liveMount?.arguments[0];
  const liveFile = 'apps/host/src/assembly/companion-live.ts';
  const liveHandler = registration(declaration(liveFile, 'registerCompanionLiveReader'), 'registry.register', live);
  const liveCore = declaration('apps/host/src/agent/companionLiveCore.ts', 'captureCompanionLiveRead');
  const desktop = readSource('apps/desktop/src/main/maker-ipc/register.ts');
  const desktopReceiver = declaration('apps/desktop/src/main/maker-ipc/companionLiveDeviceCore.ts', 'desktopCompanionReceiver');
  const send = declaration('apps/desktop/src/main/device-link/dispatch.ts', 'trySendInvokeResult');
  if (routed && prop(liveOptions, 'services')?.initializer?.text === 'hostWiringServices'
    && prop(liveOptions, 'entry')?.initializer?.text === 'companionEntry'
    && prop(liveOptions, 'pending')?.initializer?.getText() === 'interactions.pending'
    && liveMount?.arguments[1]?.getText() === 'deps.companionLive' && liveMount.arguments[2]?.text === 'activityTracker'
    && prop(livePorts, 'registry')?.getText() === 'registry'
    && prop(livePorts, 'captureInboundController')?.initializer?.getText() === 'dispatch.captureInboundController'
    && call(declaration(liveFile, 'assembleCompanionLiveReader'), 'registerCompanionLiveReader')
    && call(liveHandler, 'transport.captureResourceAccess', ['peer', 'false'])
    && call(liveHandler, 'captureCompanionLiveRead') && call(liveHandler, 'scope.read', ['args[0]'])
    && call(liveHandler, 'scope.checkDelivery') && call(liveCore, 'entry.readRegistry')
    && call(liveCore, 'inputQueue.drainHistories') && call(liveCore, 'createHostCompanionLiveRead')
    && call(prop(dispatchPorts, 'companionLiveGuard'), 'companionLive?.sendGuard', ['peer', 'result'])
    && call(send, 'ports.companionLiveGuard', ['src', 'candidate.result']) && call(send, 'companionGuard.isAuthorized')
    && call(device, 'companionLive?.dispose') && call(desktop, 'desktopCompanionReceiver', ['companionHost.serveRemote'])
    && first(desktop, node => ts.isIfStatement(node) && node.expression.getText() === 'liveReader'
      && registration(node.thenStatement, 'makerSessionRegistry.handle', live)?.text === 'liveReader')
    && first(desktopReceiver, node => ts.isIfStatement(node) && node.expression.getText() === 'isHostClientMode()'
      && node.thenStatement.getText() === 'return null;') && call(desktopReceiver, 'getDeviceLinkInvokeContext')) connected.add(live);

  const review = protocol.GIT_REVIEW_REMOTE_OP_CHANNEL;
  const installer = declaration('apps/host/src/assembly/device-git-review.ts', 'registerDeviceGitReview');
  const worktrees = declaration('apps/host/src/assembly/wiring/worktrees.ts', 'wireWorktrees');
  const transport = declaration('apps/host/src/agent/deviceReviewTransportCore.ts', 'deviceReviewTransport');
  const read = declaration('apps/host/src/assembly/git-review-commands-stage5.ts', 'assembleDeviceGitReviewReads');
  const mount = variable(device, 'reviewTransport');
  const reviewPorts = mount?.arguments?.[0];
  const adapter = variable(installer, 'review');
  const receiver = registration(installer, 'registry.register', review);
  if (routed && mount?.expression?.getText() === 'registerDeviceGitReview'
    && ['registry', 'deps', 'dispatch', 'access', 'controllerAllowed'].every(key => prop(reviewPorts, key)?.getText() === key)
    && prop(reviewPorts, 'transport')?.initializer?.getText() === 'historyQuery.transport'
    && prop(options, 'businessWriteHold')?.initializer?.getText() === 'hostWriteRefusal'
    && call(worktrees, 'wireGitReviewSource', ['ports'])
    && call(device, 'dispatch.wireInboundDispatch', ['reviewTransport'])
    && receiver?.getText() === 'review.invoke' && adapter?.expression?.getText() === 'deviceReviewTransport'
    && adapter.arguments[0]?.getText() === 'options.transport'
    && call(adapter, 'target.prepare', []) && call(adapter, 'assembleDeviceGitReviewReads')
    && call(adapter, 'handler')?.arguments[0]?.getText() === 'input'
    && call(transport, 'entry.request.assertInvocation', []) && call(transport, 'read', ['entry.request'])
    && call(transport, 'receipts.set', ['result', 'entry']) && call(transport, 'receipt.valid', [])
    && call(transport, 'client.sendInvokeResult', ['peer', 'id', 'payload', '{ isAuthorized, revokedPayload: denied }', 'legacy'])
    && call(read, 'handleGitReviewRemoteOp') && call(read, 'isGitReviewReadOp', ['args?.op'])) connected.add(review);

  const fileOp = protocol.FILE_BROWSER_REMOTE_OP_CHANNEL;
  const fileInstaller = declaration('apps/host/src/assembly/device-file-browser.ts', 'registerDeviceFileBrowser');
  const fileCore = declaration('apps/host/src/agent/deviceFileBrowserCore.ts', 'createDeviceFileBrowser');
  const fileMount = variable(device, 'deviceFiles');
  const filePorts = fileMount?.arguments?.[0];
  const serve = first(fileCore, node => ts.isFunctionDeclaration(node) && node.name?.text === 'invoke');
  if (routed && fileMount?.expression?.getText() === 'registerDeviceFileBrowser'
    && prop(filePorts, 'registry')?.getText() === 'registry'
    && prop(filePorts, 'hostWriteRefusal')?.initializer?.getText() === 'deps.businessWriteHold'
    && prop(filePorts, 'assertWritable')?.initializer?.getText() === 'refuseWhileHeld'
    && prop(options, 'businessWriteHold')?.initializer?.getText() === 'hostWriteRefusal'
    && call(worktrees, 'wireDeviceFileSource', ['ports'])
    && call(device, 'createDeviceHistoryQuery')?.arguments[0]?.getText() === 'deviceFiles.transport(client)'
    && call(device, 'deviceFiles.admit')?.arguments[1]?.getText() === 'channel' && call(device, 'deviceFiles.dispose', [])
    && registration(fileInstaller, 'registry.register', fileOp)?.getText() === 'files.invoke'
    && call(fileInstaller, 'setTopicsSubscribedListener', ['files.subscribed'])
    && call(fileInstaller, 'setTopicsReleasedListener', ['files.released'])
    && call(fileCore, 'captureArrival', ['ports', 'peer']) && call(serve, 'arrival.assertWritable', [])
    && call(serve, 'assertSharedTaskWorkdir', ['shared', 'input.workdir', 'operation'])
    && call(serve, 'assertReachable') && call(serve, 'runLocalFileOp')) connected.add(fileOp);

  const draft = protocol.COMPOSER_DRAFT_GET_CHANNEL;
  const get = declaration('apps/host/src/agent/composer-drafts.ts', 'getHostComposerDraft');
  if (routed && call(registration(device, 'registry.register', draft), 'getHostComposerDraft', ['sessionKey'])
    && call(get, 'store.get', ['sessionKey', 'true'])) connected.add(draft);

  const issues = [];
  for (const { key, kind, owner, sub } of deviceInvokeRules) {
    const row = rows.find(row => row.kind === kind && row.channel === key);
    if (row?.category !== owner || row.sub !== sub) issues.push(`invoke:${key}: 覆盖表归属不符`);
    if (!allowlist.has(key) || !connected.has(key)) issues.push(`invoke:${key}: 请复核设备白名单、实际装配和参数转交`);
  }
  return issues;
}
