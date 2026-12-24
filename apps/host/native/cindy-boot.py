#!/usr/bin/python3 -I
import os
import pathlib
import pwd
import re
import stat
import subprocess
import sys
import tempfile

REGION = "@REGION@"
BIN = pathlib.Path(__file__).resolve().parent
UNITS = pathlib.Path("/etc/systemd/system")
KEYS = pathlib.Path("/etc/credstore.encrypted")
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "SYSTEMD_PAGER": "cat"}


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def trusted(path):
    for entry in [path, *path.parents]:
        info = entry.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and
                (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)),
                f"Expected administrator-owned installation: {entry}")


def publish(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent) as tmp:
        os.fchmod(tmp.fileno(), mode)
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
        os.link(tmp.name, path)


def run(*args, **options):
    return subprocess.run(args, check=True, env=ENV, **options)


def check_unit(unit, installed):
    result = run("/usr/bin/systemctl", "show", unit.name,
                 "-p", "FragmentPath", "-p", "LoadState", "-p", "DropInPaths", "-p", "ActiveState",
                 stdout=subprocess.PIPE)
    info = dict(line.split("=", 1) for line in result.stdout.decode().splitlines())
    if not installed:
        require(info.get("LoadState") == "not-found" and info.get("ActiveState") == "inactive",
                "Another service already uses this name.")
    else:
        require(info.get("LoadState") == "loaded" and info.get("FragmentPath") == str(unit),
                "Unexpected service definition.")
        for entry in info["DropInPaths"].split():
            require(pathlib.Path(entry).parent == pathlib.Path("/usr/lib/systemd/system/service.d"),
                    "Unexpected unit override. Inspect the unit before continuing.")
            trusted(pathlib.Path(entry))


def setup(action, uid, flags):
    preview = action == "preview"
    require(os.getuid() == os.geteuid() and (preview or os.getuid() == 0) and uid > 0, "Run with sudo from a non-root account.")
    require(REGION in ("cn", "global"), "Use the packaged installer.")
    user = pwd.getpwuid(uid)
    require(user.pw_gid != 0 and re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_.-]*", user.pw_name), "Invalid service user.")
    require(re.fullmatch(r"[/ a-zA-Z0-9_.+-]+", str(BIN)), "Install under a stable path such as /opt/cindy-host.")
    name = f"cindy-host-{REGION}-{uid}"
    unit = UNITS / (name + ".service")
    credential = f"{name}-{user.pw_name}.key"
    key = KEYS / credential
    args = [str(BIN / "node"), str(BIN / "host.mjs"), "unattended"]
    load = f"LoadCredentialEncrypted={credential}:{key}"
    content = f"""[Unit]
Description=Cindy Host ({REGION}, unattended)
After=network.target

[Service]
Type=exec
User={user.pw_name}
WorkingDirectory=~
UMask=0077
{load}
ExecStart="{args[0]}" "{args[1]}" unattended serve
Restart=on-failure
RestartSec=60
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
""".encode()
    if preview:
        sys.stdout.buffer.write(content)
        return
    trusted(BIN / "cindy-boot")
    trusted(UNITS)
    installed = os.path.lexists(unit)
    if installed:
        trusted(unit)
        require(unit.read_bytes() == content, "A different installation owns this service. Refusing to change it.")
    if installed or action != "disable":
        check_unit(unit, installed)
    if action == "disable":
        if installed:
            run("/usr/bin/systemctl", "disable", "--now", unit.name)
            unit.unlink()
            run("/usr/bin/systemctl", "daemon-reload")
        print("Boot service disabled. Reopen Cindy to use your previous desktop history. Service data is preserved.")
        return
    trusted(BIN / "node")
    trusted(BIN / "host.mjs")
    KEYS.mkdir(mode=0o700, exist_ok=True)
    trusted(KEYS)
    if not os.path.lexists(key):
        require(action == "login" and not installed, "Use the login command first. Never replace a lost key on an existing installation.")
        sealed = run("/usr/bin/systemd-creds", "--name=" + credential, "encrypt", "-", "-",
                     input=os.urandom(32), stdout=subprocess.PIPE).stdout
        require(len(sealed) > 32, "No sealed credential returned.")
        publish(key, sealed, 0o600)
    trusted(key)
    require(key.is_file() and not key.stat().st_mode & 0o077, "Unsafe system credential.")
    if action == "login":
        require(not installed, "Disable the service before changing its sign-in.")
        print("Quit Cindy Desktop before setup. After enable, Desktop opens the service tasks. Previous desktop history remains separate.", flush=True)
        terminal = "--pty" if sys.stdin.isatty() and sys.stdout.isatty() else "--pipe"
        run("/usr/bin/systemd-run", "--wait", "--collect", terminal, "--quiet",
            "--uid=" + user.pw_name, "--property=WorkingDirectory=~", "--property=UMask=0077",
            "--property=" + load, "--", *args, "login", "--no-open", *flags)
        return
    if not installed:
        publish(unit, content, 0o644)
    starting = False
    try:
        run("/usr/bin/systemctl", "daemon-reload")
        check_unit(unit, True)
        starting = True
        run("/usr/bin/systemctl", "enable", "--now", unit.name)
    except (OSError, subprocess.CalledProcessError, SystemExit):
        if not installed and unit.read_bytes() == content:
            if starting:
                run("/usr/bin/systemctl", "disable", "--now", unit.name)
            unit.unlink()
            run("/usr/bin/systemctl", "daemon-reload")
        raise
    print("Boot service registered. Reopen the matching Cindy Desktop to use the same tasks. "
          "Check cindy-host unattended status before allowing access with cindy-host unattended remote enable.")


if __name__ == "__main__":
    require((len(sys.argv) == 2 and sys.argv[1] in {"enable", "disable", "preview"}) or
            (len(sys.argv) >= 2 and sys.argv[1] == "login" and
             all(re.fullmatch(r"--(method|org)=[^\s]+", arg) for arg in sys.argv[2:])),
            "Usage: sudo ./bin/cindy-boot login | enable | disable")
    os.umask(0o077)
    try:
        uid = os.getuid() if sys.argv[1] == "preview" else int(os.environ.get("SUDO_UID", "0"))
        setup(sys.argv[1], uid, sys.argv[2:])
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"Cindy boot service: {error}") from None
