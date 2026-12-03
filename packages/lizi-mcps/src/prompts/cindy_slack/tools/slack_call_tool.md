调用 Slack 官方 MCP 的一个具体工具(名称与参数以 slack_list_tools 返回的清单为准),以绑定用户的身份执行——搜索、读历史读到的是该用户可见的内容,发消息以该用户名义发出。发消息 / 加 reaction 等写操作执行前把内容给用户确认。设备绑定了多个 Slack workspace 时必须传 team_id 指明身份(列表用 slack_status 查,缺省会被 server 以 AMBIGUOUS_TEAM 拒绝);只绑一个时可省略。结果超大会自动落盘会话工作目录并返回路径(out_file 可指定)。

用户明确要求发送某个文件时，先解析并核实原会话 ID 和父线程，然后一次调用清单中的 cindy_send_file。它在原任务中补授权并完成分享，无需用户再次确认同一发送指令。只有明确要求开权限时才单独调用 cindy_request_file_upload_access。cindy_send_file 一旦失败或拒绝，就停止发送该文件，向用户说明原因。不要重试，也不要改用浏览器、Shell、curl 或其他上传工具。分享结果未知时，告诉用户文件可能已经发出。
