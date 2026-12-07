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
connection = None
try:
    control.bind(directory + "/control")
    control.listen()
    os.write(1, b"\x01")
    # No command starts until the client acknowledges readiness. EOF means setup
    # was cancelled, even if the ready byte was still in flight when it timed out.
    with selectors.DefaultSelector() as setup:
        setup.register(control, selectors.EVENT_READ)
        setup.register(0, selectors.EVENT_READ)
        acknowledged = False
        while not acknowledged:
            for key, _ in setup.select():
                if key.fileobj is control:
                    connection, _ = control.accept()
                    connection.sendall(b"\x01")
                    setup.unregister(control)
                    setup.register(connection, selectors.EVENT_READ)
                elif key.fileobj is connection:
                    # Cancellation can race the startup ACK on another SSH
                    # channel. Confirm it without ever starting the command.
                    if connection.recv(32):
                        connection.sendall(b"\x01")
                    sys.exit(0)
                elif os.read(0, 1) != b"\x01" or connection is None:
                    sys.exit(0)
                else:
                    acknowledged = True
    child = subprocess.Popen(
        [os.environ.get("SHELL", "/bin/sh"), "-c", command],
        stdin=0, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
    )
    streams = []
    with selectors.DefaultSelector() as selector:
        connection.setblocking(False)
        pending_signal = b""
        selector.register(connection, selectors.EVENT_READ)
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
                if key.fileobj is connection:
                    data = connection.recv(32)
                    if not data:
                        # Losing the reserved control channel must stop the
                        # command even when its exec session remains alive.
                        sys.exit(255)
                    pending_signal += data
                    if len(pending_signal) > 32:
                        sys.exit(255)
                    if b"\n" not in pending_signal:
                        continue
                    name, pending_signal = pending_signal.split(b"\n", 1)
                    number = getattr(signal, "SIG" + name.decode("ascii"), None)
                    if not isinstance(number, int) or number <= 0:
                        sys.exit(255)
                    # Do not reap here. The shell's zombie reserves its PID
                    # while background children hold the output pipes.
                    try:
                        os.killpg(child.pid, number)
                    except ProcessLookupError:
                        pass
                    connection.sendall(b"\x01")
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
    if connection is not None:
        connection.close()
    control.close()
    wakeup_reader.close()
    wakeup_writer.close()
    shutil.rmtree(directory)
`;
