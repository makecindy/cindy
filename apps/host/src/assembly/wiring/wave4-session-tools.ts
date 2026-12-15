import type { SharedWiringServices } from './services.js';

export type Wave4SessionToolsServices = Pick<SharedWiringServices, 'captureMakerMemory'>;

export function wireWave4SessionTools(ports: Wave4SessionToolsServices) {
  return { sessionToolMemory: (...args: Parameters<Wave4SessionToolsServices['captureMakerMemory']>) =>
    ports.captureMakerMemory(...args) };
}
