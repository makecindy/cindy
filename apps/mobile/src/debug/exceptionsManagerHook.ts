export interface NativeExceptionStackFrame {
  file?: unknown;
  methodName?: unknown;
  lineNumber?: unknown;
  column?: unknown;
}

export interface NativeExceptionData {
  message?: unknown;
  originalMessage?: unknown;
  name?: unknown;
  componentStack?: unknown;
  stack?: unknown;
  isFatal?: unknown;
  isComponentError?: unknown;
  extraData?: unknown;
}

export type NativeExceptionDecorator = (
  data: NativeExceptionData,
) => NativeExceptionData;

export function registerNativeExceptionDecorator(
  _decorator: NativeExceptionDecorator,
): boolean {
  return false;
}
