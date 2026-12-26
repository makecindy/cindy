export const ownerId = 'fixture-user';

interface Line { role: 'user' | 'assistant'; text: string; at: number; id?: string }
interface Topic { id: string; root: string; title: string; lines: Line[] }
interface Companion { id: string; name: string; avatar: string; color: string; chat: Line[]; topics?: Topic[] }
export interface Seed { companions: Companion[]; read: Record<string, number> }

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function seedCompanions(scenario: string, now: number): Seed {
  const ago = (ms: number) => now - ms;
  const you = (text: string, ms: number, id?: string): Line => ({ role: 'user', text, at: ago(ms), id });
  const buddy = (text: string, ms: number, id?: string): Line => ({ role: 'assistant', text, at: ago(ms), id });
  const busy = scenario === 'many';
  const longTitle = scenario === 'long-title';
  const report = longTitle ? '下周三之前要发出去的周报第二版到底怎么改才能又短又说得清楚' : '周报第二版怎么改';
  const extra = busy ? Array.from({ length: 118 }, (_, index) => buddy(`第 ${index + 1} 处措辞已核对。`, 40 * MINUTE - index * 1000)) : [];

  const writer: Companion = {
    id: 'writer', name: '写作伙伴', avatar: 'cindy://avatar/preset/lizi', color: 'violet',
    chat: [
      you('公众号头图帮我想一个。', 7 * DAY, 'root-cover'),
      buddy('想好了三个方向，细节放在话题里说。', 7 * DAY - MINUTE),
      you('旧文章要搬到新栏目，先列个清单。', 4 * DAY, 'root-move'),
      buddy('清单列好了，一共十二篇。', 4 * DAY - MINUTE),
      you('下周写什么？', 3 * HOUR, 'root-ideas'),
      buddy('我先列几个选题，你挑。', 3 * HOUR - MINUTE),
      you('把今天的会议纪要整理一下。', 2 * HOUR, 'root-minutes'),
      buddy('整理成三段了：结论、分工、待定。', 2 * HOUR - MINUTE),
      you(`${report}？`, 80 * MINUTE, 'root-report'),
      buddy('先把标题缩短，再把数字挪到前面。改好的版本放在话题里。', 26 * MINUTE),
    ],
    topics: [
      { id: 'topic-cover', root: 'root-cover', title: '公众号头图', lines: [you('用第二个。', 6 * DAY + HOUR), buddy('定稿发你了，深色和浅色各一张', 6 * DAY)] },
      { id: 'topic-move', root: 'root-move', title: '旧文章搬家', lines: [you('先搬前六篇。', 3 * DAY + HOUR), buddy('前六篇搬好了，链接都能打开', 3 * DAY)] },
      { id: 'topic-ideas', root: 'root-ideas', title: '下周选题', lines: [you('要轻松一点的。', 70 * MINUTE), buddy('列了五个，第三个最好写', HOUR)] },
      { id: 'topic-minutes', root: 'root-minutes', title: '会议纪要整理', lines: [you('谁负责什么写清楚。', 30 * MINUTE), buddy('补上了负责人和截止日期', 18 * MINUTE)] },
      { id: 'topic-report', root: 'root-report', title: report, lines: [
        you('标题太长了，再短一点。', 60 * MINUTE), ...extra,
        buddy('先改了开头两段，数字都挪到前面了', 9 * MINUTE), buddy('第二版改好了，标题短了一半，你看看', 3 * MINUTE),
      ] },
    ],
  };
  const chat = (id: string, name: string, avatar: string, color: string, ask: string, answer: string, ms: number): Companion => ({
    id, name, avatar, color, chat: [you(ask, ms + 2 * MINUTE), buddy(answer, ms)],
  });
  const proof: Companion = {
    ...chat('proof', '校对伙伴', '🔍', 'teal', '这一章先过一遍。', '看完了，一共九处小问题。', 5 * HOUR),
  };
  proof.chat.push(you('第三节单独看看。', 4 * HOUR, 'root-section'));
  proof.topics = [{ id: 'topic-section', root: 'root-section', title: '第三节', lines: [
    you('标点也看一下。', 3 * HOUR), buddy('标点统一好了', 95 * MINUTE), buddy('第三节有两处引用对不上，标出来了', 90 * MINUTE),
  ] }];
  const companions = [
    writer,
    chat('planner', '日程助手', 'cindy://avatar/preset/cindy', 'blue', '明天上午怎么排？', '明早十点有空，已经帮你留好了', 12 * MINUTE),
    chat('research', '研究伙伴', 'cindy://avatar/preset/dash', 'green', '那三份资料看完了吗？', '三份资料看完了，结论放在最前面', 27 * MINUTE),
    chat('design', '设计伙伴', '🎨', 'pink', '图标换一版。', '新图标换好了，四个尺寸都有', 44 * MINUTE),
    chat('translate', '翻译伙伴', '🌏', 'amber', '这段翻成英文。', '译好了，专有名词保留了原文', 58 * MINUTE),
    chat('reader', '阅读伙伴', '📚', 'violet', '这本书值得看吗？', '前三章值得看，后面可以跳着读', 75 * MINUTE),
    proof,
    chat('travel', '旅行伙伴', '🧭', 'blue', '周末去哪儿？', '海边那条线不用换车', 6 * HOUR),
  ];
  const read: Record<string, number> = Object.fromEntries(companions.map(bot => [bot.id, bot.chat[bot.chat.length - 1].at]));
  read.writer = ago(HOUR);
  read['thread:topic-cover'] = read['thread:topic-move'] = read['thread:topic-ideas'] = now;
  read['thread:topic-section'] = ago(2 * HOUR);
  if (scenario === 'narrow-sidebar') read.translate = ago(HOUR);
  return { companions, read };
}
