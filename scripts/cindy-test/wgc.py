import base64
import ctypes as c
import sys
import threading

import cv2
from windows_capture import WindowsCapture

user = c.windll.user32
user.GetForegroundWindow.restype = c.c_void_p
ready = threading.Event()
requested = threading.Event()
data = None
size = None


def check():
    pid = c.c_uint()
    tid = user.GetWindowThreadProcessId(c.c_void_p(hwnd), c.byref(pid))
    if (tid != thread or pid.value != process or user.IsIconic(hwnd)
            or not user.IsWindowVisible(hwnd) or (user.GetForegroundWindow() == hwnd) != foreground):
        raise RuntimeError()


try:
    command, binding = input().split()
    if command not in ("bind", "observe-front"):
        raise RuntimeError()
    foreground = command == "observe-front"
    hwnd, process, thread = map(int, binding.split("-"))
    check()
    capture = WindowsCapture(window_hwnd=hwnd, cursor_capture=False)

    @capture.event
    def on_frame_arrived(frame, control):
        global data, size
        if not requested.is_set():
            return
        requested.clear()
        shape = (frame.width, frame.height)
        if size is None:
            size = shape
        if size == shape and frame.width * frame.height <= 16777216:
            pixels = frame.frame_buffer
            if target == "preview":
                scale = min(1, 1152 / max(shape))
                pixels = cv2.resize(pixels, (round(frame.width * scale), round(frame.height * scale)), interpolation=cv2.INTER_AREA)
            elif target:
                width, height = target
                if abs(width * frame.height - height * frame.width) > max(frame.width, frame.height):
                    ready.set()
                    return
                pixels = cv2.resize(pixels, target, interpolation=cv2.INTER_AREA)
            if target and target != "preview":
                ok, image = cv2.imencode(".png", pixels[:, :, :3], [cv2.IMWRITE_PNG_COMPRESSION, 1])
            else:
                ok, image = cv2.imencode(".jpg", pixels)
            if ok:
                data = base64.b64encode(image).decode("ascii")
        ready.set()

    @capture.event
    def on_closed():
        ready.set()

    worker = capture.start_free_threaded()
    print("OK", flush=True)
    for line in sys.stdin:
        check()
        parts = line.strip().split()
        if parts != ["preview"] and (not parts or parts[0] != "capture" or len(parts) not in (1, 3)):
            raise RuntimeError()
        target = "preview" if parts == ["preview"] else tuple(map(int, parts[1:])) or None
        if target and target != "preview" and (min(target) < 1 or target[0] * target[1] > 16777216):
            raise RuntimeError()
        data = None
        ready.clear()
        requested.set()
        if not ready.wait(4) or not data:
            raise RuntimeError()
        check()
        print(data, flush=True)
except Exception:
    print("ERR WINDOW_CAPTURE_FAILED", flush=True)
