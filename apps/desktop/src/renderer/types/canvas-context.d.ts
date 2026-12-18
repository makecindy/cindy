import type {} from 'three';

declare global {
  interface HTMLCanvasElement {
    getContext(contextId: string, options?: unknown): RenderingContext | GPUCanvasContext | null;
  }
}
