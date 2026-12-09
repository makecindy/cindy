export const deviceRouteFiles = [
  'apps/host/src/main.ts',
  'apps/host/src/device-link.ts',
  'apps/host/src/agent/orca.ts',
  'apps/host/src/service.mjs',
  'apps/desktop/src/main/maker-ipc/channels.ts',
  'apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts',
  'apps/desktop/src/main/maker-ipc/orcaWorkerControlHandlers.ts',
  'packages/device-link/src/index.ts',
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
    'apps/desktop/src/main/maker-ipc/register.ts:16439'],
  ['maker:chat-server:refreshProfile',
    'chatServer.refreshProfile 的预载存在；生产群界面调 thread、reply 等方法。刷新处理函数调用 chat.refreshProfile，未找到外部 IPC 发起点。',
    'apps/desktop/src/main/maker-ipc/chatServer.ts:3007'],
  ['maker:hook-control:bind-revoke',
    '云设置同名方法发送 set-enabled。管理服务撤销时直接调用 manager.bindRevoke，二者都不使用此 IPC。保留底层撤销。',
    'apps/desktop/src/renderer/features/cloud-settings/cloudImTarget.ts:141、apps/desktop/src/main/host-settings/managementBots.ts:159'],
  ['maker:project-automation:revoke-consent',
    '预载公开 revokeConsent，未见窗口发送。同名处理器同时删授权和排期；清理伙伴时直接删排期，是不同入口。保留授权及管理代码。',
    'apps/desktop/src/main/maker-ipc/project-automation.ts:103、apps/host/src/agent/companion-removal.ts:44'],
  ['maker:remote-ssh:has-any-auto-connect-host',
    '预载的布尔查询无消费者。读取目录的 list 有真实设置页调用，不能把整个 SSH 家族一起改归属。',
    'apps/desktop/src/main/remote-ssh/ssh-host-prefs-store.ts:77、apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx:162'],
  ['local-db:orca-workflows:update-worker-status',
    '未见窗口调 updateWorkerStatus 桥。编排服务和 MCP 直接用 store 写成员状态；保留其写路径。',
    'apps/desktop/src/main/maker-ipc/orcaTeamService.ts:1715、apps/host/src/agent/orca-mcp.ts:313'],
  ['maker:mark-orca-role',
    'markOrcaRole 桥无调用。建立会话、发首轮等路径直接调用 markOrcaRoleIfNeeded；这些行为保留。',
    'apps/desktop/src/main/maker-ipc/sessionCreateHandler.ts:145'],
  ['maker:input:set-interaction-lock',
    '主窗口与侧栏保留锁桥，页面未消费 hook 导出的回调。队列的进程内锁另有直接写者。',
    'apps/desktop/src/renderer/hooks/useCCAgentChat.ts:778、apps/host/src/agent/input-queue.mjs'],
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
    '窗口预载和远端 transport 都有包装，未找到本机调用 getByLeadSession 的产品动作。Host 注册到当前编排 store。',
    'apps/host/src/agent/orca.ts:907、apps/host/src/device-link.ts:1065、apps/host/src/main.ts:5261'],
  ['maker:orca:remote-worker:archive',
    '按目标主机请求归档；Host 正式装配注入 remoteWorker 并校验同账号控制权限。',
    'apps/host/src/device-link.ts:1144、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262'],
  ['maker:orca:remote-worker:bridge',
    '编排桥向控制设备发请求；Host 在同账号上下文将请求交给当前 orca 实例。',
    'apps/host/src/device-link.ts:1082、apps/host/src/main.ts:5261'],
  ['maker:orca:remote-worker:caps',
    '设备能力探测由目标设备处理，正式 Host 提供 receiver.caps。',
    'apps/host/src/device-link.ts:1141、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262'],
  ['maker:orca:remote-worker:models',
    '创建成员时向所选设备读取可用模型；Host 生产 receiver 处理 models。',
    'apps/host/src/device-link.ts:1142、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262'],
  ['maker:orca:remote-worker:open',
    '编排服务在所选设备启动成员；Host 实例处理 open 并检查写权限。',
    'apps/host/src/device-link.ts:1143、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262'],
  ['maker:orca:remote-worker:release',
    '结束运行时向成员设备释放；Host receiver 处理 release。',
    'apps/host/src/device-link.ts:1145、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262'],
  ['maker:worker:idle',
    'Desktop 唯一的 idleWorker 动作传 done，实际发 acknowledge-done。手机不传 done，实际发 idle。Host 装配共享控制处理器；main 与 MCP 还直接使用 idleWorker 服务。',
    'apps/desktop/src/renderer/features/cc-agent/hooks/useOrcaWorkerSelection.ts:271、apps/host/src/agent/orca.ts:892、apps/desktop/src/main/maker-ipc/orcaWorkerControlHandlers.ts:45、apps/host/src/device-link.ts:1065、apps/host/src/main.ts:5261'],
  ['maker:input:update-text',
    '队列编辑在远端拒绝新通道后回退为文本更新。设备接收器调用 Host 队列，保留旧参数。',
    'apps/desktop/src/renderer/lib/makerChatStore.ts:13859、apps/host/src/device-link.ts:563、apps/host/src/service.mjs:484'],
];

export const invokeOwnership = [
  ...legacyInvokes.map(([key, reason, sites]) => ({ key, owner: 'legacy', reason, sites })),
  ...deviceInvokes.map(([key, reason, sites]) => ({ key, owner: 'C', sub: 'device-link', reason, sites })),
].map(({ key, reason, sites, ...ownership }) => ({
  ...ownership, key, kind: 'invoke', channel: new RegExp(`^${key}$`), reason: `${reason} 见 ${sites}。`,
}));

const legacyKeys = new Set(legacyInvokes.map(([key]) => key));

export function preloadOwnershipMethods(ts, preloads, constValues) {
  const methods = new Map([
    ['setQueueInteractionLock', 'maker:input:set-interaction-lock'],
    ['updateQueueItem', 'maker:input:update-text'],
  ]);
  const guarded = new Set([...legacyKeys, 'maker:input:update-text', 'maker:worker:idle', 'maker:team:end',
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

function hasFallbackCondition(ts, expression) {
  if (ts.isParenthesizedExpression(expression)) return hasFallbackCondition(ts, expression.expression);
  if (!ts.isBinaryExpression(expression)) return false;
  if (expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    return hasFallbackCondition(ts, expression.left) || hasFallbackCondition(ts, expression.right);
  return expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    && expression.left.getText() === 'extractIpcError(error)?.code'
    && expression.right.text === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
}

export function localInvokeUses(ts, source, checker, constValues, methods) {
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
      if (declarations.length && !declarations.some(decl => /\/(?:vite-env\.d|botGroupChat|useCCAgentChat|makerChatStore)\.ts$/.test(decl.getSourceFile().fileName))
        && !receiver.getText(source).includes('electronAPI')) key = undefined;
    }
    if (member === 'updateText' && source.fileName.endsWith('/lib/makerChatStore.ts')) {
      if (ancestor(node, p => ts.isFunctionDeclaration(p) && p.name?.text === 'updateQueueItem')) key = undefined;
      if (ancestor(node, p => ts.isIfStatement(p) && hasFallbackCondition(ts, p.expression))) key = undefined;
    }
    if (member === 'idleWorker' && ts.isCallExpression(node.parent) && ts.isStringLiteralLike(node.parent.arguments[2] ?? node)
      && node.parent.arguments[2].text === 'done') key = undefined;
    if (member === 'setInteractionLock' && source.fileName.endsWith('/lib/makerChatStore.ts')
      && ancestor(node, p => ts.isFunctionDeclaration(p) && p.name?.text === 'setQueueInteractionLock')) key = undefined;
    if (member === 'setQueueInteractionLock' && source.fileName.endsWith('/hooks/useCCAgentChat.ts')
      && ancestor(node, p => ts.isVariableDeclaration(p) && p.name.getText(source) === member)) key = undefined;
    if (key) issues.push(`${key}: 本机使用 ${source.fileName.split('/src/renderer/').pop()}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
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
  for (const [key, endpoint, method] of [
    ['maker:input:update-text', '/api/input/update-text', 'deps.input.updateText'],
    ['model-groups:route-note', '/api/model-groups/route-note', 'deps.modelGroups.routeNote'],
  ]) {
    const handler = registered(device, 'registry.register', key);
    const route = first(service, n => ts.isIfStatement(n) && ts.isBinaryExpression(n.expression)
      && n.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      && n.expression.left.getText() === 'url.pathname' && n.expression.right.text === endpoint);
    add(key, call(handler, 'call', ([arg]) => arg.text === endpoint) && call(route?.thenStatement, method));
  }
  const status = 'local-db:sessions:delete-status:v1';
  add(status, call(registered(device, 'registry.register', status), 'readRemoteSessionDeletionStatus'));

  const orcaPort = property(options, 'getOrca')?.initializer;
  const hasOrca = orcaPort?.body?.getText() === 'orca';
  const bridge = 'maker:orca:remote-worker:bridge';
  add(bridge, hasOrca && call(registered(device, 'registry.register', bridge), 'orca.handleRemoteWorkerBridge'));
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
    for (const tuple of routes?.elements ?? []) {
      const [channel, method] = tuple.elements;
      const key = `maker:orca:remote-worker:${method.text}`;
      if (constValues(channel)?.includes(key) && (method.text !== 'caps' || call(receiver, 'receiver.caps'))) connected.add(key);
    }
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

export function checkInvokeOwnership(ts, rows, file, renderer, checker, constValues) {
  const issues = [];
  const connected = connectedDeviceInvokes(ts, file, constValues);
  for (const { key, owner, sub } of invokeOwnership) {
    const row = rows.find(r => r.kind === 'invoke' && r.channel === key);
    if (row?.category !== owner || row?.sub !== sub) issues.push(`invoke:${key}: 归属登记与清单不符`);
    if (sub === 'device-link' && !connected.has(key)) issues.push(`invoke:${key}: 缺少 Host 设备注册、实际处理器或生产装配`);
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
  for (const source of renderer) issues.push(...localInvokeUses(ts, source, checker, constValues, methods));
  return issues;
}
