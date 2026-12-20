const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const boot = /^[0-9a-f]{64}:win32:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
let identity;
let ProcessJob;
let receiptPath;
let job;
let committed = false;
let closing = false;

function fail() {
  closing = true;
  process.exit(1);
}

function publishRelease() {
  if (receiptPath && identity) {
    const temporary = `${receiptPath}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ version: 1, identity }));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.linkSync(temporary, receiptPath);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  if (process.connected) process.send({ type: 'released', identity }, () => process.exit(0));
  else process.exit(0);
}

function release() {
  if (closing) return;
  closing = true;
  try {
    if (!job) return publishRelease();
    job.terminate(1);
    const poll = () => {
      try {
        if (!job.release()) return setTimeout(poll, 20);
        publishRelease();
      } catch {
        fail();
      }
    };
    poll();
  } catch {
    fail();
  }
}

process.on('message', message => {
  if (closing || !message || typeof message !== 'object') return;
  if (message.type === 'prepare' && !identity) {
    const value = message.identity;
    if (!value || typeof value.scheduleId !== 'string' || !value.scheduleId ||
        !Number.isSafeInteger(value.generation) || value.generation < 1 ||
        typeof value.bootIdentity !== 'string' || !boot.test(value.bootIdentity) ||
        typeof value.scopeNonce !== 'string' || !uuid.test(value.scopeNonce) ||
        typeof message.addon !== 'string' ||
        (message.receiptPath !== undefined && typeof message.receiptPath !== 'string')) return fail();
    try {
      ({ ProcessJob } = require(message.addon));
      if (typeof ProcessJob !== 'function') return fail();
      identity = { scheduleId: value.scheduleId, generation: value.generation, bootIdentity: value.bootIdentity, scopeNonce: value.scopeNonce };
      receiptPath = message.receiptPath;
      process.send({ type: 'ready', identity });
    } catch {
      fail();
    }
    return;
  }
  if (message.type === 'commit' && identity && !committed) {
    committed = true;
    process.send({ type: 'committed', identity });
    return;
  }
  if (message.type === 'start' && identity && committed && !job) {
    try {
      job = new ProcessJob(message.options);
      process.send({ type: 'started', pid: job.pid });
    } catch {
      fail();
    }
    return;
  }
  if (message.type === 'release' && identity) return release();
  fail();
});
process.stdin.on('end', release);
process.stdin.on('error', fail);
process.stdin.resume();
process.on('disconnect', release);
