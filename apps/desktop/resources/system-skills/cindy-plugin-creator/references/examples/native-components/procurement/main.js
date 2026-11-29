// Synthetic procurement backend for authoring and acceptance. No network, page or worker.
// A real plugin calls its company API here and returns the same plain JSON shapes.
const MONTH = '2026-11';
const budgets = {
  研发部: { budget: 300000, spent: 182400 },
  市场部: { budget: 220000, spent: 167900 },
  设计部: { budget: 90000, spent: 41200 },
  运营部: { budget: 120000, spent: 98800 },
  行政部: { budget: 60000, spent: 23500 },
};
const FLOW = ['提交申请', '部门负责人审批', '财务审核', '采购执行'];
const APPROVERS = { 部门负责人审批: '部门负责人', 财务审核: '财务部', 采购执行: '采购组' };
const requests = [
  seed('PR-1021', '测试手机 6 台', '研发部', '新机型兼容测试', [['测试手机', 6, 4200]], 'approved', 4, '2026-11-03'),
  seed('PR-1022', '展会物料', '市场部', '12 月行业展会', [['易拉宝', 10, 380], ['宣传册', 2000, 6]], 'pending', 2, '2026-11-12'),
  seed('PR-1023', '设计软件年费', '设计部', '团队续费', [['设计软件席位', 5, 2400]], 'pending', 1, '2026-11-18'),
  seed('PR-1024', '服务器扩容', '研发部', '压测环境', [['云服务器（年）', 4, 9800]], 'rejected', 2, '2026-11-20'),
  seed('PR-1025', '办公椅更换', '行政部', '旧椅损坏', [['办公椅', 8, 1150]], 'pending', 3, '2026-11-25'),
];
const submissions = new Map();
let nextId = 1026;

function seed(id, title, department, reason, rows, status, reached, at) {
  const items = rows.map(([name, quantity, unitPrice]) => ({ name, quantity, unitPrice, amount: quantity * unitPrice }));
  const steps = FLOW.map((name, index) => ({
    name,
    approver: index === 0 ? '申请人' : APPROVERS[name],
    status: index < reached ? 'done'
      : index === reached ? (status === 'rejected' ? 'rejected' : status === 'approved' ? 'done' : 'current')
      : status === 'approved' ? 'done' : 'pending',
    at: index <= reached ? at : undefined,
    comment: status === 'rejected' && index === reached ? '本月预算已排满，请下月再提' : undefined,
  }));
  return { id, title, department, reason, items, amount: items.reduce((sum, item) => sum + item.amount, 0), status, submittedAt: at, steps };
}
const committed = (department) => requests
  .filter((item) => item.department === department && item.status === 'pending')
  .reduce((sum, item) => sum + item.amount, 0);
const fail = (msg, message, errorCode = 'INVALID_ARGUMENT') =>
  cindy.send({ type: 'tool-result', callId: msg.callId, ok: false, errorCode, message });
const done = (msg, result) => cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result });
const summary = ({ steps, items, reason, ...rest }) =>
  ({ ...rest, currentStep: (steps.find((step) => step.status === 'current' || step.status === 'rejected') || steps.at(-1)).name });

cindy.onHostMessage((msg) => {
  if (msg.type !== 'tool-call') return;
  const args = msg.args || {};
  if (msg.tool === 'get_budget') {
    if (args.month && args.month !== MONTH) return fail(msg, `示例数据只有 ${MONTH}，请把 month 改为 ${MONTH} 或省略。`, 'NO_DATA');
    const names = Object.keys(budgets).filter((name) => !args.department || name === args.department);
    if (!names.length) return fail(msg, `没有部门「${args.department}」。可选：${Object.keys(budgets).join('、')}。`, 'NOT_FOUND');
    const departments = names.map((department) => {
      const { budget, spent } = budgets[department];
      const reserved = committed(department);
      return { department, budget, spent, committed: reserved, remaining: budget - spent - reserved };
    });
    const total = departments.reduce((sum, row) => ({
      budget: sum.budget + row.budget, spent: sum.spent + row.spent,
      committed: sum.committed + row.committed, remaining: sum.remaining + row.remaining,
    }), { budget: 0, spent: 0, committed: 0, remaining: 0 });
    return done(msg, { month: MONTH, currency: 'CNY', departments, total });
  }
  if (msg.tool === 'list_requests') {
    const list = requests
      .filter((item) => (!args.department || item.department === args.department) && (!args.status || item.status === args.status))
      .map(summary);
    return done(msg, { requests: list });
  }
  if (msg.tool === 'get_request') {
    const found = requests.find((item) => item.id === args.id);
    return found ? done(msg, { request: found }) : fail(msg, `没有申请 ${args.id}。先用 list_requests 查看编号。`, 'NOT_FOUND');
  }
  if (msg.tool === 'submit_request') {
    const { title, department, reason = '', items, idempotencyKey } = args;
    if (!budgets[department]) return fail(msg, `department 必须是：${Object.keys(budgets).join('、')}。`);
    if (typeof title !== 'string' || !title.trim()) return fail(msg, 'title 不能为空。');
    if (!Array.isArray(items) || !items.length) return fail(msg, 'items 至少一行，每行需要 name、quantity、unitPrice。');
    const rows = [];
    for (const [index, item] of items.entries()) {
      const quantity = Number(item && item.quantity), unitPrice = Number(item && item.unitPrice);
      if (!item || typeof item.name !== 'string' || !item.name.trim() || !(quantity > 0) || !(unitPrice >= 0))
        return fail(msg, `第 ${index + 1} 行需要物品名称、大于 0 的数量和不小于 0 的单价。`);
      rows.push([item.name.trim(), quantity, unitPrice]);
    }
    const previous = submissions.get(idempotencyKey);
    if (previous) return done(msg, previous);
    const request = seed(`PR-${nextId}`, title.trim(), department, reason, rows, 'pending', 1, new Date().toISOString().slice(0, 10));
    const { budget, spent } = budgets[department];
    const remaining = budget - spent - committed(department);
    if (request.amount > remaining)
      return fail(msg, `${department}本月剩余可用 ${remaining} 元，本次 ${request.amount} 元超出预算。请减少数量或拆分到下月。`, 'OVER_BUDGET');
    nextId += 1;
    requests.push(request);
    const result = { id: request.id, amount: request.amount, status: request.status, steps: request.steps, remainingAfter: remaining - request.amount };
    submissions.set(idempotencyKey, result);
    return done(msg, result);
  }
});
