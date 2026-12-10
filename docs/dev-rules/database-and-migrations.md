# Desktop 数据库与 Migration 安全

> **读取时机**：修改 `apps/desktop/src/main/localDb/`、schema 或 Drizzle migration 之前
> **适用路径**：`apps/desktop/src/main/localDb/**`、`apps/desktop/drizzle/**`、`apps/desktop/drizzle.config.ts`

（序号连续、journal 与 SQL 对齐、已有 snapshot 链连续、迁移重放与 schema 一致性、companion CJS/基名对齐、历史冻结、持久 DDL 禁连接级 UDF、新 migration 零注释、Main 业务禁同步 `prepare()` 均由 `db:validate` 与 `check:engineering-guards` 强制。）

- **迁移事实来源**：已发布 SQL 和 companion 是数据库升级历史，schema 是目标结构。保留主线已有 Drizzle 结构快照，新迁移可不提交快照。主线集成或个人打包时以实际迁移基线生成并验证增量 SQL；有数据回填、改名或删除时必须审查实际升级行为。

- **迁移失败后的数据保全**：迁移前保留在线备份。拿到业务库写锁后复核起始版本，将整批迁移及首次标签初始化放在同一 SQLite 事务中。启动失败只回滚本连接的事务，保留原库、WAL 与诊断备份；用迁移前快照在线覆盖原库会抹去其他进程已经提交的消息。下次启动从实际版本重新规划。
- **Schema 变更克制**：SQLite migration 入 `main` 永久冻结。仅当同时满足「真实生产读写闭环 + 无法由内存/派生/现有结构替代 + 收益大于跨版本维护成本 + 未明确要求改库时已先确认」才允许改表。
- **持久 DDL 禁用连接级 UDF**：校验覆盖 `.sql` 文件及 companion 中直接传给 `db.exec`/`db.prepare` 的字符串或普通模板的静态 SQL；括号和类型包装不改变校验结果。请把 DDL 关键字和函数调用写在静态部分，不要用运行时片段或标签模板生成。一次性回填和 TEMP 对象不受 UDF 限制。
- **新增迁移零注释**：同时检查 companion 的 TS 注释和上述静态 SQL 注释；Drizzle 分隔标记只在 `.sql` 文件中放行，历史迁移不受零注释检查。
- **未合入 migration 禁连共享 userData**：验证新 schema 必须用 `--isolated=<name>` 或临时库，防止污染正式 profile `schema_version`。
- **SQLite `PRAGMA temp_store` 语义（#3841）**：变更 `temp_store` 会静默删除连接上全部 TEMP 对象（含 `cjk_seg` FTS TEMP 触发器）。连接初始化必须遵循「pragma → 注册 UDF → 挂 TEMP 对象」，并以 `ensureCjkFtsTempTriggersInstalled` fail-loud 收口。
