export interface ImControlScope {
  nativeClient: boolean;
  assertWritable(): void;
  assertDelivery?(): void;
}
