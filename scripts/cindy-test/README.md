# CindyTest 开发接续

普通 Terra 负责识别可见目标和验收终点。Windows 在操作中持续采集绑定窗口，OpenCV 跟踪目标，虚拟手柄控制短距离移动。失焦时停止。手柄路径要求前台，不能自动绕障或寻找画面外的地点。

## 换到另一台 Windows 开发机

在仓库根目录使用 PowerShell。先确认当地环境允许使用虚拟手柄，准备兼容的 Xbox 360 虚拟手柄驱动与 Python 3.11。安装 vgamepad 时可能出现驱动安装提示，需要用户自行决定是否允许。

```powershell
git fetch origin cindytest
git switch --track origin/cindytest
pnpm install --frozen-lockfile
py -3.11 -m venv artifacts/cindy-test/gamepad-env
artifacts/cindy-test/gamepad-env/Scripts/python.exe -m pip install -r scripts/cindy-test/requirements-gamepad.txt
pnpm dev:desktop
```

已有本地分支时使用 `git switch cindytest`。仓库不携带账号、模型授权、设备标识、虚拟环境或测试录像。确认新机器已能使用提供 GPT-6.1 Terra 的共享供应商，在 CindyTest 中选用该分享的执行模型。手柄任务自动解析同一分享的 Terra。

## 从对话恢复示例

让 Cindy 读取 [两个用例](examples/heartopia.json)，先用 `list_test_cases` 检查重名，再将需要的对象逐个传给 `save_test_case`。使用返回的新 ID。保存不会自动操作游戏。

1. 进入小镇后选择与当前场景匹配的用例。雪地用例要求左前方有可直达的蓝花灌木。广场用例要求能看见宠物店的门和完整路径。
2. 用户明确同意前台操作后，保持游戏在前台。用 `run_test_case` 传入用例 ID 和 `foreground: true`。画面会发送给执行模型。不要代点授权。
3. 核对前后画面、动作次数、总耗时、模型耗时和停止原因。上次雪地实测因失焦在移动前中止，应从这一步继续。回放结果与真实游戏分开统计。

## 本地验证

```powershell
node --test (Get-ChildItem scripts/cindy-test -Filter '*.test.mjs').FullName
artifacts/cindy-test/gamepad-env/Scripts/python.exe -B -m unittest discover -s scripts/cindy-test -p 'gamepad_test.py'
artifacts/cindy-test/gamepad-env/Scripts/python.exe -B -m unittest discover -s scripts/cindy-test -p 'target_tracker_test.py'
```

可选的 WebRTC 实验使用独立的 `requirements-rtc.txt`。该通道已做本地回环验证，尚未接通共享 Terra 的实时视频服务。普通手柄测试无需安装它。
