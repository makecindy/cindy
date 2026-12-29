import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export async function withPhoneInput(input, output, read) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('Phone sign-in requires an interactive terminal. Connect with ssh -t and try again.');
  }
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const abort = new AbortController();
  const terminal = createInterface({ input, output: muted, terminal: true, historySize: 0 });
  const { signal } = abort;
  const cancel = () => abort.abort(new Error('Phone sign-in cancelled. No session was saved.'));
  try {
    if (!input.isRaw) throw new Error('Cannot disable terminal echo.');
    terminal.on('SIGINT', cancel);
    terminal.on('SIGTSTP', cancel);
    terminal.once('close', cancel);
    terminal.once('error', cancel);
    const ask = async label => {
      signal.throwIfAborted();
      try {
        const answer = terminal.question('', { signal });
        output.write(`${label} (hidden): `);
        const value = (await answer).trim();
        if (!value) cancel();
        signal.throwIfAborted();
        return value;
      } catch {
        signal.throwIfAborted();
        throw new Error('Cannot read hidden input from this terminal.');
      } finally {
        output.write('\n');
      }
    };
    const credentials = await read(ask, signal);
    signal.throwIfAborted();
    return credentials;
  } finally {
    terminal.off('close', cancel);
    terminal.close();
    muted.end();
  }
}
