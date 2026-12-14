import { createHostTeammateRuntime } from '../im-teammate-runtime.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';

type Official = NonNullable<ReturnType<Awaited<ReturnType<typeof createHostTelegramRuntime>>['captureOfficialConnection']>>;
type Teammate = ReturnType<typeof createHostTeammateRuntime>;
type TeammateInputs = Parameters<typeof createHostTeammateRuntime>;

export interface ImRequestScope extends RequestDocumentScope {
  assertBeforeCommit(): void;
}

export interface ImOwnerPorts {
  official(): Official | null;
  teammateInputs?(): TeammateInputs | null;
}

export function createOfficialAndTeammateRuntime(ports: ImOwnerPorts, assertOwner: () => void) {
  let teammate: Teammate | undefined;
  let closed = false;
  let stopping: Promise<void> | undefined;
  function check() {
    if (closed) throw new Error('IM_RETIRED');
    assertOwner();
  }
  return {
    official(scope: ImRequestScope) {
      check();
      scope.assertBeforeCommit();
      const original = ports.official();
      if (!original) return null;
      const write = () => {
        check();
        scope.assertBeforeCommit();
        if (ports.official() !== original) throw new Error('IM_RETIRED');
      };
      return {
        projectsChanged(change: Parameters<Official['projectsChanged']>[0]) {
          write();
          original.projectsChanged(change);
          scope.assertCurrent();
        },
      };
    },
    teammate(scope: ImRequestScope) {
      check();
      scope.assertBeforeCommit();
      if (!teammate) {
        const inputs = ports.teammateInputs?.();
        if (!inputs) return null;
        check();
        scope.assertBeforeCommit();
        teammate = createHostTeammateRuntime(...inputs);
      }
      const original = teammate;
      return {
        runChange<T>(operation: (guard: () => void) => Promise<T>) {
          check();
          scope.assertBeforeCommit();
          return original.runChange(async admit => {
            const write = () => { check(); scope.assertBeforeCommit(); admit(); };
            write();
            const result = await operation(write);
            scope.assertCurrent();
            return result;
          });
        },
        setWechatCompanionBinding(...[bot, apply, options]: Parameters<Teammate['setWechatCompanionBinding']>) {
          check();
          scope.assertBeforeCommit();
          return original.setWechatCompanionBinding(bot, commit => apply(() => { check(); scope.assertBeforeCommit(); commit(); }), options).then(result => { scope.assertCurrent(); return result; });
        },
      };
    },
    close() {
      closed = true;
      const original = teammate;
      return stopping ??= (async () => {
        if (!original) return;
        try { await original.beginBotImRetirement(); }
        finally { await original.stopBotImConnections(); }
      })();
    },
  };
}
