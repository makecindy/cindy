import type { SetupMigrationService } from './service.js';
import type { SetupMigrationDismissRequest, SetupMigrationFirstRunGuideOptions } from '../../shared/setupMigration.js';

export interface SetupActionScope {
  document: object;
  senderId: number;
  committed?(): void;
  generation: number;
  assertCurrent(): void;
  assertDelivery(): void;
}

export function createSetupMigrationActions(service: SetupMigrationService) {
  return {
    async sources(scope: SetupActionScope) {
      scope.assertCurrent();
      const list = await service.sources(scope.assertCurrent);
      scope.assertCurrent();
      return list;
    },
    async preview(scope: SetupActionScope, device: string, options?: { forceRefresh?: boolean }) {
      scope.assertCurrent();
      const plan = await service.preview(device, scope.senderId, options, scope);
      scope.assertCurrent();
      return plan;
    },
    async guide(scope: SetupActionScope, options?: SetupMigrationFirstRunGuideOptions) {
      scope.assertCurrent();
      let committed = false;
      const answer = await service.firstRunGuide(options, scope, () => { committed = true; scope.committed?.(); });
      if (committed) scope.assertDelivery();
      else scope.assertCurrent();
      return answer;
    },
    async dismiss(scope: SetupActionScope, request: SetupMigrationDismissRequest) {
      scope.assertCurrent();
      const answer = await service.dismiss(request, scope);
      scope.committed?.();
      scope.assertDelivery();
      return answer;
    },
  };
}
