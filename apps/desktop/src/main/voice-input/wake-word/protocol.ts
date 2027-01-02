export type WakeWordModelSpec = {
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
  lexicon: string;
};

export type WakeWordWorkerRequest =
  | { id: number; op: 'init'; spec: WakeWordModelSpec; keywordsPath: string; threshold: number }
  | { id: number; op: 'audio'; pcm: ArrayBuffer; epoch: number }
  | { id: number; op: 'reset' };

export type WakeWordWorkerResponse =
  | { id: number; ok: true }
  | { id: number; ok: false; error: string }
  | { event: 'detected'; keyword: string; epoch: number };
