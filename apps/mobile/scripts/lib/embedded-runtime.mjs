import { spawnSync } from 'node:child_process';

export function normalizeFingerprintHash(raw, { source } = {}) {
  const value = String(raw ?? '').trim();
  if (!/^[0-9a-f]{40}$/i.test(value)) {
    const shown = JSON.stringify(String(raw ?? '')).slice(0, 80);
    throw new Error(
      `从${source ?? '构建产物'}读到的 runtimeVersion 不是合法 fingerprint(期望 40 位十六进制,实际 ${shown})`,
    );
  }
  return value.toLowerCase();
}

export function pickIpaFingerprintEntry(entryNames) {
  const re = /(^|\/)EXUpdates\.bundle\/(Contents\/Resources\/)?fingerprint$/;
  const hits = (entryNames ?? []).filter((name) => re.test(name))
    .sort((a, b) => a.split('/').length - b.split('/').length);
  if (hits.length === 0) {
    throw new Error('.ipa 内未找到 EXUpdates.bundle/fingerprint(该包可能不是 fingerprint 运行时策略构建的)');
  }
  return hits[0];
}

function spawnZipTool(unzipArgs, tarArgs, maxBuffer) {
  let r = spawnSync('unzip', unzipArgs, { encoding: 'utf8', maxBuffer });
  if (r.error?.code === 'ENOENT') {
    r = spawnSync('tar', tarArgs, { encoding: 'utf8', maxBuffer });
    if (r.error?.code === 'ENOENT') {
      throw new Error('未找到 unzip 也未找到 tar(读构建产物内嵌 fingerprint 需要其一;macOS 自带 unzip,Windows 10+ 自带 tar)');
    }
  }
  return r;
}

function unzipEntryText(zipPath, entry) {
  const r = spawnZipTool(['-p', zipPath, entry], ['-xOf', zipPath, entry], 8 * 1024 * 1024);
  if (r.status !== 0) throw new Error(`读取 zip 条目失败(${zipPath} :: ${entry}):${r.stderr || `exit ${r.status}`}`);
  return r.stdout ?? '';
}

function listZipEntries(zipPath) {
  const r = spawnZipTool(['-Z1', zipPath], ['-tf', zipPath], 32 * 1024 * 1024);
  if (r.status !== 0) throw new Error(`列出 zip 条目失败(${zipPath},可能是产物损坏 / 截断 / 非 zip):${r.stderr || `exit ${r.status}`}`);
  const entries = (r.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error(`产物内无任何条目(${zipPath}),疑似空包 / 截断:无法读取内嵌 fingerprint`);
  return entries;
}

export function readEmbeddedRuntimeVersionFromApk(apkPath) {
  const text = unzipEntryText(apkPath, 'assets/fingerprint');
  return normalizeFingerprintHash(text, { source: `APK 内嵌 assets/fingerprint(${apkPath})` });
}

export function readEmbeddedRuntimeVersionFromAab(aabPath) {
  const text = unzipEntryText(aabPath, 'base/assets/fingerprint');
  return normalizeFingerprintHash(text, { source: `AAB 内嵌 base/assets/fingerprint(${aabPath})` });
}

export function readEmbeddedRuntimeVersionFromIpa(ipaPath) {
  const entry = pickIpaFingerprintEntry(listZipEntries(ipaPath));
  const text = unzipEntryText(ipaPath, entry);
  return normalizeFingerprintHash(text, { source: `IPA 内嵌 ${entry}(${ipaPath})` });
}
