#!/usr/bin/env python3
"""Cindy Desktop Python client's synchronous cindy-script/1 JSONL transport.

一次性脚本的公共 API(``call`` / ``emit_complete`` / ``context``)行为不变;
持续运行脚本改用 ``run_events`` 事件循环:后台读线程分帧、挂起表路由应答、
单个事件工作线程顺序派发、可选中断事件、自动心跳;收到 stop 帧后收尾在途
事件、发 ``complete`` 并退出,读到输入结束(EOF)同样收尾后退出。
"""

from __future__ import annotations

import itertools
import json
import os
import queue
import sys
import threading
from typing import IO, Any, Callable

PROTOCOL = "cindy-script/1"
LEGACY_PROTOCOL = "xdt-maker-script/1"
SUPPORTED_PROTOCOLS = {PROTOCOL, LEGACY_PROTOCOL}

# start 帧建议的心跳缺省值;ready 帧回显脚本实际采用的间隔。低于下限自动
# 取下限,上限不设(宿主侧有自己的判活窗口)。
DEFAULT_HEARTBEAT_INTERVAL_MS = 30000
MIN_HEARTBEAT_INTERVAL_MS = 1000

# stop/EOF 收尾时等待在途事件的最长时间;超时后残留工作线程随进程退出终止。
EVENT_DRAIN_TIMEOUT_S = 5.0


class RpcError(Exception):
    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}" if code else message)


def _warn(message: str) -> None:
    # 诊断一律走 stderr;stdout 属于协议通道。
    try:
        sys.stderr.write(f"[maker-client] {message}\n")
    except Exception:
        pass


class _Transport:
    """线程安全的 JSONL 读写。写出加锁;读取在首次取帧时起后台线程,
    逐行解析后按类型路由:call_result 进按 id 的挂起表,event/cancel/stop
    进事件队列,EOF 先清挂起表再放 None 哨兵(挂起的 call 立刻失败,
    不会永久阻塞)。

    EOF 或 complete 收尾后进入关闭态:EOF 只关读侧(_eof,挂起表立即
  失败),complete 关写侧(_closed)。此后新 call 立即失败、
    写帧抛错,不会静默挂死。"""

    def __init__(self, reader: IO[str], writer: IO[str]):
        self._reader = reader
        self._writer = writer
        self._write_lock = threading.Lock()
        self._frames: "queue.Queue[dict[str, Any] | None]" = queue.Queue()
        self._pending: dict[str, "queue.Queue[dict[str, Any]]"] = {}
        self._pending_lock = threading.Lock()
        self._reader_thread: threading.Thread | None = None
        self._closed = False
        # EOF(半关闭):宿主不再发帧;挂起表立即失败,但写侧保持可用(stop 后仍须发 complete)。
        self._eof = False

    def _start_reader(self) -> None:
        if self._reader_thread is not None:
            return

        def pump() -> None:
            while True:
                try:
                    line = self._reader.readline()
                except (OSError, ValueError):
                    line = ""
                if line == "":
                    self._fail_pending("TRANSPORT_CLOSED", "host closed the script channel")
                    self._frames.put(None)
                    return
                if not line.strip():
                    continue
                try:
                    frame = json.loads(line)
                except json.JSONDecodeError:
                    _warn("host sent a non-JSON protocol frame; dropped")
                    continue
                if not isinstance(frame, dict):
                    _warn("host sent a non-object protocol frame; dropped")
                    continue
                frame_type = frame.get("type")
                if frame_type == "call_result":
                    frame_id = frame.get("id")
                    waiter = self._take_pending(str(frame_id))
                    if waiter is None:
                        _warn(f"call_result for unknown id {frame_id!r}; dropped")
                        continue
                    waiter.put(frame)
                    continue
                # event / cancel / stop 交给事件循环处理。
                self._frames.put(frame)

        self._reader_thread = threading.Thread(
            target=pump, name="script-protocol-reader", daemon=True
        )
        self._reader_thread.start()

    def register_pending(self, frame_id: str) -> "queue.Queue[dict[str, Any]]":
        waiter: "queue.Queue[dict[str, Any]]" = queue.Queue(maxsize=1)
        with self._pending_lock:
            if self._closed or self._eof:
                # EOF/complete 后的新 call:预填失败应答,不写帧不等待。
                waiter.put({
                    "ok": False,
                    "error": {
                        "code": "TRANSPORT_CLOSED",
                        "message": "host closed the script channel",
                    },
                })
                return waiter
            self._pending[frame_id] = waiter
        return waiter

    def _take_pending(self, frame_id: str) -> "queue.Queue[dict[str, Any]] | None":
        with self._pending_lock:
            return self._pending.pop(frame_id, None)

    def _fail_pending(self, code: str, message: str) -> None:
        """清空挂起表并逐个填错误应答:EOF 后挂起的 call 立即失败。

        EOF 是半关闭(宿主不再发帧,不代表不收帧):置 _eof 拒绝后续新 call,
        但不关写侧 —— 收到 stop 后仍必须能写出最终 complete 帧。
        """
        with self._pending_lock:
            pending = list(self._pending.values())
            self._pending.clear()
            self._eof = True
        for waiter in pending:
            waiter.put({"ok": False, "error": {"code": code, "message": message}})

    def write_frame(self, frame: dict[str, Any]) -> None:
        if self._closed:
            raise RpcError("TRANSPORT_CLOSED", "script channel is closed; no more frames")
        data = json.dumps(frame, ensure_ascii=False)
        with self._write_lock:
            self._writer.write(data + "\n")
            self._writer.flush()

    def close_write(self) -> None:
        """complete 收尾后关写侧:迟到的工作线程结果不再写帧。"""
        self._closed = True

    def next_frame(self, timeout: float | None = None) -> dict[str, Any] | None:
        """None 返回值区分超时与 EOF 哨兵。首次调用拉起读线程。"""
        self._start_reader()
        try:
            return self._frames.get(timeout=timeout)
        except queue.Empty:
            return None


class DuplexClient:
    """Writes protocol frames to stdout and reads host responses from stdin."""

    def __init__(self, reader: IO[str] | None = None, writer: IO[str] | None = None):
        self._raw_reader = reader if reader is not None else sys.stdin
        if reader is None and hasattr(self._raw_reader, "reconfigure"):
            # 宿主两个方向都写 UTF-8,但中文 Windows 上 pipe stdin 默认按 locale
            # (cp936)解码:GBK 双字节解码会把中文字节后面的 JSON 转义符 0x5C 吞进
            # 乱码字符,帧随之解析失败(BAD_FRAME)。必须显式改回 UTF-8。
            self._raw_reader.reconfigure(encoding="utf-8")
        self._ids = itertools.count(1)
        self.context: dict[str, Any] = {}
        self.lifecycle: str = "one-shot"
        self.heartbeat_interval_ms: int | None = None
        self._started = False
        self._write_protocol = PROTOCOL
        self._cancelled_seqs: set[int] = set()
        self._cancel_lock = threading.Lock()
        self._heartbeat_thread: threading.Thread | None = None
        self._heartbeat_stop = threading.Event()
        self._stop_requested = False
        # 收尾闸:stop/EOF 后置位,迟到的事件结果不再写帧。
        self._completed = False
        # 常驻事件派发:单工作线程按到达顺序处理(事件之间不并发,
        # 与宿主"来一件事处理一件"的语义一致),stop/EOF 时有界收尾。
        self._event_queue: "queue.Queue[dict[str, Any]]" = queue.Queue()
        self._event_worker: threading.Thread | None = None
        if writer is not None:
            # 测试 / 显式注入模式：不碰全局 fd。
            self._writer = writer
            self._owns_stdout = False
        else:
            self._writer = sys.stdout
            self._owns_stdout = True
        # 传输层先于 stdout 接管构建：接管需要把新写入端同步回传输层。
        self._transport = _Transport(self._raw_reader, self._writer)
        # Cindy script runner spawn 时带此标记 -> import 即接管，越早越好
        # (后续 import 的三方库在 import 期的 print 也一并改道)。无标记时
        # (老宿主 / 手工调试)推迟到首次协议交互前接管，避免"仅 import 本模块"
        # 就产生全局 fd 副作用。
        if (
            writer is None
            and (
                os.environ.get("CINDY_SCRIPT_PROTOCOL") == "1"
                or os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") == "1"
            )
        ):
            self._hijack_stdout()

    def _hijack_stdout(self) -> None:
        """把真 stdout 的 fd 私有化给协议通道,fd 1 重定向到 stderr。

        宿主对 stdout 是严格 JSONL 契约(任何杂音都会让整轮任务 failed)。接管后,
        脚本本体的 print、三方库的 stdout 输出、乃至所有子进程继承到的 fd 1,全部
        无害地流向 stderr(宿主截留进日志),协议通道只剩本客户端一个写入方。
        """
        if not self._owns_stdout:
            return
        sys.stdout.flush()
        protocol_fd = os.dup(1)
        os.dup2(2, 1)
        self._writer = os.fdopen(protocol_fd, "w", encoding="utf-8", newline="\n")
        self._owns_stdout = False
        self._transport._writer = self._writer

    def _read_frame(self) -> dict[str, Any]:
        while True:
            frame = self._transport.next_frame()
            if frame is None:
                raise RpcError("TRANSPORT_CLOSED", "host closed the script channel")
            # 新 host 的首帧仍使用旧名称，以便已部署的旧客户端可以启动；新客户端
            # 接受两者，但自己的出站帧一律使用 Cindy 名称完成迁移。
            if frame.get("protocol") not in SUPPORTED_PROTOCOLS:
                raise RpcError("BAD_PROTOCOL", "unsupported script protocol version")
            return frame

    def _ensure_started(self) -> None:
        if self._started:
            return
        self._hijack_stdout()
        frame = self._read_frame()
        if frame.get("type") != "start" or not isinstance(frame.get("context"), dict):
            raise RpcError("BAD_FRAME", "expected the host start frame")
        # 当前 host 用 CINDY_SCRIPT_PROTOCOL 明示支持新名称；只有旧标记或手工
        # 接入时跟随 start 帧，保证新版客户端复制到旧版 host 也仍可工作。
        self._write_protocol = (
            PROTOCOL
            if os.environ.get("CINDY_SCRIPT_PROTOCOL") == "1"
            else frame["protocol"]
        )
        self.context = frame["context"]
        lifecycle = frame.get("lifecycle")
        self.lifecycle = lifecycle if isinstance(lifecycle, str) else "one-shot"
        interval = frame.get("heartbeatIntervalMs")
        if isinstance(interval, (int, float)):
            # 低于下限的提示值取下限,不静默忽略。
            self.heartbeat_interval_ms = max(int(interval), MIN_HEARTBEAT_INTERVAL_MS)
        self._started = True

    # ------------------------------------------------------------------
    # 一次性脚本 API(行为与旧版一致)
    # ------------------------------------------------------------------

    def call(self, method: str, params: dict, timeout: int = 30) -> Any:
        del timeout  # Whole-run and host-call timeouts are enforced by Cindy.
        self._ensure_started()
        request_id = f"py-{next(self._ids)}"
        waiter = self._transport.register_pending(request_id)
        self._write_frame({
            "type": "call",
            "id": request_id,
            "method": method,
            "params": params,
        })
        # 中断式等待:应答由读线程按挂起表投递;宿主关闭输入时挂起表被
        # 清空并立即失败(TRANSPORT_CLOSED),不会永久阻塞。
        response = waiter.get()
        if response.get("ok") is True:
            return response.get("result")
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        raise RpcError(error.get("code", "INTERNAL"), error.get("message", "host call failed"))

    def emit_complete(self, result_text: str, primary_session_id: str | None = None) -> None:
        # 常驻拦截在首个动作也必须生效:emit_complete 可能是脚本的第一帧动作,
        # 此时尚未读取 start(_started=False),先行的短路会让它漏成合法 complete。
        self._ensure_started()
        if self.lifecycle == "resident":
            raise RpcError(
                "BAD_FRAME",
                "resident scripts must not call emit_complete; stop/EOF already sends it",
            )
        self._write_frame({
            "type": "complete",
            "resultText": result_text,
            "primarySessionId": primary_session_id,
        })
        # complete 是终帧:关写侧,迟到的工作线程/后收代码不再写帧。
        self._transport.close_write()

    # ------------------------------------------------------------------
    # 持续运行(resident)API
    # ------------------------------------------------------------------

    def run_events(
        self,
        handler: Callable[[dict[str, Any]], Any],
    ) -> None:
        """持续运行事件循环:发 ready、单个事件工作线程顺序处理并回
        event_result、按间隔自动心跳;收到 stop 帧后收尾在途事件、发
        ``complete`` 并退出,读到输入结束(EOF)收尾后退出。

        handler(event) 返回 None(安静成功)/ str(摘要)/ dict(可含
        summary / quiet);抛异常按 ok=false 回 {code:'HANDLER_ERROR'}。
        host 的 cancel 使命令作废:完成后回 CANCELLED 而不是结果。
        仅当宿主以常驻方式(lifecycle=resident)启动时可用。"""
        self._ensure_started()
        if self.lifecycle != "resident":
            raise RpcError(
                "BAD_FRAME",
                "host did not start this script in resident mode; run_events is unavailable",
            )
        interval = self.heartbeat_interval_ms
        if interval is None:
            interval = DEFAULT_HEARTBEAT_INTERVAL_MS
        self.heartbeat_interval_ms = interval
        # ready:声明常驻 + 心跳节奏;每帧 protocol 字段已是版本锁定,
        # 不再单独回显版本号(协议加法扩展,无版本号提升)。
        self._write_frame({
            "type": "ready",
            "lifecycle": "resident",
            "heartbeatIntervalMs": interval,
        })
        self._start_heartbeat(interval)
        self._start_event_worker(handler)
        try:
            while True:
                frame = self._transport.next_frame(timeout=0.05)
                if frame is None:
                    # None 既是超时也是 EOF 哨兵;EOF 时队列里不会再有帧,
                    # 用轻量探测区分:reader 线程已结束且队列为空 => 输入结束。
                    if self._reader_finished():
                        self._shutdown_event_loop()
                        return
                    continue
                frame_type = frame.get("type")
                if frame_type == "stop":
                    reason = frame.get("reason")
                    self._completed = True  # 迟到的 event_result 不再写帧
                    self._shutdown_event_loop()
                    # 协议契约:收到 stop 后必须发 complete 并退出;在途事件
                    # 已在 _shutdown_event_loop 有界收尾。这里直接写终帧
                    # (emit_complete 在 resident 生命周期下被禁止调用)。
                    self._write_frame({
                        "type": "complete",
                        "resultText": (
                            f"stopped ({reason})" if isinstance(reason, str) and reason else "stopped"
                        ),
                        "primarySessionId": None,
                    })
                    self._transport.close_write()
                    return
                if frame_type == "cancel":
                    seq = frame.get("seq")
                    if isinstance(seq, int):
                        with self._cancel_lock:
                            self._cancelled_seqs.add(seq)
                    continue
                if frame_type == "event":
                    self._event_queue.put(frame)
                    continue
                if frame_type in ("call_result",):
                    continue  # 挂起表之外的迟到应答:丢弃并记日志。
                if frame_type == "start":
                    _warn("unexpected duplicate start frame; ignored")
                    continue
                _warn(f"unexpected frame type {frame_type!r}; ignored")
        except BaseException:
            # 心跳线程必须有人停:异常退出同样收尾,不让残留线程写帧。
            self._shutdown_event_loop()
            raise

    def _reader_finished(self) -> bool:
        thread = self._transport._reader_thread
        return thread is not None and not thread.is_alive() and self._transport._frames.empty()

    def _start_event_worker(self, handler: Callable[[dict[str, Any]], Any]) -> None:
        if self._event_worker is not None:
            return
        self._event_queue = queue.Queue()

        def loop() -> None:
            while True:
                frame = self._event_queue.get()
                if frame is None:
                    return
                self._handle_event(handler, frame)

        self._event_worker = threading.Thread(
            target=loop, name="script-protocol-worker", daemon=True
        )
        self._event_worker.start()

    def _shutdown_event_loop(self) -> None:
        """停事件工作线程与心跳线程:先落出站闸,再等最多 EVENT_DRAIN_TIMEOUT_S。

        顺序必须先关再等:在途事件收尾可能耗时到排水上限,期间完成的事件结果
        与心跳帧都会写出,违背 stop/EOF 的终态语义(EOF 必须静默,stop 只发 complete)。
        """
        self._stop_requested = True
        self._completed = True
        if self._heartbeat_thread is not None:
            self._heartbeat_stop.set()
            self._heartbeat_thread.join(timeout=1.0)
            self._heartbeat_thread = None
        if self._event_worker is not None:
            self._event_queue.put(None)
            self._event_worker.join(timeout=EVENT_DRAIN_TIMEOUT_S)
            self._event_worker = None

    def _start_heartbeat(self, interval_ms: int) -> None:
        if self._heartbeat_thread is not None:
            return
        interval_s = max(interval_ms, MIN_HEARTBEAT_INTERVAL_MS) / 1000.0
        self._heartbeat_stop.clear()

        def beat() -> None:
            while not self._stop_requested:
                # Event.wait 可被收尾立即唤醒,不用干等满间隔。
                if self._heartbeat_stop.wait(interval_s):
                    return
                try:
                    self._write_frame({"type": "heartbeat"})
                except (OSError, ValueError):
                    return

        self._heartbeat_thread = threading.Thread(
            target=beat, name="script-protocol-heartbeat", daemon=True
        )
        self._heartbeat_thread.start()

    def _cancelled(self, seq: int) -> bool:
        with self._cancel_lock:
            return seq in self._cancelled_seqs

    def _release_cancel(self, seq: int) -> None:
        with self._cancel_lock:
            self._cancelled_seqs.discard(seq)

    def _handle_event(self, handler: Callable[[dict[str, Any]], Any], frame: dict[str, Any]) -> None:
        seq = frame.get("seq")
        if not isinstance(seq, int):
            _warn("event frame without integer seq; dropped")
            return
        # 已在开始前被取消:不调 handler,直接回执。
        if self._cancelled(seq):
            self._reply_event(seq, ok=False, error={"code": "CANCELLED", "message": "host cancelled this event"})
            self._release_cancel(seq)
            return
        run_id = frame.get("runId")
        trigger = frame.get("trigger")
        try:
            outcome = handler({
                "seq": seq,
                "runId": run_id,
                "trigger": trigger,
                "firedAt": frame.get("firedAt"),
                "metadata": frame.get("metadata"),
            })
        except BaseException as error:  # noqa: BLE001 - SystemExit/中断也必须回帧
            _warn(f"event handler raised: {error}")
            self._reply_event(seq, ok=False, error={"code": "HANDLER_ERROR", "message": str(error)})
            self._release_cancel(seq)
            return
        # 协作式取消:handler 副作用完成后作废,回 CANCELLED。
        if self._cancelled(seq):
            self._reply_event(seq, ok=False, error={"code": "CANCELLED", "message": "host cancelled this event"})
            self._release_cancel(seq)
            return
        if isinstance(outcome, dict):
            extra: dict[str, Any] = {}
            if outcome.get("summary") is not None:
                extra["summary"] = str(outcome["summary"])
            if outcome.get("quiet") is not None:
                extra["quiet"] = bool(outcome["quiet"])
            self._reply_event(seq, ok=True, **extra)
        elif isinstance(outcome, str):
            self._reply_event(seq, ok=True, summary=outcome)
        else:
            # None = 安静成功：显式带 quiet，否则宿主会把这次跑完当成「无摘要结果」
            # 计入未读，空事件刷出一堆未读提示（review P2）。
            self._reply_event(seq, ok=True, quiet=True)
        self._release_cancel(seq)

    def _reply_event(self, seq: int, ok: bool, **extra: Any) -> None:
        if self._completed:
            # stop/EOF 收尾后迟到的工作线程结果:静默丢弃,不再写帧。
            return
        frame: dict[str, Any] = {"type": "event_result", "seq": seq, "ok": ok}
        frame.update(extra)
        try:
            self._write_frame(frame)
        except (OSError, ValueError):
            return

    # ------------------------------------------------------------------

    def _write_frame(self, frame: dict[str, Any]) -> None:
        self._transport.write_frame({"protocol": self._write_protocol, **frame})
