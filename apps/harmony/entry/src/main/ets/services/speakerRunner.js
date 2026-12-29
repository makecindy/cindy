// Keep the native library out of cold start and ordinary dictation.
let runtime;
export async function openSpeakerRunner(models) {
  if (!runtime) {
    const api = await import('@ohos/onnxruntime');
    api.OnnxEnvironment.InitEnvironment();
    runtime = api;
  }
  const sessions = new Map();
  try {
    for (const {role,path} of models) sessions.set(role, runtime.OnnxEnvironment.CreateSessionFromModelFile(path));
  } catch (error) {
    for (const session of sessions.values()) session.Close();
    throw error;
  }
  return {
    async run(model,inputs) {
      const session=sessions.get(model);
      if (!session) throw Error('MODEL_CLOSED');
      let result;
      const tensors={}, output={};
      try {
        for (const [name,{data,dims}] of Object.entries(inputs)) {
          // The native enum OnnxArkTSType.FLOAT is erased from the JS module.
          tensors[name]=new runtime.OnnxTensor(data.slice().buffer,dims,0);
        }
        result=session.Run(tensors);
        for (const name of session.GetOutputNames()) {
          const tensor=result.GetValueByName(name);
          const values=new Float32Array(tensor.GetDataAsArrayBuffer()).slice();
          output[name]={data:values,dims:[values.length]};
        }
        return output;
      } finally {
        result?.Close();
        for (const tensor of Object.values(tensors)) tensor.Close();
      }
    },
    close() {
      for (const session of sessions.values()) session.Close();
      sessions.clear();
    }
  };
}
