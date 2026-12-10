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

DEFAULT_HEARTBEAT_INTERVAL_MS = 30000
MIN_HEARTBEAT_INTERVAL_MS = 1000

EVENT_DRAIN_TIMEOUT_S = 5.0


class RpcError(Exception):
    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}" if code else message)


def _warn(message: str) -> None:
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
                self._frames.put(frame)

        self._reader_thread = threading.Thread(
            target=pump, name="script-protocol-reader", daemon=True
        )
        self._reader_thread.start()

    def register_pending(self, frame_id: str) -> "queue.Queue[dict[str, Any]]":
        waiter: "queue.Queue[dict[str, Any]]" = queue.Queue(maxsize=1)
        with self._pending_lock:
            if self._closed or self._eof:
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
        self._completed = False
        self._event_queue: "queue.Queue[dict[str, Any]]" = queue.Queue()
        self._event_worker: threading.Thread | None = None
        if writer is not None:
            self._writer = writer
            self._owns_stdout = False
        else:
            self._writer = sys.stdout
            self._owns_stdout = True
        self._transport = _Transport(self._raw_reader, self._writer)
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
            self.heartbeat_interval_ms = max(int(interval), MIN_HEARTBEAT_INTERVAL_MS)
        self._started = True

    def call(self, method: str, params: dict, timeout: int = 30) -> Any:
        del timeout
        self._ensure_started()
        request_id = f"py-{next(self._ids)}"
        waiter = self._transport.register_pending(request_id)
        self._write_frame({
            "type": "call",
            "id": request_id,
            "method": method,
            "params": params,
        })
        response = waiter.get()
        if response.get("ok") is True:
            return response.get("result")
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        raise RpcError(error.get("code", "INTERNAL"), error.get("message", "host call failed"))

    def emit_complete(self, result_text: str, primary_session_id: str | None = None) -> None:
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
        self._transport.close_write()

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
                    if self._reader_finished():
                        self._shutdown_event_loop()
                        return
                    continue
                frame_type = frame.get("type")
                if frame_type == "stop":
                    reason = frame.get("reason")
                    self._completed = True
                    self._shutdown_event_loop()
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
                if frame_type == "context":
                    updates = frame.get("context")
                    if isinstance(updates, dict):
                        self.context = {**self.context, **updates}
                    continue
                if frame_type in ("call_result",):
                    continue
                if frame_type == "start":
                    _warn("unexpected duplicate start frame; ignored")
                    continue
                _warn(f"unexpected frame type {frame_type!r}; ignored")
        except BaseException:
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
            self._reply_event(seq, ok=True, quiet=True)
        self._release_cancel(seq)

    def _reply_event(self, seq: int, ok: bool, **extra: Any) -> None:
        if self._completed:
            return
        frame: dict[str, Any] = {"type": "event_result", "seq": seq, "ok": ok}
        frame.update(extra)
        try:
            self._write_frame(frame)
        except (OSError, ValueError):
            return

    def _write_frame(self, frame: dict[str, Any]) -> None:
        self._transport.write_frame({"protocol": self._write_protocol, **frame})
