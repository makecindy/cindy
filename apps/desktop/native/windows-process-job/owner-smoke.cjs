const assert = require('node:assert/strict');
const { spawn, fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const [role, directory, binary] = process.argv.slice(2);
const until = async predicate => {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out');
    await delay(20);
  }
};

if (role === 'host') {
  (async () => {
    const owner = spawn(binary, [], { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = readline.createInterface({ input: owner.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    const send = frame => owner.stdin.write(`${JSON.stringify(frame)}\n`);
    const receive = async type => {
      const line = await iterator.next();
      assert.equal(line.done, false);
      const frame = JSON.parse(line.value);
      assert.equal(frame.type, type);
      return frame;
    };
    const identity = { scheduleId: 'resident', generation: 1, bootIdentity: `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`, scopeNonce: randomUUID() };
    send({ type: 'prepare', identity, receiptPath: path.join(directory, 'released.json') });
    assert.deepEqual((await receive('ready')).identity, identity);
    if (process.argv[5] === 'prepared') {
      process.send({ guardian: owner.pid, identity, pids: [] });
      return;
    }
    send({ type: 'commit' });
    assert.deepEqual((await receive('committed')).identity, identity);
    const paths = [0, 1, 2].map(() => `\\\\.\\pipe\\cindy-native-owner-${randomUUID()}`);
    const output = ['', '', ''];
    const servers = paths.map((pipe, index) => {
      const server = net.createServer(socket => {
        socket.on('error', () => {});
        if (index === 0) socket.write('start\n');
        else socket.on('data', chunk => { output[index] += chunk.toString(); });
      });
      server.listen(pipe);
      return server;
    });
    await Promise.all(servers.map(server => server.listening ? Promise.resolve() : once(server, 'listening')));
    const root = `process.stdin.once('data',()=>{const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{detached:true,stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(path.join(directory, 'tree.json'))},JSON.stringify([process.pid,c.pid]));process.stdout.write('job-out');process.stderr.write('job-err');});setTimeout(()=>{},30000)`;
    const code = Buffer.from(root).toString('base64');
    send({ type: 'start', options: { application: process.execPath, commandLine: `"${process.execPath}" -e "eval(Buffer.from('${code}','base64').toString())"`, stdinPath: paths[0], stdoutPath: paths[1], stderrPath: paths[2] } });
    assert.deepEqual((await receive('authorize')).identity, identity);
    send({ type: 'authorization', identity, allowed: true, deadline: null });
    await receive('started');
    send({ type: 'status' });
    const status = await receive('status');
    assert.equal(status.exitCode, null);
    assert.ok(status.activeProcesses >= 1);
    await until(() => fs.existsSync(path.join(directory, 'tree.json')) && fs.statSync(path.join(directory, 'tree.json')).size > 0 && output[1].includes('job-out') && output[2].includes('job-err'));
    process.send({ guardian: owner.pid, identity, pids: JSON.parse(fs.readFileSync(path.join(directory, 'tree.json'), 'utf8')) });
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  if (process.platform !== 'win32') throw new Error('Windows only');
  const exe = path.resolve(process.argv[2] || path.join(__dirname, 'dist', process.arch, 'cindy-resident-owner.exe'));
  const alive = pid => {
    try { process.kill(pid, 0); return true; } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  async function scenario(killOwner, stage = 'started') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-native-owner-'));
    const host = fork(__filename, ['host', dir, exe, stage], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(host, 'exit');
    let guardian;
    try {
      const [info] = await Promise.race([once(host, 'message'), exited.then(() => { throw new Error('host exited before ready'); })]);
      guardian = info.guardian;
      assert.ok(info.pids.every(alive));
      assert.equal(fs.existsSync(path.join(dir, 'released.json')), false);
      if (killOwner) process.kill(guardian, 'SIGKILL');
      host.kill('SIGKILL');
      await exited;
      if (killOwner) {
        await until(() => info.pids.every(pid => !alive(pid)));
        assert.equal(fs.existsSync(path.join(dir, 'released.json')), false);
      } else {
        await until(() => fs.existsSync(path.join(dir, 'released.json')));
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'released.json'), 'utf8')), { version: 1, identity: info.identity });
        assert.ok(info.pids.every(pid => !alive(pid)));
      }
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
      if (guardian && alive(guardian)) process.kill(guardian, 'SIGKILL');
      await exited;
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
  async function rejectUncommittedStart() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-native-deny-'));
    const owner = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = once(owner, 'exit');
    const lines = readline.createInterface({ input: owner.stdout });
    const identity = { scheduleId: 'resident', generation: 1, bootIdentity: `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`, scopeNonce: randomUUID() };
    try {
      const ready = once(lines, 'line');
      owner.stdin.write(`${JSON.stringify({ type: 'prepare', identity, receiptPath: path.join(dir, 'released.json') })}\n`);
      assert.equal(JSON.parse((await ready)[0]).type, 'ready');
      owner.stdin.write(`${JSON.stringify({ type: 'start', options: {} })}\n`);
      assert.notEqual((await exited)[0], 0);
      assert.equal(fs.existsSync(path.join(dir, 'released.json')), false);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      await exited;
      lines.close();
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
  async function deadlineScenario(mode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-native-deadline-'));
    const owner = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = once(owner, 'exit');
    const lines = readline.createInterface({ input: owner.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    const send = frame => owner.stdin.write(`${JSON.stringify(frame)}\n`);
    const receive = async type => {
      const result = await iterator.next();
      assert.equal(result.done, false);
      const frame = JSON.parse(result.value);
      assert.equal(frame.type, type);
      return frame;
    };
    const identity = { scheduleId: 'resident', generation: 1, bootIdentity: `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`, scopeNonce: randomUUID() };
    const marker = path.join(dir, 'effect');
    try {
      send({ type: 'prepare', identity, receiptPath: path.join(dir, 'released.json') });
      await receive('ready');
      send({ type: 'commit' });
      await receive('committed');
      const code = Buffer.from(`require('fs').writeFileSync(${JSON.stringify(marker)},'started')`).toString('base64');
      let deadline = Date.now() + 150;
      send({ type: 'start', options: { application: process.execPath, commandLine: `"${process.execPath}" -e "eval(Buffer.from('${code}','base64').toString())"` } });
      await receive('authorize');
      if (mode === 'disconnect') {
        owner.stdin.end();
        assert.notEqual((await exited)[0], 0);
        assert.equal(fs.existsSync(marker), false);
        assert.equal(fs.existsSync(path.join(dir, 'released.json')), false);
        return;
      }
      if (mode === 'extend' || mode === 'post-grant-disconnect') deadline = Date.now() + 10000;
      if (mode === 'shorten') deadline = Date.now() - 1;
      if (mode === 'queued') await delay(250);
      send({ type: 'authorization', identity, allowed: true, deadline });
      if (mode === 'post-grant-disconnect') owner.stdin.end();
      const started = await receive('started');
      if (mode === 'post-grant-disconnect') {
        assert.ok(started.pid > 0);
        assert.deepEqual((await receive('released')).identity, identity);
        await exited;
        return;
      }
      if (mode === 'extend') {
        assert.ok(started.pid > 0);
        await until(() => fs.existsSync(marker));
      } else {
        assert.equal(started.denied, true);
        assert.equal(fs.existsSync(marker), false);
      }
      send({ type: 'release' });
      assert.deepEqual((await receive('released')).identity, identity);
      await exited;
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'released.json'), 'utf8')), { version: 1, identity });
      if (mode !== 'extend') assert.equal(fs.existsSync(marker), false);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      await exited;
      lines.close();
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
  (async () => {
    await deadlineScenario('disconnect');
    await deadlineScenario('post-grant-disconnect');
    await deadlineScenario('queued');
    await deadlineScenario('shorten');
    await deadlineScenario('extend');
    await rejectUncommittedStart();
    await scenario(false, 'prepared');
    await scenario(true, 'prepared');
    await scenario(false);
    await scenario(true);
    console.log('native resident owner smoke passed');
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
