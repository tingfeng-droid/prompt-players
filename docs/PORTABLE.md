# Prompt Players 便携版

## 直接使用

1. 解压 `PromptPlayers-<版本>-windows-x64.zip`。
2. 进入 `Prompt Players` 文件夹。
3. 双击 `启动 Prompt Players.vbs`。

启动器会先在后台启动本机后端，再打开透明舞台窗口。后端只监听 `127.0.0.1:17890`；如果端口上已有本项目后端，不会重复启动。

排查问题时可运行 `调试启动（显示后端）.cmd`，后端日志同时写入 `logs/`。

便携包内置：

- `Prompt Players.exe`：Tauri 舞台，前端和运行时角色模型已构建进 EXE。
- `runtime/node.exe`：后端运行时，目标机器不需要安装 Node.js。
- `backend/`：已编译后端及其生产依赖。
- `integrations/dsh-plugin-stage/`：已构建的 DSH 监听插件文件。
- `使用说明.txt`、许可证和素材声明。

便携包不会自动把插件安装进 DSH，也不会重启 DSH。DSH 联动需要按对应 DSH profile 的插件安装方式另行接入。

Windows 仍需要系统提供 WebView2 Runtime；Windows 11 和较新的 Windows 10 通常已自带。

## 从源码机构建便携包

在安装了 Node.js 20+、Rust 和 MSVC Build Tools 的 Windows 机器上执行：

```powershell
npm install
npm run package:portable
```

输出位置：

```text
dist-portable\PromptPlayers-<版本>-windows-x64\
dist-portable\PromptPlayers-<版本>-windows-x64.zip
```

打包脚本默认从 `C:\Program Files\nodejs\node.exe` 复制 Node 运行时；找不到时回退到 PATH 中的 `node.exe`，并要求主版本不低于 20。

只想复用已经构建好的 EXE 和 `dist/` 时：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File scripts\package-portable.ps1 -SkipBuild
```

`dist-portable/` 是本地产物目录，不提交到 Git。
