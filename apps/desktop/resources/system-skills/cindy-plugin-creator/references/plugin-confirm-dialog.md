## 4.18 确认弹窗(confirm 能力)

动手之前要用户点头(切分支、覆盖文件、发不可撤回的东西)时,声明 `"confirm": true`,
经管子请主机弹一个**和 Cindy 自己一模一样**的确认框,并拿回用户的真实点击:

```js
const r = await cindy.confirm({
  body: '把项目目录从 main 切到 fix/xxx 分支?你没提交的改动可能被带走。',  // 必填,≤300 字
  confirmText: '切换',      // 可选,≤12 字;不给就用主机缺省的「确认」
  cancelText: '先不切',     // 可选,同上上限;不给就用主机缺省的「取消」
  danger: true              // 可选,危险动作(删除/覆盖/改用户文件)主按钮变红
});
if (r.ok && r.confirmed) {
  // 用户点了主按钮 → 干活
} else if (r.ok) {
  // 用户点了取消 / 按了 Esc / 点了弹窗外面 → 什么都别做,也别再弹一次
} else {
  // r.errorCode: PERMISSION_DENIED / INVALID_REQUEST / RATE_LIMITED / BUSY /
  //              UNAVAILABLE / INTERNAL / LIFECYCLE_INVALIDATED —— 这是"没问到",不是"用户拒绝"
}
```

规则与红线:

- **`ok:true` 只代表问到了,答案看 `confirmed`**。把 `ok` 当同意是最常见的写错法;
- 弹窗的壳、标题(主机文案「插件「你的名字」请你确认」)与身份头(你的图标+名字)
  **由主机画**,身份取自已装清单而不是你自报;你只供 `body` 与按钮字,且会被净化
  (控制字符剥除)+ 卡长度。**伪装不了主机文案、冒充不了别的插件,也点不了自己的
  按钮**——点击链路主机独占;
- 同一插件两次请求最小间隔 3 秒(RATE_LIMITED),**全局同时只有一个确认框**
  (BUSY,不排队)。模态框比提示更打扰人,排队就是骚扰队列;
- 没人应答 90 秒 → 当成**没同意**。同理:没有可挂靠窗口回 UNAVAILABLE。一切
  "问不出来"的情况一律 fail closed,你收不到假的同意;
- **尊重取消**:用户点了取消就别换个说法再弹一次。反复弹会撞上限速,也会让用户
  直接停用你;
- 没有「下次不再提示」,也没有三选一和复选框:确认的价值就在于每次都是真点击,
  给了"永久免问"等于没确认;
- **按来源呈现**:未带移动来源时仍使用桌面确认；有效 `mobilePageId` 请求由手机 Host
  原生确认。失效来源不得回退桌面弹窗，按“没同意”处理；不开放通用远程弹窗 IPC;
- 真正的守门仍在你自己手里:确认只是问一句,**该校验的前置条件(文件在不在、
  工作区干不干净)确认前后都要自己再查一遍**——用户点确认和你真动手之间,
  世界可能已经变了。

实例停止、更新或卸载时，尚未完成的确认可返回 `LIFECYCLE_INVALIDATED`。这不是用户拒绝；不要把它记成 `confirmed:false`、重弹或继续旧写入。旧的 `ok:true/confirmed:boolean` 成功形状保持兼容。Host 会封闭旧代次写入并等待已受理操作结算；失效调用即使已落盘也不会再返回成功。通过现有 `get_plugin_runtime_status` 的 `lifecycle`，或插件自身 `cindy.host.lifecycle()` 只读已有回执；`retirement:null`、`unknown` 或跨 Host 启动均不是退出证明。详见仓库 `docs/host/plugin-instance-retirement.md`。
