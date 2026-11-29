/** Files of the offline recognition model, as placed by LocalAsrModelStore. */
export type LocalAsrModelSpec = {
  model: string;
  tokens: string;
};

export type LocalAsrWorkerRequest =
  | { id: number; op: 'init'; spec: LocalAsrModelSpec; language?: string }
  | { id: number; op: 'transcribe'; samples: Float32Array; sampleRate: number }
  | { id: number; op: 'dispose' };

export type LocalAsrWorkerResponse =
  | { id: number; ok: true; text?: string }
  | { id: number; ok: false; error: string };

export function localAsrModelSpecKey(spec: LocalAsrModelSpec, language = ''): string {
  return `${spec.model}|${spec.tokens}|${language}`;
}
