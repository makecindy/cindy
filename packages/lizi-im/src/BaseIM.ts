import { defaultLogger, type Logger } from './logger.js';
import type { IMHost } from './types.js';

export abstract class BaseIM {
  protected readonly log: Logger;

  protected constructor(
    public readonly name: string,
    protected readonly host: IMHost,
  ) {
    this.log = host.createLogger?.(`im:${name}`) ?? defaultLogger(`im:${name}`);
  }

  abstract init(): Promise<void>;

  abstract dispose(): Promise<void>;

  abstract registerIpc(): void;
}
