import { tt } from '../transportText.js';

const K = 'imBot.text.transport.feishu';

export const messages = {
  lifecycle: {
    get online(): string {
      return tt(`${K}.lifecycle.online`, '🟢 已上线，可以开聊啦~');
    },
    get offline(): string {
      return tt(`${K}.lifecycle.offline`, '🔴 Cindy 已离线，暂时无法通过当前 IM 继续聊天。');
    },
    get offlineNotice(): string {
      return tt(`${K}.lifecycle.offlineNotice`, '🔔 我之前离线过一段时间，期间的消息可能没有收到哦~');
    },
  },
  ownerBinding: {
    get welcome(): string {
      return tt(
        `${K}.ownerBinding.welcome`,
        '🎉 已绑定为本 bot 的 owner~\n之后只有你能跟我聊天。如需更换 owner，请到 desktop 的 Settings 页清除 bot 凭证后重新保存。',
      );
    },
  },
  group: {
    strangerNotice:
      '👋 我是个人 Cindy 助理，目前只响应已绑定用户的消息。\nI am a personal Cindy assistant and only respond to my bound user.',
    get threadOrphanNotice(): string {
      return tt(`${K}.group.threadOrphanNotice`, '开话题出了点小问题, 这条没能处理, 麻烦再 @ 我一次~');
    },
  },
  streaming: {
    minimalProgress(elapsed: string): string {
      return tt(K + '.streaming.minimalProgress', '处理中 · {{elapsed}}', { elapsed });
    },
    randomThinking(): string {
      const [name, fallback] = THINKING_VARIANTS[Math.floor(Math.random() * THINKING_VARIANTS.length)];
      return tt(`${K}.streaming.thinking.${name}`, fallback);
    },
    get answerBelow(): string {
      return tt(`${K}.streaming.answerBelow`, '回复见下方 👇');
    },
    get preparingImage(): string {
      return tt(`${K}.streaming.preparingImage`, '🎨 图片冲洗中,稍等一下 ~');
    },
    get preparingFile(): string {
      return tt(`${K}.streaming.preparingFile`, '📦 文件打包中,马上送达 ~');
    },
    fileSentDone(count: number): string {
      return count === 1
        ? tt(`${K}.streaming.fileSentOne`, '🎉 文件已送达,请查收!')
        : tt(`${K}.streaming.filesSent`, '🎉 {{count}} 个文件已全部送达 ~', { count });
    },
    get emptyReply(): string {
      return tt(`${K}.streaming.emptyReply`, '_(空回复)_');
    },
    get replyContinues(): string {
      return tt(`${K}.streaming.replyContinues`, '\n\n---\n⏳ 内容较长，写完后会分成多条完整发送。');
    },
    partNote(index: number, total: number): string {
      return index < total
        ? tt(`${K}.streaming.partNoteMore`, '{{index}}/{{total}} · 未完，接下一条', { index, total })
        : tt(`${K}.streaming.partNoteLast`, '{{index}}/{{total}} · 完', { index, total });
    },
    get continuationFailed(): string {
      return tt(`${K}.streaming.continuationFailed`, '⚠️ 后面的内容没能发出，完整回复可在 Cindy 桌面端查看。');
    },
    get deliveryFailed(): string {
      return tt(
        `${K}.streaming.deliveryFailed`,
        '⚠️ 这条回复过长或包含飞书暂不支持的内容，请在 Cindy 桌面端查看完整回复。',
      );
    },
  },
  card: {
    imageLoadFailed(target: string): string {
      return tt(`${K}.card.imageLoadFailed`, '_[图片加载失败:{{target}}]_', { target });
    },
    get choiceReceived(): string {
      return tt(`${K}.card.choiceReceived`, '已收到您的选择');
    },
  },
  connection: {
    get conflict(): string {
      return tt(`${K}.connection.conflict`, '该 App 已被另一台设备占用 (exceed_conn_limit)');
    },
    get unreachable(): string {
      return tt(`${K}.connection.unreachable`, '连接失败：IM 服务无法访问，请检查网络');
    },
    get authFailedDetail(): string {
      return tt(`${K}.connection.authFailedDetail`, 'App ID / App Secret 不正确（auth_failed）');
    },
    get authFailed(): string {
      return tt(`${K}.connection.authFailed`, 'App ID 或 App Secret 不正确');
    },
  },
};

const THINKING_VARIANTS: ReadonlyArray<readonly [string, string]> = [
  ['brain', '🧠 脑子转转中...'],
  ['letMeThink', '🤔 让我想想哦~'],
  ['inspiration', '✨ 灵感正在路上...'],
  ['tea', '🍵 泡杯茶,马上来~'],
  ['cat', '🐱 猫挠键盘思考中...'],
  ['engine', '🚀 引擎预热中...'],
  ['thoughts', '🌀 思绪整理中...'],
  ['spell', '🪄 念个咒语...'],
  ['draft', '📝 草稿打中...'],
  ['puzzle', '🧩 拼图组装中...'],
  ['coffee', '☕ 续杯,马上回~'],
  ['target', '🎯 瞄准答案中...'],
];
