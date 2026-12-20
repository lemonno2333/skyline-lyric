<div align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="skyline-lyric logo" />

  <h1>天际屏桌面歌词 · skyline-lyric</h1>

  <p>为网易云音乐 PC 客户端打造的 <b>小米 YU7 天际屏样式</b> BetterNCM 桌面歌词插件</p>

  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D4?style=flat-square&logo=windows&logoColor=white" alt="Platform" />
    <img src="https://img.shields.io/badge/NCM-%3E%203.1.11-C20C0C?style=flat-square" alt="NCM Version" />
    <img src="https://img.shields.io/badge/Stack-BetterNCM%20%2B%20WebView2-5B6CF9?style=flat-square" alt="Stack" />
    <img src="https://img.shields.io/badge/License-GPL--3.0-2EA043?style=flat-square" alt="License" />
  </p>

  <p>
    <a href="#效果预览">效果预览</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#工作原理">工作原理</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#全局快捷键与设置">全局快捷键</a> ·
    <a href="#从源码构建测试与打包">从源码构建</a>
  </p>

  <br />

  <img src="docs/assets/preview-classic.svg" alt="天际屏经典暗底模式预览" width="100%" />
</div>

---

## 效果预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-transparent.svg" alt="透明桌面模式预览" width="100%" /><br />
      <sub><b>透明桌面模式</b> — 隐去背景板与暗角，搭配暗色文字辉光直接悬浮于壁纸之上</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-intro.svg" alt="前奏歌名态与悬停工具栏预览" width="100%" /><br />
      <sub><b>前奏歌名态 & 原生工具栏</b> — 首句开唱前显示歌名/歌手，悬停展开独立原生工具栏</sub>
    </td>
  </tr>
</table>

> **提示**：以上预览图为根据真实渲染器 CSS 与原生工具栏配色绘制的矢量示意图。

## 核心特性

- **天际屏三层视觉** — 黑底径向辉光、4 阶成长氛围字群残影、中央歌词 YRC 逐字上浮、预览行升格与旧行放大消散，前奏阶段自动合成歌名/歌手行。
- **自动主题色联动** — 优先读取 **Material You Theme** 生成的 MD3 调色板（支持浅色/深色两套取色方案及预览行 `secondary` 角色），未安装时兜底从封面图采样。
- **双窗口交互体验** — 歌词窗（WebView2，逐像素透明、可整窗点击穿透）与工具栏窗（原生 GDI，永不穿透）分离；未锁定时支持拖动及八向拉边缩放，锁定后悬停角落出现极简小锁图标一键解锁。
- **深度联动网易云** — 接管底部右侧栏原生桌面歌词按钮实现一键开关；可选自动隐藏网易云自带桌面歌词；检测到网易云进程退出后宿主自动关闭。
- **单 `.plugin` 自包含分发** — 内嵌 `overlay.zip`，首次启动时自动按版本释放到 `<BetterNCM 数据目录>\skyline-overlay\runtime-<version>\` 并清理旧目录，彻底避开 `plugins_runtime/` 文件锁冲突。

## 工作原理

```mermaid
flowchart LR
    NCM["网易云音乐渲染进程"] -->|"fetch / XHR 拦截<br/>channel 进度事件<br/>DOM / 详情兜底"| Plugin["BetterNCM 插件<br/>plugin/main.js"]
    Plugin -->|"POST /lyrics · /sync · /settings · /command<br/>127.0.0.1 + x-skyline-token"| Host["原生宿主 overlay.exe<br/>Win32 C++20"]
    Host -->|"GET /control (反向播控队列)"| Plugin
    Host --> LyricWnd["歌词悬浮窗 (WebView2)<br/>可整窗点击穿透"]
    Host --> BarWnd["原生工具栏窗 (GDI)<br/>悬停展开 · 永不穿透"]
```

## 快速开始

### 运行环境要求

- **Windows 10 / 11（x64）**
- **网易云音乐 PC 客户端** `> 3.1.11`（需 NCM 3.x 兼容）
- **BetterNCM**（支持加载 NCM 3.x 插件）
- **Microsoft Edge WebView2 Runtime**（Windows 11 默认内置）
- **可选**：[Material You Theme](https://github.com/microblock/MaterialYouTheme)（推荐，用于获取 HCT/MD3 动态调色板）

### 三步安装使用

1. 从 Release（或本地 `dist/` 目录）获取 `skyline-lyric-<version>.plugin`。
2. 放入 BetterNCM 数据目录的 `plugins\` 文件夹（默认 `C:\betterncm\plugins\`）。
3. 重启网易云音乐，点击底部播放条右侧的**原生桌面歌词按钮**（或在 BetterNCM 插件设置页点击「**启动天际屏**」）。

<details>
<summary><b>展开查看：宿主程序自动寻址优先级（方案 C）</b></summary>

<br />

设置页中的「宿主程序」输入框**默认留空**，插件会按以下顺序自动定位 `overlay.exe`：

1. 用户在设置页手动填写的自定义路径（`exePath`）
2. 版本化运行目录 `<dataPath>\skyline-overlay\runtime-<version>\overlay.exe`（若尚未释放且插件包内含 `overlay.zip`，首次启动时自动解压并清理旧版 `runtime-*` 目录）
3. 开发期插件目录 `<pluginDir>\overlay\overlay.exe`
4. 数据目录兜底 `<dataPath>\skyline-overlay\{overlay.exe, bin\overlay.exe}`

</details>

## 全局快捷键与设置

悬浮窗不抢占键盘焦点（`WS_EX_NOACTIVATE`），可通过全局热键或系统托盘右键菜单控制：

| 快捷键 | 功能 |
| --- | --- |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>H</kbd> | 显示 / 隐藏悬浮窗 |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>L</kbd> | 锁定 / 解锁桌面歌词（歌词区点击穿透） |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>F</kbd> | 切换全屏 / 窗口化 |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>N</kbd> | 隐藏 / 恢复网易云原生桌面歌词 |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>[</kbd> | 面板更透明（−8%） |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>]</kbd> | 面板更不透明（+8%） |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>R</kbd> | 重载歌词页面 |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Q</kbd> | 退出天际屏宿主进程 |

<details>
<summary><b>展开查看：插件设置页可调参数</b></summary>

<br />

| 设置项 | 范围 / 选项 | 说明 |
| --- | --- | --- |
| 主歌词字号 | `16` – `140` | 中央主歌词基准字号上限 |
| 副歌词字号 | `8` – `72 px` | 译文行独立字号 |
| 面板不透明度 | `0%` – `95%` | 经典模式背景板透明度 |
| 氛围字密度 | `0` – `30` | 背景漂浮残影上限，`0` 为关闭 |
| 透明模式 | 开 / 关 | 隐去背景板、辉光与暗角，仅留歌词 |
| 文字辉光明暗 | 暗色阴影 / 亮色辉光 | 透明模式下提升在亮/暗壁纸上的可读性 |
| 文字辉光强度 | `0%` – `100%` | 透明模式文字辉光浓度 |
| 歌词时间轴 | YRC 逐字 / LRC 行时间 | 可即时切换并重解析当前歌词 |
| 歌词取色方案 | 浅色（推荐）/ 深色 | 对应 Material You Theme 的暗/亮 scheme primary |
| 显示副歌词（翻译） | 开 / 关 | 隐藏译文行（前奏歌手信息不受影响） |
| 锁定 / 隐藏原生 / 全屏 | 开 / 关 | 与快捷键和托盘菜单状态同步 |

</details>

## 从源码构建、测试与打包

### 项目结构

```text
skyline-lyric/
├── plugin/          # BetterNCM 插件脚本（main.js、manifest.json）与离线测试
├── renderer/        # 纯前端天际屏渲染器（可在浏览器独立调试）与单元测试
├── overlay/         # Windows 原生宿主（C++20 / Win32 / WebView2）与构建脚本
├── tools/           # 一键打包脚本（pack-plugin.mjs）
├── docs/assets/     # README 矢量 Logo 与预览图
├── LICENSE          # GPL-3.0 许可证全文
└── NOTICE.md        # 第三方来源与衍生关系说明
```

### 1. 渲染器测试与独立预览

```bash
cd renderer
npm install
npm test
npm run serve   # 浏览器访问 http://127.0.0.1:8777
```

### 2. 插件离线测试

```bash
cd plugin
npm test
```

### 3. 编译原生宿主 `overlay.exe`

需安装 **Visual Studio 2022（MSVC v143+）**，且 `overlay/third_party/webview2/` 下存在 WebView2 SDK：

```bat
cd overlay
build_overlay.bat
```

> 说明：`overlay/build_overlay.bat` 会自动复用当前 MSVC 环境或通过 `vswhere.exe` 探测本机 Visual Studio，也可通过 `WEBVIEW2_SDK` 环境变量指定 SDK 目录。

### 4. 一键打包 `.plugin`

```bash
node tools/pack-plugin.mjs
```

产物输出至 `dist/skyline-lyric-<version>.plugin` 及对应的 `.sha256` 校验文件（支持 `--out <path>` 自定义输出路径）。

## 数据目录与故障排查

全部运行时文件位于 `<BetterNCM 数据目录>\skyline-overlay\`（默认 `C:\betterncm\skyline-overlay\`）：

| 文件 / 目录 | 说明 |
| --- | --- |
| `skyline.log` | 插件与宿主共用的统一日志（仅警告与错误，跨天启动自动清理） |
| `settings.ini` | 宿主设置与窗口几何信息 |
| `port.json` | 宿主回环端口、鉴权令牌与 PID（正常退出时自动删除） |
| `runtime-<version>\` | 从内置 `overlay.zip` 自动释放的宿主与前端资源 |

- **启动后无窗口 / WebView2 初始化失败**：确认系统已安装 Microsoft Edge WebView2 Runtime。
- **提示「找不到天际屏宿主程序 overlay.exe」**：确认安装的是完整 `.plugin` 包，或在设置页手动指定 `overlay.exe` 路径。
- **全局热键无响应**：可能与其他软件冲突（详情见 `skyline.log`），可改用系统托盘右键菜单操作。

## 已知限制

- 全屏与窗口尺寸钳制目前以**主显示器**工作区为基准，多显示器与混合 DPI 场景支持有限。
- 网易云音乐版本更新可能改变底部播放条 DOM 选择器或 `channel` 事件载荷。
- 未安装 Material You Theme 时，`orpheus://` 内部协议或缺少 CORS 头的封面无法采样主题色。
- 仅支持 Windows x64。

## 开源许可与致谢

本项目的天际屏歌词渲染引擎衍生自 [**MeloX**](https://github.com/youshen2/MeloX)（作者：`youshen2`，GPL-3.0）。完整衍生关系对照见 [NOTICE.md](NOTICE.md)。

依 GPL-3.0 第 5 条，本项目整体以 **GNU General Public License v3.0** 发布，全文见 [LICENSE](LICENSE)。分发二进制或源码时，请一并提供完整源码并保留 `LICENSE` 与 `NOTICE.md`。
