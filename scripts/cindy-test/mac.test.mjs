import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openWindow } from "./mac.mjs";

const id = "19-1234-1666666666666-1-1";
const frame =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function fixture(reply) {
  const commands = [];
  let closed = false;
  return {
    commands,
    connect: async () => ({
      send(command) {
        if (closed) throw new Error("WINDOW_CLOSED");
        commands.push(command);
        return reply(command);
      },
      close() {
        closed = true;
      },
    }),
  };
}

test("拒绝伪造的窗口标识和额外命令", async () => {
  for (const input of [id + "\nclick 1 1", "1-2-3", {}, 42]) {
    await assert.rejects(openWindow(input), /WINDOW_INVALID_ID/);
  }
});

test("绑定后只向指定窗口发送有效坐标并读取尺寸相符的截图", async () => {
  const { commands, connect } = fixture((cmd) =>
    cmd === "capture" ? frame : "OK",
  );
  const target = await openWindow(id, connect);
  assert.deepEqual(await target.capture(), Buffer.from(frame, "base64"));
  for (const value of ["0", -1, 1, 0.5, NaN]) {
    await assert.rejects(target.click(0, value), /WINDOW_INVALID_POINT/);
  }
  await target.click(0, 0);
  await target.close();
  await assert.rejects(target.capture(), /WINDOW_CLOSED/);
  assert.deepEqual(commands, ["bind " + id, "capture", "click 0 0"]);
});

test("窗口转到前台、权限失效或未命中标准按钮后停止输入", async () => {
  for (const error of [
    "WINDOW_FOREGROUND",
    "MAC_PERMISSION_REQUIRED",
    "MAC_BUTTON_REQUIRED",
  ]) {
    const { connect } = fixture((cmd) => {
      if (cmd.startsWith("click")) throw new Error(error);
      return "OK";
    });
    const target = await openWindow(id, connect);
    await assert.rejects(target.click(0, 0), { message: error });
    await assert.rejects(target.click(0, 0), /WINDOW_CLOSED/);
  }
});

test("窗口尺寸不匹配时拒绝下一次点击", async () => {
  const { connect } = fixture((cmd) => (cmd === "capture" ? frame : "OK"));
  const target = await openWindow("19-1234-1666666666666-2-2", connect);
  await assert.rejects(target.capture(), /WINDOW_INVALID_FRAME/);
  await assert.rejects(target.click(0, 0), /WINDOW_CLOSED/);
});

if (process.platform === "darwin") {
  test("Swift 单窗口驱动通过本机 SDK 类型检查", async () => {
    await promisify(execFile)("/usr/bin/swiftc", [
      "-typecheck",
      fileURLToPath(new URL("./mac.swift", import.meta.url)),
    ]);
  });
}
