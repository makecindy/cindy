import type Database from 'better-sqlite3';

/**
 * 0175 — custom_mcp_servers.stdio：本地 stdio MCP 的加密命令/参数/环境。
 *
 * 早期试用过 stdio 的存量库已经有这一列，直接 ALTER 会报 duplicate column；
 * 这里按 PRAGMA 守卫，表不存在（legacy 库）或列已存在时保持 no-op。
 */
function run(db: Database.Database): void {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'custom_mcp_servers'").get();
  if (!table) return;
  const columns = db.prepare('PRAGMA table_info(custom_mcp_servers)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'stdio')) db.exec('ALTER TABLE custom_mcp_servers ADD stdio TEXT');
}

module.exports = { run };
