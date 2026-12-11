export const FLAKY_RETRIED_PREFIX: '[flaky-retried]';

export function stripAnsi(text: unknown): string;

export function summarizeFlakyError(
  errors: ReadonlyArray<unknown> | undefined,
  maxLength?: number,
): string;

export function formatFlakyRetriedLine(input?: {
  file?: string;
  fullName?: string;
  retryCount?: number;
  errors?: ReadonlyArray<unknown>;
}): string;

export function collectFlakyRetriedLines(
  testModules: ReadonlyArray<unknown> | undefined,
  root?: string,
): string[];

export function extractFlakyRetriedLines(output: unknown): string[];

export default class VitestFlakyReporter {
  constructor(options?: { write?: (line: string) => void });
  onInit(vitest: { config?: { root?: string } }): void;
  onTestRunEnd(testModules: ReadonlyArray<unknown>): void;
}
