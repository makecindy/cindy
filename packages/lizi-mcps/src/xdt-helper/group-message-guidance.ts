export const GROUP_MESSAGE_GUIDE =
  '查群、搜读群消息、发言、回复话题和点表情默认使用登录用户身份。' +
  '用户明确要求以当前伙伴身份发言或点/撤表情时，可从伙伴私聊或获得宿主授权的群内轮次调用 send_group_message、reply_group_thread 或 set_group_reaction，传 as_teammate=true。' +
  '从私聊或跨群操作时传目标 group_id。伙伴须已加入目标群并由本机托管。由宿主校验本次请求，按回执报告结果；身份不可用时保留用户指定的发送身份。';
