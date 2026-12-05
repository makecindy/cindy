只跑脚本白名单新增 `state.get` / `state.set`：读写本自动化自己的状态文件（按自动化编号隔离、原子写入、整文件 256 KB 上限，超限返回 `STATE_TOO_LARGE`）。
