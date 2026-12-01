import type Database from 'better-sqlite3';
import type { PluginPageActivityPhase, UpdatePluginPageTask } from '@cindy/plugin-protocol';

/** The caller supplies the two Drizzle inserts. File, inline and in-process
 * workers execute the same transaction on the receiving account's connection. */
export interface PluginPageRegistration {
  receipt: { sql: string; params: unknown[] };
  session: { sql: string; params: unknown[] };
}

// Self-contained for the inline worker, which embeds the function body.
export function registerPluginPage(db: Database.Database, args: PluginPageRegistration): void {
  db.transaction(() => {
    db.prepare(args.receipt.sql).run(...args.receipt.params);
    db.prepare(args.session.sql).run(...args.session.params);
  })();
}

export interface PluginPageUpdate extends Omit<UpdatePluginPageTask, 'unread'> {
  pluginId: string;
  viewId: string;
  sourceKey: string;
}

/** The list metadata belongs to the page receipt; title and preview are ordinary Session fields. */
export function updatePluginPage(db: Database.Database, args: PluginPageUpdate): {
  phase: PluginPageActivityPhase | null;
  lastActivityAt?: number;
  updatedAt?: number;
} | null {
  const { taskId, pluginId, viewId, sourceKey, title, preview, hoverText, phase } = args;
  return db.transaction(() => {
    // Recheck the same owner and view at the write boundary, including a concurrent task removal.
    const row = db.prepare(`SELECT json_extract(r.payload, '$.phase') AS phase
      FROM sessions s JOIN plugin_task_requests r ON r.id = s.id
      WHERE s.id = ? AND s.source = 'plugin-page' AND s.status <> 'deleted'
        AND r.operation = 'createPage' AND r.plugin_id = ?
        AND json_extract(r.payload, '$.viewId') = ? AND json_extract(r.payload, '$.sourceKey') = ?`)
      .get(taskId, pluginId, viewId, sourceKey) as { phase: PluginPageActivityPhase | null } | undefined;
    if (!row) return null;
    const activityAt = preview != null || (phase !== undefined && phase !== 'idle') ? Date.now() : null;
    let activity: { lastActivityAt?: number; updatedAt?: number } | undefined;
    if (title !== undefined || preview !== undefined || activityAt !== null) {
      const updated = db.prepare(`UPDATE sessions SET title = coalesce(@title, title),
        list_preview = CASE WHEN @hasPreview THEN @preview ELSE list_preview END,
        list_preview_role = CASE WHEN @hasPreview THEN NULL ELSE list_preview_role END,
        last_activity_at = CASE WHEN @activityAt IS NULL THEN last_activity_at
          ELSE max(coalesce(last_activity_at, 0), @activityAt) END,
        updated_at = CASE WHEN @activityAt IS NULL THEN updated_at
          ELSE max(updated_at, @activityAt) END
        WHERE id = @taskId RETURNING last_activity_at AS lastActivityAt, updated_at AS updatedAt`)
        .get({ title: title ?? null, hasPreview: Number(preview !== undefined), preview: preview ?? null, activityAt, taskId });
      if (activityAt !== null) activity = updated as { lastActivityAt: number; updatedAt: number };
    }
    if (hoverText !== undefined || phase !== undefined) {
      db.prepare('UPDATE plugin_task_requests SET payload = json_patch(payload, ?) WHERE id = ?')
        .run(JSON.stringify({ hoverText, phase }), taskId);
    }
    return { phase: phase ?? row.phase, ...activity };
  })();
}
