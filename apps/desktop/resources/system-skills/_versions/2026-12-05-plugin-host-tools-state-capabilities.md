只跑脚本白名单新增 `state.get` / `state.set`：读写本自动化自己的状态文件（按自动化编号隔离、原子写入、整文件 256 KB 上限，超限返回 `STATE_TOO_LARGE`）。
后续措辞修正：表头改「通过 `cindy-script/1` JSONL 与宿主通信」并补常驻帧族与事件顺序派发说明；`state.get` 行「读写」收窄为「读」。
