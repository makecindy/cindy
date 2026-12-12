const fs = require("node:fs");
const { isMainThread } = require("node:worker_threads");

function discardLog(logPath, fsImpl, fd = null) {
  try {
    if (fd !== null) fsImpl.ftruncateSync(fd, 0);
    else fsImpl.truncateSync(logPath, 0);
  } catch {
  }
  try {
    fsImpl.unlinkSync(logPath);
  } catch {
  }
}

function writeAll(fd, chunk, fsImpl) {
  const bytes = Buffer.from(chunk);
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsImpl.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!(written > 0)) throw new Error("short write");
    offset += written;
  }
}

function installTee({ logPath, streams, fsImpl = fs, onExit }) {
  let fd = null;
  try {
    fd = fsImpl.openSync(logPath, "a", 0o600);
  } catch {
    discardLog(logPath, fsImpl);
    return;
  }
  let broken = false;
  for (const stream of streams) {
    const write = stream.write;
    stream.write = function teeWrite(chunk, ...rest) {
      if (!broken) {
        try {
          writeAll(fd, chunk, fsImpl);
        } catch {
          broken = true;
          discardLog(logPath, fsImpl, fd);
        }
      }
      return write.call(stream, chunk, ...rest);
    };
  }
  onExit?.(() => {
    try {
      fsImpl.closeSync(fd);
    } catch {
    }
  });
}

module.exports = { installTee };

const logPath = process.env.CINDY_METRO_LOG_PATH;

function watchProjectDirectory(projectDir) {
  const original = fs.statSync(".", { bigint: true });
  function check() {
    try {
      const current = fs.statSync(projectDir, { bigint: true });
      if (original.dev === current.dev && original.ino === current.ino) return;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return;
    }
    process.exit(0);
  }
  check();
  setInterval(check, 5000).unref();
}

if (isMainThread && !process.send && process.argv[2] === "start") {
  if (process.env.CINDY_METRO_PROJECT_DIR) {
    watchProjectDirectory(process.env.CINDY_METRO_PROJECT_DIR);
  }
  if (logPath) {
    installTee({
      logPath,
      streams: [process.stdout, process.stderr],
      onExit: (callback) => process.once("exit", callback),
    });
  }
}
