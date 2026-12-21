import type { DesktopCommandMeta } from '@cindy/maker-core';
import type { MakeDoctorCommandContext } from '../../shared/cindyMakeDoctor.js';

export interface DesktopCommandContext extends MakeDoctorCommandContext {
  sessionId?: string;
  workingDir?: string;
  args?: string;
  senderWebContentsId?: number;
  clearHandledBySender?: boolean;
  deviceId?: string;
}

export interface DesktopCommandDefinition {
  name: string;
  description: string;
  isVisible?: (ctx?: Pick<DesktopCommandContext, 'deviceId'>) => boolean;
  isVisibleForListing?: (ctx?: Pick<DesktopCommandContext, 'deviceId'>) => boolean;
  execute(ctx: DesktopCommandContext): void | Promise<unknown>;
}

export class DesktopCommandRegistry {
  private readonly commands = new Map<string, DesktopCommandDefinition>();

  register(cmd: DesktopCommandDefinition): void {
    if (this.commands.has(cmd.name)) {
      throw new Error(`DesktopCommandRegistry: duplicate command "/${cmd.name}"`);
    }
    this.commands.set(cmd.name, cmd);
  }

  list(ctx?: Pick<DesktopCommandContext, 'deviceId'>): DesktopCommandMeta[] {
    return Array.from(this.commands.values())
      .filter((c) => (c.isVisibleForListing ?? c.isVisible)?.(ctx) !== false)
      .map((c) => ({
        kind: 'desktop' as const,
        name: c.name,
        description: c.description,
        meta: 'Cindy',
      }));
  }

  async execute(name: string, ctx: DesktopCommandContext): Promise<unknown> {
    const cmd = this.commands.get(name);
    if (!cmd || cmd.isVisible?.(ctx) === false) {
      throw new Error(`DesktopCommandRegistry: unknown command "/${name}"`);
    }
    return cmd.execute(ctx);
  }
}
