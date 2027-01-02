import type { TurnEndRecord, TurnStopTrigger } from '@cindy/maker-shared/turn-end';

const STOP_TRIGGER_LABELS: Record<TurnStopTrigger, string | null> = {
  'escape-key': '按了 Esc',
  'stop-button': '点了停止按钮',
  'edit-message': '修改消息后重发',
  'move-task': '移动任务',
  'chat-command': '聊天中要求停止',
  'group-chat': '群聊中停止',
  'agent-request': '其他任务要求停止',
  'direct-abort': '直接中止',
  unspecified: null,
};

export function summarizeTurnEnd(record: TurnEndRecord | null | undefined): string {
  if (record?.errorCode === 'silent_stop') return '上次运行提前结束，没有给出结果';
  if (record?.errorCode === 'stream_end') return '上次运行被中断，模型连接提前断开';
  if (record?.reason === 'interrupted') return '上次运行被中断，原因未知';
  if (record?.reason === 'error') return '上次运行出错';
  if (record?.reason === 'unconfirmed') return '上次运行已结束，未收到结束信号';
  if (record?.reason !== 'stopped') return '上次运行已正常结束';
  const details = [
    record.trigger ? STOP_TRIGGER_LABELS[record.trigger] : null,
    record.device ? `来自${record.device.name ?? (record.device.platform === 'mobile' ? '手机' : '另一台电脑')}` : null,
  ].filter(Boolean);
  return details.length ? `上次运行被停止（${details.join('，')}）` : '上次运行被停止';
}
