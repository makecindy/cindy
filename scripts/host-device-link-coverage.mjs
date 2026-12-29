const deviceLink = 'apps/host/src/device-link.ts';
const deviceLinkHandler = 'createHostDeviceLink';
const handoff = 'registerSessionHandoffHandlers';
const catalog = 'registerHostUsageAndPluginChannels';

const deviceChannels = [
  { channel: 'desktop-cmd:run', file: deviceLink, registrar: deviceLinkHandler, method: 'register' },
  { channel: 'maker:session:handoff', file: 'apps/desktop/src/main/maker-ipc/sessionHandoffCore.ts',
    registrar: handoff, method: 'handle', port: 'sessionHandoff' },
  { channel: 'maker:session-in-turn', file: deviceLink, registrar: deviceLinkHandler, method: 'register' },
  { channel: 'maker:machine:status', file: deviceLink, registrar: deviceLinkHandler, method: 'register', port: 'readMachineStatus' },
  { channel: 'maker:model-catalog:read', file: 'apps/host/src/device-link-usage-plugins.ts',
    registrar: catalog, method: 'register' },
];

const legacyChannels = [
  'maker:steer', 'maker:run', 'maker:list-customizations', 'maker:export-session-html',
  'workspace:scan-at-resources', 'workspace:scan-slash-commands',
];

export function checkRegisteredOwners(rows) {
  const owners = new Map(rows.filter(row => row.kind === 'invoke').map(row => [row.channel, row]));
  const issues = [];
  for (const { channel } of deviceChannels) {
    const row = owners.get(channel);
    if (row?.category !== 'C' || row.sub !== 'device-link') issues.push(channel + ': expected Host device-link route');
  }
  for (const channel of legacyChannels) {
    if (owners.get(channel)?.category !== 'legacy') issues.push(channel + ': expected legacy Desktop entry');
  }
  if (owners.get('media:read-image-bytes')?.category !== 'B') issues.push('media:read-image-bytes: expected Desktop ownership');
  return issues;
}

export function checkHostDeviceRegistrations(ts, getSource, constValues) {
  function matchingNodes(file, registrar, matches) {
    const result = [];
    function visit(node, inside) {
      if (ts.isFunctionDeclaration(node)) {
        if (node.name?.text !== registrar) return;
        inside = true;
      }
      if (inside && matches(node)) result.push(node);
      ts.forEachChild(node, child => visit(child, inside));
    }
    const source = getSource(file);
    if (source) visit(source, false);
    return result;
  }
  const calls = (file, registrar) => matchingNodes(file, registrar, ts.isCallExpression);

  const ipcAdapter = matchingNodes(deviceLink, deviceLinkHandler, node =>
    ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'ipcRegistry')[0]?.initializer;
  const handle = ipcAdapter && ts.isObjectLiteralExpression(ipcAdapter)
    ? ipcAdapter.properties.find(prop => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'handle')?.initializer
    : undefined;
  const forward = handle && ts.isArrowFunction(handle) ? handle.body : undefined;
  const channelParam = handle && ts.isArrowFunction(handle) ? handle.parameters[0]?.name : undefined;
  const forwardsHandoff = forward && ts.isCallExpression(forward)
    && ts.isPropertyAccessExpression(forward.expression)
    && ts.isIdentifier(forward.expression.expression) && forward.expression.expression.text === 'registry'
    && forward.expression.name.text === 'register' && forward.arguments.length >= 2
    && channelParam && ts.isIdentifier(channelParam)
    && ts.isIdentifier(forward.arguments[0]) && forward.arguments[0].text === channelParam.text;

  const startCall = calls('apps/host/src/main.ts', 'startDeviceLink')
    .find(call => ts.isIdentifier(call.expression) && call.expression.text === deviceLinkHandler);
  const dependencies = startCall?.arguments[0];
  const ports = new Set(dependencies && ts.isObjectLiteralExpression(dependencies)
    ? dependencies.properties.map(prop => prop.name?.text) : []);
  const hostCalls = calls(deviceLink, deviceLinkHandler);
  const issues = [];
  for (const { channel, file, registrar, method, port } of deviceChannels) {
    const wired = registrar === deviceLinkHandler || hostCalls.some(call => {
      if (!ts.isIdentifier(call.expression) || call.expression.text !== registrar) return false;
      const arg = call.arguments[0];
      if (registrar === handoff) return forwardsHandoff && arg && ts.isIdentifier(arg) && arg.text === 'ipcRegistry';
      return arg && ts.isObjectLiteralExpression(arg)
        && arg.properties.some(prop => ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'registry');
    });
    const registered = (registrar === deviceLinkHandler ? hostCalls : calls(file, registrar)).some(call => {
      const fn = call.expression;
      return ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression) && fn.expression.text === 'registry'
        && fn.name.text === method && call.arguments.length >= 2 && constValues(call.arguments[0])?.includes(channel);
    });
    if (!startCall || (port && !ports.has(port)) || !wired || !registered) issues.push(channel + ': missing Host device-link registration');
  }
  return issues;
}
