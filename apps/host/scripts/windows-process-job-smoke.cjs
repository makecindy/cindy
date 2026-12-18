const assert = require('node:assert/strict');
const path = require('node:path');

async function smoke() {
  const { hostRuntimeLayout } = await import('../src/runtime-layout.mjs');
  const { windowsProcessJobAddon: addon, windowsResidentOwner: owner } = hostRuntimeLayout();
  if (process.platform !== 'win32') {
    assert.equal(addon, null);
    assert.equal(owner, null);
    return;
  }
  assert.equal(addon, path.resolve(__dirname, '../../desktop/native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
  assert.equal(owner, path.resolve(__dirname, '../../desktop/native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'));
  assert.equal(typeof require(addon).ProcessJob, 'function');
}

smoke().then(() => {
  console.log('Windows process job runtime smoke passed');
  if (process.versions.electron) require('electron').app.exit(0);
}, error => {
  console.error(error);
  if (process.versions.electron) require('electron').app.exit(1);
  else process.exitCode = 1;
});
