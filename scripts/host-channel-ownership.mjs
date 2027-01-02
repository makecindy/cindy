export const deviceRouteFiles = [
  'apps/host/src/main.ts',
  'apps/host/src/device-link.ts',
  'apps/host/src/agent/orca.ts',
  'apps/host/src/agent/orca-remote-worker.ts',
  'apps/host/src/service.mjs',
  'apps/desktop/src/main/maker-ipc/channels.ts',
  'apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts',
  'apps/desktop/src/main/maker-ipc/orcaWorkerControlHandlers.ts',
  'apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts',
  'packages/device-link/src/index.ts',
  'packages/device-link/src/allowlist.ts',
  'packages/device-link/src/remoteResources.ts',
  'packages/device-link/src/orcaRemoteWorker.ts',
  'packages/device-link/src/sessionDeletion.ts',
];

const legacyInvokes = [
  ['app:cindy-make-merge',
    '裸桥 cindyMakeMerge 未被窗口使用。历史操作直接调用 actUpstreamMerge；该业务函数仍有使用者。',
    'apps/desktop/src/main/cindy-make/historyRuntime.ts:735'],
  ['app:prepare-cindy-make-workspace',
    '同名 main 函数是处理器的被调方。没有其他生产入口调用这个 preload 方法。',
    'apps/desktop/src/main/bootstrap-electron.ts:9005'],
  ['app:set-cindy-make-sync-latest-before-build',
    '设置写函数只有该处理器调用。查询、启动构建和同步使用各自的桥。',
    'apps/desktop/src/main/cindy-make/settingsStore.ts:36'],
  ['ghosts:library-bind',
    '界面选择目录后调用 libraryRelocate。libraryBind 是独立旧桥；保留底层目录绑定与数据迁移。',
    'apps/desktop/src/renderer/features/plugin/GhostLibrarySection.tsx:76'],
  ['plugin-contributions:cancel',
    'GhostPluginPage 放弃预览用 discard，撤审另有 cancel-review。MCP 的 cancel 直接调 community.cancelContribution，不经过这个桌面 IPC。保留该服务。',
    'apps/desktop/src/main/mcp-integrations/ghost.ts:2124、apps/desktop/src/renderer/features/plugin/GhostPluginPage.tsx:2005'],
  ['plugin-publisher:cancel',
    '预载公开 transferId 取消；窗口有发布、状态及确认流程。未见调用该取消桥；保留取消执行者。',
    'apps/desktop/src/main/plugin-publisher/registerIpc.ts:62'],
  ['maker:bot-delegation:cancel',
    '旧来宾任务已退役；处理器固定返回 UNSUPPORTED_CAPABILITY。白名单仍含通道，仅保留协议兼容。',
    'apps/desktop/src/main/maker-ipc/retiredBotDelegationIpc.ts:7', { allowRemoteCompat: true }],
  ['maker:chat-server:refreshProfile',
    'chatServer.refreshProfile 的预载存在；生产群界面调 thread、reply 等方法。刷新处理函数调用 chat.refreshProfile，未找到外部 IPC 发起点。',
    'apps/desktop/src/main/maker-ipc/chatServer.ts:3007'],
  ['maker:hook-control:bind-revoke',
    '云设置同名方法发送 set-enabled。管理服务撤销时直接调用 manager.bindRevoke，二者都不使用此 IPC。保留底层撤销。',
    'apps/desktop/src/renderer/features/cloud-settings/cloudImTarget.ts:141、apps/desktop/src/main/host-settings/managementBots.ts:159'],
  ['maker:remote-ssh:has-any-auto-connect-host',
    '预载的布尔查询无消费者。读取目录的 list 有真实设置页调用，不能把整个 SSH 家族一起改归属。',
    'apps/desktop/src/main/remote-ssh/ssh-host-prefs-store.ts:77、apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx:162'],
  ['local-db:orca-workflows:update-worker-status',
    '未见窗口调 updateWorkerStatus 桥。编排服务和 MCP 直接用 store 写成员状态；保留其写路径。',
    'apps/desktop/src/main/maker-ipc/orcaTeamService.ts:1715、apps/host/src/agent/orca-mcp.ts:313'],
  ['maker:project-automation:revoke-consent',
    '预载桥无窗口、移动端或包内第一方调用；白名单仍含通道，仅保留旧对端远控兼容。保留 Desktop 原处理器。',
    'apps/desktop/src/main/maker-ipc/project-automation.ts:115、packages/device-link/src/allowlist.ts:277',
    { allowRemoteCompat: true, onlyModule: 'maker-ipc/project-automation.ts' }],
];

const deviceInvokes = [
  ['local-db:sessions:delete-status:v1',
    '轮询删除回执发给原设备，MCP 和窗口两端均有远端调用；接收器读对应删除回执。',
    'apps/desktop/src/main/mcp-integrations/sessionStatusRemote.ts:181、apps/mobile/src/device-link/DeviceLinkContext.tsx:2703、apps/host/src/device-link.ts:1288、apps/host/src/main.ts:5181'],
  ['model-groups:route-note',
    '设备端注册并转给 Host HTTP 处理器。手机有实际写入，桌面同名展示方法写本机 messages。',
    'apps/desktop/src/renderer/features/model-groups/remoteModelGroups.ts:534、apps/mobile/src/session/hostModelGroups.ts:805、apps/host/src/device-link.ts:1417、apps/host/src/service.mjs:426'],
  ['maker:team:end',
    '远端 transport 有该方法；MCP 直接走 endTeam。共享处理器由 Host 编排注册器装入设备路由；本机停止协作走 disableOrca。',
    'apps/host/src/agent/orca-mcp.ts:128、apps/host/src/device-link.ts:1065、apps/host/src/agent/orca.ts:857、apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts:350、apps/host/src/main.ts:5261'],
  ['maker:worker:list',
    'Host 已注册此名称，未找到产品端按此名称发起请求；手机 listWorkers 使用另一条 local-db 路由。底层成员查询有实际调用。',
    'apps/host/src/device-link.ts:1065、apps/host/src/agent/orca.ts:857、apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts:323、apps/host/src/main.ts:5261'],
  ['local-db:orca-workflows:get-by-lead',
    '窗口核对空名单的活动团队时走 Host 合同，设备互联也使用同一个编排 store。',
    'apps/host/src/assembly/orca-worker-index.ts、apps/host/src/agent/orca.ts:909', { localContract: true }],
  ['maker:orca:remote-worker:bridge',
    '编排桥向控制设备发请求；Host 在同账号上下文将请求交给当前 orca 实例。',
    'apps/host/src/device-link.ts:1082、apps/host/src/main.ts:1430、apps/host/src/agent/orca.ts:951'],
  ['maker:orca:remote-worker:caps',
    '设备能力探测由目标设备处理，正式 Host 提供 receiver.caps。',
    'apps/host/src/device-link.ts:1141、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262'],
  ['maker:orca:remote-worker:worktree:v1',
    '仅同账号设备互联。桌面执行端处理自有 worktree，Node Host 明确拒绝且不声明该能力。',
    'apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts、apps/host/src/device-link.ts'],
  ['maker:orca:remote-worker:release',
    '结束运行时向成员设备释放；Host receiver 处理 release。',
    'apps/host/src/device-link.ts:1145、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262'],
  ['maker:worker:idle',
    'Desktop 唯一的 idleWorker 动作传 done，实际发 acknowledge-done。手机不传 done，实际发 idle。Host 装配共享控制处理器；main 与 MCP 还直接使用 idleWorker 服务。',
    'apps/desktop/src/renderer/features/cc-agent/hooks/useOrcaWorkerSelection.ts:271、apps/host/src/agent/orca.ts:892、apps/desktop/src/main/maker-ipc/orcaWorkerControlHandlers.ts:45、apps/host/src/device-link.ts:1065、apps/host/src/main.ts:5261'],
  ...['models', 'open', 'archive'].map(method => [`maker:orca:remote-worker:${method}`,
    `控制设备经设备互联向成员设备${method === 'models' ? '读模型' : method === 'open' ? '开 Worker' : '归档 Worker'}；Host receiver 由 createHostRemoteWorker 装配，本机窗口不按此名称调用。`,
    'apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts:293、apps/host/src/agent/orca-remote-worker.ts:40、apps/host/src/device-link.ts:1191、apps/host/src/main.ts:5633']),
  ...['manifest', 'list', 'get', 'invoke'].map(method => [`maker:remote-resources:${method}`,
    '远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。',
    'apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482']),
  ['local-db:history:messages',
    '手机和远端窗口读历史走设备互联；Host 先核同账号历史访问，再用共享历史处理器读取。',
    'packages/device-link/src/allowlist.ts:63、apps/host/src/device-link.ts:597'],
  ['local-db:history:query',
    '仅接受同账号非共享设备经设备互联查询，本机窗口不按此名称调用；Host 在设备路由核对当前对端后交给原始账号的记录执行器。',
    'apps/desktop/src/main/localDb/ipc/historyQuery.ts:15、apps/mobile/src/session/readTeammateTasks.ts:54、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:2524、apps/host/src/agent/wave4/productionOwnerPorts.ts:98'],
  ['local-db:messages:view-intent',
    '本机历史视图不调此名称（makerChatStore 本机分支不发请求），只有远端会话视图经设备互联上报展开组；Host 写入当前调用的 historyView 状态。',
    'apps/desktop/src/renderer/lib/makerChatStore.ts:11762、apps/mobile/src/device-link/historyViewCapability.ts:6、apps/host/src/device-link.ts:1979'],
  ['maker:get-new-maker-defaults',
    '远端新任务草稿读目标设备默认值，均经 deviceLink.invoke；Host 校验 agentKind 后读 Host 默认值。',
    'apps/desktop/src/renderer/features/cc-agent/useRemoteDraftDefaults.ts:109、apps/host/src/device-link.ts:724'],
  ['maker:apply-new-maker-draft-pref',
    '远端草稿写回目标设备偏好，均经 deviceLink.invoke；Host 在持有期拒写并在写后核当前账号。',
    'apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx:1498、apps/host/src/device-link.ts:1280'],
  ['maker:apply-new-maker-worktree-pref',
    '远端草稿写回目标设备工作树偏好，均经 deviceLink.invoke；Host 在持有期拒写并在写后核当前账号。',
    'apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx:5146、apps/host/src/device-link.ts:1287'],
];

const twoPhaseInvokes = [
  ['maker:redeem-composer-attachment-drag',
    '与 maker:mcp-apps:v1 同属 registerMcpAppsIpc；发起窗凭 renderer:event.sender.id 兑换进程内 ComposerDragTickets 临时票据并经 rendererAction 与 webContents 推回输入框，数据半段校验会话并写临时缓存与图片媒体库，拒绝跨设备调用；接 Host 时桌面核对发起窗后经 plugin-ui:views 兑换，票据由 Host 签发。',
    'apps/desktop/src/main/mcp-apps/ipc.ts:103-150、209-223、apps/desktop/src/main/mcp-apps/composerAttachmentCore.ts:15-49、apps/desktop/src/main/mcp-apps/host.ts:1461-1471、apps/desktop/src/main/mcp-apps/composerDrag.ts:11-46、apps/desktop/src/main/mcp-apps/hostPluginViews.ts:155-164',
    { onlyModule: 'mcp-apps/ipc.ts' }],
];

const localOnlyContracts = [
  'maker:orca-saved-teams:get',
  'maker:orca-saved-teams:apply',
  'maker:orca-peer-collab:get-board-live-queue',
  'maker:orca-peer-collab:get-board-snapshot',
  'maker:orca-peer-collab:get-message-detail',
  'maker:orca-peer-collab:get-settings',
  'maker:orca-peer-collab:list-pending-reviews',
  'maker:orca-peer-collab:set-settings',
  'maker:orca-peer-collab:set-team-links',
  'maker:orca-peer-collab:sync-board-delta',
];

export const invokeOwnership = [
  ...legacyInvokes.map(([key, reason, sites, options]) => ({ key, owner: 'legacy', reason, sites, ...options })),
  ...deviceInvokes.map(([key, reason, sites, options]) => ({ key, owner: 'C', sub: 'device-link', reason, sites, ...options })),
  ...twoPhaseInvokes.map(([key, reason, sites, options]) => ({ key, owner: 'C', sub: 'two-phase', reason, sites, ...options })),
].map(({ key, reason, sites, ...ownership }) => ({
  ...ownership, key, kind: 'invoke', channel: new RegExp(`^${key}$`), reason: `${reason} 见 ${sites}。`,
}));

const legacyKeys = new Set(legacyInvokes.map(([key]) => key));

export function preloadOwnershipMethods(ts, preloads, constValues) {
  const methods = new Map();
  const guarded = new Set([...legacyKeys, 'maker:worker:idle', 'maker:team:end',
    'local-db:orca-workflows:get-by-lead']);
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText() === 'ipcRenderer.invoke') {
      const keys = constValues(node.arguments[0]);
      const method = ancestor(node, p => ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p))?.name?.text;
      if (method && method !== 'cancel' && keys?.length === 1 && guarded.has(keys[0])) methods.set(method, keys[0]);
    }
    ts.forEachChild(node, visit);
  }
  for (const source of preloads) visit(source);
  return methods;
}

function ancestor(node, match) {
  for (let current = node.parent; current; current = current.parent) if (match(current)) return current;
}

export function localInvokeUses(ts, source, checker, constValues, methods, localContracts = new Set()) {
  const issues = [];
  function visit(node) {
    if (ts.isTypeNode(node)) return;
    let member;
    let receiver;
    if (ts.isPropertyAccessExpression(node)) {
      member = node.name.text;
      receiver = node.expression;
    } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      member = node.argumentExpression.text;
      receiver = node.expression;
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      member = (node.propertyName ?? node.name).text;
      receiver = node.parent;
    }
    let key = methods.get(member);
    if (member === 'cancel') {
      const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
      if (type.getProperty('startInstalled') || receiver.name?.text === 'pluginPublisher') key = 'plugin-publisher:cancel';
      if (type.getProperty('cancelReview') || receiver.name?.text === 'pluginContributions') key = 'plugin-contributions:cancel';
    }
    if (member === 'invoke') {
      const call = node.parent;
      if (ts.isCallExpression(call) && call.expression === node) {
        key = constValues(call.arguments[0])?.find(value => legacyKeys.has(value));
      }
    }
    if (key && member !== 'invoke' && member !== 'cancel') {
      const declarations = checker.getNonNullableType(checker.getTypeAtLocation(receiver)).getProperty(member)?.declarations ?? [];
      if (declarations.length && !declarations.some(decl => /\/(?:vite-env\.d|botGroupChat)\.ts$/.test(decl.getSourceFile().fileName))
        && !receiver.getText(source).includes('electronAPI')) key = undefined;
    }
    if (member === 'idleWorker' && ts.isCallExpression(node.parent) && ts.isStringLiteralLike(node.parent.arguments[2] ?? node)
      && node.parent.arguments[2].text === 'done') key = undefined;
    if (key && !localContracts.has(key)) issues.push(`${key}: 本机使用 ${source.fileName.split('/src/renderer/').pop()}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return issues;
}

export function connectedDeviceInvokes(ts, file, constValues) {
  const first = (root, predicate) => {
    if (!root) return undefined;
    return predicate(root) ? root : ts.forEachChild(root, child => first(child, predicate));
  };
  const fn = (root, name) => first(root, n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  const call = (root, target, accepts = () => true) => first(root, n => ts.isCallExpression(n)
    && n.expression.getText() === target && accepts(n.arguments));
  const property = (object, name) => object?.properties?.find(p => p.name?.text === name);
  const variable = (root, name) => first(root, n => ts.isVariableDeclaration(n) && n.name.getText() === name)?.initializer;
  const registered = (root, target, key) => call(root, target, ([arg, handler]) =>
    handler && constValues(arg)?.includes(key))?.arguments[1];
  const connected = new Set();
  const add = (key, evidence) => { if (evidence) connected.add(key); };
  const main = fn(file('apps/host/src/main.ts'), 'startDeviceLink');
  const options = call(main, 'createHostDeviceLink')?.arguments[0];
  if (!options) return connected;
  const device = fn(file('apps/host/src/device-link.ts'), 'createHostDeviceLink');
  const service = file('apps/host/src/service.mjs');
  const routeNote = 'model-groups:route-note';
  const endpoint = '/api/model-groups/route-note';
  const noteHandler = registered(device, 'registry.register', routeNote);
  const noteRoute = first(service, n => ts.isIfStatement(n) && ts.isBinaryExpression(n.expression)
    && n.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    && n.expression.left.getText() === 'url.pathname' && n.expression.right.text === endpoint);
  add(routeNote, call(noteHandler, 'call', ([arg]) => arg.text === endpoint)
    && call(noteRoute?.thenStatement, 'deps.modelGroups.routeNote'));
  const status = 'local-db:sessions:delete-status:v1';
  add(status, call(registered(device, 'registry.register', status), 'readRemoteSessionDeletionStatus'));
  const historyQuery = 'local-db:history:query';
  add(historyQuery, call(registered(device, 'registry.register', historyQuery), 'historyQuery.query')
    && call(device, 'createDeviceHistoryQuery', args => args[2]?.getText() === 'deps.dispatchHistoryQuery')
    && property(options, 'dispatchHistoryQuery')?.initializer?.getText() === 'productionOwner?.dispatchHistoryQuery');

  const orcaPort = property(options, 'getOrca')?.initializer;
  const hasOrca = orcaPort?.body?.getText() === 'orca';
  const bridge = 'maker:orca:remote-worker:bridge';
  const initialize = fn(file('apps/host/src/main.ts'), 'ensureRuntime');
  const ownerBinding = call(initialize, 'ownerOrca.bindRemoteWorkerBridge');
  const activeOwner = first(initialize, n => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && n.left.getText() === 'orca' && n.right.getText() === 'ownerOrca');
  const orcaFactory = fn(file('apps/host/src/agent/orca.ts'), 'createHostOrca');
  const methodBody = name => first(orcaFactory, n => ts.isMethodDeclaration(n) && n.name?.text === name)?.body;
  add(bridge, hasOrca && activeOwner && call(variable(initialize, 'ownerOrca'), 'createHostOrca')
    && call(ownerBinding?.arguments[0], 'orcaMcp.bridge.invokeTool')
    && call(methodBody('bindRemoteWorkerBridge'), 'createOrcaRemoteWorkerBridge')
    && call(methodBody('handleRemoteWorkerBridge'), 'remoteWorkerBridge.handle')
    && call(registered(device, 'registry.register', bridge), 'orca.handleRemoteWorkerBridge'));
  add('maker:orca:remote-worker:worktree:v1',
    call(registered(device, 'registry.register', 'maker:orca:remote-worker:worktree:v1'), 'throwIpcError',
      ([code]) => code?.text === 'UNSUPPORTED_CAPABILITY'));
  const injectedWorker = property(options, 'remoteWorker')?.initializer;
  const handoff = first(device, n => ts.isIfStatement(n) && n.expression.getText() === 'handoff')?.thenStatement;
  const worker = first(handoff, n => ts.isIfStatement(n) && n.expression.getText() === 'bindWorker')?.thenStatement;
  const routes = variable(worker, 'routes')?.expression;
  const loop = first(worker, n => ts.isForOfStatement(n) && n.expression.getText() === 'routes'
    && n.initializer.declarations?.[0]?.name.elements?.map(el => el.name.text).join(',') === 'channel,method,write');
  const receiver = call(loop?.statement, 'registry.register', ([arg]) => arg?.text === 'channel')?.arguments[1];
  if (ts.isShorthandPropertyAssignment(property(options, 'sessionHandoff') ?? options)
    && call(variable(device, 'handoff'), 'deps.sessionHandoff') && call(variable(main, 'sessionHandoff'), 'createHostSessionHandoff')
    && call(injectedWorker, 'createHostRemoteWorker') && variable(device, 'bindWorker')?.getText() === 'deps.remoteWorker'
    && call(variable(receiver, 'receiver'), 'bindWorker') && call(receiver, 'receiver[method]')) {
    const workerHost = fn(file('apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts'), 'createOrcaRemoteWorkerHost');
    const returned = workerHost?.body?.statements.find(ts.isReturnStatement)?.expression;
    const hostReceiver = first(fn(file('apps/host/src/agent/orca-remote-worker.ts'), 'createHostRemoteWorker')?.body,
      n => ts.isReturnStatement(n) && n.expression && ts.isCallExpression(n.expression)
        && n.expression.expression.getText() === 'createOrcaRemoteWorkerHost');
    for (const tuple of routes?.elements ?? []) {
      const [channel, method] = tuple.elements;
      const key = `maker:orca:remote-worker:${method.text}`;
      if (!constValues(channel)?.includes(key)) continue;
      if (method.text === 'caps' || method.text === 'release') {
        if (method.text !== 'caps' || call(receiver, 'receiver.caps')) connected.add(key);
      } else if (['models', 'open', 'archive'].includes(method.text)) {
        add(key, hostReceiver && returned && ts.isObjectLiteralExpression(returned) && property(returned, method.text));
      }
    }
  }
  const resources = variable(device, 'resources');
  const resourceContext = variable(device, 'remoteResourceContext');
  if (resources && ts.isNewExpression(resources) && resources.expression.getText() === 'RemoteResourceRegistry'
    && call(resourceContext, 'assertResourceAccess')) {
    for (const [method, constant] of [['manifest', 'MANIFEST'], ['list', 'LIST'], ['get', 'GET'], ['invoke', 'INVOKE']]) {
      const key = `maker:remote-resources:${method}`;
      const handler = registered(device, 'registry.register', key);
      add(key, call(handler, 'remoteResourceContext', ([arg]) => arg?.getText() === `REMOTE_RESOURCE_${constant}_CHANNEL`)
        && call(handler, `resources.${method}`));
    }
  }
  const history = 'local-db:history:messages';
  const historyHandler = registered(device, 'registry.register', history);
  add(history, call(historyHandler, 'assertSameAccountHistoryAccess') && call(historyHandler, 'readRemoteHistory')
    && call(variable(device, 'readRemoteHistory'), 'createRemoteHistoryHandler'));
  const intent = 'local-db:messages:view-intent';
  const intentHandler = registered(device, 'registry.register', intent);
  add(intent, call(intentHandler, 'assertCurrent')
    && call(intentHandler, 'getDeviceLinkInvokeContext()?.historyView?.setExpanded'));
  for (const [key, guard, implementation] of [
    ['maker:get-new-maker-defaults', 'assertCurrent', 'getHostNewMakerDefaults'],
    ['maker:apply-new-maker-draft-pref', 'refuseWhileHeld', 'applyHostNewMakerDraftPref'],
    ['maker:apply-new-maker-worktree-pref', 'refuseWhileHeld', 'applyHostNewMakerWorktreePref'],
  ]) {
    const handler = registered(device, 'registry.register', key);
    add(key, call(handler, guard) && call(handler, 'assertCurrent') && call(handler, implementation));
  }
  const adapter = call(device, 'deps.getOrca?.()?.register')?.arguments[0];
  const forward = call(property(adapter, 'handle'), 'registry.register', ([arg]) => arg?.text === 'channel');
  if (!hasOrca || !call(forward?.arguments[1], 'handler')) return connected;
  const orca = fn(file('apps/host/src/agent/orca.ts'), 'register');
  for (const [key, registrar, source, port, implementation] of [
    ['maker:worker:list', 'registerOrcaTeamUiHandlers', 'orcaTeamUiHandlers', 'listWorkersByLead', 'store.listWorkersByLead'],
    ['maker:team:end', 'registerOrcaTeamUiHandlers', 'orcaTeamUiHandlers', 'disableOrca', 'endTeam'],
    ['maker:worker:idle', 'registerOrcaWorkerControlHandlers', 'orcaWorkerControlHandlers', 'idleWorker', 'team.idleWorker'],
  ]) {
    const shared = fn(file(`apps/desktop/src/main/maker-ipc/${source}.ts`), registrar);
    const handler = registered(shared, 'registry.handle', key);
    const ports = call(orca, registrar, ([arg]) => arg.text === 'registry')?.arguments[1];
    const impl = property(ports, port)?.initializer;
    if (port === 'idleWorker') {
      add(key, call(handler, 'handleIdle') && call(variable(shared, 'handleIdle'), 'deps.idleWorker') && call(impl, implementation));
    } else {
      add(key, call(handler, `deps.${port}`) && impl?.getText() === implementation);
    }
  }
  const byLead = 'local-db:orca-workflows:get-by-lead';
  const table = first(orca, n => ts.isForOfStatement(n) && first(n.expression, tuple => ts.isArrayLiteralExpression(tuple)
    && tuple.elements[0]?.text === byLead && tuple.elements[1]?.getText() === 'store.getTeamByLeadSession'));
  const read = call(table?.statement, 'registry.handle', ([arg]) => arg.text === 'channel')?.arguments[1];
  add(byLead, call(read, 'read'));
  return connected;
}

export function checkInvokeOwnership(ts, rows, file, renderer, checker, constValues, remoteAllowlist) {
  const issues = [];
  const connected = connectedDeviceInvokes(ts, file, constValues);
  const localContracts = new Set();
  for (const key of localOnlyContracts) {
    if (!rows.some(row => row.kind === 'invoke' && row.channel === key && row.category === 'contract')) {
      issues.push(`invoke:${key}: 本机使用需要 Host 合同`);
    }
    if (remoteAllowlist.has(key)) issues.push(`invoke:${key}: 禁止将常用团队合同加入设备白名单`);
  }
  for (const { key, owner, sub, localContract, allowRemoteCompat } of invokeOwnership) {
    const row = rows.find(r => r.kind === 'invoke' && r.channel === key);
    if (localContract) {
      if (row?.category === 'contract') localContracts.add(key);
      else issues.push(`invoke:${key}: 本机使用需要 Host 合同`);
    } else if (row?.category !== owner || row?.sub !== sub) {
      issues.push(`invoke:${key}: 归属登记与清单不符`);
    }
    if (owner === 'legacy' && !allowRemoteCompat && remoteAllowlist.has(key))
      issues.push(`invoke:${key}: 设备白名单允许旧桥，须复核远端处理器`);
    if (sub === 'two-phase' && remoteAllowlist.has(key))
      issues.push(`invoke:${key}: 两段式发起窗通道禁止加入设备白名单`);
    if (sub === 'device-link' && !(remoteAllowlist.has(key) && connected.has(key))) issues.push(`invoke:${key}: 缺少 Host 设备注册、实际处理器或生产装配`);
  }
  const preload = file('apps/desktop/src/preload/preload.ts');
  let acknowledgesDone = false;
  function checkIdleBridge(node) {
    if (ts.isIfStatement(node) && ts.isBinaryExpression(node.expression)
      && node.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      && node.expression.left.getText() === 'expectedStatus' && node.expression.right.text === 'done'
      && ancestor(node, p => ts.isPropertyAssignment(p) && p.name?.text === 'idleWorker')) {
      const statement = node.thenStatement.statements?.[0];
      const returned = statement && ts.isReturnStatement(statement) && statement.expression;
      acknowledgesDone ||= Boolean(returned && ts.isCallExpression(returned)
        && returned.expression.getText() === 'ipcRenderer.invoke' && returned.arguments[0]?.text === 'maker:worker:acknowledge-done');
    }
    ts.forEachChild(node, checkIdleBridge);
  }
  if (preload) checkIdleBridge(preload);
  if (!acknowledgesDone) issues.push('maker:worker:idle: 请核对 Desktop 的 done 分支是否仍然发送 acknowledge-done');
  const sidebar = file('apps/desktop/src/preload/sidebarWindowPreload.ts');
  const methods = preloadOwnershipMethods(ts, [preload, sidebar], constValues);
  for (const source of renderer) issues.push(...localInvokeUses(ts, source, checker, constValues, methods, localContracts));
  return issues;
}
