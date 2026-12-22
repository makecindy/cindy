import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { sharp } from './engine.mjs';
import { listWindows, openCuaGuard, openWindow } from './windows.mjs';

test('rejects malformed bindings before creating a native worker', async () => {
  await assert.rejects(openWindow('1-2-3\nclick 1 2'), /WINDOW_INVALID_ID/);
  await assert.rejects(openWindow(42), /WINDOW_INVALID_ID/);
});

if (process.platform === 'win32') {
  test('captures only the bound client and stops on resize', { timeout: 15000 }, async t => {
    const title = 'CindyTest-' + crypto.randomUUID();
    const app = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      Add-Type -WarningAction SilentlyContinue -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
      using System.Windows.Forms;
      public class BackgroundFixture : Form {
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams {
          get {
            var p = base.CreateParams;
            p.ExStyle |= 0x08000000;
            return p;
          }
        }
      }
'@
      $form = [BackgroundFixture]::new()
      $form.Text = '${title}'
      $form.StartPosition = 'Manual'
      $form.Location = [Drawing.Point]::new(-20000,-20000)
      $form.ShowInTaskbar = $false
      $form.BackColor = [Drawing.Color]::Red
      $form.Add_Shown({ [Console]::WriteLine('ready') })
      $form.Add_Activated({ [Console]::WriteLine('activated') })
      $button = [Windows.Forms.Button]::new()
      $button.FlatStyle = 'System'
      $button.Location = [Drawing.Point]::new(40,40)
      $button.Size = [Drawing.Size]::new(120,80)
      $button.Add_MouseCaptureChanged({ [Console]::WriteLine('capture') })
      $button.Add_Click({
        $form.Width += 20
        [Console]::WriteLine('clicked')
      })
      $form.Controls.Add($button)
      [Windows.Forms.Application]::Run($form)
    `], { windowsHide: true });
    t.after(() => app.kill());
    const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, 'ready');
    const match = (await listWindows()).find(entry => entry.title === title);
    assert.ok(match);
    const guard = await openCuaGuard(match.id);
    t.after(() => guard.close());
    assert.equal(await guard.check(), false);
    assert.equal(await guard.nativeButtonCount(), 1);
    assert.equal(guard.click, undefined);
    assert.equal(guard.capture, undefined);
    await assert.rejects(guard.verifyDriver('1\nclick 1 2'), /WINDOW_DRIVER_IDENTITY/);
    await assert.rejects(guard.verifyDriver(0), /WINDOW_DRIVER_IDENTITY/);
    const mismatched = await openCuaGuard(match.id);
    t.after(() => mismatched.close());
    await assert.rejects(mismatched.verifyDriver(process.pid), /WINDOW_DRIVER_IDENTITY/);
    await assert.rejects(openWindow(match.id.replace(/-\d+$/, '-0')), /WINDOW_LOST/);
    const unsupported = await openWindow(match.id);
    t.after(() => unsupported.close());
    await unsupported.capture();
    await assert.rejects(unsupported.click(15, 15), /WINDOW_UNSUPPORTED_CONTROL/);
    const target = await openWindow(match.id);
    t.after(() => target.close());
    const image = await target.capture();
    const pixel = await sharp(image).extract({ left: 15, top: 15, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.deepEqual([...pixel], [255, 0, 0]);
    await assert.rejects(target.click(-1, 0), /WINDOW_INVALID_POINT/);
    await target.click(90, 75);
    assert.equal((await lines.next()).value, 'clicked');
    await assert.rejects(target.capture(), /WINDOW_RESIZED/);
    await assert.rejects(guard.check(), /WINDOW_RESIZED/);
  });
}
