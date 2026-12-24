import { createRequire } from 'node:module';

import { describeErrorChain } from '../../utils/errorChain.js';

import type { WakeWordWorkerRequest, WakeWordWorkerResponse } from './protocol.js';

type KeywordStream = {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
};

type KeywordSpotter = {
  createStream(): KeywordStream;
  isReady(stream: KeywordStream): boolean;
  decode(stream: KeywordStream): void;
  reset(stream: KeywordStream): void;
  getResult(stream: KeywordStream): { keyword?: string };
};

type SherpaModule = {
  KeywordSpotter: new (config: unknown) => KeywordSpotter;
};

const SAMPLE_RATE = 16_000;

const port = process.parentPort;
if (!port) throw new Error('Wake word spotter must run in an Electron utility process.');

let spotter: KeywordSpotter | null = null;
let stream: KeywordStream | null = null;

function loadSherpa(): SherpaModule {
  return createRequire(__filename)('sherpa-onnx-node') as SherpaModule;
}

function initialize(request: Extract<WakeWordWorkerRequest, { op: 'init' }>): void {
  const config = {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: request.spec.encoder,
        decoder: request.spec.decoder,
        joiner: request.spec.joiner,
      },
      tokens: request.spec.tokens,
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
    keywordsFile: request.keywordsPath,
    maxActivePaths: 4,
    numTrailingBlanks: 1,
    keywordsScore: 1.0,
    keywordsThreshold: request.threshold,
  };
  const next = new (loadSherpa().KeywordSpotter)(config);
  spotter = next;
  stream = next.createStream();
}

function feed(pcm: ArrayBuffer): string | null {
  if (!spotter || !stream) throw new Error('keyword spotter is not initialized');
  const samples = new Float32Array(pcm.byteLength / 2);
  const view = new DataView(pcm);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * 2, true) / 32768;
  }
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  let keyword = '';
  while (spotter.isReady(stream)) {
    spotter.decode(stream);
    const detected = spotter.getResult(stream).keyword ?? '';
    if (detected) {
      keyword = detected;
      spotter.reset(stream);
    }
  }
  return keyword || null;
}

port.on('message', ({ data: request }: { data: WakeWordWorkerRequest }) => {
  try {
    switch (request.op) {
      case 'init':
        initialize(request);
        port.postMessage({ id: request.id, ok: true } satisfies WakeWordWorkerResponse);
        break;
      case 'audio': {
        const keyword = feed(request.pcm);
        if (keyword) {
          port.postMessage({
            event: 'detected',
            keyword,
            epoch: request.epoch,
          } satisfies WakeWordWorkerResponse);
        }
        break;
      }
      case 'reset':
        if (spotter && stream) spotter.reset(stream);
        port.postMessage({ id: request.id, ok: true } satisfies WakeWordWorkerResponse);
        break;
    }
  } catch (error) {
    port.postMessage({ id: request.id, ok: false, error: describeErrorChain(error) } satisfies WakeWordWorkerResponse);
  }
});
