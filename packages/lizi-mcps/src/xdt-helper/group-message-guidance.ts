export const GROUP_MESSAGE_GUIDE =
  '查群、搜读群消息、发言、回复话题和点表情默认使用登录用户身份。' +
  '群聊和话题发送插件卡片时，先从 ghost_market_search 取得公开或可访问的企业插件 plugin_id，再传给 send_group_message 或 reply_group_thread。可附 text，禁止发送本地或个人私有插件。' +
  '用户明确要求以当前伙伴身份发言或点/撤表情时，可从伙伴私聊或获得宿主授权的群内轮次调用 send_group_message、reply_group_thread 或 set_group_reaction，传 as_teammate=true。' +
  '从私聊或跨群操作时传目标 group_id。伙伴须已加入目标群并由本机托管。由宿主校验本次请求，按回执报告结果；身份不可用时保留用户指定的发送身份。' +
  '仅在当前云端群内，群主或管理员可用 set_group_avatar 将对话图片设为群头像，每次须本人预览确认。' +
  'send_group_message 的 mention_all 只提醒真人，不会唤醒伙伴；要叫伙伴就用 mention_actor_ids 点名。' +
  '普通任务向群里发问、需要等群成员回答再继续时，send_group_message 传 follow_replies=true 后结束本轮；回复由宿主送回当前任务，不要轮询群或建定时检查。';
