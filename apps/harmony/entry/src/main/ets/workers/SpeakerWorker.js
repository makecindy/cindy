import worker from '@ohos.worker';
import { OnnxEnvironment, OnnxTensor } from '@ohos/onnxruntime';

const port = worker.workerPort;
const runners = new Map();
OnnxEnvironment.InitEnvironment();

function open(runner, models) {
  const sessions = new Map();
  runners.set(runner, sessions);
  for (const {role,path} of models) sessions.set(role, OnnxEnvironment.CreateSessionFromModelFile(path));
}

function run(runner, model, inputs) {
  const session = runners.get(runner)?.get(model);
  if (!session) throw Error('MODEL_CLOSED');
  const tensors = {}, output = {};
  let result;
  try {
    for (const [name, { data, dims }] of Object.entries(inputs)) {
      tensors[name] = new OnnxTensor(data.slice().buffer, dims, 0);
    }
    result = session.Run(tensors);
    for (const name of session.GetOutputNames()) {
      const tensor = result.GetValueByName(name);
      const values = new Float32Array(tensor.GetDataAsArrayBuffer()).slice();
      output[name] = { data: values, dims: [values.length] };
    }
    return output;
  } finally {
    result?.Close();
    for (const tensor of Object.values(tensors)) tensor.Close();
  }
}

function close(runner) {
  const sessions = runners.get(runner);
  if (!sessions) return;
  runners.delete(runner);
  for (const session of sessions.values()) {
    try { session.Close(); } catch {}
  }
}

port.onmessageerror = () => {
  for (const runner of runners.keys()) close(runner);
  port.close();
};
port.onmessage = ({ data }) => {
  const { type, runner, id } = data;
  if (type === 'close') return close(runner);
  try {
    const output = type === 'open' ? open(runner, data.models) : run(runner, data.model, data.inputs);
    port.postMessage({ runner, id, output });
  } catch {
    if (type === 'open') close(runner);
    port.postMessage({ runner, id, failed: true });
  }
};
