export type IpcHandler = (event: unknown, ...args: unknown[]) => unknown | Promise<unknown>;

export interface IpcHandlerRegistry {
  handle(channel: string, handler: IpcHandler): void;
}
