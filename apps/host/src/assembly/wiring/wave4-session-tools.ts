import type { SharedWiringServices } from './services.js';

export type Wave4SessionToolsServices = Pick<SharedWiringServices, 'captureMakerMemory' | 'captureWave4'>;

export function wireWave4SessionTools(ports: Wave4SessionToolsServices) {
  return {
    sessionToolMemory: (...args: Parameters<Wave4SessionToolsServices['captureMakerMemory']>) => ports.captureMakerMemory(...args),
    sessionToolOwner: (request: Parameters<Wave4SessionToolsServices['captureWave4']>[0]) => ports.captureWave4(request),
  };
}
