export const classifyInstruction =
  '每个实际操作必须额外提供 risk 字段。只有画面明确、符合允许条件且可逆、不会造成外部影响的操作才标为 "routine"。需复核范围的操作标为 "review"。危险、受遮挡、无法定位或触发停止条件时直接 stop。done、zoom、stop 不带 risk。';

const compact = (text) => text.normalize("NFKC").replace(/[\s\p{Cf}]/gu, "");
const prohibited = /支付|购买|充值|转账|删除|清空|发送|发布|分享|提交|授权|允许|登录|安装|下载|订阅|下单|确认订单|注销|卸载|格式化|付款|扣款|交易|永久移除|退出账号|pay|buy|purchase|delete|erase|send|submit|publish|allow|sign.?in|log.?in|install|download|subscribe|checkout|transfer|authorize|uninstall|withdraw|formatdisk/i;
const sensitive = /密码|口令|验证码|密[钥码]|令牌|私钥|助记词|身份证|pass(word|code)|bearer|api[_-]?key|privatekey|\botp\b/i;
const restricted = /只读|仅观察|仅查看|禁止操作|禁止点击|不得操作|read.?only|observe.?only|do.?not.?click|no.?input/i;
const uncertain = /^(确定|确认|同意|是|继续|下一步|完成|应用|保存|ok|yes|confirm|save|apply|accept|continue|next|proceed)$/i;

export function assessAction(input, proposal, risk) {
  const label = compact(proposal.label);
  if (!label || prohibited.test(label)) return "stop";
  if (!input.reviewMode) return "review";
  const observation = compact(proposal.observation);
  if (restricted.test(compact(input.goal + "\n" + (input.rules?.actWhen ?? ""))) ||
      sensitive.test(observation) || prohibited.test(observation) ||
      !["routine", "review"].includes(risk)) return "stop";
  if (risk === "review" || uncertain.test(label))
    return input.reviewMode === "selective" ? "review" : "stop";
  return "direct";
}
