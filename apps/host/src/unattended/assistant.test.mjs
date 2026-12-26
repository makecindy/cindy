import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from '../../native/unattended-assistant.mjs';

function fixture(platform) {
  const actions = [];
  const states = [null, { registration: 'registered', running: true, runtime: 'ready', remoteEnabled: false }, { ready: true }];
  const record = name => { actions.push(name); return true; };
  const ports = {
    platform, prompt: () => true, delay: () => {}, write: () => {},
    status: () => states.shift(),
    admin: step => record('admin ' + step),
    account: (...args) => record(args.join(' ')),
  };
  return { actions, ports };
}

for (const action of ['enable', 'disable']) {
  test('leaves the installation untouched when declining ' + action, async () => {
    const { actions, ports } = fixture('linux');
    ports.prompt = () => false;
    assert.equal(await setup(action, ports), 'cancelled');
    assert.deepEqual(actions, []);
  });
}

test('macOS signs in as the user and waits for the service before allowing remote control', async () => {
  const { actions, ports } = fixture('darwin');
  assert.equal(await setup('enable', ports), 'ready');
  assert.deepEqual(actions, ['admin prepare', 'login --no-open', 'admin enable', 'remote enable']);
});

test('Linux login goes through systemd and a failed sign-in stops before registration', async () => {
  const { actions, ports } = fixture('linux');
  await assert.rejects(setup('enable', { ...ports, admin: () => false }));
  assert.deepEqual(actions, []);
  assert.equal(await setup('enable', ports), 'ready');
  assert.deepEqual(actions, ['admin login', 'admin enable', 'remote enable']);
});

test('does not assume remote access or silently rejoin a removed account', async () => {
  const { actions, ports } = fixture('linux');
  ports.status = () => ({ running: true, runtime: 'ready', registration: 'registered', remoteEnabled: true, ready: false });
  assert.equal(await setup('enable', ports), 'pending');
  assert.deepEqual(actions, ['admin login', 'admin enable']);
});

test('an unconfirmed startup does not enable access or report success', async () => {
  const { actions, ports } = fixture('linux');
  ports.status = () => null;
  assert.equal(await setup('enable', ports), 'pending');
  assert.deepEqual(actions, ['admin login', 'admin enable']);
});

test('turns off remote access first and can still unregister an offline service', async () => {
  for (const offline of [true, false]) {
    const { actions, ports } = fixture('linux');
    const account = ports.account;
    ports.account = (...args) => account(...args) && !offline;
    assert.equal(await setup('disable', ports), 'disabled');
    assert.deepEqual(actions, ['remote disable', 'admin disable']);
  }
});
