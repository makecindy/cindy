import ctypes
import os
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent


def start(binary, args, stdin=None, detached=True, close_stdin=False):
    parent, child = socket.socketpair()
    out_r, out_w = os.pipe()
    in_r, in_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            if detached:
                os.setsid()
            control = os.dup(child.fileno())
            source_in = os.dup(in_r)
            source_out = os.dup(out_w)
            os.dup2(source_in, 0)
            os.dup2(source_out, 1)
            os.dup2(source_out, 2)
            os.dup2(control, 3)
            if close_stdin:
                os.close(0)
            os.closerange(4, 256)
            os.execv(binary, [binary, *args])
        finally:
            os._exit(126)
    child.close()
    os.close(out_w)
    os.close(in_r)
    if stdin:
        os.write(in_w, stdin)
    os.close(in_w)
    parent.settimeout(5)
    return pid, parent, out_r


def line(sock):
    data = b''
    while not data.endswith(b'\n'):
        part = sock.recv(1)
        assert part and len(data) < 95, data
        data += part
    return data.decode().strip()


def finish(pid, sock, output, close=False):
    if close:
        sock.close()
    else:
        sock.sendall(b'K')
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        result, status = os.waitpid(pid, os.WNOHANG)
        if result:
            assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
            break
        time.sleep(0.01)
    else:
        raise AssertionError('launcher did not exit')
    assert select.select([output], [], [], 5)[0], 'descendant retained output'
    assert os.read(output, 4096) == b''
    os.close(output)
    sock.close()


def test_anchor(binary, close):
    pid, sock, out = start(binary, ['--anchor'], detached=False)
    worker = None
    outsider = None
    life_r, life_w = os.pipe()
    try:
        assert line(sock) == f'ready {pid}'
        assert os.getsid(pid) == os.getsid(0)
        assert os.getpgid(pid) == pid
        outsider = subprocess.Popen(['/bin/sleep', '30'], close_fds=True)
        assert os.getsid(outsider.pid) == os.getsid(pid)
        assert os.getpgid(outsider.pid) != pid
        worker = os.fork()
        if worker == 0:
            try:
                sock.close()
                os.close(out)
                os.close(life_r)
                os.setpgid(0, pid)
                assert os.getpgrp() == pid and os.getsid(0) == os.getsid(pid)
                os.fork()
                os.write(life_w, b'R')
                while True:
                    signal.pause()
            finally:
                os._exit(126)
        os.close(life_w)
        life_w = None
        ready = b''
        while len(ready) < 2:
            assert select.select([life_r], [], [], 5)[0], 'worker did not start'
            chunk = os.read(life_r, 2 - len(ready))
            assert chunk, 'worker exited before readiness'
            ready += chunk
        assert ready == b'RR'
        assert os.getpgid(worker) == pid
        finish(pid, sock, out, close=close)
        pid = None
        result, status = os.waitpid(worker, 0)
        worker = None
        assert result and os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
        assert select.select([life_r], [], [], 5)[0], 'descendant survived cleanup'
        assert os.read(life_r, 1) == b''
        assert outsider.poll() is None, 'outside process was killed'
    finally:
        sock.close()
        if pid is not None:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            os.close(out)
        if worker is not None:
            os.kill(worker, signal.SIGKILL)
            os.waitpid(worker, 0)
        if outsider is not None:
            outsider.kill()
            outsider.wait()
        os.close(life_r)
        if life_w is not None:
            os.close(life_w)


def generic_start(binary, args, stdin=None, close_stdin=False):
    pid, sock, out = start(binary, args, stdin, close_stdin=close_stdin)
    message = line(sock).split()
    assert message[0] == 'anchor' and len(message) == 2
    anchor = int(message[1])
    assert anchor != pid and os.getpgid(anchor) == anchor
    assert os.getsid(anchor) == pid
    return pid, anchor, sock, out


def wait_for(pid, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result, status = os.waitpid(pid, os.WNOHANG)
        if result:
            return status
        time.sleep(0.01)
    raise AssertionError(f'process {pid} did not exit')


def wait_adopted(pid):
    if sys.platform.startswith('linux'):
        return wait_for(pid)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return None
        time.sleep(0.01)
    raise AssertionError(f'process {pid} survived or became a zombie')


def test_natural(binary):
    pid, anchor, sock, out = generic_start(binary, ['/bin/sh', '-c', 'sleep 1 & echo $!; exit 0'])
    assert line(sock).startswith('spawn ')
    assert line(sock) == 'exit 0'
    data = b''
    while not data.endswith(b'\n'):
        assert select.select([out], [], [], 5)[0]
        data += os.read(out, 1)
    descendant = int(data)
    assert os.getpgid(descendant) == anchor
    assert os.waitpid(pid, os.WNOHANG) == (0, 0)
    status = wait_adopted(descendant)
    assert status is None or (os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0)
    status = wait_for(pid)
    assert os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0
    assert sock.recv(1) == b''
    assert os.read(out, 1) == b''
    sock.close()
    os.close(out)


def test_outer_death(binary, close, root_exits):
    command = 'sleep 30 & echo $!; ' + ('exit 0' if root_exits else 'wait')
    pid, anchor, sock, out = generic_start(binary, ['/bin/sh', '-c', command])
    assert line(sock).startswith('spawn ')
    if root_exits:
        assert line(sock) == 'exit 0'
    data = b''
    while not data.endswith(b'\n'):
        assert select.select([out], [], [], 5)[0]
        data += os.read(out, 1)
    descendant = int(data)
    assert os.getpgid(descendant) == anchor
    outsider = subprocess.Popen(['/bin/sleep', '30'], close_fds=True)
    assert os.getpgid(outsider.pid) == os.getpgrp()
    os.kill(pid, signal.SIGKILL)
    status = wait_for(pid)
    assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
    time.sleep(0.3)
    assert os.getpgid(anchor) == anchor
    assert os.getpgid(descendant) == anchor
    if close:
        sock.close()
    else:
        sock.sendall(b'K')
    status = wait_adopted(anchor)
    assert status is None or (os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL)
    assert outsider.poll() is None, 'parent group was signalled'
    outsider.terminate()
    outsider.wait(timeout=5)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            result, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            break
        if result == 0:
            time.sleep(0.01)
    else:
        raise AssertionError('descendants survived or became zombies')
    assert select.select([out], [], [], 5)[0]
    assert os.read(out, 1) == b''
    sock.close()
    os.close(out)


def main():
    if sys.platform.startswith('linux'):
        assert ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
    with tempfile.TemporaryDirectory() as temp:
        binary = str(Path(temp) / 'launcher')
        subprocess.run(['cc', '-std=c99', '-Wall', '-Wextra', '-Werror', '-O2', str(HERE / 'launcher.c'), '-o', binary], check=True)
        pid, anchor, sock, out = generic_start(binary, ['/bin/sh', '-c', 'read x; echo "$x"; echo err >&2; test ! -e /dev/fd/3'], b'input\n')
        assert line(sock).startswith('spawn ')
        assert line(sock) == 'exit 0 empty'
        output = b''
        while len(output) < len(b'input\nerr\n'):
            assert select.select([out], [], [], 5)[0]
            output += os.read(out, 10 - len(output))
        assert output == b'input\nerr\n'
        assert select.select([out], [], [], 5)[0], 'launcher retained output'
        assert os.read(out, 1) == b''
        assert os.WIFEXITED(wait_for(pid))
        sock.close()
        os.close(out)

        pid, anchor, sock, out = generic_start(binary, ['/bin/sh', '-c', 'exit 0'], close_stdin=True)
        spawn_line = line(sock)
        assert spawn_line.startswith('spawn '), spawn_line
        assert line(sock) == 'exit 0 empty'
        assert os.WIFEXITED(wait_for(pid))
        sock.close()
        os.close(out)

        test_natural(binary)

        pid, anchor, sock, out = generic_start(binary, ['/bin/sh', '-c', 'sleep 30 & wait'])
        assert line(sock).startswith('spawn ')
        finish(pid, sock, out, close=True)

        pid, anchor, sock, out = generic_start(binary, ['/bin/sh', '-c', 'kill -TERM $$'])
        assert line(sock).startswith('spawn ')
        assert line(sock) == 'signal 15 empty'
        assert os.WIFEXITED(wait_for(pid))
        sock.close()
        os.close(out)

        for root_exits in (False, True):
            test_outer_death(binary, close=False, root_exits=root_exits)
            test_outer_death(binary, close=True, root_exits=root_exits)

        test_anchor(binary, close=False)
        test_anchor(binary, close=True)

        pid, anchor, sock, out = generic_start(binary, ['/definitely-not-a-real-executable'])
        assert line(sock).startswith('exec-error ')
        assert line(sock) == 'exit 127 empty'
        assert os.WIFEXITED(wait_for(pid))
        sock.close()
        os.close(out)
        if sys.platform.startswith('linux'):
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    result, _ = os.waitpid(-1, os.WNOHANG)
                except ChildProcessError:
                    break
                if not result:
                    time.sleep(0.01)
            else:
                raise AssertionError('children survived or became zombies')
    print('ok')


if __name__ == '__main__':
    main()
