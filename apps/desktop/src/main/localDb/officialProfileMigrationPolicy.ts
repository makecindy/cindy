export function shouldRefuseOfficialProfileWriterMigration(input: {
  isPackaged: boolean;
  officialSharedProfile: boolean;
  pendingCount: number;
}): boolean {
  return !input.isPackaged && input.officialSharedProfile && input.pendingCount > 0;
}

export function officialProfileWriterMigrationMessage(pendingNames: readonly string[]): string {
  const pending = pendingNames.length > 0 ? pendingNames.join(', ') : '(unknown)';
  return (
    `开发版不能把正式 Cindy 目录的数据库升到当前 checkout 的 schema（待执行 ${pending}）。` +
    '请改用 --isolated=<名字>，或等包含这些 migration 的正式版发布后再用共享目录。'
  );
}
