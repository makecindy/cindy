import fs from 'node:fs';
import path from 'node:path';
import { forkRequest, openForkFixture } from './fork-receipt-fixture.js';

const [root, point] = process.argv.slice(2);
const exitCode = 73;
const markExternal = () => {
  fs.appendFileSync(path.join(root, 'external-calls'), point + '\n');
  process.exit(exitCode);
};
const fixture = await openForkFixture(root, point === 'after-shared' ? markExternal : undefined);
let request = forkRequest;
if (point === 'after-shared') fixture.raw.exec("UPDATE sessions SET agent_device_id = 'device-b'");
if (point === 'after-target') {
  const bind = fixture.ports.bindExecution;
  fixture.ports.bindExecution = (...args) => ({ ...bind(...args), admitTarget: async () => markExternal() });
  request = { ...forkRequest, target: { agentKind: 'pi', model: 'other', providerId: null, agentDeviceId: null } };
}
if (point === 'after-budget') {
  const { writeSessionContextWindowBudget } = await import('../../../desktop/src/main/maker-host/session-context-budget-store.js');
  fixture.raw.exec("UPDATE sessions SET agent_kind = 'cc', sdk_session_id = 'missing-transcript'");
  writeSessionContextWindowBudget('source', 64_000);
  const rename = fs.renameSync;
  fs.renameSync = (source, dest) => {
    rename(source, dest);
    if (String(dest).includes('session-context-budget-prefs') && fs.readFileSync(dest, 'utf8').includes('64000')) markExternal();
  };
}
if (point === 'partial-publication' || point === 'before-marker') {
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, data, options) => {
    if (typeof file === 'number' && typeof data === 'string' && data.includes('"reservation"')) {
      if (point === 'partial-publication') {
        write(file, data.slice(0, 12), options);
        process.exit(exitCode);
      }
      if (JSON.parse(data).reservation.state === 'effect') process.exit(exitCode);
    }
    write(file, data, options);
  };
}
if (point === 'reserved') {
  fixture.ports.enqueue = () => process.exit(exitCode);
}
if (point === 'after-marker') {
  const rename = fs.renameSync;
  fs.renameSync = (source, dest) => {
    if (String(dest).endsWith('.json') && String(source).endsWith('.fork.tmp')) {
      const body = JSON.parse(fs.readFileSync(source, 'utf8'));
      if (body.phase === 'native-write' && body.reservation?.state === 'effect') {
        rename(source, dest);
        process.exit(exitCode);
      }
    }
    rename(source, dest);
  };
}
if (point === 'after-sdk') {
  const append = fs.appendFileSync;
  fs.appendFileSync = (file, data, options) => {
    append(file, data, options);
    if (file === path.join(root, 'native-calls')) process.exit(exitCode);
  };
}
await fixture.requests.run(request, fixture.ports);
throw new Error('Crash point was not reached: ' + point);
