import worker from '@ohos.worker';

let active;
let nextRunner = 0;

function speakerWorker() {
  if (active) return active;
  const thread = new worker.ThreadWorker('entry/ets/workers/SpeakerWorker.js');
  const runners = new Map();
  const channel = { thread, runners };
  function stop() {
    if (active !== channel) return;
    active = undefined;
    for (const runner of runners.values()) runner.close();
    try { thread.terminate(); } catch {}
  }
  thread.onexit = thread.onerror = thread.onmessageerror = stop;
  thread.onmessage = ({ data }) => runners.get(data.runner)?.receive(data);
  active = channel;
  return channel;
}

export async function openSpeakerRunner(models) {
  const channel = speakerWorker();
  const runner = ++nextRunner;
  const pending = new Map();
  let sequence = 0;

  function close() {
    if (!channel.runners.delete(runner)) return;
    for (const request of pending.values()) request.reject(Error('MODEL_CLOSED'));
    pending.clear();
    if (active === channel) {
      try { channel.thread.postMessage({ type: 'close', runner }); } catch {}
    }
  }
  function request(message) {
    return new Promise((resolve, reject) => {
      if (!channel.runners.has(runner)) return reject(Error('MODEL_CLOSED'));
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      try { channel.thread.postMessage({ ...message, runner, id }); }
      catch { close(); }
    });
  }
  function receive({ id, output, failed }) {
    const action = pending.get(id);
    if (!action) return;
    pending.delete(id);
    if (failed) action.reject(Error('MODEL_UNAVAILABLE'));
    else action.resolve(output);
  }
  channel.runners.set(runner, { close, receive });
  try {
    await request({ type: 'open', models });
    return { run: (model, inputs) => request({ type: 'run', model, inputs }), close };
  } catch (error) {
    close();
    throw error;
  }
}
