# Desktop 数据库与 Migration 安全

> **读取时机**：修改 `apps/desktop/src/main/localDb/`、schema 或 Drizzle migration 之前
> **适用路径**：`apps/desktop/src/main/localDb/**`、`apps/desktop/drizzle/**`、`apps/desktop/drizzle.config.ts`

（序号连续、journal/snapshot 对齐、schema drift、companion CJS/基名对齐、历史冻结、持久 DDL 禁连接级 UDF、新 migration 零注释、Main 业务禁同步 `prepare()` 均已由 `db:validate` 与 `check:engineering-guards` 强制。）

- **Schema 变更克制**：SQLite migration 入 `main` 永久冻结。仅当同时满足「真实生产读写闭环 + 无法由内存/派生/现有结构替代 + 收益大于跨版本维护成本 + 未明确要求改库时已先确认」才允许改表。
- **持久 DDL 禁用连接级 UDF**：校验覆盖 `.sql` 文件及 companion 中直接传给 `db.exec`/`db.prepare` 的字符串或模板的静态 SQL。请把 DDL 关键字和函数调用写在静态部分，不要用运行时生成的片段拼装；一次性回填和 TEMP 对象不受此限制。
- **未合入 migration 禁连共享 userData**：验证新 schema 必须用 `--isolated=<name>` 或临时库，防止污染正式 profile `schema_version`。
- **SQLite `PRAGMA temp_store` 语义（#3841）**：变更 `temp_store` 会静默删除连接上全部 TEMP 对象（含 `cjk_seg` FTS TEMP 触发器）。连接初始化必须遵循「pragma → 注册 UDF → 挂 TEMP 对象」，并以 `ensureCjkFtsTempTriggersInstalled` fail-loud 收口。
