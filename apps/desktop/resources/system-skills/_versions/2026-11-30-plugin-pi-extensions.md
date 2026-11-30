插件作者手册补充 `manifest.piExtensions`：插件可随包提供 Pi 扩展文件（最多 4 个 `.ts`/`.js`/`.mjs`），宿主在本机普通 Pi 任务启动时以 `--extension` 加载，需要 `pi-extensions` 权限行批准，远端任务不加载。
