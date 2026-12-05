"""Stage the official installer and publish each region's entry points last.

`published-version` names the newest mirrored release and drives manual updates.
`auto-update-version` drives Cindy's background updates; `--promote` advances it
only after the public install test passed and the release has been public for a
full soak period.
"""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
from urllib.error import HTTPError
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PREFIX = "cindy/dependencies/cua-driver"
AGENT = {"User-Agent": "Cindy-CuaDriver-mirror"}
AUTO_UPDATE = "auto-update-version"
SOAK = timedelta(hours=24)
ENTRY_HEADERS = {"Cache-Control": "no-cache", "Content-Type": "text/plain; charset=utf-8"}


def fetch(url):
    headers = dict(AGENT)
    token = os.environ.get("GH_TOKEN")
    # Only the GitHub API sees the workflow token; CDN and download hosts do not.
    if token and url.startswith("https://api.github.com/"):
        headers["Authorization"] = f"Bearer {token}"
    return urlopen(Request(url, headers=headers), timeout=120)


def read(url):
    with fetch(url) as response:
        return response.read()


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def stage(repo, version, dest):
    tag = f"cua-driver-rs-v{version}"
    release = json.loads(read(f"https://api.github.com/repos/{repo}/releases/tags/{tag}"))
    if release["tag_name"] != tag or release["draft"]:
        raise ValueError("Expected a published exact release")
    assets = {item["name"]: item for item in release["assets"]}
    platforms = ["darwin-universal.tar.gz", "linux-x86_64-binary.tar.gz", "linux-arm64-binary.tar.gz",
                 "windows-x86_64.zip", "windows-arm64.zip"]
    archives = [f"cua-driver-rs-{version}-{platform}" for platform in platforms]
    signed = archives + ["install.sh", "_install-rust.sh", "install.ps1", "SHA256SUMS"]
    for name in signed + [n + ".sigstore.json" for n in signed] + ["checksums.txt"]:
        asset = assets[name]
        expected_url = f"https://github.com/{repo}/releases/download/{tag}/{name}"
        if asset["browser_download_url"] != expected_url or not re.fullmatch(r"sha256:[0-9a-f]{64}", asset["digest"]):
            raise ValueError(f"Invalid release metadata for {name}")
        path = dest / name
        with fetch(expected_url) as response, path.open("wb") as output:
            shutil.copyfileobj(response, output)
        if path.stat().st_size != asset["size"] or "sha256:" + sha256(path) != asset["digest"]:
            raise ValueError(f"Release digest mismatch: {name}")

    checksums = {}
    for line in (dest / "SHA256SUMS").read_text().splitlines():
        if line.strip():
            digest, filename = line.split()
            checksums[filename.lstrip("*")] = digest
    for name in archives + ["install.sh", "_install-rust.sh", "install.ps1"]:
        if sha256(dest / name) != checksums[name]:
            raise ValueError(f"Archive checksum mismatch: {name}")

    commit = json.loads(read(f"https://api.github.com/repos/{repo}/commits/{tag}"))["sha"]
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Invalid upstream commit")
    for name, path in {
        "_install-common.sh": "libs/cua-driver/scripts/_install-common.sh",
        "_install-common.psm1": "libs/cua-driver/scripts/_install-common.psm1",
        "LICENSE.md": "LICENSE.md",
        "THIRD_PARTY_NOTICES.md": "libs/cua-driver/rust/THIRD_PARTY_NOTICES.md",
    }.items():
        (dest / name).write_bytes(read(f"https://raw.githubusercontent.com/{repo}/{commit}/{path}"))
    return tag


def entry_points(repo, version, base):
    scripts = {}
    for name in ("install.sh", "install.ps1"):
        template = (HERE / name).read_text()
        scripts[name] = template.replace("@BASE@", base).replace("@VERSION@", version).replace("@SOURCE@", repo).encode()
    return {**scripts, "published-version": (version + "\n").encode()}


def cache_directives(response):
    return {item.strip().lower() for item in response.headers.get("Cache-Control", "").split(",")}


def entries_match(base, entries):
    for name, expected in entries.items():
        try:
            with fetch(f"{base}/{name}") as response:
                if response.read() != expected or "no-cache" not in cache_directives(response):
                    return False
        except HTTPError as error:
            if error.code == 404:
                return False
            raise
    return True


def served_text(base, name):
    try:
        with fetch(f"{base}/{name}") as response:
            return response.read().decode().strip()
    except HTTPError as error:
        if error.code == 404:
            return None
        raise


def auto_update_due(repo, version, targets):
    """Whether background updates should move to `version` once it passes the install test."""
    if os.environ.get("AUTO_UPDATE_HOLD", "").strip():
        print("Background updates are on hold; auto-update-version stays unchanged", flush=True)
        return False
    if all(served_text(base, AUTO_UPDATE) == version for base in targets.values()):
        return False
    tag = f"cua-driver-rs-v{version}"
    release = json.loads(read(f"https://api.github.com/repos/{repo}/releases/tags/{tag}"))
    published = datetime.fromisoformat(release["published_at"].replace("Z", "+00:00"))
    age = datetime.now(timezone.utc) - published
    if age < SOAK:
        print(f"{version} has been public for {age}; background updates wait {SOAK}", flush=True)
        return False
    return True


def open_buckets(targets):
    import oss2
    env = os.environ
    auth = oss2.StsAuth(env["KEY_ID"], env["KEY_SECRET"], env["TOKEN"], auth_version=oss2.AUTH_VERSION_4)
    buckets = {}
    for area in targets:
        region = env[f"{area}_REGION"]
        buckets[area] = oss2.Bucket(auth, f"https://oss-{region}.aliyuncs.com", env[f"{area}_BUCKET"], region=region)
    return buckets


def promote(repo, version, expected, targets):
    """Point background updates at the release the install test just verified."""
    if version != expected:
        print(f"Upstream moved from {expected} to {version} during the install test; not promoting", flush=True)
        return
    published = {"published-version": (version + "\n").encode()}
    if not all(entries_match(base, published) for base in targets.values()):
        raise ValueError(f"The mirror no longer serves {version}; not promoting")
    if not auto_update_due(repo, version, targets):
        return
    entry = {AUTO_UPDATE: (version + "\n").encode()}
    buckets = open_buckets(targets)
    for area, base in targets.items():
        buckets[area].put_object(f"{PREFIX}/{AUTO_UPDATE}", entry[AUTO_UPDATE],
                                 headers={**ENTRY_HEADERS, "x-oss-meta-source": repo})
        if not entries_match(base, entry):
            raise ValueError(f"Public auto-update entry mismatch: {area}")
        print(f"{area}: background updates now target {version}", flush=True)


def publish(bucket, base, tag, dest):
    import oss2
    for path in sorted(dest.iterdir()):
        relative = f"releases/download/{tag}/{path.name}"
        digest = sha256(path)
        headers = {"x-oss-forbid-overwrite": "true", "Cache-Control": "public, max-age=31536000, immutable",
                   "x-oss-meta-sha256": digest}
        try:
            with path.open("rb") as stream:
                bucket.put_object(f"{PREFIX}/{relative}", stream, headers=headers)
        except oss2.exceptions.ServerError as error:
            if error.code != "FileAlreadyExists":
                raise
        # Verify bytes from the public route, including when a retry found an
        # existing immutable object. A CDN need not forward OSS custom metadata.
        with fetch(f"{base}/{relative}") as response:
            if not {"immutable", "max-age=31536000"} <= cache_directives(response):
                raise ValueError(f"Published cache policy mismatch: {relative}")
            if hashlib.file_digest(response, "sha256").hexdigest() != digest:
                raise ValueError(f"Published asset conflict: {relative}")


def main():
    repo = os.environ.get("CUA_SOURCE_REPOSITORY") or "trycua/cua"
    if not re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+", repo):
        raise ValueError("Invalid source repository")
    version = read(f"https://raw.githubusercontent.com/{repo}/main/.github/release-state/cua-driver-rs-published-version").decode().strip()
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Invalid published version")
    targets = {}
    for area, manifest in [("CN", "endpoint.json"), ("GLOBAL", "endpoint.global.json")]:
        cdn = json.loads((ROOT / "config" / manifest).read_text())["cdnBaseUrl"].rstrip("/")
        targets[area] = f"{cdn}/dependencies/cua-driver"
    args = sys.argv[1:]
    if args[:1] == ["--promote"]:
        if len(args) != 2 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", args[1]):
            raise ValueError("--promote needs the version the install test verified")
        promote(repo, version, args[1], targets)
        return
    served = os.environ.get("GITHUB_EVENT_NAME") == "schedule" and all(
        entries_match(base, entry_points(repo, version, base)) for base in targets.values())
    if served:
        print(f"Both regions already serve {repo} {version}", flush=True)
    else:
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp)
            tag = stage(repo, version, dest)
            print(f"Verified {len(list(dest.iterdir()))} files from {repo} {tag}", flush=True)
            if args == ["--verify-only"]:
                return
            buckets = open_buckets(targets)
            for area, base in targets.items():
                publish(buckets[area], base, tag, dest)
            for area, base in targets.items():
                entries = entry_points(repo, version, base)
                for name, body in entries.items():
                    buckets[area].put_object(f"{PREFIX}/{name}", body, headers={**ENTRY_HEADERS, "x-oss-meta-source": repo})
                if not entries_match(base, entries):
                    raise ValueError(f"Public entry point mismatch: {area}")
                print(f"{area}: published {base}/published-version", flush=True)
    # A newly published release is tested right away; background updates follow
    # once a later run finds the soak period over and the install test passes again.
    try:
        due = auto_update_due(repo, version, targets)
    except Exception as err:
        if served:
            raise
        # The release is already public; its install test must still run. Promotion waits for a later run.
        print(f"::warning::Could not check auto-update promotion: {err}", flush=True)
        due = False
    if "GITHUB_OUTPUT" in os.environ and (due or not served):
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print(f"version={version}", file=output)
            print(f"promote={'true' if due else 'false'}", file=output)


if __name__ == "__main__":
    main()
