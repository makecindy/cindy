-- custom_mcp_servers.stdio:本地 stdio MCP 的命令/参数/环境(加密)由配套脚本
-- drizzle/scripts/0175_warm_edwin_jarvis.ts 以 PRAGMA table_info 守卫幂等添加
-- (SQLite 的 ALTER TABLE ADD COLUMN 不能安全重放,0065 同款模式;早期试用 stdio
-- 的存量库已经有这一列,直接 ALTER 会报 duplicate column)。
SELECT 1;
