import 'three';

declare global {
  interface HTMLCanvasElement {
    getContext(contextId: string, options?: unknown): RenderingContext | null;
  }
}
