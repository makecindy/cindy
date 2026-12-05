#!/usr/bin/env python3
"""Cindy Desktop Python client's synchronous cindy-script/1 JSONL transport.

一次性脚本的公共 API(``call`` / ``emit_complete`` / ``context``)行为不变;
持续运行脚本改用 ``run_events`` 事件循环:后台读线程分帧、挂起表路由应答、
可选中断事件、自动心跳,读到输入结束(stop 帧或 EOF)立即返回。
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

# start 帧建议的心跳缺省值;ready 帧回显脚本实际采用的间隔。下限 1s,
# 上限不设(宿主侧有自己的判活窗口)。
DEFAULT_HEARTBEAT_INTERVAL_MS = 30000
MIN_HEARTBEAT_INTERVAL_MS = 1000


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
    进事件队列,EOF 放入 None 哨兵。"""

    def __init__(self, reader: IO[str], writer: IO[str]):
        self._reader = reader
        self._writer = writer
        self._write_lock = threading.Lock()
        self._frames: "queue.Queue[dict[str, Any] | None]" = queue.Queue()
        self._pending: dict[str, "queue.Queue[dict[str, Any]]"] = {}
        self._pending_lock = threading.Lock()
        self._reader_thread: threading.Thread | None = None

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

        self._reader_thread = threading.Thread(target=pump, daemon=True)
        self._reader_thread.start()

    def register_pending(self, frame_id: str) -> "queue.Queue[dict[str, Any]]":
        waiter: "queue.Queue[dict[str, Any]]" = queue.Queue(maxsize=1)
        with self._pending_lock:
            self._pending[frame_id] = waiter
        return waiter

    def _take_pending(self, frame_id: str) -> "queue.Queue[dict[str, Any]] | None":
        with self._pending_lock:
            return self._pending.pop(frame_id, None)

    def write_frame(self, frame: dict[str, Any]) -> None:
        data = json.dumps(frame, ensure_ascii=False)
        with self._write_lock:
            self._writer.write(data + "\n")
            self._writer.flush()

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
        self._stop_writes = False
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
        if isinstance(interval, (int, float)) and interval >= MIN_HEARTBEAT_INTERVAL_MS:
            self.heartbeat_interval_ms = int(interval)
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
        # 中断式等待:应答由读线程按挂起表投递;event/cancel/stop 留在事件
        # 队列,事件循环(run_events)在位时会并发处理它们。
        response = waiter.get()
        if response.get("ok") is True:
            return response.get("result")
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        raise RpcError(error.get("code", "INTERNAL"), error.get("message", "host call failed"))

    def emit_complete(self, result_text: str, primary_session_id: str | None = None) -> None:
        self._ensure_started()
        self._write_frame({
            "type": "complete",
            "resultText": result_text,
            "primarySessionId": primary_session_id,
        })

    # ------------------------------------------------------------------
    # 持续运行(resident)API
    # ------------------------------------------------------------------

    def run_events(
        self,
        handler: Callable[[dict[str, Any]], Any],
        heartbeat_interval_ms: int | None = None,
    ) -> None:
        """持续运行事件循环:发 ready、逐事件调 handler 并回 event_result、
        按间隔自动心跳;收到 stop 帧或读到输入结束立即返回。

        handler(event) 返回 None(安静成功)/ str(摘要)/ dict(可含
        summary / quiet);抛异常按 ok=false 回 {code:'HANDLER_ERROR'}。
        host 的 cancel 使命令作废:完成后回 CANCELLED 而不是结果。
        """
        self._ensure_started()
        interval = self.heartbeat_interval_ms
        if isinstance(heartbeat_interval_ms, int) and heartbeat_interval_ms >= MIN_HEARTBEAT_INTERVAL_MS:
            interval = heartbeat_interval_ms
        if interval is None:
            interval = DEFAULT_HEARTBEAT_INTERVAL_MS
        self.heartbeat_interval_ms = interval
        # ready:声明常驻 + 心跳节奏;宿主此后改发 event 驱动。
        self._write_frame({
            "type": "ready",
            "protocolVersion": PROTOCOL,
            "lifecycle": "resident",
            "heartbeatIntervalMs": interval,
        })
        self._start_heartbeat(interval)
        while True:
            frame = self._transport.next_frame(timeout=0.05)
            if frame is None:
                # None 既是超时也是 EOF 哨兵;EOF 时队列里不会再有帧,
                # 用轻量探测区分:reader 线程已结束且队列为空 => 输入结束。
                if self._reader_finished():
                    return
                continue
            frame_type = frame.get("type")
            if frame_type == "stop":
                return
            if frame_type == "cancel":
                seq = frame.get("seq")
                if isinstance(seq, int):
                    with self._cancel_lock:
                        self._cancelled_seqs.add(seq)
                continue
            if frame_type == "event":
                self._dispatch_event(handler, frame)
                continue
            if frame_type in ("call_result",):
                continue  # 挂起表之外的迟到应答:丢弃并记日志。
            if frame_type == "start":
                _warn("unexpected duplicate start frame; ignored")
                continue
            _warn(f"unexpected frame type {frame_type!r}; ignored")

    def _reader_finished(self) -> bool:
        thread = self._transport._reader_thread
        return thread is not None and not thread.is_alive() and self._transport._frames.empty()

    def _start_heartbeat(self, interval_ms: int) -> None:
        if self._heartbeat_thread is not None:
            return
        interval_s = max(interval_ms, MIN_HEARTBEAT_INTERVAL_MS) / 1000.0

        def beat() -> None:
            while not self._stop_writes:
                threading.Event().wait(interval_s)
                if self._stop_writes:
                    return
                try:
                    self._write_frame({"type": "heartbeat"})
                except (OSError, ValueError):
                    return

        self._heartbeat_thread = threading.Thread(target=beat, daemon=True)
        self._heartbeat_thread.start()

    def _dispatch_event(self, handler: Callable[[dict[str, Any]], Any], frame: dict[str, Any]) -> None:
        seq = frame.get("seq")
        if not isinstance(seq, int):
            _warn("event frame without integer seq; dropped")
            return
        run_id = frame.get("runId")
        trigger = frame.get("trigger")

        def worker() -> None:
            try:
                outcome = handler({
                    "seq": seq,
                    "runId": run_id,
                    "trigger": trigger,
                    "firedAt": frame.get("firedAt"),
                    "metadata": frame.get("metadata"),
                })
            except Exception as error:  # noqa: BLE001 - 事件处理失败必须回帧
                _warn(f"event handler raised: {error}")
                self._reply_event(seq, ok=False, error={"code": "HANDLER_ERROR", "message": str(error)})
                return
            with self._cancel_lock:
                cancelled = seq in self._cancelled_seqs
            if cancelled:
                self._reply_event(seq, ok=False, error={"code": "CANCELLED", "message": "host cancelled this event"})
                return
            if isinstance(outcome, dict):
                self._reply_event(seq, ok=True, **{
                    k: v for k, v in outcome.items() if k in ("summary", "quiet")
                })
            elif isinstance(outcome, str):
                self._reply_event(seq, ok=True, summary=outcome)
            else:
                self._reply_event(seq, ok=True)

        threading.Thread(target=worker, daemon=True).start()

    def _reply_event(self, seq: int, ok: bool, **extra: Any) -> None:
        frame: dict[str, Any] = {"type": "event_result", "seq": seq, "ok": ok}
        frame.update(extra)
        try:
            self._write_frame(frame)
        except (OSError, ValueError):
            return

    # ------------------------------------------------------------------

    def _write_frame(self, frame: dict[str, Any]) -> None:
        self._transport.write_frame({"protocol": self._write_protocol, **frame})
