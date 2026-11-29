// Temporary diagnostics for the Windows Host test job. This module is also
// registered as a loader hook so subprocesses started by tsx/esbuild are visible.
import { createHook } from 'node:async_hooks';
import { ChildProcess, execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { Server as HttpServer } from 'node:http';
import { createRequire, register } from 'node:module';
import { Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';

const resourceTypes = new Set(['PIPEWRAP', 'TCPWRAP', 'TCPSERVERWRAP', 'PROCESSWRAP']);
const visibleFlags = new Set([
  '--import', '--require', '--loader', '--input-type', '--eval', '--print', '--test', '--version',
  '--enable-source-maps', '--no-warnings', '--ping', '--headless', '--no-sandbox',
  '--user-data-dir', '--remote-debugging-port', '-e', '-p', '-r', '-c', '/c', '/d', '/s', '/k',
  '-noprofile', '-noninteractive', '-command', '-encodedcommand',
]);

function diagnosticPath(value, executable = false) {
  const file = value.replace(/^"(.*)"$/, '$1');
  if (file.length < 512 && !/[\r\n\t]/.test(file) &&
      (path.isAbsolute(file) || /^\.\.?[\\/]/.test(file)) &&
      (executable || /\.(?:exe|cmd|bat|ps1|[cm]?[jt]sx?|sh)$/i.test(file))) return file;
  return undefined;
}

function diagnosticArgs(args) {
  return args.slice(1).map((arg, index, rest) => {
    // Never emit scripts passed on the command line, environment, URLs or free text.
    if (/^(?:-e|-p|--eval|--print|-c|\/c|\/k|-command|-encodedcommand)$/i.test(rest[index - 1] ?? '')) return '<redacted>';
    if (arg === 'tsx' || /^--service=\d+\.\d+\.\d+$/.test(arg)) return arg;
    const flag = /^(--?[\w-]+|\/[a-z])(?:=.*)?$/i.exec(arg);
    if (flag && visibleFlags.has(flag[1].toLowerCase())) return arg === flag[1] ? arg : flag[1] + '=<redacted>';
    return diagnosticPath(arg) ?? '<redacted>';
  });
}

function line(report) {
  try { writeSync(2, '[host-ci-handles] ' + JSON.stringify(report) + '\n'); } catch { /* stderr may be closed */ }
}

function pipeLocations() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 20;
  try {
    // Only code locations are needed, including callers above Node's stream bootstrap.
    return new Error().stack?.split('\n').slice(3, 21)
      .map(frame => /(?:node:|file:\/\/\/|[A-Za-z]:[\\/]|\/)[^()\r\n]+:\d+:\d+/.exec(frame)?.[0])
      .filter(Boolean);
  } finally {
    Error.stackTraceLimit = limit;
  }
}

function trackResources({ onChildChange, servers = false } = {}) {
  const resources = new Map();
  const childStdio = new WeakMap();
  const children = [];
  const serverByObject = new WeakMap();
  const serverHistory = [];

  createHook({
    init(id, type, _parent, resource) {
      if (!resourceTypes.has(type)) return;
      const locations = type === 'PIPEWRAP' ? pipeLocations() : undefined;
      resources.set(id, { type, resource: new WeakRef(resource), locations });
    },
    destroy(id) { resources.delete(id); },
  }).enable();

  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const requestedStdio = options.stdio;
    const result = spawn.call(this, options);
    if (!this.pid) return result;
    const record = {
      spawnfile: diagnosticPath(this.spawnfile, true) ??
        (/^[\w.-]+$/.test(this.spawnfile) ? this.spawnfile : '<redacted>'),
      args: diagnosticArgs(this.spawnargs),
      pid: this.pid, exited: false, exitCode: null, signalCode: null, closed: false,
      stdio: typeof requestedStdio === 'string' ? requestedStdio : this.stdio.map((stream, fd) => {
        const value = requestedStdio?.[fd];
        return Number.isInteger(value) ? value : stream?._handle ? 'pipe' : value === 'inherit' ? 'inherit' : null;
      }),
    };
    children.push(record);
    for (const [fd, stream] of this.stdio.entries()) {
      if (stream?._handle) childStdio.set(stream._handle, { record, fd });
    }
    this.once('exit', (exitCode, signalCode) => {
      Object.assign(record, { exited: true, exitCode, signalCode });
      onChildChange?.(record);
    });
    this.once('close', () => {
      record.closed = true;
      onChildChange?.(record);
    });
    onChildChange?.(record);
    return result;
  };

  function observeServer(server, kind) {
    let record = serverByObject.get(server);
    if (!record) {
      record = { id: serverHistory.length + 1, kind, closed: false, server: new WeakRef(server) };
      serverHistory.push(record);
      serverByObject.set(server, record);
    }
    return record;
  }

  const netServerKind = server => server instanceof HttpServer ? 'http.Server' : 'net.Server';
  function observeEvents(prototype, kindOf) {
    const emit = prototype.emit;
    prototype.emit = function (event, ...args) {
      if (event === 'listening' || event === 'close' || event === 'connection') {
        const kind = kindOf(this);
        const record = observeServer(this, kind);
        record.closed = event === 'close';
        if (kind === 'WebSocketServer' && this._server) {
          record.transport = observeServer(this._server, netServerKind(this._server)).id;
        }
      }
      return emit.call(this, event, ...args);
    };
  }

  if (servers) {
    observeEvents(NetServer.prototype, netServerKind);
    const { WebSocketServer } = createRequire(import.meta.url)('ws');
    observeEvents(WebSocketServer.prototype, () => 'WebSocketServer');
  }

  function handles() {
    const owners = new Map(process._getActiveHandles().filter(owner => owner._handle)
      .map(owner => [owner._handle, owner]));
    const result = [];
    for (const [id, entry] of resources) {
      const resource = entry.resource.deref();
      if (!resource || resource.hasRef?.() === false) continue;
      const child = childStdio.get(resource);
      const ownerSymbol = Object.getOwnPropertySymbols(resource).find(key => key.description === 'owner_symbol');
      const owner = owners.get(resource) ?? (ownerSymbol && resource[ownerSymbol]);
      const server = owner && serverByObject.get(owner);
      const description = { id, type: entry.type, fd: Number.isInteger(resource.fd) ? resource.fd : undefined,
        locations: entry.locations };
      if (child) {
        Object.assign(description, { owner: 'childProcess', stdio: child.fd, child: child.record });
      } else if (owner?._isStdio || owner?.fd === 0) {
        Object.assign(description, { owner: 'stdio', stdio: owner.fd });
      } else if (server) {
        Object.assign(description, { owner: server.kind, server: server.id });
      } else if (owner?.constructor.name === 'Socket' || owner?.constructor.name === 'TLSSocket') {
        Object.assign(description, { owner: owner.constructor.name, localPort: owner.localPort, remotePort: owner.remotePort });
      } else {
        Object.assign(description, { owner: owner?.constructor?.name ?? 'unmatched' });
      }
      result.push(description);
    }
    return result;
  }

  return {
    children,
    snapshot() {
      // Inspect the loader and its esbuild worker too. Only handle metadata is emitted.
      function loop(report) {
        return { thread: report.header.threadId,
          uv: report.libuv.filter(handle => handle.is_referenced || ['pipe', 'process'].includes(handle.type))
            .map(({ type, fd, stdio, is_active: active, is_referenced: referenced, write_queue_size: writeQueueSize }) =>
              ({ type, fd, stdio, active, referenced, writeQueueSize })),
          workers: report.workers.map(loop) };
      }
      return {
        resourceTypes: process.getActiveResourcesInfo(), handles: handles(),
        requests: process._getActiveRequests().map(request => request.constructor.name),
        ...loop(process.report.getReport()),
        servers: serverHistory.map(({ server, ...record }) => {
          const value = server.deref();
          return { ...record, listening: value?.listening, clients: value?.clients?.size };
        }),
      };
    },
  };
}

function stillOpen(records) {
  return records.filter(record => !record.exited || !record.closed);
}

function loaderChildren(file) {
  const latest = new Map();
  try {
    for (const row of readFileSync(file, 'utf8').trimEnd().split('\n')) {
      try { const record = JSON.parse(row); latest.set(record.pid, record); } catch { /* writer may be appending */ }
    }
  } catch { /* a file that launched no loader subprocess has no records */ }
  return stillOpen([...latest.values()]);
}

export function initialize({ testFile, childrenFile, port }) {
  const tracker = trackResources({
    onChildChange(record) {
      try { appendFileSync(childrenFile, JSON.stringify(record) + '\n', { mode: 0o600 }); } catch { /* diagnostic only */ }
    },
  });
  port.on('message', async phase => {
    try {
      if (phase === 'stop-loader-esbuild') {
        const children = stillOpen(tracker.children);
        for (const child of children) {
          line({ testFile, pid: process.pid, scope: 'loader', phase: 'esbuild-before-stop', child });
        }
        await createRequire(import.meta.url)('esbuild').stop();
      }
      line({ testFile, pid: process.pid, scope: 'loader', phase,
        ...tracker.snapshot(), children: stillOpen(tracker.children) });
    } catch (error) {
      line({ testFile, pid: process.pid, scope: 'loader', phase, diagnosticError: error.name });
    }
  });
  port.unref();
}

function windowsProcessTree(roots) {
  // Look for descendants after the direct child exits, without reading command
  // lines or environments. This probe runs only after the main snapshot is taken.
  const script = '$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name; ' +
    '$parents = @(' + [...new Set(roots)].join(',') + '); $seen = @{}; ' +
    'for ($depth = 0; $depth -lt 8 -and $parents.Count -gt 0; $depth++) { ' +
    '$next = @($all | Where-Object { $_.ProcessId -ne $PID -and ' +
    '$parents -contains $_.ParentProcessId -and !$seen.ContainsKey($_.ProcessId) }); ' +
    '$next | ForEach-Object { $seen[$_.ProcessId] = $true }; ' +
    '$next | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress; ' +
    '$parents = @($next | ForEach-Object ProcessId) }';
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024, windowsHide: true })
      .trim().split(/\r?\n/).filter(Boolean).flatMap(row => JSON.parse(row));
  } catch (error) {
    return { error: typeof error.code === 'string' ? error.code : 'probe failed' };
  }
}

export async function installFileDiagnostics() {
  const { after } = await import('node:test');
  const testFile = path.relative(process.cwd(), process.argv[1] ?? '');
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-ci-handles-'));
  const childrenFile = path.join(root, 'loader.ndjson');
  const tracker = trackResources({ servers: true });
  const { port1, port2 } = new MessageChannel();
  register(import.meta.url, { data: { testFile, childrenFile, port: port2 }, transferList: [port2] });
  port1.unref();

  function report(phase) {
    const workers = loaderChildren(childrenFile);
    try {
      line({ testFile, pid: process.pid, scope: 'test', phase, ...tracker.snapshot(),
        children: stillOpen(tracker.children), loaderChildren: workers });
    } catch (error) {
      line({ testFile, pid: process.pid, phase, diagnosticError: error.name });
    }
    if (['stalled', 'after-loader-stop', 'after-test-esbuild-stop', 'after-stdin-close'].includes(phase)) {
      if (phase === 'stalled') port1.postMessage(phase);
      const roots = [process.pid, ...tracker.children.map(child => child.pid), ...workers.map(child => child.pid)];
      line({ testFile, pid: process.pid, phase: 'process-tree', at: phase, descendants: windowsProcessTree(roots) });
    }
  }

  after(() => {
    report('file-end');
    // real-wait: sample only a process that is still alive after all test cleanup.
    setTimeout(() => {
      report('stalled');
      if (path.basename(testFile) !== 'companion-runtime.test.mjs') return;
      port1.postMessage('stop-loader-esbuild');
      setTimeout(async () => {
        report('after-loader-stop');
        line({ testFile, pid: process.pid, phase: 'stop-test-esbuild' });
        await createRequire(import.meta.url)('esbuild').stop();
        setTimeout(() => {
          report('after-test-esbuild-stop');
          const input = process.stdin;
          if (!input.destroyed) {
            line({ testFile, pid: process.pid, phase: 'close-unused-stdin', flowing: input.readableFlowing });
            input.once('close', () => line({ testFile, pid: process.pid, phase: 'stdin-closed' }));
            input.destroy();
          }
          setTimeout(() => report('after-stdin-close'), 6_000).unref();
        }, 6_000).unref();
      }, 6_000).unref();
    }, 45_000).unref();
  });
  process.once('beforeExit', exitCode => line({ testFile, pid: process.pid, phase: 'before-exit', exitCode }));
  process.once('exit', () => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* CI scratch */ }
  });
}
