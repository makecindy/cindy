"""Replay Host SSE through the public example, including its process exit codes."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

SCRIPT = Path(__file__).with_name("first_reply.py")


class FirstReplyTest(unittest.TestCase):
    def test_command(self):
        seen = []
        token = "local-test-bearer"

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path == "/api/providers":
                    self.send_response(200)
                    self.end_headers()
                    models = [{"id": "usable"}, {"id": "paid", "availability": "requires_payment"}]
                    self.wfile.write(json.dumps({"providers": [{"id": "xd", "connected": True,
                                         "models": {"codex": models}}]}).encode())
                    return
                seen.append((self.path, self.headers.get("Authorization"), self.headers.get("x-cindy-host-instance"),
                             request["agentKind"]))
                mode = request["model"]
                session_id, client_id = request["sessionId"], request["clientId"]
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()

                def emit(kind, **fields):
                    event = {"type": kind, "sessionId": session_id, **fields}
                    self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")

                emit("session", clientId=client_id)
                own = {"inputClientId": client_id}
                emit("text", inputClientId="other" if mode == "wrong-input" else client_id,
                     data={"text": "OK", "isFinal": mode != "partial"})
                if mode == "error":
                    emit("error", **own, data={"isTerminal": True, "message": token})
                elif mode in ("interrupted", "recorded"):
                    emit("input_receipt", clientId=client_id, status=mode)
                elif mode == "background":
                    emit("done", **own, turnScope="background")
                elif mode == "continuation":
                    emit("done", **own, turnContinuationId=0)
                elif mode == "silent-stop":
                    emit("done", **own, silentStopPending=True)
                else:
                    emit("done", **own)
                if mode != "disconnect":
                    self.wfile.write(b"event: end\ndata: {}\n\n")

        with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1", 0), Handler) as host:
            profile = Path(tmp)
            endpoint = {"baseUrl": f"http://127.0.0.1:{host.server_port}", "instanceId": "instance"}
            (profile / "host-endpoint.json").write_text(json.dumps(endpoint))
            (profile / "host-api-token").write_text(token)
            thread = threading.Thread(target=host.serve_forever, daemon=True)
            thread.start()
            try:
                for mode, status in (("--list-models", 0), ("success", 0), ("error", 1), ("interrupted", 1), ("recorded", 2),
                                     ("wrong-input", 2), ("partial", 2), ("background", 2),
                                     ("continuation", 2), ("silent-stop", 2), ("disconnect", 2)):
                    with self.subTest(mode=mode):
                        result = subprocess.run([sys.executable, str(SCRIPT), mode],
                            capture_output=True, text=True, timeout=5, env={**os.environ, "CINDY_HOST_DATA_DIR": tmp})
                        self.assertEqual(result.returncode, status, result.stderr)
                        self.assertNotIn(token, result.stdout + result.stderr)
                        if mode == "--list-models":
                            self.assertEqual(json.loads(result.stdout), ["usable"])
                            continue
                        self.assertEqual(seen[-1], ("/chat", "Bearer " + token, "instance", "codex"))
                        if status == 0:
                            answer = json.loads(result.stdout)
                            self.assertEqual((answer["answer"], answer["terminal"]), ("OK", "done"))
                            self.assertIn(answer["clientId"], result.stderr)
                        else:
                            self.assertEqual(result.stdout, "")
            finally:
                host.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
