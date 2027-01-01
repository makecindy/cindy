const { app, safeStorage } = require('electron');
const fs = require('node:fs');
app.setPath('userData', process.env.CINDY_HOST_DATA_DIR);
app.setName(process.env.CINDY_HOST_CREDENTIAL_APP);
app.dock?.hide();
async function processFrame(operation) {
  if (operation !== 'encrypt' && operation !== 'decrypt') throw new Error();
  const header = Buffer.alloc(9);
  let filled = 0;
  let length = 0;
  let size = 0;
  const chunks = [];
  for await (let bytes of process.stdin) {
    if (filled < header.length) {
      const n = bytes.copy(header, filled, 0, header.length - filled);
      filled += n;
      bytes = bytes.subarray(n);
      if (filled < header.length) continue;
      length = Number(header.readBigUInt64BE(1));
      if (header[0] !== 1 || !Number.isSafeInteger(length) || length > require('node:buffer').constants.MAX_LENGTH) throw new Error();
    }
    size += bytes.length;
    if (size > length) throw new Error();
    chunks.push(bytes);
  }
  if (filled !== header.length || size !== length) throw new Error();
  const input = Buffer.concat(chunks, size);
  const output = operation === 'encrypt' ? safeStorage.encryptString(new TextDecoder('utf-8', { fatal: true }).decode(input))
    : Buffer.from(safeStorage.decryptString(input), 'utf8');
  header.writeBigUInt64BE(BigInt(output.length), 1);
  async function* frames() {
    yield header;
    for (let i = 0; i < output.length; i += 65536) yield output.subarray(i, i + 65536);
  }
  await require('node:stream/promises').pipeline(frames(), process.stdout);
}
app.whenReady().then(async () => {
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error();
    if (process.argv.includes('--byok-frame')) {
      await processFrame(process.argv.at(-1));
      app.quit();
      return;
    }
    const request = JSON.parse(fs.readFileSync(0, 'utf8'));
    let value;
    if (request.operation === 'encrypt' && typeof request.value === 'string') {
      value = safeStorage.encryptString(request.value).toString('base64');
    } else if (request.operation === 'decrypt' && typeof request.value === 'string') {
      try {
        value = safeStorage.decryptString(Buffer.from(request.value, 'base64'));
      } catch {
        process.stdout.write(JSON.stringify({ error: 'CREDENTIAL_STORE_UNDECRYPTABLE' }), () => app.exit(1));
        return;
      }
    } else throw new Error();
    process.stdout.write(JSON.stringify({ value }), () => app.quit());
  } catch {
    if (process.argv.includes('--byok-frame')) { app.exit(1); return; }
    process.stdout.write(JSON.stringify({ error: 'CREDENTIAL_STORE_UNAVAILABLE' }), () => app.exit(1));
  }
}).catch(() => app.exit(1));
