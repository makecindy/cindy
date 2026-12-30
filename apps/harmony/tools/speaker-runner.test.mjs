import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';

const base = new URL('../entry/src/main/ets/', import.meta.url);
const profile = JSON.parse(readFileSync(new URL('../entry/build-profile.json5', import.meta.url), 'utf8'));
const [entry] = profile.buildOption.sourceOption.workers;
const script = entry.replace('./src/main/', 'entry/');

async function bundle(source, modules, format) {
  const result = await build({
    stdin: { contents: source, resolveDir: fileURLToPath(base) },
    platform: 'node', format, bundle: true, write: false,
    plugins: [{ name: 'speaker-ports', setup(b) {
      b.onResolve({ filter: /^@ohos/ }, ({ path }) => ({ path, namespace: 'port' }));
      b.onLoad({ filter: /.*/, namespace: 'port' }, ({ path }) => ({ contents: modules[path] }));
    } }],
  });
  return result.outputFiles[0].text;
}

const client = await bundle(
  "export * from './services/speakerRunner'; export * from './services/speakerGateStartup';",
  { '@ohos.worker': 'export default globalThis.speakerWorkerApi',
    '@ohos/onnxruntime': "throw Error('ONNX must not load on the UI thread')" }, 'esm');
const workerCode = await bundle("import './" + script.slice('entry/ets/'.length) + "'", {
  '@ohos.worker': `
    import { parentPort } from 'node:worker_threads';
    const workerPort = { postMessage: data => parentPort.postMessage(data), close: () => parentPort.close() };
    parentPort.on('message', data => workerPort.onmessage({ data }));
    export default { workerPort };`,
  '@ohos/onnxruntime': `
    import { parentPort, workerData } from 'node:worker_threads';
    export const OnnxEnvironment = {
      InitEnvironment() { parentPort.postMessage({ event:'init' }); },
      CreateSessionFromModelFile(path) {
        if (path === 'broken') throw Error('invalid model');
        if (path === 'slow') {
          parentPort.postMessage({ event:'loading' });
          Atomics.wait(workerData, 0, 0, 5000);
        }
        return {
          GetOutputNames: () => [path],
          Run: tensors => ({ Close() {}, GetValueByName: () => tensors.x }),
          Close: () => parentPort.postMessage({ event:'closed', path }),
        };
      },
    };
    export class OnnxTensor {
      constructor(buffer) { this.buffer = buffer; }
      GetDataAsArrayBuffer() { return this.buffer; }
      Close() {}
    }`,
}, 'cjs');

async function fixture(t) {
  const events = [], loading = Promise.withResolvers(), closed = Promise.withResolvers();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const release = () => { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); };
  class ThreadWorker {
    constructor(name) {
      assert.equal(name, script);
      this.worker = new Worker(workerCode, { eval:true, workerData:signal });
      this.worker.on('message', data => {
        if (!data.event) return this.onmessage({ data });
        events.push(data.path || data.event);
        if (data.event === 'loading') loading.resolve();
        if (data.event === 'closed') closed.resolve();
      });
      this.worker.on('exit', code => this.onexit(code));
      t.after(() => { release(); return this.worker.terminate(); });
    }
    postMessage(data) { this.worker.postMessage(data); }
    terminate() { this.worker.terminate(); }
  }
  globalThis.speakerWorkerApi = { ThreadWorker };
  t.after(() => { delete globalThis.speakerWorkerApi; });
  const api = await import('data:text/javascript;base64,' + Buffer.from(client).toString('base64') + '#' + encodeURIComponent(t.name));
  return { ...api, events, loading:loading.promise, closed:closed.promise, release };
}

test('synchronous native session loading leaves the gate deadline responsive and releases the late session', {timeout:10000}, async t => {
  const { openSpeakerRunner, prepareSpeakerGate, loading, release, closed, events } = await fixture(t);
  t.mock.timers.enable({ apis:['setTimeout'] });
  const startup = prepareSpeakerGate(async () => {
    const runner = await openSpeakerRunner([{ role:'vad', path:'slow' }]);
    return { abort:runner.close };
  });
  assert.equal(await Promise.race([loading.then(() => 'loading'), startup.then(() => 'finished')]), 'loading');
  t.mock.timers.tick(1500);
  assert.equal(await startup, undefined);
  assert.deepEqual(events, ['init', 'loading']);
  release();
  await closed;
  assert.deepEqual(events, ['init', 'loading', 'slow']);
});

test('model sessions share one worker, isolate concurrent requests and clean up partial loads', {timeout:10000}, async t => {
  const { openSpeakerRunner, events, closed } = await fixture(t);
  const open = path => openSpeakerRunner([{ role:'vad', path }]);
  const first = await open('first');
  await assert.rejects(openSpeakerRunner([{ role:'vad', path:'partial' }, { role:'embedding', path:'broken' }]));
  await closed;
  const second = await open('second');
  const inputs = { x:{ data:new Float32Array([1, 2]), dims:[1, 2] } };
  const [a, b] = await Promise.all([first.run('vad', inputs), second.run('vad', inputs)]);
  assert.deepEqual(a.first.data, inputs.x.data);
  assert.deepEqual(b.second.data, inputs.x.data);
  const pending = first.run('vad', inputs);
  first.close();
  first.close();
  await assert.rejects(pending, /MODEL_CLOSED/);
  await assert.rejects(first.run('vad', inputs), /MODEL_CLOSED/);
  assert.deepEqual((await second.run('vad', inputs)).second.data, inputs.x.data);
  assert.deepEqual(events, ['init', 'partial', 'first']);
  second.close();
});
