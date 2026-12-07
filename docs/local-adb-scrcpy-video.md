# 本机 ADB USB 实时视频与任务录制（Scrcpy）

本文说明本机 ADB USB 设备如何使用 Scrcpy 提供实时视频，以及任务录制所需的服务端组件。

此集成仅作用于 `connection_type == "adb_usb"` 的设备。Portal、ADB Bridge、Browser USB、HDC Bridge 和 iOS Bridge 继续使用各自现有的视频提供方式和 WebSocket 路径。

## 固定服务端版本

当前后端要求 Scrcpy Server **4.0**，客户端与服务端版本必须完全一致。

从 Genymobile 官方发布页面下载：

https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0

保存为：

```text
backend/assets/scrcpy-server-v4.0
```

如果目录不存在，请先创建。也可以在启动后端前，将环境变量 `SCRCPY_SERVER_PATH` 设置为下载文件的绝对路径。

不要使用其他 Scrcpy 版本的 Server JAR。

## Windows PowerShell 安装

在仓库根目录执行：

```powershell
New-Item -ItemType Directory -Force .\backend\assets | Out-Null
Invoke-WebRequest -Uri "https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0" -OutFile ".\backend\assets\scrcpy-server-v4.0"
Get-Item .\backend\assets\scrcpy-server-v4.0
```

安装后端依赖并重启后端：

```powershell
pip install -r .\backend\requirements.txt
```

数据包级复用需要 PyAV 17 或更高版本。依赖版本范围允许 PyAV 根据当前 Python 版本选择兼容安装包。

## 运行方式

对于已连接的 `adb_usb` 设备，共享本机 ADB Hub 会执行以下操作：

1. 将固定版本的服务端推送到设备的 `/data/local/tmp/scrcpy-server.jar`。
2. 使用随机 Scrcpy SCID 和主机端口，为设备创建独立 ADB forward。
3. 启动 Scrcpy Server，启用 H.264 视频和 AAC 音频输出。
4. 先打开 Scrcpy 视频 Socket，再打开音频 Socket。
5. 将视频和音频数据交给后端现有的实时预览及任务录制流程。

其他连接类型不使用这条 Scrcpy 通道。

## 排查提示

- 确认设备已通过 ADB 授权，并且连接类型为 `adb_usb`。
- 确认服务端文件存在于 `backend/assets/scrcpy-server-v4.0`，或 `SCRCPY_SERVER_PATH` 指向正确文件。
- 确认 Scrcpy Server 版本为 4.0，不要混用不同版本。
- 检查后端进程是否能访问 ADB，以及设备是否允许创建端口转发。
