const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function buildWindowsDirectoryPin(destination, arch = process.arch) {
  if (process.platform !== 'win32') return;
  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-directory-pin-'));
  try {
    for (const source of ['binding.gyp', 'pin.cc']) fs.copyFileSync(path.join(__dirname, source), path.join(build, source));
    execFileSync(process.execPath, [require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--arch', arch], {
      cwd: build, windowsHide: true, stdio: 'inherit',
    });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(build, 'build', 'Release', 'directory_pin.node'), destination);
  } finally { fs.rmSync(build, { recursive: true, force: true }); }
}

module.exports = { buildWindowsDirectoryPin };
if (require.main === module) buildWindowsDirectoryPin(path.join(__dirname, '../../resources/tools/windows-directory-pin/directory_pin.node'));
