// The TCP listener is created by the remote relay rather than sshd's
// GatewayPorts-sensitive TCP forwarding. The SSH forward uses a private
// Unix socket, reachable only by processes running as the remote account.
export const openSshReverseRelay = String.raw`
import asyncio
import os
import signal
import sys

socket_path, requested_port = sys.argv[1:3]
lease_seconds = float(sys.argv[3]) if len(sys.argv) > 3 else 30
allowed_sources = {"127.0.0.1", "::1", "::ffff:127.0.0.1"}

async def copy(reader, writer):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()
    if writer.can_write_eof():
        writer.write_eof()

async def relay(reader, writer):
    upstream = None
    try:
        peer = writer.get_extra_info("peername")
        if not peer or peer[0] not in allowed_sources:
            return
        upstream_reader, upstream = await asyncio.open_unix_connection(socket_path)
        async with asyncio.TaskGroup() as copies:
            copies.create_task(copy(reader, upstream))
            copies.create_task(copy(upstream_reader, writer))
    except (OSError, ExceptionGroup):
        pass
    finally:
        if upstream is not None:
            upstream.close()
        writer.close()

async def main():
    listener = await asyncio.start_server(relay, "127.0.0.1", int(requested_port))
    async with listener:
        print(listener.sockets[0].getsockname()[1], flush=True)
        stopped = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, stopped.set)
            except (NotImplementedError, RuntimeError):
                pass
        lease = loop.call_later(lease_seconds, stopped.set)
        def heartbeat():
            nonlocal lease
            if not os.read(0, 65536):
                stopped.set()
                return
            lease.cancel()
            lease = loop.call_later(lease_seconds, stopped.set)
        loop.add_reader(0, heartbeat)
        try:
            await stopped.wait()
        finally:
            lease.cancel()
            loop.remove_reader(0)

try:
    asyncio.run(main())
finally:
    try:
        os.unlink(socket_path)
    except FileNotFoundError:
        pass
    try:
        os.rmdir(os.path.dirname(socket_path))
    except OSError:
        pass
`;
