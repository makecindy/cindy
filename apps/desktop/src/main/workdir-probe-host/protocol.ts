export interface WorkdirProbeRequest {
  kind: 'probe' | 'mkdir' | 'realpath' | 'similar';
  id: number;
  dir: string;
}

export type WorkdirProbeResult =
  | { ok: true; isDirectory: boolean; device?: number; path?: string | null }
  | { ok: false; code: string };

export interface WorkdirProbeResponse {
  kind: 'result';
  id: number;
  result: WorkdirProbeResult;
}
