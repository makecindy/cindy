/* Opt-in local diagnostics only. Uses the SQLite instance that loaded us;
 * never links a second SQLite, reads rows, or changes the persistent schema. */
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

static void memory_status(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  int op, rc, current = 0, highwater = 0;
  sqlite3_int64 used = 0, peak = 0;
  (void)argc;
  op = sqlite3_value_int(argv[0]);
  if (op >= 100) {
    /* Library-wide, includes other connections using the same SQLite library. */
    rc = sqlite3_status64(op - 100, &used, &peak, 0);
    if (rc == SQLITE_OK) sqlite3_result_int64(ctx, used);
    else sqlite3_result_null(ctx);
  } else {
    rc = sqlite3_db_status(sqlite3_context_db_handle(ctx), op, &current, &highwater, 0);
    if (rc == SQLITE_OK) sqlite3_result_int64(ctx, current);
    else sqlite3_result_null(ctx);
  }
}

static void release_memory(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc; (void)argv;
  sqlite3_result_int(ctx, sqlite3_db_release_memory(sqlite3_context_db_handle(ctx)));
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  int rc;
  (void)error;
  SQLITE_EXTENSION_INIT2(api);
  rc = sqlite3_create_function(db, "cindy_private_memory_status", 1,
    SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, memory_status, 0, 0);
  if (rc != SQLITE_OK) return rc;
  return sqlite3_create_function(db, "cindy_private_release_memory", 0,
    SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, release_memory, 0, 0);
}
