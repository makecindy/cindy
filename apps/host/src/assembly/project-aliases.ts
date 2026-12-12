import { getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { projectAliases as projectAliasTable } from '../../../desktop/src/main/localDb/schema.js';

export function assembleProjectAliases(publishChanged: () => void) {
  return {
    listProjectAliases: async () => {
      const rows = await getDbClient().drizzle.select().from(projectAliasTable);
      return rows.map((row: Record<string, unknown>) => ({
        projectKey: String(row.projectKey ?? ''),
        alias: String(row.alias ?? ''),
        updatedAt: new Date(Number(row.updatedAt ?? 0)).toISOString(),
      }));
    },
    setProjectAlias: async (input: { projectKey?: unknown; alias?: unknown }) => {
      const { upsertProjectAlias } = await import('../../../desktop/src/main/localDb/ipc/projectAliasesCore.ts');
      const result = await upsertProjectAlias(input.projectKey, input.alias);
      publishChanged();
      return result;
    },
    deleteProjectAlias: async (input: { projectKey?: unknown }) => {
      const { deleteProjectAlias } = await import('../../../desktop/src/main/localDb/ipc/projectAliasesCore.ts');
      await deleteProjectAlias(input.projectKey);
      publishChanged();
      return { ok: true };
    },
  };
}
