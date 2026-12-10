import { defaultLogger, type Logger } from './logger.js';
import type { IMHost, IMMessageEvent } from './types.js';

export abstract class BaseIM {
  protected readonly log: Logger;

  protected constructor(
    public readonly name: string,
    protected readonly host: IMHost,
  ) {
    this.log = host.createLogger?.(`im:${name}`) ?? defaultLogger(`im:${name}`);
  }

  private inboundAdmission?: (event: IMMessageEvent) => Promise<boolean>;

  installInboundAdmission(admit: (event: IMMessageEvent) => Promise<boolean>): () => void {
    if (this.inboundAdmission) throw new Error('Inbound admission already installed');
    this.inboundAdmission = admit;
    return () => { if (this.inboundAdmission === admit) this.inboundAdmission = undefined; };
  }

  protected get hasInboundAdmission(): boolean { return this.inboundAdmission !== undefined; }

  /** True means the durable inbox now owns the event; do not enqueue it again. */
  protected async admitInbound(event: IMMessageEvent): Promise<boolean> {
    return this.inboundAdmission?.(event) ?? false;
  }

  abstract init(): Promise<void>;

  abstract dispose(): Promise<void>;

  abstract registerIpc(): void;
}
