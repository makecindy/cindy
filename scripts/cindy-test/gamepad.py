import ctypes as c
import ctypes.wintypes as w
import os
import queue
import re
import sys
import threading
import time


class Failure(Exception):
    pass


class Cancelled(Exception):
    pass


class Target:
    def __init__(self, binding):
        if not re.fullmatch(r"[1-9][0-9]{0,18}-[1-9][0-9]{0,9}-[1-9][0-9]{0,9}", binding):
            raise Failure("WINDOW_INVALID_ID")
        self.hwnd, self.pid, self.tid = map(int, binding.split("-"))
        if self.hwnd > 2**53 - 1 or max(self.pid, self.tid) > 0xffffffff:
            raise Failure("WINDOW_INVALID_ID")
        self.user = c.WinDLL("user32")
        self.user.GetForegroundWindow.restype = w.HWND
        self.xinput = c.WinDLL("xinput1_4").XInputGetState
        self.xinput.restype = w.DWORD

    def check(self):
        pid = w.DWORD()
        hwnd = w.HWND(self.hwnd)
        tid = self.user.GetWindowThreadProcessId(hwnd, c.byref(pid))
        if (tid != self.tid or pid.value != self.pid or self.user.IsIconic(hwnd)
                or not self.user.IsWindowVisible(hwnd)):
            raise Failure("WINDOW_LOST")
        if self.user.GetForegroundWindow() != self.hwnd:
            raise Failure("WINDOW_FOCUS_CHANGED")

    def states(self):
        slots = {}
        for i in range(4):
            state = (c.c_short * 8)()
            result = self.xinput(i, c.byref(state))
            if result == 0:
                slots[i] = tuple(state[2:])
            elif result != 1167:
                raise Failure("WINDOW_GAMEPAD_UNAVAILABLE")
        return slots


def read_input(commands, stopped):
    try:
        buf = b""
        while chunk := os.read(0, 64):
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                commands.put_nowait(line)
            if len(buf) > 64:
                return
    finally:
        stopped.set()


def parse_move(line):
    if not re.fullmatch(rb"move -?[0-9]{1,3} -?[0-9]{1,3} [0-9]{3,4}", line):
        raise Failure("WINDOW_GAMEPAD_INVALID_MOVE")
    x, y, ms = map(int, line.split()[1:])
    if not (0 < max(abs(x), abs(y)) <= 100 and 100 <= ms <= 1800):
        raise Failure("WINDOW_GAMEPAD_INVALID_MOVE")
    return round(x * 32767 / 100), round(y * 32767 / 100), ms


def parse_steer(line):
    if not re.fullmatch(rb"steer -?[0-9]{1,3} -?[0-9]{1,3}", line):
        raise Failure("WINDOW_GAMEPAD_INVALID_MOVE")
    x, y = map(int, line.split()[1:])
    if max(abs(x), abs(y)) > 100:
        raise Failure("WINDOW_GAMEPAD_INVALID_MOVE")
    return round(x * 32767 / 100), round(y * 32767 / 100)


class Controller:
    def __init__(self, target, stopped):
        self.target = target
        self.stopped = stopped
        self.slot = None

    def check(self):
        if self.stopped.is_set():
            raise Cancelled()
        self.target.check()

    def verify(self, expected=None):
        slots = self.target.states()
        if len(slots) != 1 or (self.slot is not None and self.slot not in slots):
            raise Failure("WINDOW_GAMEPAD_CONFLICT")
        self.slot, state = next(iter(slots.items()))
        buttons, triggers, x, y, rx, ry = state
        if buttons or triggers or rx**2 + ry**2 > 8689**2:
            raise Failure("WINDOW_GAMEPAD_CONFLICT")
        if expected is None:
            if x**2 + y**2 > 7849**2:
                raise Failure("WINDOW_GAMEPAD_CONFLICT")
        elif (x, y) != expected:
            raise Failure("WINDOW_GAMEPAD_UNVERIFIED")

    def wait(self, deadline, expected=None):
        next_poll = time.monotonic() + 0.05
        while True:
            self.check()
            now = time.monotonic()
            if now >= deadline:
                return
            if expected and now >= next_poll:
                self.verify(expected)
                next_poll = now + 0.1
            self.stopped.wait(min(0.012, deadline - now))

    def move(self, device, line):
        x, y, ms = parse_move(line)
        self.verify()
        self.check()
        device.left_joystick(x_value=x, y_value=y)
        start = time.monotonic()
        try:
            self.check()
            device.update()
            self.wait(start + ms / 1000, (x, y))
        finally:
            device.reset()
            device.update()
        elapsed = round((time.monotonic() - start) * 1000)
        self.wait(time.monotonic() + 0.03)
        self.verify()
        self.check()
        return elapsed

    def confirm_axes(self, axes):
        for attempt in range(6):
            self.check()
            try:
                self.verify(axes)
                return
            except Failure as error:
                if str(error) != "WINDOW_GAMEPAD_UNVERIFIED" or attempt == 5:
                    raise
                self.stopped.wait(0.004)

    def serve(self, device, commands):
        active = None
        deadline = None
        next_poll = time.monotonic()
        while True:
            self.check()
            now = time.monotonic()
            if active and now >= deadline:
                raise Failure("WINDOW_GAMEPAD_TIMEOUT")
            if now >= next_poll:
                self.verify(active)
                next_poll = now + (0.05 if active else 0.25)
            try:
                line = commands.get(timeout=min(0.012, deadline - now) if active else 0.02)
            except queue.Empty:
                continue
            self.check()
            if active and time.monotonic() >= deadline:
                raise Failure("WINDOW_GAMEPAD_TIMEOUT")
            if line.startswith(b"steer "):
                x, y = parse_steer(line)
                self.verify(active)
                self.check()
                device.left_joystick(x_value=x, y_value=y)
                device.update()
                active = (x, y) if x or y else None
                deadline = time.monotonic() + 0.3 if active else None
                next_poll = time.monotonic() + 0.05
                self.confirm_axes((x, y))
                self.check()
                print("STEERED", flush=True)
            elif active:
                raise Failure("WINDOW_GAMEPAD_INVALID_MOVE")
            else:
                elapsed = self.move(device, line)
                print(f"MOVED {elapsed}", flush=True)

    def run(self, commands):
        self.check()
        if self.target.states():
            raise Failure("WINDOW_GAMEPAD_CONFLICT")
        import vgamepad as vg
        self.check()
        device = vg.VX360Gamepad()
        try:
            self.wait(time.monotonic() + 0.65)
            device.reset()
            device.update()
            self.wait(time.monotonic() + 0.18)
            self.verify()
            self.check()
            print("READY", flush=True)
            self.serve(device, commands)
        finally:
            try:
                device.reset()
                device.update()
            finally:
                del device


def main():
    commands = queue.Queue(1)
    stopped = threading.Event()
    threading.Thread(target=read_input, args=(commands, stopped), daemon=True).start()
    controller = Controller(Target(sys.argv[1]), stopped)
    controller.run(commands)


if __name__ == "__main__":
    try:
        main()
    except Cancelled:
        pass
    except Failure as error:
        print("ERR", error, flush=True)
    except Exception:
        print("ERR WINDOW_GAMEPAD_UNAVAILABLE", flush=True)
