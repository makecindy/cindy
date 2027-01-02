#!/usr/bin/env python3
"""Persistent independent Hyprland headless display for Cindy AI Canvas.

Unlike linux-viewer-display.py (which mirrors a physical monitor temporarily),
this helper creates an independent extended headless output positioned to the
right of physical monitors, never moves the user's existing workspaces, and
routes windows silently via `movetoworkspacesilent` so main-screen focus stays
untouched. Cleans up automatically on EOF, destroy, or termination.
"""
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import time
import uuid


def find_hyprctl():
    for candidate in ("/usr/bin/hyprctl", shutil.which("hyprctl")):
        if candidate and os.access(candidate, os.X_OK):
            return candidate
    raise FileNotFoundError("hyprctl not found")


HYPRCTL = None


def command(*args):
    global HYPRCTL
    if HYPRCTL is None:
        HYPRCTL = find_hyprctl()
    result = subprocess.run(
        [HYPRCTL, *args],
        capture_output=True,
        timeout=3,
        check=True,
        text=True,
    )
    if len(result.stdout) > 256000:
        raise RuntimeError("response too large")
    return result.stdout


def workspace_selector(workspace):
    if not isinstance(workspace, dict):
        return None
    ws_id = workspace.get("id")
    ws_name = workspace.get("name")
    if type(ws_id) is int and ws_id > 0:
        return str(ws_id)
    if not isinstance(ws_name, str) or not ws_name:
        return None
    if any(ord(ch) < 32 for ch in ws_name) or "," in ws_name:
        return None
    if ws_name == "special" or ws_name.startswith("special:"):
        return ws_name
    return f"name:{ws_name}"


class AiVirtualDisplay:
    """Owns one independent Hyprland headless output for AI work."""

    def __init__(self, run=command):
        self.run = run
        self.name = "CindyAI-" + uuid.uuid4().hex[:12]
        self.workspace_name = self.name
        self.created = False
        self.moved_windows = {}

    def monitors(self):
        return json.loads(self.run("-j", "monitors", "all"))

    def create(self, width, height):
        if (
            type(width) is not int
            or type(height) is not int
            or not 640 <= width <= 4096
            or not 480 <= height <= 4096
        ):
            raise ValueError("invalid dimensions")
        if not self.created:
            ws_rule = f"name:{self.workspace_name},monitor:{self.name},default:true"
            if self.run("keyword", "workspace", ws_rule).strip() != "ok":
                raise RuntimeError("workspace rule rejected")
            self.created = True
            if self.run("output", "create", "headless", self.name).strip() != "ok":
                raise RuntimeError("output create rejected")
        monitors = self.monitors()
        others = [m for m in monitors if m["name"] != self.name]
        right = (
            max(
                m["x"]
                + round(
                    (m["height"] if m.get("transform", 0) % 2 else m["width"])
                    / max(m.get("scale", 1), 0.25)
                )
                for m in others
            )
            if others
            else 0
        )
        rule = f"{self.name},{width}x{height}@60,{right}x0,1,transform,0"
        if self.run("keyword", "monitor", rule).strip() != "ok":
            raise RuntimeError("monitor rule rejected")
        for _ in range(40):
            monitor = next((m for m in self.monitors() if m["name"] == self.name), None)
            if monitor and monitor["width"] == width and monitor["height"] == height:
                return {
                    "ok": True,
                    "id": "hyprland:" + self.name,
                    "name": self.name,
                    "x": monitor["x"],
                    "y": monitor["y"],
                    "width": monitor["width"],
                    "height": monitor["height"],
                    "scaleFactor": monitor.get("scale", 1),
                }
            time.sleep(0.05)
        raise RuntimeError("output did not settle")

    def move_window(self, pid=None, window_id=None, title=None):
        if not self.created:
            return {"ok": False, "error": "VIRTUAL_DISPLAY_NOT_ACTIVE"}
        clients = json.loads(self.run("-j", "clients"))
        target = None
        if window_id:
            for c in clients:
                if c.get("address") == window_id:
                    if pid is not None and c.get("pid") != pid:
                        continue
                    target = c
                    break
        elif pid is not None:
            for c in clients:
                if c.get("pid") == pid:
                    if not title or title.lower() in (c.get("title") or "").lower():
                        target = c
                        break
        elif title:
            for c in clients:
                if title.lower() in (c.get("title") or "").lower():
                    target = c
                    break
        if not target or not re.fullmatch(r"0x[a-f0-9]{1,16}", target.get("address", "")):
            return {"ok": False, "error": "VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"}
        home = target.get("workspace")
        home_name = home.get("name") if isinstance(home, dict) else None
        home_ws = None if home_name == self.workspace_name else workspace_selector(home)
        ws_ref = f"name:{self.workspace_name}"
        move_reply = self.run(
            "dispatch",
            "movetoworkspacesilent",
            f"{ws_ref},address:{target['address']}",
        ).strip()
        if move_reply != "ok":
            return {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"}
        if home_ws is not None:
            self.moved_windows[target["address"]] = (home_ws, target.get("pid"))
        monitor_reply = self.run(
            "dispatch",
            "moveworkspacetomonitor",
            f"{ws_ref} {self.name}",
        ).strip()
        if monitor_reply != "ok":
            return {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"}
        return {"ok": True, "moved": True, "focusPreserved": True}

    def _restore_moved_windows(self):
        if not self.moved_windows:
            return
        try:
            clients = json.loads(self.run("-j", "clients"))
        except Exception:
            return
        if not isinstance(clients, list):
            return
        current = {
            c.get("address"): c
            for c in clients
            if isinstance(c, dict) and isinstance(c.get("address"), str)
        }
        for address, (home_ws, expected_pid) in list(self.moved_windows.items()):
            client = current.get(address)
            if not client:
                continue
            if expected_pid is not None and client.get("pid") != expected_pid:
                continue
            ws = client.get("workspace")
            if not isinstance(ws, dict) or ws.get("name") != self.workspace_name:
                continue
            try:
                self.run(
                    "dispatch",
                    "movetoworkspacesilent",
                    f"{home_ws},address:{address}",
                )
            except Exception:
                pass

    def destroy(self):
        if not self.created:
            return
        try:
            self._restore_moved_windows()
            monitors = self.monitors()
            if any(m["name"] == self.name for m in monitors):
                self.run("output", "remove", self.name)
        finally:
            self.moved_windows.clear()
            self.created = False


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--probe":
        try:
            find_hyprctl()
            ok = bool(os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"))
            print(json.dumps({"available": ok}), flush=True)
            return 0 if ok else 2
        except Exception:
            print(json.dumps({"available": False}), flush=True)
            return 2

    owner = AiVirtualDisplay()

    def terminate(_signum, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    buffer = b""
    req_id = None
    try:
        while True:
            ready, _, _ = select.select([sys.stdin], [], [], 30)
            if not ready:
                continue
            chunk = os.read(sys.stdin.fileno(), 4096)
            if not chunk:
                break
            buffer += chunk
            if len(buffer) > 16384:
                raise ValueError("input too large")
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                req_id = None
                value = json.loads(line)
                if not isinstance(value, dict):
                    print(json.dumps({"ok": False, "error": "VIRTUAL_DISPLAY_INVALID_PARAMS"}), flush=True)
                    continue
                raw_req_id = value.get("reqId")
                if isinstance(raw_req_id, (int, str)) and not isinstance(raw_req_id, bool):
                    req_id = raw_req_id

                def emit_reply(payload):
                    if req_id is not None:
                        payload = {**payload, "reqId": req_id}
                    print(json.dumps(payload), flush=True)

                op = value.get("op")
                if op == "ping":
                    continue
                if op == "create":
                    emit_reply(owner.create(value.get("width", 1920), value.get("height", 1080)))
                elif op == "move-window":
                    emit_reply(
                        owner.move_window(
                            pid=value.get("pid"),
                            window_id=value.get("windowId"),
                            title=value.get("title"),
                        )
                    )
                elif op == "destroy":
                    owner.destroy()
                    emit_reply({"ok": True, "destroyed": True})
                    return 0
                else:
                    emit_reply({"ok": False, "error": "VIRTUAL_DISPLAY_INVALID_PARAMS"})
    except Exception:
        try:
            err_reply = {"ok": False, "error": "VIRTUAL_DISPLAY_UNAVAILABLE"}
            if req_id is not None:
                err_reply["reqId"] = req_id
            print(json.dumps(err_reply), flush=True)
        except BrokenPipeError:
            pass
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        try:
            owner.destroy()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
