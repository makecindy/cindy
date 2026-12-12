import type { createLogger } from '../logger';
import type { DbClient } from '../localDb/client/DbClient';

export interface VecTableSpec {
  vecTable: string;
  source: string;
  modelId: string;
  dim: number;
  notes?: string;
}

interface VecTableRow {
  vec_table: string;
  source: string;
  model_id: string;
  dim: number;
  registered_at: number;
  notes: string | null;
}

export class VecTableRegistry {
  private readonly cache = new Map<string, VecTableSpec>();
  private loaded = false;

  constructor(
    private readonly getDbClient: () => DbClient,
    private readonly log: ReturnType<typeof createLogger>,
  ) {}

  preload(): void {
    if (this.loaded) return;
    this.loaded = true;
    void this.getDbClient()
      .query<VecTableRow>(
        `SELECT vec_table, source, model_id, dim, registered_at, notes
           FROM vec_table_meta`,
      )
      .then((rows) => {
        for (const r of rows) {
          this.cache.set(r.vec_table, rowToSpec(r));
        }
        this.log.info(
          JSON.stringify({
            event: 'embeddingHost.vecTableRegistry.preload',
            count: rows.length,
          }),
        );
      })
      .catch((err) => {
        this.log.warn(
          JSON.stringify({
            event: 'embeddingHost.vecTableRegistry.preload.failed',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
  }

  registerVecTable(spec: VecTableSpec): void {
    if (!this.loaded) this.preload();
    const existing = this.cache.get(spec.vecTable);
    if (existing) {
      if (
        existing.source !== spec.source ||
        existing.modelId !== spec.modelId ||
        existing.dim !== spec.dim
      ) {
        this.log.warn(
          JSON.stringify({
            event: 'embeddingHost.vecTableRegistry.conflict',
            vecTable: spec.vecTable,
            existing,
            incoming: spec,
          }),
        );
      }
      return;
    }
    void this.getDbClient().exec(
        `INSERT OR IGNORE INTO vec_table_meta
           (vec_table, source, model_id, dim, registered_at, notes)
         VALUES (?, ?, ?, ?, ?, ?)`,
      [spec.vecTable, spec.source, spec.modelId, spec.dim, Date.now(), spec.notes ?? null],
    ).catch((err) => {
      this.log.warn(
        JSON.stringify({
          event: 'embeddingHost.vecTableRegistry.register.failed',
          vecTable: spec.vecTable,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    });
    this.cache.set(spec.vecTable, { ...spec });
    this.log.info(
      JSON.stringify({
        event: 'embeddingHost.vecTableRegistry.registered',
        vecTable: spec.vecTable,
        source: spec.source,
        modelId: spec.modelId,
        dim: spec.dim,
      }),
    );
  }

  getVecTableMeta(vecTable: string): VecTableSpec | undefined {
    if (!this.loaded) this.preload();
    return this.cache.get(vecTable);
  }

  list(): VecTableSpec[] {
    if (!this.loaded) this.preload();
    return Array.from(this.cache.values()).map((s) => ({ ...s }));
  }
}

function rowToSpec(row: VecTableRow): VecTableSpec {
  return {
    vecTable: row.vec_table,
    source: row.source,
    modelId: row.model_id,
    dim: row.dim,
    notes: row.notes ?? undefined,
  };
}
