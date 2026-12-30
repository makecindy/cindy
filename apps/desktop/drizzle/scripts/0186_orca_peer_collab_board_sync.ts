import type Database from 'better-sqlite3';

function tableColumns(db: Database.Database, table: string): Set<string> {
  const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>;
  return new Set(columns.map(column => column.name));
}

function run(db: Database.Database): void {
  const msgCols = tableColumns(db, 'orca_team_messages');
  const teamCols = tableColumns(db, 'orca_teams');

  if (teamCols.size > 0) {
    if (!teamCols.has('board_change_seq')) {
      db.exec('ALTER TABLE `orca_teams` ADD `board_change_seq` integer DEFAULT 0 NOT NULL');
    }
    if (!teamCols.has('board_epoch')) {
      db.exec('ALTER TABLE `orca_teams` ADD `board_epoch` integer DEFAULT 1 NOT NULL');
    }
    if (!teamCols.has('peer_collab_disable_epoch')) {
      db.exec('ALTER TABLE `orca_teams` ADD `peer_collab_disable_epoch` integer DEFAULT 0 NOT NULL');
    }
  }

  if (msgCols.size > 0) {
    if (!msgCols.has('change_seq')) {
      db.exec('ALTER TABLE `orca_team_messages` ADD `change_seq` integer DEFAULT 0 NOT NULL');
    }
    if (msgCols.has('team_id') && msgCols.has('created_at') && msgCols.has('id')) {
      db.exec(
        'CREATE INDEX IF NOT EXISTS `idx_orca_team_messages_team_created_id` ON `orca_team_messages` (`team_id`, `created_at`, `id`)',
      );
      db.exec(
        'CREATE INDEX IF NOT EXISTS `idx_orca_team_messages_team_change_seq` ON `orca_team_messages` (`team_id`, `change_seq`, `id`)',
      );
      const zeroRows = db
        .prepare('SELECT `id`, `team_id` FROM `orca_team_messages` WHERE `change_seq` = 0 ORDER BY rowid ASC')
        .all() as Array<{ id: string; team_id: string }>;
      if (zeroRows.length > 0) {
        const selectTeamSeq = teamCols.size > 0
          ? db.prepare('SELECT `board_change_seq` FROM `orca_teams` WHERE `id` = ?')
          : null;
        const selectMsgMaxSeq = db.prepare(
          'SELECT COALESCE(MAX(`change_seq`), 0) AS max_seq FROM `orca_team_messages` WHERE `team_id` = ?',
        );
        const updateMsgSeq = db.prepare('UPDATE `orca_team_messages` SET `change_seq` = ? WHERE `id` = ?');
        const nextSeqByTeam = new Map<string, number>();
        for (const row of zeroRows) {
          let current = nextSeqByTeam.get(row.team_id);
          if (current === undefined) {
            const teamRow = selectTeamSeq?.get(row.team_id) as { board_change_seq?: number } | undefined;
            const msgRow = selectMsgMaxSeq.get(row.team_id) as { max_seq?: number } | undefined;
            current = Math.max(Number(teamRow?.board_change_seq ?? 0), Number(msgRow?.max_seq ?? 0));
          }
          current += 1;
          nextSeqByTeam.set(row.team_id, current);
          updateMsgSeq.run(current, row.id);
        }
      }
    }
  }

  if (teamCols.size > 0 && msgCols.has('team_id')) {
    db.exec(
      'UPDATE `orca_teams` SET `board_change_seq` = MAX(`board_change_seq`, COALESCE((SELECT MAX(`change_seq`) FROM `orca_team_messages` WHERE `orca_team_messages`.`team_id` = `orca_teams`.`id`), 0))',
    );
  }

  if (teamCols.has('id') && msgCols.has('team_id') && msgCols.has('id')) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS \`trg_orca_team_messages_delete_epoch\`
      AFTER DELETE ON \`orca_team_messages\`
      BEGIN
        UPDATE \`orca_teams\`
        SET \`board_epoch\` = \`board_epoch\` + 1
        WHERE \`id\` = OLD.\`team_id\`;
      END;
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS \`trg_orca_team_messages_legacy_insert\`
      AFTER INSERT ON \`orca_team_messages\`
      WHEN NEW.\`change_seq\` = 0
      BEGIN
        UPDATE \`orca_teams\`
        SET \`board_change_seq\` = MAX(\`board_change_seq\`, COALESCE((SELECT MAX(\`change_seq\`) FROM \`orca_team_messages\` WHERE \`team_id\` = NEW.\`team_id\`), 0)) + 1,
            \`board_epoch\` = \`board_epoch\` + 1
        WHERE \`id\` = NEW.\`team_id\`;
        UPDATE \`orca_team_messages\`
        SET \`change_seq\` = (SELECT \`board_change_seq\` FROM \`orca_teams\` WHERE \`id\` = NEW.\`team_id\`)
        WHERE \`id\` = NEW.\`id\`;
      END;
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS \`trg_orca_team_messages_legacy_update\`
      AFTER UPDATE ON \`orca_team_messages\`
      WHEN NEW.\`change_seq\` = OLD.\`change_seq\`
      BEGIN
        UPDATE \`orca_teams\`
        SET \`board_epoch\` = \`board_epoch\` + 1
        WHERE \`id\` = NEW.\`team_id\`;
      END;
    `);
  }

  const linkCols = tableColumns(db, 'orca_team_links');
  if (teamCols.has('id') && linkCols.has('team_id') && linkCols.has('id')) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS \`trg_orca_team_links_delete_epoch\`
      AFTER DELETE ON \`orca_team_links\`
      BEGIN
        UPDATE \`orca_teams\`
        SET \`board_epoch\` = \`board_epoch\` + 1
        WHERE \`id\` = OLD.\`team_id\`;
      END;
    `);
  }
}

module.exports = { run };
