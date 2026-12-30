import type Database from 'better-sqlite3';
import { TASK_TAG_PRESETS } from '@cindy/maker-shared';

const ORIGINAL_TASK_TAG_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'] as const;

export const BUILT_IN_TASK_TAG_IDS: ReadonlySet<string> = new Set([
  ...ORIGINAL_TASK_TAG_COLORS.map((color) => `default:${color}`),
  ...TASK_TAG_PRESETS.map((tag) => tag.id),
]);

export function initializeTaskTagPresets(db: Database.Database): void {
  db.transaction(() => {
    const rows = db
      .prepare('SELECT id,name,color,revision,favorite_order,sort_order FROM task_tags')
      .all() as Array<{
      id: string;
      name: string;
      color: string;
      revision: number;
      favorite_order: number | null;
      sort_order: number | null;
    }>;
    if (
      rows.length !== ORIGINAL_TASK_TAG_COLORS.length ||
      ORIGINAL_TASK_TAG_COLORS.some(
        (color, index) =>
          !rows.some(
            (row) =>
              row.id === `default:${color}` &&
              row.color === color &&
              row.name === color[0].toUpperCase() + color.slice(1) &&
              row.revision === 1 &&
              row.favorite_order === index &&
              row.sort_order === index,
          ),
      )
    )
      return;
    if (db.prepare('SELECT 1 FROM session_task_tags LIMIT 1').get()) return;
    db.prepare("DELETE FROM task_tags WHERE id='default:gray'").run();
    const insert = db.prepare(
      'INSERT INTO task_tags(id,name,color,favorite_order,sort_order) VALUES(?,?,?,?,?)',
    );
    TASK_TAG_PRESETS.forEach((tag, index) =>
      insert.run(tag.id, tag.name, tag.color, index + 6, index + 6),
    );
  })();
}
