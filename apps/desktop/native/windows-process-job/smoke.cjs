const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const net = require('node:net');
const { once } = require('node:events');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-job-'));
const addon = path.resolve(process.argv[2] || path.join(__dirname, 'target/release/job-smoke.node'));
if (!process.argv[2]) fs.copyFileSync(path.join(__dirname, 'target/release/cindy_windows_process_job.dll'), addon);
const { ProcessJob } = require(addon);
const jobs = [];
const output = path.join(dir, 'output.txt');
fs.writeFileSync(output, '');
function launch(code, extra = {}) {
  const encoded = Buffer.from(code).toString('base64');
  const job = new ProcessJob({
    application: process.execPath,
    commandLine: `"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"`,
    env: [`SystemRoot=${process.env.SystemRoot}`],
    ...extra,
    ...(process.env.ELECTRON_RUN_AS_NODE ? {
      env: [...(extra.env ?? [`SystemRoot=${process.env.SystemRoot}`]), 'ELECTRON_RUN_AS_NODE=1'],
    } : {}),
  });
  jobs.push(job);
  return job;
}
async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out');
    await delay(25);
  }
}
(async () => {
  try {
    const other = launch('setTimeout(()=>{}, 30000)');
    const job = launch(`require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore',detached:true}).unref(); console.log(process.env.CINDY_JOB_TEST,process.cwd()); process.exitCode=259;`, {cwd: dir, env: [`SystemRoot=${process.env.SystemRoot}`, 'CINDY_JOB_TEST=okay'], stdoutPath: output});
    await until(() => job.exitCode() != null);
    assert.equal(job.exitCode(), 259);
    await until(() => job.activeProcesses() === 1);
    assert.equal(job.release(), false);
    assert.equal(fs.readFileSync(output, 'utf8').trim(), `okay ${dir}`);
    const otherCount = other.activeProcesses();
    assert.ok(otherCount > 0);
    assert.throws(() => new ProcessJob({application: path.join(dir, 'absent.exe'), commandLine: 'absent.exe', stdoutPath: output}));
    assert.throws(() => launch('process.exit(1)', {stdoutPath: path.join(dir, 'absent.txt')}));
    assert.equal(other.activeProcesses(), otherCount);
    assert.equal(other.exitCode(), null);
    job.terminate(42);
    await until(() => job.activeProcesses() === 0);
    assert.equal(job.release(), true);
    assert.equal(other.activeProcesses(), otherCount);
    assert.equal(other.exitCode(), null);
    other.terminate(43);
    await until(() => other.activeProcesses() === 0);
    await until(() => other.exitCode() != null);
    assert.equal(other.exitCode(), 43);
    assert.equal(other.release(), true);
    const fdLog = path.join(dir, 'fd-log.txt');
    const fd = fs.openSync(fdLog, 'w');
    const fdRenamed = path.join(dir, 'fd-renamed.txt');
    let inherited;
    try {
      assert.throws(() => launch('process.exit(1)', {stdoutFd: fd, stdoutPath: output}));
      assert.throws(() => launch('process.exit(1)', {stdoutFd: -1}));
      assert.throws(() => launch('process.exit(1)', {stdoutFd: 2147483647}));
      fs.writeSync(fd, 'host-before\n');
      fs.renameSync(fdLog, fdRenamed);
      fs.writeFileSync(fdLog, 'replacement');
      inherited = launch("setTimeout(()=>{require('node:fs').writeSync(1,'stdout\\n'); require('node:fs').writeSync(2,'stderr\\n'); require('node:fs').writeSync(1,'stdout-again\\n');}, 100)", {stdoutFd: fd, stderrFd: fd});
    } finally {
      fs.closeSync(fd);
    }
    await until(() => inherited.exitCode() != null && inherited.activeProcesses() === 0);
    assert.equal(inherited.exitCode(), 0);
    assert.equal(inherited.release(), true);
    assert.equal(fs.readFileSync(fdLog, 'utf8'), 'replacement');
    assert.equal(fs.readFileSync(fdRenamed, 'utf8').replace(/\r\n/g, '\n'), 'host-before\nstdout\nstderr\nstdout-again\n');
    const pipeName = `\\\\.\\pipe\\cindy-job-smoke-${process.pid}`;
    let received = '';
    const server = net.createServer(socket => {
      socket.setEncoding('utf8');
      socket.on('data', chunk => { received += chunk; });
    });
    server.listen(pipeName);
    await once(server, 'listening');
    try {
      const streamed = launch("console.log('pipe okay')", {stdoutPath: pipeName});
      await until(() => streamed.exitCode() != null && streamed.activeProcesses() === 0 && received.includes('pipe okay'));
      assert.equal(streamed.exitCode(), 0);
      assert.equal(streamed.release(), true);
    } finally {
      server.close();
    }
    const marker = path.join(dir, 'crash-owner.json');
    const descendantCode = 'setTimeout(()=>{},30000)';
    const rootCode = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}], {stdio:'ignore', detached:true}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, child.pid])); setTimeout(()=>{},30000);`;
    const encoded = Buffer.from(rootCode).toString('base64');
    const ownerCode = `const { ProcessJob } = require(${JSON.stringify(addon)}); const job = new ProcessJob({application:process.execPath, commandLine:${JSON.stringify(`"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"`)}}); setTimeout(()=>job.pid,30000);`;
    const owner = spawn(process.execPath, ['-e', ownerCode], {stdio:'inherit', windowsHide:true});
    const exited = once(owner, 'exit');
    const alive = pid => {
      try { process.kill(pid, 0); return true; }
      catch (error) { if (error.code === 'ESRCH') return false; throw error; }
    };
    try {
      await until(() => fs.existsSync(marker) && fs.statSync(marker).size > 0);
      const pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
      assert.ok(pids.every(alive), 'fixture tree must be running before host termination');
      assert.ok(owner.kill('SIGKILL'));
      await exited;
      await until(() => pids.every(pid => !alive(pid)));
    } finally {
      owner.kill('SIGKILL');
      await exited;
    }
    console.log('windows process job smoke passed');
  } finally {
    for (const job of jobs) {
      if (!job.release()) {
        job.terminate(1);
        await until(() => job.activeProcesses() === 0);
        job.release();
      }
    }
    await fs.promises.rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
