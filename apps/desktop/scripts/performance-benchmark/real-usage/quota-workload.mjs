import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Native pointer movement is confined to this driver. The product exposes only
// read-only coordinates of its own Tray; it never accepts native input commands.
const pointerScript = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class QuotaPointer {
 [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
 [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point p);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
 [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
 [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd,uint flags);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder value,int length);
 public static bool OnTray(int x,int y) {
  var root=GetAncestor(WindowFromPoint(new Point {X=x,Y=y}),2);
  var name=new StringBuilder(256);GetClassName(root,name,256);
  return name.ToString()=="Shell_TrayWnd" || name.ToString()=="Shell_SecondaryTrayWnd" || name.ToString()=="NotifyIconOverflowWindow" || name.ToString()=="TopLevelWindowForOverflowXamlIsland";
 }
}
'@
$original=New-Object QuotaPointer+Point
$captured=$false
$moved=$false
$last=New-Object QuotaPointer+Point
$overflowOwned=$false
$overflowButton=$null
function Find-OverflowButton {
 Add-Type -AssemblyName UIAutomationClient
 Add-Type -AssemblyName UIAutomationTypes
 $roots=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ClassNameProperty,'Shell_TrayWnd'))
 $matches=@()
 foreach($root in $roots){
  $shellProcess=Get-Process -Id $root.Current.ProcessId -ErrorAction Stop
  if($shellProcess.Path -ine (Join-Path $env:WINDIR 'explorer.exe')){continue}
  $buttons=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button))
  foreach($button in $buttons){$v=$button.Current
   if($v.AutomationId -eq 'SystemTrayIcon' -and $v.ClassName -eq 'SystemTray.NormalButton' -and $v.Name -in @('显示隐藏的图标','Show hidden icons') -and $v.IsEnabled -and !$v.IsOffscreen -and $v.ProcessId -eq $root.Current.ProcessId){$matches+=,$button}
  }
 }
 if($matches.Count -ne 1){throw 'system-overflow-button-not-unique'}
 return $matches[0]
}
function Test-OverflowVisible {
 $roots=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.OrCondition]::new([System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ClassNameProperty,'TopLevelWindowForOverflowXamlIsland'),[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ClassNameProperty,'NotifyIconOverflowWindow')))
 foreach($root in $roots){if(!$root.Current.IsOffscreen -and $root.Current.ProcessId -eq $overflowButton.Current.ProcessId){return $true}}
 return $false
}
function Restore-OwnedPointer {
 $current=New-Object QuotaPointer+Point
 if(!$captured){return 'not-moved'}
 if(![QuotaPointer]::GetCursorPos([ref]$current)){throw 'cursor-unavailable'}
 if($current.X -ne $last.X -or $current.Y -ne $last.Y){return 'user-position-preserved'}
 if($overflowOwned -and (Test-OverflowVisible)){$overflowButton.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()}
 if(!$moved){return 'not-moved'}
 if(![QuotaPointer]::SetCursorPos($original.X,$original.Y)){throw 'restore-failed'}
 return 'original-position-restored'
}
$dpi=[QuotaPointer]::SetThreadDpiAwarenessContext([IntPtr](-4))
try {
 if($dpi -eq [IntPtr]::Zero){throw 'dpi-context-unavailable'}
 while($null -ne ($line=[Console]::ReadLine())) {
  try {
   $request=$line|ConvertFrom-Json
   if($request.action -eq 'restore') {
    $policy=Restore-OwnedPointer
    $overflowClosed=(!$overflowOwned -or !(Test-OverflowVisible))
    $ownerMatched=$false
    try{$restoreOwner=Get-Process -Id ([int]$request.owner.pid) -ErrorAction Stop;$ownerMatched=($restoreOwner.Path -ieq [string]$request.owner.exe -and $restoreOwner.StartTime.ToUniversalTime().Ticks -eq ([DateTime]::Parse($request.owner.createdUtc).ToUniversalTime().Ticks))}catch{}
    $moved=$false
    $overflowOwned=$false
    [Console]::WriteLine((@{ok=$true;restored=$true;policy=$policy;overflowClosed=$overflowClosed;ownerMatched=$ownerMatched}|ConvertTo-Json -Compress))
    break
   }
   $owner=Get-Process -Id ([int]$request.owner.pid) -ErrorAction Stop
   if($owner.Path -ine [string]$request.owner.exe -or $owner.StartTime.ToUniversalTime().Ticks -ne ([DateTime]::Parse($request.owner.createdUtc).ToUniversalTime().Ticks)){throw 'owner-changed'}
   if(!$captured){if(![QuotaPointer]::GetCursorPos([ref]$original)){throw 'cursor-unavailable'};$captured=$true;$last.X=$original.X;$last.Y=$original.Y}
   if($request.action -eq 'overflow') {
    $current=New-Object QuotaPointer+Point
    if(![QuotaPointer]::GetCursorPos([ref]$current) -or $current.X -ne $last.X -or $current.Y -ne $last.Y){throw 'pointer-moved'}
    $overflowButton=Find-OverflowButton
    $already=Test-OverflowVisible
    if(!$already){$overflowButton.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke();$overflowOwned=$true}
    for($n=0;$n -lt 40 -and !(Test-OverflowVisible);$n++){Start-Sleep -Milliseconds 50}
    if(!(Test-OverflowVisible)){throw 'system-overflow-did-not-open'}
    [Console]::WriteLine((@{ok=$true;opened=$true;alreadyOpen=$already;owned=$overflowOwned}|ConvertTo-Json -Compress))
    continue
   }
   if($request.action -eq 'check') {
    $current=New-Object QuotaPointer+Point
    if(![QuotaPointer]::GetCursorPos([ref]$current) -or $current.X -ne $last.X -or $current.Y -ne $last.Y){throw 'pointer-moved'}
    [Console]::WriteLine('{"ok":true,"unchanged":true}')
    continue
   }
   if($request.action -ne 'move'){throw 'invalid-action'}
   $current=New-Object QuotaPointer+Point
   if(![QuotaPointer]::GetCursorPos([ref]$current) -or $current.X -ne $last.X -or $current.Y -ne $last.Y){throw 'pointer-moved'}
   $x=[int]$request.point.x;$y=[int]$request.point.y
   if([Math]::Abs($x) -ge 1000000 -or [Math]::Abs($y) -ge 1000000){throw 'coordinate-budget'}
   if(![QuotaPointer]::OnTray($x,$y)){throw 'owned-icon-not-on-exposed-tray'}
   if(![QuotaPointer]::SetCursorPos($x,$y)){throw 'move-failed'}
   $last.X=$x;$last.Y=$y
   $moved=$true
   [Console]::WriteLine('{"ok":true,"moved":true,"ownerMatched":true}')
  }catch{$reason=$_.Exception.Message;if($reason -notmatch '^(owned-icon-not-on-exposed-tray|pointer-moved|system-overflow-button-not-unique|system-overflow-did-not-open)$'){$reason='owned-pointer-operation-failed'};[Console]::WriteLine((@{ok=$false;reason=$reason}|ConvertTo-Json -Compress))}
 }
} finally {
 if($captured -and ($moved -or $overflowOwned)){try{[void](Restore-OwnedPointer)}catch{}}
 if($dpi -ne [IntPtr]::Zero){[void][QuotaPointer]::SetThreadDpiAwarenessContext($dpi)}
}
`;

export function createQuotaPointer(launch) {
  assert(process.platform === 'win32', 'owned-quota-pointer-windows-only');
  assert(
    Number.isSafeInteger(launch.pid) &&
      launch.pid === launch.processIdentity?.pid &&
      path.isAbsolute(launch.exe) &&
      Number.isFinite(Date.parse(launch.processIdentity.createdUtc)),
    'owned-quota-launch-invalid',
  );
  const owner = { pid: launch.pid, exe: launch.exe, createdUtc: launch.processIdentity.createdUtc };
  const child = spawn(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(pointerScript, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const lines = createInterface({ input: child.stdout });
  let pending,
    ended = false;
  const fail = () => {
    pending?.reject(Error('owned-pointer-helper-unavailable'));
    pending = null;
  };
  child.stderr.on('data', () => {});
  child.on('error', fail);
  child.stdin.on('error', fail);
  const exited = new Promise((resolve) =>
    child.once('close', () => {
      ended = true;
      fail();
      resolve();
    }),
  );
  lines.on('line', (line) => {
    const p = pending;
    if (!p) return;
    pending = null;
    try {
      assert(line.length < 1024);
      const result = JSON.parse(line.replace(/^\uFEFF/, ''));
      assert(result.ok, result.reason ?? 'owned-pointer-operation-failed');
      p.resolve(result);
    } catch (e) {
      p.reject(e);
    }
  });
  const request = (value) =>
    new Promise((resolve, reject) => {
      assert(!pending && !ended, 'owned-pointer-helper-not-idle');
      const timer = setTimeout(() => {
        fail();
        child.stdin.end();
      }, 10000);
      pending = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      child.stdin.write(JSON.stringify({ ...value, owner }) + '\n', (e) => {
        if (e) fail();
      });
    });
  return {
    move: (point) => request({ action: 'move', point }),
    check: () => request({ action: 'check' }),
    openOverflow: () => request({ action: 'overflow' }),
    async close() {
      try {
        return await request({ action: 'restore' });
      } finally {
        child.stdin.end();
        await Promise.race([exited, delay(3000)]);
        lines.close();
      }
    },
  };
}

export function validateQuotaSurface(value, expected) {
  assert(value?.located === true, value?.reason ?? 'owned-quota-surface-unavailable');
  for (const field of [
    'runId',
    'buildId',
    'scenarioId',
    'captureWindowId',
    'processInstanceId',
    'mainPid',
  ])
    assert(value[field] === expected[field], 'quota-surface-identity-mismatch');
  assert(value.enabled === true, 'owned-quota-disabled');
  const point = value.centerScreenPixels,
    rect = value.displayScreenPixels,
    bounds = value.boundsDip;
  assert(
    [
      point?.x,
      point?.y,
      rect?.x,
      rect?.y,
      rect?.width,
      rect?.height,
      bounds?.x,
      bounds?.y,
      bounds?.width,
      bounds?.height,
    ].every(Number.isFinite),
    'quota-surface-invalid-coordinate',
  );
  assert(
    bounds.width > 0 &&
      bounds.height > 0 &&
      rect.width > 0 &&
      rect.height > 0 &&
      point.x >= rect.x &&
      point.y >= rect.y &&
      point.x < rect.x + rect.width &&
      point.y < rect.y + rect.height,
    'owned-tray-empty-or-offscreen',
  );
  return value;
}
export function sameQuotaLocation(a, b) {
  return (
    JSON.stringify([a.boundsDip, a.centerScreenPixels, a.displayScreenPixels]) ===
    JSON.stringify([b.boundsDip, b.centerScreenPixels, b.displayScreenPixels])
  );
}
export function ownedQuotaPages(browser, mainPage) {
  const main = new URL(mainPage.url());
  return browser
    .contexts()
    .flatMap((c) => c.pages())
    .filter((p) => {
      if (p === mainPage || p.isClosed()) return false;
      try {
        const u = new URL(p.url());
        return (
          u.protocol === 'file:' &&
          u.pathname === main.pathname &&
          u.searchParams.has('quotaTray') &&
          u.hash === '#/quota-tray'
        );
      } catch {
        return false;
      }
    });
}

export class OwnedQuotaAttemptError extends Error {
  constructor(receipt, evidenceRef, cause) {
    super(receipt.reason ?? 'owned-quota-cleanup-unconfirmed', { cause });
    this.name = 'OwnedQuotaAttemptError';
    this.receipt = receipt;
    this.evidenceRef = evidenceRef;
  }
}

/** Only the known no-panel outcome, with fresh ownership and complete cleanup,
 * can become an observed failed auxiliary action. All other failures still stop. */
export async function observeOwnedQuotaAttempt(options) {
  try {
    return await exerciseOwnedQuota(options);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!(error instanceof OwnedQuotaAttemptError)) throw error;
    const r = error.receipt;
    if (r.reason !== 'owned-quota-hover-not-visible' || r.confirmed !== false ||
        r.refreshDispatched !== false || r.continuation?.confirmed !== true ||
        r.continuation.allOwnedPanelsHidden !== true ||
        !Number.isSafeInteger(r.continuation.panelCount) || r.continuation.panelCount < 0 || r.continuation.panelCount > 1 ||
        r.pointerRestored !== true || r.panelClosed !== true ||
        r.pointerCleanup?.policy !== 'original-position-restored' ||
        r.pointerCleanup?.ownerMatched !== true || r.pointerCleanup?.overflowClosed !== true)
      throw error;
    validateQuotaSurface(r.surface, options.expected);
    validateQuotaSurface(r.continuation.surface, options.expected);
    return { ...r, auxiliaryEvidenceRef: error.evidenceRef };
  }
}

/** Real OS hover -> real owned visible panel -> trusted browser click. SDK
 * events are independently required by the frozen-window exporter, not emitted here. */
export async function exerciseOwnedQuota({
  page,
  browser,
  launch,
  expected,
  save,
  signal,
  timeoutMs = 10000,
  locationTimeoutMs = 2000,
  pointerFactory = createQuotaPointer,
}) {
  const started = performance.now();
  let pointer,
    panel,
    receipt = {
      schemaVersion: 1,
      confirmed: false,
      refreshDispatched: false,
      pointerRestored: false,
      panelClosed: false,
      runId: expected.runId,
      buildId: expected.buildId,
      scenarioId: expected.scenarioId,
      captureWindowId: expected.captureWindowId,
      processInstanceId: expected.processInstanceId,
      mainPid: expected.mainPid,
      startedAtMs: started,
      clockDomain: 'driver:' + process.pid,
      boundary: 'owned-native-tray-hover-to-visible-panel-refresh-click',
      phase: 'initial-location',
      locationSamples: [],
    };
  const query = async (allowEmpty = false) => {
    signal?.throwIfAborted();
    const value = await page.evaluate(async (windowId) => {
      const api = window.electronAPI?.performanceTrace;
      if (typeof api?.quotaTraySurface !== 'function')
        return { located: false, reason: 'quota-surface-api-unavailable' };
      if (api.collectionWindowId?.() !== windowId)
        return { located: false, reason: 'quota-surface-window-changed' };
      const result = await api.quotaTraySurface(windowId);
      if (api.collectionWindowId?.() !== windowId)
        return { located: false, reason: 'quota-surface-window-changed' };
      return result;
    }, expected.captureWindowId);
    if (receipt.locationSamples.length < 48)
      receipt.locationSamples.push({
        phase: receipt.phase,
        elapsedMs: performance.now() - started,
        located: value?.located === true,
        boundsDip: value?.boundsDip,
        centerScreenPixels: value?.centerScreenPixels,
        displayScreenPixels: value?.displayScreenPixels,
      });
    if (allowEmpty && value?.located === false && value.reason === 'owned-tray-empty-or-offscreen')
      return value;
    return validateQuotaSurface(value, expected);
  };
  let failure, evidenceRef;
  try {
    assert(launch.pid === expected.mainPid, 'quota-launch-owner-mismatch');
    let before = await query(true),
      again = await query(true);
    assert(sameQuotaLocation(before, again), 'quota-tray-location-changed');
    receipt.surface = before;
    const prior = ownedQuotaPages(browser, page);
    assert(prior.length <= 1, 'ambiguous-owned-quota-page');
    if (prior[0])
      assert(
        await prior[0].evaluate(
          () => document.querySelector('.panel')?.getAttribute('data-visible') !== 'true',
        ),
        'owned-quota-panel-already-visible',
      );
    pointer = pointerFactory(launch);
    // Windows may report intermediate icon bounds while the overflow animates.
    // Require three identical samples separated in time before moving again;
    // every sample still validates the exact capture/process identity.
    const stableLocation = async () => {
      const deadline = performance.now() + locationTimeoutMs;
      let previous,
        identical = 0;
      while (performance.now() < deadline) {
        await pointer.check();
        const current = await query();
        identical = previous && sameQuotaLocation(previous, current) ? identical + 1 : 1;
        if (identical >= 3) return current;
        previous = current;
        await delay(75, undefined, { signal });
      }
      throw Error('quota-tray-location-unstable');
    };
    const expand = async () => {
      receipt.phase = 'overflow-open';
      receipt.overflow = await pointer.openOverflow();
      receipt.phase = 'overflow-location-stabilize';
      before = await stableLocation();
      receipt.surface = before;
    };
    const hover = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        receipt.phase = 'hover-location-check';
        await pointer.check();
        await pointer.move(before.centerScreenPixels);
        const after = await query();
        if (sameQuotaLocation(before, after)) return;
        receipt.phase = 'hover-location-stabilize';
        before = await stableLocation();
        receipt.surface = before;
      }
      throw Error('quota-tray-location-unstable');
    };
    if (before.located !== true) await expand();
    let exposed = true;
    try {
      await hover();
    } catch (error) {
      if (error.message !== 'owned-icon-not-on-exposed-tray') throw error;
      exposed = false;
    }
    const awaitPanel = async () => {
      receipt.phase = 'panel-visible-wait';
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        signal?.throwIfAborted();
        const pages = ownedQuotaPages(browser, page);
        assert(pages.length <= 1, 'ambiguous-owned-quota-page');
        panel = pages[0];
        if (
          panel &&
          (await panel.evaluate(
            () =>
              document.visibilityState === 'visible' &&
              document.querySelector('.panel')?.getAttribute('data-visible') === 'true',
          ))
        )
          return true;
        await delay(25, undefined, { signal });
      }
      return false;
    };
    if (!exposed || !(await awaitPanel())) {
      assert(!receipt.overflow, 'owned-quota-hover-not-visible');
      await expand();
      await hover();
      await awaitPanel();
    }
    assert(
      panel &&
        (await panel.evaluate(
          () =>
            document.visibilityState === 'visible' &&
            document.querySelector('.panel')?.getAttribute('data-visible') === 'true',
        )),
      'owned-quota-hover-not-visible',
    );
    receipt.phase = 'refresh-preflight';
    const last = await query();
    assert(sameQuotaLocation(before, last), 'quota-tray-location-changed');
    await pointer.check();
    const button = panel.locator('.panel[data-visible="true"] header button.refresh');
    assert((await button.count()) === 1, 'owned-quota-refresh-control-ambiguous');
    await button.evaluate((el) => {
      window.__quotaWorkloadTrustedClick = false;
      el.addEventListener(
        'click',
        (event) => {
          window.__quotaWorkloadTrustedClick = event.isTrusted;
        },
        { once: true },
      );
    });
    await button.click({ timeout: timeoutMs });
    assert(
      await panel.evaluate(() => window.__quotaWorkloadTrustedClick === true),
      'owned-quota-refresh-click-untrusted',
    );
    await query();
    receipt.refreshDispatched = true;
    receipt.phase = 'refresh-dispatched';
  } catch (error) {
    failure = error;
    receipt.reason = /^[a-z][a-z0-9-]{1,95}$/.test(error.message)
      ? error.message
      : 'owned-quota-action-failed';
  } finally {
    if (panel && !panel.isClosed())
      try {
        await panel.keyboard.press('Escape');
        await panel.waitForFunction(
          () => document.querySelector('.panel')?.getAttribute('data-visible') !== 'true',
          {},
          { timeout: timeoutMs },
        );
        receipt.panelClosed = true;
      } catch {
        receipt.panelClosed = false;
      }
    else receipt.panelClosed = true;
    if (pointer)
      try {
        receipt.pointerCleanup = await pointer.close();
        receipt.pointerRestored = receipt.pointerCleanup.restored === true;
      } catch {
        receipt.pointerRestored = false;
      }
    else receipt.pointerRestored = true;
    // Re-read the main capture and every owned panel after cleanup. This is
    // deliberately narrower than general error recovery or a successful refresh.
    if (receipt.reason === 'owned-quota-hover-not-visible' && !signal?.aborted &&
        receipt.refreshDispatched === false && receipt.pointerRestored && receipt.panelClosed &&
        receipt.pointerCleanup?.policy === 'original-position-restored' &&
        receipt.pointerCleanup?.ownerMatched === true && receipt.pointerCleanup?.overflowClosed === true) {
      receipt.continuation = { confirmed: false };
      try {
        assert(!page.isClosed(), 'quota-main-page-closed');
        const fresh = await query();
        const owned = ownedQuotaPages(browser, page);
        assert(owned.length <= 1, 'ambiguous-owned-quota-page');
        const hidden = await Promise.all(owned.map(p => p.evaluate(
          () => document.querySelector('.panel')?.getAttribute('data-visible') !== 'true',
        )));
        assert(hidden.every(v => v === true), 'owned-quota-panel-still-visible');
        signal?.throwIfAborted();
        receipt.continuation = { confirmed: true, surface: fresh,
          panelCount: owned.length, allOwnedPanelsHidden: true, observedAtMs: performance.now(),
          clockDomain: receipt.clockDomain, boundary: 'post-cleanup-owned-main-capture-and-all-quota-panels' };
      } catch {
        receipt.continuation.reason = 'owned-quota-continuation-unproven';
      }
    }
    receipt.endedAtMs = performance.now();
    receipt.durationMs = receipt.endedAtMs - started;
    receipt.confirmed =
      !failure && receipt.refreshDispatched && receipt.pointerRestored && receipt.panelClosed;
    evidenceRef = await save('quota-refresh-action', receipt);
  }
  if (!receipt.confirmed) throw new OwnedQuotaAttemptError(receipt, evidenceRef, failure);
  return receipt;
}
