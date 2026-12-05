# -*- coding: utf-8 -*-
"""常驻脚本模板:收到宿主事件 → 读写本自动化状态 → 回报结果。

宿主以 `START` 帧声明 `lifecycle=resident` 后,进程不退出,由 `run_events`
接管 stdin:自动回 `ready`、按宿主提示节奏发 `heartbeat`、把每个事件交给
handler,并以 `event_result` 应答;收到 `stop` 或输入结束即退出。
"""
import json
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import maker_client


def handle(event):
    """处理单个事件,返回值作为 event_result 的 summary(≤8KB)。"""
    seq = event.get("seq")
    trigger = event.get("trigger", "")

    # 状态读写仅在脚本能力里声明了 state.get / state.set 时可用。
    # 未授权时宿主回 UNSUPPORTED_CAPABILITY——演示脚本降级为无状态模式。
    try:
        prev = maker_client.state_read("cursor")  # -> {"found": bool, "value": ...}
        prev_value = prev.get("value") if isinstance(prev, dict) else None
    except Exception:
        prev_value = None

    if trigger == "manual":
        # 长耗时处理:宿主可发 cancel 帧放弃本事件,客户端会把结果作废并回 CANCELLED。
        import time

        time.sleep(2)

    maker_client.state_write("cursor", {"last_seq": seq})
    return {"summary": "seq=%s trigger=%s prev=%s" % (seq, trigger, json.dumps(prev_value, ensure_ascii=False))}


if __name__ == "__main__":
    maker_client.run_events(handle)
