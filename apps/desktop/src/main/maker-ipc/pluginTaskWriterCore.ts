import { DB_TRANSPORT_NOT_SENT } from '../localDb/client/DbTransport.js';

export class PluginTaskWriter {
  private closing = false;
  private uncertain = false;
  private active = 0;
  private wake?: () => void;
  private retired?: Promise<void>;

  assertOpen = () => {
    if (this.closing) throw Object.assign(new Error('Plugin task writer retired'), { code: 'PERMISSION_DENIED' });
  };

  get accepting() {
    return !this.closing;
  }

  enter() {
    this.assertOpen();
    this.active++;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      if (!--this.active) this.wake?.();
    };
  }

  async persistPermission<T>(assertCurrent: () => void, write: (preSend: () => void) => Promise<T>): Promise<T> {
    let admitted = false;
    let refusal: Error | undefined;
    try {
      return await write(() => {
        try {
          assertCurrent();
          admitted = true;
        } catch (error) {
          if (error instanceof Error) refusal = error;
          throw error;
        }
      });
    } catch (error) {
      const notSent = error instanceof Error && 'code' in error && error.code === DB_TRANSPORT_NOT_SENT;
      const refusedHere = refusal !== undefined && refusal === error;
      if (admitted || !(refusedHere || notSent)) this.markUncertain();
      throw error;
    }
  }

  markUncertain() {
    this.uncertain = true;
  }

  assertRetired() {
    if (!this.retired || !this.closing || this.active || this.uncertain) throw new Error('HANDOVER_UNVERIFIED');
  }

  retire() {
    this.closing = true;
    return this.retired ??= new Promise<void>(resolve => {
      if (this.active) this.wake = resolve;
      else resolve();
    }).then(() => {
      if (this.uncertain) throw new Error('HANDOVER_UNVERIFIED');
    });
  }
}

export const desktopTaskWriter = new PluginTaskWriter();

export function pluginTaskRetirementSql() {
  return `BEGIN IMMEDIATE;
    CREATE TABLE plugin_task_retirement AS SELECT id,boot,scope,identity,owner,generation FROM transport_close;
    COMMIT;`;
}
