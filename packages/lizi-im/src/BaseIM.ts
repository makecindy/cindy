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

  inboxSecretRevision(name: string): string | undefined { return this.host.secrets.revision?.(name); }

  private inboundAdmission?: (event: IMMessageEvent) => Promise<boolean>;
  private inboundRetention?: (contextId: string, messageIds: string[]) => Promise<string[]>;

  installInboundAdmission(admit: (event: IMMessageEvent) => Promise<boolean>, retained?: (contextId: string, messageIds: string[]) => Promise<string[]>): () => void {
    if (this.inboundAdmission) throw new Error('Inbound admission already installed');
    this.inboundAdmission = admit;
    this.inboundRetention = retained;
    return () => {
      if (this.inboundAdmission !== admit) return;
      this.inboundAdmission = undefined;
      this.inboundRetention = undefined;
    };
  }

  protected retainedInboundMessages(contextId: string, ids: string[]): Promise<string[]> | undefined {
    return ids.length ? this.inboundRetention?.(contextId, ids) : undefined;
  }

  protected get hasInboundAdmission(): boolean { return this.inboundAdmission !== undefined; }

  protected async admitInbound(event: IMMessageEvent): Promise<boolean> {
    return this.inboundAdmission?.(event) ?? false;
  }

  abstract init(): Promise<void>;

  abstract dispose(): Promise<void>;

  abstract registerIpc(): void;
}
