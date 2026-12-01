// The supervisor owns command reaping and signal delivery in one event loop.
// The command PID stays reserved between the liveness check and killpg, so a
// late cancellation cannot target a reused process ID.
export const openSshCommand = String.raw`
import os
import selectors
import shutil
import signal
import socket
import subprocess
import sys

directory, command = sys.argv[1:]
os.mkdir(directory, 0o700)
control = socket.socket(socket.AF_UNIX)
wakeup_reader, wakeup_writer = socket.socketpair()
wakeup_writer.setblocking(False)
signal.signal(signal.SIGCHLD, lambda *_: None)
signal.set_wakeup_fd(wakeup_writer.fileno())
child = None
finished = False
try:
    control.bind(directory + "/control")
    control.listen()
    os.write(1, b"\x01")
    # No command starts until the client acknowledges readiness. EOF means setup
    # was cancelled, even if the ready byte was still in flight when it timed out.
    if os.read(0, 1) != b"\x01":
        sys.exit(0)
    child = subprocess.Popen(
        [os.environ.get("SHELL", "/bin/sh"), "-c", command],
        stdin=0, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
    )
    streams = []
    with selectors.DefaultSelector() as selector:
        selector.register(control, selectors.EVENT_READ)
        selector.register(wakeup_reader, selectors.EVENT_READ)
        for source, target in [(child.stdout, 1), (child.stderr, 2)]:
            os.set_blocking(source.fileno(), False)
            os.set_blocking(target, False)
            stream = {"source": source, "target": target, "pending": b"", "eof": False}
            streams.append(stream)
            selector.register(source, selectors.EVENT_READ, ("read", stream))
        while True:
            for key, _ in selector.select():
                if key.fileobj is wakeup_reader:
                    wakeup_reader.recv(4096)
                    continue
                if key.fileobj is control:
                    connection, _ = control.accept()
                    try:
                        with connection:
                            connection.settimeout(1)
                            with connection.makefile("rb") as reader:
                                name = reader.readline(32).strip().decode("ascii")
                            number = getattr(signal, "SIG" + name, None)
                            if not isinstance(number, int) or number <= 0:
                                continue
                            # Do not reap here. The shell's zombie reserves its
                            # PID while background children hold the output pipes.
                            try:
                                os.killpg(child.pid, number)
                            except ProcessLookupError:
                                pass
                            connection.sendall(b"\x01")
                    except (OSError, UnicodeError):
                        pass
                    continue
                direction, stream = key.data
                try:
                    if direction == "read":
                        data = os.read(stream["source"].fileno(), 65536)
                        selector.unregister(stream["source"])
                        if data:
                            stream["pending"] = data
                            selector.register(stream["target"], selectors.EVENT_WRITE, ("write", stream))
                        else:
                            stream["eof"] = True
                            stream["source"].close()
                    else:
                        written = os.write(stream["target"], stream["pending"])
                        stream["pending"] = stream["pending"][written:]
                        if not stream["pending"]:
                            selector.unregister(stream["target"])
                            selector.register(stream["source"], selectors.EVENT_READ, ("read", stream))
                except BlockingIOError:
                    pass
            # Preserve cancellation until stdout/stderr (including background
            # descendants) have closed. Each stream buffers at most one 64 KiB chunk.
            if all(stream["eof"] for stream in streams):
                result = child.poll()
                if result is not None:
                    finished = True
                    sys.exit(result if result >= 0 else 128 - result)
finally:
    if child is not None and not finished:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
    signal.set_wakeup_fd(-1)
    control.close()
    wakeup_reader.close()
    wakeup_writer.close()
    shutil.rmtree(directory)
`;

export const signalOpenSshCommand = String.raw`
import socket
import sys

path, name = sys.argv[1:]
with socket.socket(socket.AF_UNIX) as control:
    control.settimeout(5)
    try:
        control.connect(path + "/control")
    except FileNotFoundError:
        # The supervisor removes its socket when the command has already exited.
        sys.exit(0)
    control.sendall(name.encode("ascii") + b"\n")
    if control.recv(1) != b"\x01":
        sys.exit(1)
`;
