const { app, safeStorage } = require('electron');
const { connect, isIP } = require('node:net');
const fs = require('node:fs');
app.setPath('userData', process.env.CINDY_HOST_DATA_DIR);
app.setName('Cindy');
function denied({ host, port }) {
  if (!isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const finish = ok => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => finish(false));
    socket.setTimeout(1500, () => finish(false));
    socket.once('error', err => finish(['EACCES', 'EPERM', 'ENETUNREACH'].includes(err.code)));
  });
}
app.whenReady().then(async () => {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  let result;
  if (request.probes) {
    result = await Promise.all(request.probes.map(denied));
    if (!request.child) {
      const dir = fs.mkdtempSync(require('node:path').join(app.getPath('userData'), 'child-'));
      const run = require('node:child_process').spawnSync(process.execPath, [__filename], {
        env: { ...process.env, CINDY_HOST_DATA_DIR: dir }, windowsHide: true, timeout: 15000, encoding: 'utf8',
        input: JSON.stringify({ probes: request.probes, child: true }),
      });
      if (run.error || run.status !== 0) throw new Error();
      const child = JSON.parse(run.stdout).result;
      result = result.map((ok, i) => ok && child[i] === true);
    }
  } else {
    if (!safeStorage.isEncryptionAvailable()) throw new Error();
    const plain = safeStorage.decryptString(Buffer.from(request.good, 'base64'));
    let rejected = false;
    try { safeStorage.decryptString(Buffer.from(request.bad, 'base64')); } catch { rejected = true; }
    result = rejected && plain === safeStorage.decryptString(Buffer.from(request.good, 'base64'));
  }
  process.stdout.write(JSON.stringify({ result }), () => app.quit());
}).catch(() => app.exit(2));
