### Windows ConPTY 退出后的资源归属

Desktop 和 Host 共用的 `PtyManager` 在系统 ConPTY 的 `onExit` 收尾。node-pty 1.1.0 此时已经排空并关闭输出管道，但仍保留 Conout worker 和输入管道。worker 的 MessagePort 会阻止 Node 自然退出，输入管道也需要显式关闭。

资源订阅跟随 PTY 实例，窗口提前关闭仍能收尾。自然退出后只释放原实例的资源；再次调用 `pty.kill()` 会按旧 shell PID 枚举进程，可能命中复用该 PID 的其他进程。更新 node-pty 时，用同目录 Windows 子进程用例核对这一适配。
