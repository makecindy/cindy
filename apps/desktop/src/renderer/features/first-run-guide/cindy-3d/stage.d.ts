export interface Cindy3DStage {
  resize: () => void;
  draw: (position: number, time: number, dark: boolean, reduced: boolean) => void;
  dispose: () => void;
}

export function createStage(
  canvas: HTMLCanvasElement,
  count: number,
  signal?: AbortSignal,
): Promise<Cindy3DStage>;
