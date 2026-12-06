"""Ask a local Cindy Host for OK. Usage: python3 first_reply.py CODEX_MODEL_ID"""
import http.client
import json
import os
from pathlib import Path
import signal
import sys
from urllib.parse import urlsplit
from uuid import uuid4


class TaskFailed(Exception):
    pass


class Unverified(Exception):
    pass


def read_reply(stream, session_id, client_id):
    # Host emits one JSON data line per SSE event.
    name = ""
    event = None
    confirmed = done = False
    answer = final_answer = None
    for raw in stream:
        line = raw.decode().rstrip("\r\n")
        if line.startswith("event:"):
            name = line[6:].strip()
        elif line.startswith("data:"):
            event = json.loads(line[5:])
        elif not line:
            if name == "end":
                if confirmed and done and answer == "OK":
                    return answer
                raise Unverified("no verified OK and foreground completion")
            e = event or {}
            name, event = "", None
            if e.get("type") == "error" and e.get("reason") == "chat_failed":
                raise TaskFailed("Host refused the input")
            # Before admission Host may send HTTP 500 with just a chat_failed frame.
            # No other frame on an unsuccessful HTTP response proves a task outcome.
            if stream.status != 200 or e.get("sessionId") != session_id:
                continue
            kind = e.get("type")
            if kind == "session" and e.get("clientId") == client_id:
                confirmed = True
            if kind == "input_receipt" and client_id in (e.get("clientId"), e.get("inputClientId")):
                if e.get("status") == "interrupted":
                    raise TaskFailed("task interrupted")
                if e.get("status") == "recorded":
                    raise Unverified("input recorded without a terminal answer")
            if client_id not in (e.get("inputClientId"), e.get("autoResumeOf")) or e.get("turnScope") == "background":
                continue
            data = e.get("data") or {}
            if kind == "text" and data.get("isFinal") is True and not e.get("standaloneText"):
                if data.get("phase") == "final_answer":
                    final_answer = data.get("text", "").strip()
                elif data.get("phase") is None:
                    answer = data.get("text", "").strip()
            continuation = e.get("turnContinuationId")
            if type(continuation) is int and continuation >= 0:
                continue
            if kind == "error" and data.get("isTerminal", not data.get("willRetry", False)):
                answer = final_answer = None
                if not e.get("autoResumePending"):
                    raise TaskFailed("task ended in error")
            if kind == "done" and not e.get("silentStopPending"):
                statuses = (data.get("status"), (data.get("raw") or {}).get("status"))
                if data.get("cancelled") is True or any(s in ("cancelled", "interrupted", "failed") for s in statuses):
                    raise TaskFailed("task cancelled or failed")
                if any(s not in (None, "completed") for s in statuses):
                    raise Unverified("unrecognized task completion status")
                # Codex's completed turn carries the selected answer, even when
                # a later unphased item or commentary also emitted final text.
                answer = data.get("result", final_answer if final_answer is not None else answer)
                if isinstance(answer, str):
                    answer = answer.strip()
                done = True
    raise Unverified("connection closed before the end frame")


def first_reply(profile, model):
    endpoint = json.loads((profile / "host-endpoint.json").read_text())
    url = urlsplit(endpoint["baseUrl"])
    if not url.port or endpoint["baseUrl"] not in (f"http://127.0.0.1:{url.port}", f"http://[::1]:{url.port}"):
        raise Unverified("invalid loopback endpoint")
    token = (profile / "host-api-token").read_text().strip()
    headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token,
               "x-cindy-host-instance": endpoint["instanceId"]}
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=120)
    try:
        if model == "--list-models":
            conn.request("POST", "/api/providers", "{}", headers)
            response = conn.getresponse()
            if response.status != 200:
                raise Unverified(f"could not read model catalog (HTTP {response.status})")
            catalog = json.load(response)
            if catalog.get("error"):
                raise Unverified("Host could not refresh the model catalog")
            return [entry["id"] for provider in catalog["providers"]
                    if provider["id"] == "xd" and provider["connected"]
                    for entry in provider["models"].get("codex", [])
                    if entry.get("availability") != "requires_payment"]

        session_id, client_id = str(uuid4()), str(uuid4())
        print(f"sessionId={session_id} clientId={client_id}", file=sys.stderr, flush=True)
        request = dict(sessionId=session_id, clientId=client_id, agentKind="codex", model=model,
                       prompt="只回复 OK，不调用工具")
        conn.request("POST", "/chat", json.dumps(request), headers)
        response = conn.getresponse()
        if response.status not in (200, 500) or response.headers.get_content_type() != "text/event-stream":
            raise Unverified(f"expected an event stream (HTTP {response.status})")
        answer = read_reply(response, session_id, client_id)
        return dict(sessionId=session_id, clientId=client_id, answer=answer, terminal="done")
    finally:
        conn.close()


def deadline(_signum, _frame):
    raise TimeoutError()


if __name__ == "__main__":
    if len(sys.argv) != 2 or not os.environ.get("CINDY_HOST_DATA_DIR"):
        print("Set CINDY_HOST_DATA_DIR and run: python3 first_reply.py CODEX_MODEL_ID", file=sys.stderr)
        sys.exit(2)
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(180)
    try:
        print(json.dumps(first_reply(Path(os.environ["CINDY_HOST_DATA_DIR"]), sys.argv[1])))
    except TaskFailed as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    except Unverified as error:
        print(error, file=sys.stderr)
        sys.exit(2)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, http.client.HTTPException) as error:
        # Never echo arbitrary HTTP bodies, authorization headers or profile data.
        print(f"Could not verify the task ({type(error).__name__})", file=sys.stderr)
        sys.exit(2)
