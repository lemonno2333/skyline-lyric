// 天际屏桌面歌词 —— 宿主进程。
//
// 职责：
//   * 两个置顶浮窗：工具栏窗（原生绘制、永不穿透）与歌词窗（WebView2 渲染、可穿透）
//   * 本地 HTTP 服务，接收 BetterNCM 插件推来的歌词与播放位置
//   * 定时隐藏网易云自己的原生桌面歌词窗（它是自绘的，改不了外观）
//
// 从网易云被拉起时有两个坑（见 util.h 顶部注释）：没有控制台、CWD 是 D:\CloudMusic。
// 所有路径都由 exe 位置推导，所有诊断写日志文件。
//
// 「为什么是两个窗口」见工具栏那一段的长注释 —— 那是一路实测撞出来的结论，
// 不是设计偏好。

#include <windows.h>
#include <shellapi.h>
#include <objbase.h>
#include <windowsx.h>   // GET_X_LPARAM / GET_Y_LPARAM
#include <tlhelp32.h>

#include <algorithm>
#include <atomic>       // g_playing：HTTP 线程写、UI 线程读
#include <cstdio>
#include <cstdlib>      // strtol，给 POST /settings 的极简取值用
#include <deque>        // 宿主 → 插件的播放控制队列
#include <memory>       // unique_ptr，给 WM_SKY_APPLY 的载荷用
#include <mutex>        // 那个队列是两根线程共用的
#include <string>
#include <utility>

#include "http_server.h"
#include "util.h"
#include "web_host.h"

#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "comctl32.lib")

using sky::HttpRequest;
using sky::HttpResponse;
using sky::HttpServer;
using sky::WebHost;
namespace util = sky;

namespace {

constexpr wchar_t kAppName[]  = L"天际屏歌词";
constexpr wchar_t kVersion[]  = L"0.1.1";
constexpr wchar_t kWndClass[] = L"SkylineLyricOverlay";      // 歌词窗（跑 WebView2）
constexpr wchar_t kWndClassBar[] = L"SkylineLyricToolbar";   // 工具栏窗（原生绘制）

// 热键 id
enum : int {
    HK_QUIT = 1,
    HK_TOGGLE_LOCK,
    HK_ALPHA_DOWN,
    HK_ALPHA_UP,
    HK_TOGGLE_VISIBLE,
    HK_TOGGLE_NATIVE,
    HK_TOGGLE_FULLSCREEN,
    HK_RELOAD,
};

constexpr UINT WM_SKY_TRAY = WM_APP + 2;
// HTTP 线程 → UI 线程的「照着办」消息（见 PostApply）。载荷是堆分配的 PendingApply，
// 由 UI 线程释放 —— 与 WM_SKY_PUSH 同一套做法（WM_APP + 1 在 web_host.h）。
constexpr UINT WM_SKY_APPLY = WM_APP + 3;
// 工具栏标题栏上的曲目信息 / 播放状态。载荷同样堆分配（见 TrackUpdate）。
// 它们与设置不同：设置是「用户改的」，这两样是「HTTP 线程收到的」，只能单向递过去。
constexpr UINT WM_SKY_TRACK     = WM_APP + 4;
constexpr UINT WM_SKY_PLAYSTATE = WM_APP + 5;

constexpr UINT_PTR TIMER_HIDE_NATIVE = 1;
// 工具栏的悬停轮询。它**不能**靠鼠标消息：空闲时工具栏会隐去；锁定时也只在悬停后
// 短暂显示一个小锁图标（见 PollBarHover）。
constexpr UINT_PTR TIMER_HOVER = 2;
// 插件首次连上后，轮询网易云进程是否仍在运行。
constexpr UINT_PTR TIMER_NCM_PROCESS_POLL = 3;

// 悬停多久才展开 / 离开多久才收起。展开那道延迟是防「鼠标路过面板」时闪一下；
// 收起那道宽限是给「从面板挪到工具栏按钮上」留余量 —— 两者的交界处会有几帧
// 判不出在不在面板里，没有宽限就会一路收收展展地抖。
constexpr UINT kHoverPollMs   = 120;
constexpr UINT kRevealDwellMs = 200;
constexpr UINT kHideGraceMs   = 400;

// 窗口边框上留给「拖拽缩放」的宽度，逻辑像素。和工具栏一样按 DPI 换算成物理像素。
constexpr int kResizeBorder = 8;

// 中央歌词字号的上下限。这是**用户能调**的范围；渲染器那边还有一条更低的兜底
// （12px，窗口矮到极点时的自动收缩下限，见 renderer/skyline.js）。
constexpr int kMinFontSize = 16;
constexpr int kMaxFontSize = 140;
constexpr int kMinSecondaryFontSize = 8;
constexpr int kMaxSecondaryFontSize = 72;

// 氛围字群的可见上限（设置页里那根「氛围字密度」滑块，对应页面里的
// ambientMaxVisible）。0 是**有意义**的值：关掉氛围字群。
constexpr int kMinAmbientVisible = 0;
constexpr int kMaxAmbientVisible = 30;

// ── 全局状态 ──────────────────────────────────────────────
HWND        g_hwnd = nullptr;       // 歌词窗：面板的本体，几何由它统管
HWND        g_hwndBar = nullptr;    // 工具栏窗：贴在歌词窗一侧，永不穿透
bool        g_barAtBottom = false; // 窗口在屏幕上半区时，工具栏移到歌词窗下方
WebHost     g_web;
HttpServer  g_http;
bool        g_trayAdded = false;
bool        g_visible = true;

std::wstring g_exeDir;
std::wstring g_dataDir;      // <数据目录>\skyline-overlay
std::wstring g_webDir;       // <exe 目录>\web
std::string  g_token;
std::atomic<bool> g_pluginHeartbeatSeen{false};

// ── 工具栏上要显示的两样东西 ──────────────────────────────
//
// 曲目信息（标题栏那行字）与播放状态都来自 HTTP 线程收到的推送，而画它们的是 UI
// 线程。跨线程的部分一律走消息投递（WM_SKY_TRACK / WM_SKY_PLAYSTATE），所以：
//   * 歌名/歌手只在 UI 线程里读写，HTTP 那边把新值装进 TrackUpdate 递过来；
//   * g_playing 是原子量，HTTP 线程直接写，再戳一下 WM_SKY_PLAYSTATE 让 UI 线程重画。
std::wstring g_trackTitle;    // 没收到过就是空串
std::wstring g_trackArtist;
std::atomic<bool> g_playing{true};   // 状态未知（刚起、还没收到 /sync）时按「在播」画

// ── 工具栏的自动隐藏状态 ──────────────────────────────────
//
// 空闲时工具栏不该一直挂着挡桌面（见 PollBarHover 的注释）。这个状态放在文件顶部
// 是因为 LayoutBar 也要看 —— 锁定悬停时工具栏窗只包住右上或右下角的小锁图标。
bool  g_barRevealed = false;  // 工具栏（或锁图标）是否正显示着
bool  g_barLockIcon = false;  // 锁定悬停态：只画一个可点击的小锁图标
DWORD g_barHoverSince = 0;    // 光标进入面板的时刻，0 = 不在面板里
DWORD g_barLeaveSince = 0;    // 光标离开面板的时刻，0 = 还在面板里

struct Settings {
    int  bgAlpha = 88;           // 面板不透明度百分比，对应 --sky-bg-alpha
    // 锁定 = 歌词区点击穿透、位置固定。默认不锁，免得一上手以为窗口卡死了。
    bool locked = false;
    bool hideNative = true;
    bool fullscreen = false;     // 默认是悬浮窗；全屏只是留给调试的旁路
    RECT windowedRect{120, 120, 1160, 420};
    int  minWidth = 360;         // 窗口尺寸上下限，逻辑像素（96 DPI 基准）
    int  minHeight = 140;
    int  toolbarHeight = 36;     // 工具栏高度，CSS px；同时推给页面
    // 中央歌词字号**上限**（对应页面里的 currentFontSize）。窗口再大也不会超过它，
    // 窗口太矮时由渲染器按高度压小。58 = MeloX 的基准字号。
    int  fontSize = 58;
    // 副歌词译文字号（CSS px）；旧版约为主歌词字号的 0.42 倍，默认取 24px。
    int  secondaryFontSize = 24;
    // 行时间取逐字数据（对应页面里的 preferWordTiming，见 renderer/lyric-format.js）。
    // 网易云的 lrc 与 yrc 是两条时间轴，差 1.3 秒以上，这是留给现场校正的开关。
    bool preferWordTiming = true;
    // 氛围字群的可见上限（对应页面里的 ambientMaxVisible）：背景里漂流的上几句歌词
    // 残影最多同时留几块。0 = 关掉氛围字群。14 是 Swift 那边的原值。
    int  ambientMaxVisible = 14;
    // 透明模式（对应页面里的 transparentBg）：背景板、主题色辉光、上下暗角全隐去，
    // 只剩歌词浮在桌面上。它与 bgAlpha 是两件事 —— bgAlpha 只管背景板那一层，
    // 调到 0 之后辉光与暗角仍然画着，这也是当初加这个开关的原因。
    bool transparentBg = false;
    // 透明模式下文字背后那层辉光/阴影（对应页面里的 glowPolarity / glowAlpha）。
    // 只有透明模式才看得见：有背景板时歌词压在自己的板子上，本来就清楚。
    //
    // 明暗用一个字符串而不是 bool：页面收的就是 'dark' | 'light'，插件设置页的下拉
    // 也是这两个值，中间不做翻译，就没有「哪一层翻了」的机会。
    std::string glowPolarity = "dark";   // dark = 暗色阴影（亮底上用）/ light = 亮色辉光
    int  glowAlpha = 55;                 // 0..100 的百分比，0 = 不加这一层
    // 副歌词（翻译）那两行显不显示（对应页面里的 showTranslation）。
    // 关掉只影响译文：歌手的行是合成歌名行带出来的，不跟着消失。
    bool showTranslation = true;
};
Settings g_settings;

// 页面就绪前收到的推送先存着，就绪后补发，避免「宿主先起、插件后推」的竞态
// HTTP 与 UI 线程并发读写，需持 g_cacheMutex。
std::mutex  g_cacheMutex;
std::string g_lastLyrics;
std::string g_lastSync;
bool        g_haveLyrics = false;

// 给 GET /settings 用的只读快照，避免与 UI 线程修改 g_settings（含 std::string）竞争。
struct SettingsSnapshot {
    int         bgAlpha = 88;
    bool        locked = false;
    bool        hideNative = true;
    bool        fullscreen = false;
    bool        visible = true;
    int         fontSize = 58;
    int         secondaryFontSize = 24;
    bool        preferWordTiming = true;
    int         ambientMaxVisible = 14;
    bool        transparentBg = false;
    std::string glowPolarity = "dark";
    int         glowAlpha = 55;
    bool        showTranslation = true;
};
std::mutex       g_settingsSnapMutex;
SettingsSnapshot g_settingsSnap;

void UpdateSettingsSnapshot() {
    std::lock_guard<std::mutex> lock(g_settingsSnapMutex);
    g_settingsSnap.bgAlpha = g_settings.bgAlpha;
    g_settingsSnap.locked = g_settings.locked;
    g_settingsSnap.hideNative = g_settings.hideNative;
    g_settingsSnap.fullscreen = g_settings.fullscreen;
    g_settingsSnap.visible = g_visible;
    g_settingsSnap.fontSize = g_settings.fontSize;
    g_settingsSnap.secondaryFontSize = g_settings.secondaryFontSize;
    g_settingsSnap.preferWordTiming = g_settings.preferWordTiming;
    g_settingsSnap.ambientMaxVisible = g_settings.ambientMaxVisible;
    g_settingsSnap.transparentBg = g_settings.transparentBg;
    g_settingsSnap.glowPolarity = g_settings.glowPolarity;
    g_settingsSnap.glowAlpha = g_settings.glowAlpha;
    g_settingsSnap.showTranslation = g_settings.showTranslation;
}

std::string TruncateUtf8(std::string s, size_t maxBytes) {
    if (s.size() <= maxBytes) return s;
    size_t len = maxBytes;
    while (len > 0 && (static_cast<unsigned char>(s[len]) & 0xC0) == 0x80) --len;
    s.resize(len);
    return s;
}

bool ConstantTimeEquals(const std::string& a, const std::string& b) {
    unsigned char diff = static_cast<unsigned char>(a.size() ^ b.size());
    const size_t n = std::max(a.size(), b.size());
    for (size_t i = 0; i < n; ++i) {
        const unsigned char ca = i < a.size() ? static_cast<unsigned char>(a[i]) : 0;
        const unsigned char cb = i < b.size() ? static_cast<unsigned char>(b[i]) : 0;
        diff |= static_cast<unsigned char>(ca ^ cb);
    }
    return diff == 0;
}

std::wstring SettingsPath() { return util::JoinPath(g_dataDir, L"settings.ini"); }
std::wstring PortPath()     { return util::JoinPath(g_dataDir, L"port.json"); }
std::wstring LogPath()      { return util::JoinPath(g_dataDir, L"skyline.log"); }

void RemoveLegacyLogs() {
    DeleteFileW(util::JoinPath(g_dataDir, L"plugin.log").c_str());
    DeleteFileW(util::JoinPath(g_dataDir, L"overlay.log").c_str());
    DeleteFileW(util::JoinPath(g_dataDir, L"overlay.log.old").c_str());
}

// 窗口当前的 DPI。进程是 per-monitor aware 的，跨屏拖动时这个值会变，
// 所以不能缓存 —— 命中测试和尺寸钳制每一帧都要按它换算物理像素。
int WindowDpi() {
    return g_hwnd ? static_cast<int>(GetDpiForWindow(g_hwnd)) : 96;
}

int LogicalToPhysical(int logical) {
    const int dpi = WindowDpi();
    return dpi == 96 ? logical : MulDiv(logical, dpi, 96);
}

// ── 设置读写 ──────────────────────────────────────────────
// 格式就是 key=value 的纯文本，够用且能直接手改。
void LoadSettings() {
    bool ok = false;
    const std::string text = util::ReadFile(SettingsPath(), &ok);
    if (!ok) return;

    int version = 0;
    size_t pos = 0;
    while (pos < text.size()) {
        size_t eol = text.find('\n', pos);
        if (eol == std::string::npos) eol = text.size();
        std::string line = text.substr(pos, eol - pos);
        pos = eol + 1;
        while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) line.pop_back();

        const size_t eq = line.find('=');
        if (eq == std::string::npos) continue;
        const std::string key = line.substr(0, eq);
        const std::string val = line.substr(eq + 1);

        try {
            if (key == "settingsVersion") {
                version = std::stoi(val);
            } else if (key == "bgAlpha") {
                g_settings.bgAlpha = std::max(0, std::min(95, std::stoi(val)));
            } else if (key == "locked") {
                g_settings.locked = std::stoi(val) != 0;
            } else if (key == "hideNative") {
                g_settings.hideNative = std::stoi(val) != 0;
            } else if (key == "fullscreen") {
                g_settings.fullscreen = std::stoi(val) != 0;
            } else if (key == "minWidth") {
                g_settings.minWidth = std::max(160, std::min(4000, std::stoi(val)));
            } else if (key == "minHeight") {
                g_settings.minHeight = std::max(60, std::min(4000, std::stoi(val)));
            } else if (key == "toolbarHeight") {
                g_settings.toolbarHeight = std::max(0, std::min(120, std::stoi(val)));
            } else if (key == "fontSize") {
                g_settings.fontSize =
                    std::max(kMinFontSize, std::min(kMaxFontSize, std::stoi(val)));
            } else if (key == "secondaryFontSize") {
                g_settings.secondaryFontSize = std::max(
                    kMinSecondaryFontSize,
                    std::min(kMaxSecondaryFontSize, std::stoi(val)));
            } else if (key == "preferWordTiming") {
                g_settings.preferWordTiming = std::stoi(val) != 0;
            } else if (key == "ambientMaxVisible") {
                g_settings.ambientMaxVisible =
                    std::max(kMinAmbientVisible, std::min(kMaxAmbientVisible, std::stoi(val)));
            } else if (key == "transparentBg") {
                g_settings.transparentBg = std::stoi(val) != 0;
            } else if (key == "glowPolarity") {
                // 认不出来的值一律按暗色 —— 手改坏的配置文件不该让辉光变成别的样子
                g_settings.glowPolarity = val == "light" ? "light" : "dark";
            } else if (key == "glowAlpha") {
                g_settings.glowAlpha = std::max(0, std::min(100, std::stoi(val)));
            } else if (key == "showTranslation") {
                g_settings.showTranslation = std::stoi(val) != 0;
            } else if (key == "rect") {
                int a = 0, b = 0, c = 0, d = 0;
                if (sscanf_s(val.c_str(), "%d,%d,%d,%d", &a, &b, &c, &d) == 4 &&
                    c > a && d > b) {
                    g_settings.windowedRect = RECT{a, b, c, d};
                }
            }
        } catch (...) {
            util::Log(L"[设置] 忽略无法解析的行: %hs", line.c_str());
        }
    }

    // v1 的 settings.ini 里 fullscreen / clickThrough 的默认值都是「开」，那是当时
    // 写死的默认值被落盘，不是用户选过的；升到 v2 时按新默认重置，否则改完窗口
    // 形态用户一启动还是全屏。bgAlpha / hideNative 是用户真按过快捷键的，保持不动。
    if (version < 2) {
        g_settings.fullscreen = false;
        g_settings.locked = false;
        util::Log(L"[设置] 旧版配置（无 settingsVersion），窗口形态按 v2 默认重置");
    }
    UpdateSettingsSnapshot();
}

void SaveSettings() {
    UpdateSettingsSnapshot();
    const RECT& r = g_settings.windowedRect;
    char buf[896];
    sprintf_s(buf,
              "settingsVersion=2\n"
              "bgAlpha=%d\nlocked=%d\nhideNative=%d\nfullscreen=%d\n"
              "minWidth=%d\nminHeight=%d\ntoolbarHeight=%d\n"
              "fontSize=%d\nsecondaryFontSize=%d\npreferWordTiming=%d\n"
              "ambientMaxVisible=%d\ntransparentBg=%d\n"
              "glowPolarity=%s\nglowAlpha=%d\nshowTranslation=%d\n"
              "rect=%ld,%ld,%ld,%ld\n",
              g_settings.bgAlpha, g_settings.locked ? 1 : 0,
              g_settings.hideNative ? 1 : 0, g_settings.fullscreen ? 1 : 0,
              g_settings.minWidth, g_settings.minHeight, g_settings.toolbarHeight,
              g_settings.fontSize, g_settings.secondaryFontSize,
              g_settings.preferWordTiming ? 1 : 0,
              g_settings.ambientMaxVisible, g_settings.transparentBg ? 1 : 0,
              g_settings.glowPolarity.c_str(), g_settings.glowAlpha,
              g_settings.showTranslation ? 1 : 0,
              r.left, r.top, r.right, r.bottom);
    if (!util::WriteFile(SettingsPath(), buf)) {
        util::Log(L"[设置] 写入失败: %ls", SettingsPath().c_str());
    }
}

// ── 推给页面 ──────────────────────────────────────────────
void PushJson(const std::string& json) { g_web.PostJson(json); }

void PushSettings() {
    // bgAlpha 从 0..95 的整数换算成 CSS 里的小数。
    //
    // toolbarHeight 这里恒为 0，不是漏了：工具栏已经搬到自己的窗口里（见工具栏那
    // 段），歌词页的 viewport 就是歌词区本身，不需要再给工具栏让出一条。宿主那边
    // 仍然用 g_settings.toolbarHeight 去定工具栏窗的高度，那是另一个消费者。
    // locked 页面只是收着备用（真正的穿透是宿主在窗口样式上做的），不参与渲染。
    //
    // currentFontSize / secondaryFontSize / preferWordTiming / ambientMaxVisible / transparentBg /
    // glowPolarity / glowAlpha / showTranslation 是 **宿主说了算** 的：插件的
    // setConfig 只写它自己的 localStorage，到不了这个页面，所以这几项只能从这里推。
    // 键名与页面里的设置项一一对应（见 renderer/skyline.js 的 DEFAULT_SETTINGS 与
    // host-bridge.js 的 PASSTHROUGH），值的形状也对齐：glowAlpha 是 0..100 的整数
    // 百分比（页面自己除以 100），glowPolarity 直接就是 'dark' / 'light'。
    //
    // 缓冲区留够：每加一项设置这里就会长一截，写溢出了 sprintf_s 会直接崩。
    char buf[640];
    sprintf_s(buf,
              "{\"type\":\"settings\",\"payload\":{\"bgAlpha\":%.2f,\"locked\":%s,"
              "\"toolbarHeight\":0,\"currentFontSize\":%d,\"secondaryFontSize\":%d,"
              "\"preferWordTiming\":%s,"
              "\"ambientMaxVisible\":%d,\"transparentBg\":%s,"
              "\"glowPolarity\":\"%s\",\"glowAlpha\":%d,\"showTranslation\":%s}}",
              g_settings.bgAlpha / 100.0,
              g_settings.locked ? "true" : "false",
              g_settings.fontSize,
              g_settings.secondaryFontSize,
              g_settings.preferWordTiming ? "true" : "false",
              g_settings.ambientMaxVisible,
              g_settings.transparentBg ? "true" : "false",
              g_settings.glowPolarity.c_str(),
              g_settings.glowAlpha,
              g_settings.showTranslation ? "true" : "false");
    PushJson(buf);
}

// 页面就绪后把攒下的状态一次补齐
void FlushPendingToPage() {
    bool haveLyrics = false;
    std::string lyrics;
    std::string sync;
    {
        std::lock_guard<std::mutex> lock(g_cacheMutex);
        haveLyrics = g_haveLyrics;
        if (haveLyrics) lyrics = g_lastLyrics;
        sync = g_lastSync;
    }
    util::Log(L"[宿主] 页面就绪，补发缓存状态（歌词=%s）",
              haveLyrics ? L"有" : L"无");
    PushSettings();
    if (haveLyrics) PushJson("{\"type\":\"lyrics\",\"payload\":" + lyrics + "}");
    if (!sync.empty()) PushJson("{\"type\":\"sync\",\"payload\":" + sync + "}");
}

// ── 隐藏网易云的原生桌面歌词窗 ────────────────────────────
// 它是自绘的（无子窗口），改不了外观，只能把它藏掉，由我们接管显示。
// 网易云在某些操作后会把它重新显示出来，所以必须定时反复压。
void HideNativeLyricsWindow() {
    if (!g_settings.hideNative) return;
    HWND native = FindWindowW(L"DesktopLyrics", L"桌面歌词");
    if (native && IsWindowVisible(native)) {
        ShowWindow(native, SW_HIDE);
        // 网易云可能每秒都把它显示回来，逐次记日志会把文件刷爆；
        // 只在状态真正翻转时记一次。
        static bool logged = false;
        if (!logged) {
            util::Log(L"[宿主] 已隐藏网易云原生桌面歌词窗（后续重复隐藏不再记录）");
            logged = true;
        }
    }
}

// ── 静态文件 ──────────────────────────────────────────────
const char* ContentTypeFor(const std::string& path) {
    const size_t dot = path.find_last_of('.');
    const std::string ext = dot == std::string::npos ? "" : path.substr(dot);
    if (ext == ".html") return "text/html; charset=utf-8";
    if (ext == ".js" || ext == ".mjs") return "text/javascript; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".json") return "application/json; charset=utf-8";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".woff2") return "font/woff2";
    return "application/octet-stream";
}

void ServeStatic(const std::string& urlPath, HttpResponse& res) {
    std::string rel = urlPath == "/" ? "/overlay.html" : urlPath;

    // 挡掉目录穿越；只允许 web/ 下的普通文件
    if (rel.find("..") != std::string::npos || rel.find('\\') != std::string::npos) {
        res.status = 403;
        res.body = "forbidden";
        return;
    }
    while (!rel.empty() && rel.front() == '/') rel.erase(rel.begin());

    const std::wstring full = util::JoinPath(g_webDir, util::ToUtf16(rel));
    bool ok = false;
    const std::string body = util::ReadFile(full, &ok);
    if (!ok) {
        util::Log(L"[宿主] 静态文件不存在: %ls", full.c_str());
        res.status = 404;
        res.body = "not found";
        return;
    }
    res.contentType = ContentTypeFor(rel);
    res.body = body;
}

// ── HTTP 路由 ─────────────────────────────────────────────
bool Authorized(const HttpRequest& req) {
    const auto it = req.headers.find("x-skyline-token");
    return it != req.headers.end() && ConstantTimeEquals(it->second, g_token);
}

// ── 极简 JSON 取值 ────────────────────────────────────────
// POST /settings 的载荷是一个**扁平**的小对象，键都是已知的。为它引一个 JSON 库
// 不值得，直接按 "键" 找值抠出来。抠不到就返回 false，调用方保持原值不动 ——
// 所以畸形载荷不会把设置改坏，只会被忽略。
bool JsonIntField(const std::string& body, const char* key, int* out) {
    const std::string needle = std::string("\"") + key + "\"";
    const size_t k = body.find(needle);
    if (k == std::string::npos) return false;
    const size_t colon = body.find(':', k + needle.size());
    if (colon == std::string::npos) return false;

    const char* p = body.c_str() + colon + 1;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') ++p;
    char* end = nullptr;
    const long v = strtol(p, &end, 10);
    if (end == p) return false;          // 一个数字都没读出来
    *out = static_cast<int>(v);
    return true;
}

bool JsonBoolField(const std::string& body, const char* key, bool* out) {
    const std::string needle = std::string("\"") + key + "\"";
    const size_t k = body.find(needle);
    if (k == std::string::npos) return false;
    const size_t colon = body.find(':', k + needle.size());
    if (colon == std::string::npos) return false;

    const size_t v = body.find_first_not_of(" \t\r\n", colon + 1);
    if (v == std::string::npos) return false;
    if (body.compare(v, 4, "true") == 0) { *out = true; return true; }
    if (body.compare(v, 5, "false") == 0) { *out = false; return true; }
    return false;
}

/** 读取 JSON 字符串，支持 JSON.stringify 会生成的常见转义。 */
bool JsonStringField(const std::string& body, const char* key, std::string* out) {
    const std::string needle = std::string("\"") + key + "\"";
    const size_t k = body.find(needle);
    if (k == std::string::npos) return false;
    const size_t colon = body.find(':', k + needle.size());
    if (colon == std::string::npos) return false;
    const size_t open = body.find_first_not_of(" \t\r\n", colon + 1);
    if (open == std::string::npos || body[open] != '"') return false;
    std::string value;
    value.reserve(128);
    bool escaped = false;
    for (size_t i = open + 1; i < body.size(); ++i) {
        const char c = body[i];
        if (!escaped) {
            if (c == '"') { *out = std::move(value); return true; }
            if (c == '\\') { escaped = true; continue; }
            if (static_cast<unsigned char>(c) < 0x20) return false;
            value.push_back(c);
            continue;
        }
        escaped = false;
        switch (c) {
            case '"': value.push_back('"'); break;
            case '\\': value.push_back('\\'); break;
            case '/': value.push_back('/'); break;
            case 'b': value.push_back('\b'); break;
            case 'f': value.push_back('\f'); break;
            case 'n': value.push_back('\n'); break;
            case 'r': value.push_back('\r'); break;
            case 't': value.push_back('\t'); break;
            default: return false;
        }
    }
    return false;
}

const char* BoolStr(bool b) { return b ? "true" : "false"; }

/**
 * 取一个**可能是 null** 的字符串字段，并且告诉调用方「这个键在不在」。
 *
 * 与 JsonStringField 的区别只有这一点，但正是要命的那一点：后者认不出 null ——
 * `"title":null,"artist":"小明"` 会一路找到 `"artist"` 那对引号，把 `artist` 这个词
 * 当成歌名抠出来。而插件在「新歌还没有歌名」时推的正是 `title:null`，标题栏上就会
 * 出现一个「artist」。
 *
 * 返回值：键压根没出现 → false，调用方保持原值不动。
 *         键出现了 → true，`present` 说明值是字符串还是 null（顺带把值取到 out）。
 */
bool JsonNullableStringField(const std::string& body, const char* key,
                             std::string* out, bool* present) {
    const std::string needle = std::string("\"") + key + "\"";
    const size_t k = body.find(needle);
    if (k == std::string::npos) return false;
    const size_t colon = body.find(':', k + needle.size());
    if (colon == std::string::npos) return false;

    const size_t v = body.find_first_not_of(" \t\r\n", colon + 1);
    if (v == std::string::npos) return false;
    if (body.compare(v, 4, "null") == 0) {      // 明确说了「没有」= 清空
        out->clear();
        *present = false;
        return true;
    }
    if (body[v] != '"') return false;           // 数字/对象：不是这里要的东西
    const size_t close = body.find('"', v + 1);
    if (close == std::string::npos) return false;
    *out = body.substr(v + 1, close - v - 1);
    *present = true;
    return true;
}

// ── 曲目信息 ──────────────────────────────────────────────
//
// 标题栏画的是「正在放什么」，所以它得知道歌名与歌手。这两样来自 /lyrics 与 /sync
// 的载荷，那两条路由跑在 HTTP 线程上，而画字的是 UI 线程 —— 于是与 PostApply 同一个
// 套路：堆分配一份递过去，UI 线程接管所有权。
//
// 「哪一项说了话」也要带过去：插件是**变哪项带哪项**地补推的（详情接口比歌词慢一步，
// 见 plugin/main.js 的 pushMetaIfChanged），没出现的键是「别动」，出现了但等于 null
// 才是「清空」。
struct TrackUpdate {
    bool         haveTitle = false;
    bool         haveArtist = false;
    std::wstring title;      // have* 为假时是空串
    std::wstring artist;
};

// ── 宿主 → 插件的控制队列 ─────────────────────────────────
//
// 工具栏上那三个播放按钮按在宿主这边，而能操作播放的只有插件（它跑在网易云的页面
// 里）。宿主**不该知道**网易云内部的动作长什么样 —— 所以这里只排队，插件每 250ms
// 来 GET /control 取一次（见 plugin/main.js 的 pollControl），由它去走自己那一套。
//
// 上限 8 条：插件没在跑（没装、被禁用、没读到 port.json）时用户连点，也不该让这个
// 队列无限涨。满了丢最旧的 —— 用户最后按的那几下才是他想要的。
constexpr size_t kMaxControlQueue = 8;
std::deque<std::string> g_controlQueue;
std::mutex              g_controlMutex;

size_t PushControlCommand(const char* name) {
    std::lock_guard<std::mutex> lock(g_controlMutex);
    g_controlQueue.push_back(name);
    while (g_controlQueue.size() > kMaxControlQueue) g_controlQueue.pop_front();
    return g_controlQueue.size();
}

/** 取走并清空。拼好的就是 GET /control 的响应体，取走的那几条顺带记一行。 */
std::string DrainControlCommands() {
    std::lock_guard<std::mutex> lock(g_controlMutex);
    if (!g_controlQueue.empty()) {
        // 队列空着时**不记**：插件每 250ms 来一趟，空一趟记一行会把日志刷爆。
        std::string names;
        for (const std::string& c : g_controlQueue) {
            if (!names.empty()) names += ", ";
            names += c;
        }
        util::Log(L"[宿主] 控制命令已被插件取走: %hs", names.c_str());
    }
    std::string out = "{\"ok\":true,\"cmds\":[";
    for (size_t i = 0; i < g_controlQueue.size(); ++i) {
        if (i) out += ',';
        out += '"';
        out += g_controlQueue[i];
        out += '"';
    }
    out += "]}";
    g_controlQueue.clear();
    return out;
}

// 下面三个都被 HandleHttp 调用，也就是**跑在 HTTP 线程上**：只解析 + 投递，不碰窗口。

/** 载荷里带了歌名/歌手就递给 UI 线程（不带就什么都不做）。 */
void PostTrackUpdate(const std::string& body) {
    std::string title, artist;
    bool haveTitle = false, haveArtist = false;
    const bool gotTitle  = JsonNullableStringField(body, "title", &title, &haveTitle);
    const bool gotArtist = JsonNullableStringField(body, "artist", &artist, &haveArtist);
    if (!gotTitle && !gotArtist) return;
    if (!g_hwnd) return;

    auto* p = new TrackUpdate;
    p->haveTitle  = gotTitle;
    p->haveArtist = gotArtist;
    if (haveTitle)  p->title  = util::ToUtf16(title);
    if (haveArtist) p->artist = util::ToUtf16(artist);
    if (!PostMessageW(g_hwnd, WM_SKY_TRACK, 0, reinterpret_cast<LPARAM>(p))) delete p;
}

/** 载荷里带了 playing 就更新状态并让工具栏重画那个按钮。 */
void PostPlayState(const std::string& body) {
    bool playing = false;
    if (!JsonBoolField(body, "playing", &playing)) return;
    g_playing = playing;
    if (g_hwnd) PostMessageW(g_hwnd, WM_SKY_PLAYSTATE, 0, 0);
}

// 这两件事的定义在文件后半（它们要用 SetLocked / ToggleFullscreen / g_web）。
// HTTP 线程不能就地动窗口，只把载荷丢到 UI 线程上，所以这里只需要看见声明。
struct PendingApply;
void PostApply(bool settings, const std::string& payload);
void ApplySettingsPatch(const std::string& body);
void RunCommand(const std::string& name);

void HandleHttp(const HttpRequest& req, HttpResponse& res) {
    // GET /health 不校验令牌：插件用它探测宿主是否已经起来
    if (req.method == "get" && req.path == "/health") {
        res.Json(std::string("{\"ok\":true,\"app\":\"skyline-overlay\",\"version\":\"") +
                 util::ToUtf8(kVersion) + "\"}");
        return;
    }

    if (req.method == "post") {
        if (!Authorized(req)) {
            res.status = 401;
            res.body = "unauthorized";
            return;
        }

        if (req.path == "/heartbeat") {
            g_pluginHeartbeatSeen.store(true);
            res.Json("{\"ok\":true}");
            return;
        }

        if (req.path == "/log") {
            std::string level, message;
            if (!JsonStringField(req.body, "level", &level)
                || !JsonStringField(req.body, "message", &message)
                || (level != "warning" && level != "error")) {
                res.status = 400;
                res.body = "invalid log entry";
                return;
            }
            message = TruncateUtf8(std::move(message), 3000);
            const std::wstring levelWide = util::ToUtf16(level);
            const std::wstring messageWide = util::ToUtf16(message);
            util::Log(L"[插件][%ls] %ls", levelWide.c_str(), messageWide.c_str());
            res.Json("{\"ok\":true}");
            return;
        }

        if (req.path == "/lyrics") {
            {
                std::lock_guard<std::mutex> lock(g_cacheMutex);
                g_lastLyrics = req.body;
                g_haveLyrics = true;
            }
            util::Log(L"[宿主] 收到歌词推送（%zu 字节）", req.body.size());
            PushJson("{\"type\":\"lyrics\",\"payload\":" + req.body + "}");
            // 标题栏的曲目信息与播放状态跟着歌词一起上来（换歌那一次两个都会带）
            PostTrackUpdate(req.body);
            PostPlayState(req.body);
            res.Json("{\"ok\":true}");
            return;
        }
        if (req.path == "/sync") {
            {
                std::lock_guard<std::mutex> lock(g_cacheMutex);
                g_lastSync = req.body;
            }
            PushJson("{\"type\":\"sync\",\"payload\":" + req.body + "}");
            // 播放/暂停的**权威**在这里：插件每秒推一次进度，playing 就在里面
            PostPlayState(req.body);
            res.Json("{\"ok\":true}");
            return;
        }
        if (req.path == "/clear") {
            {
                std::lock_guard<std::mutex> lock(g_cacheMutex);
                g_haveLyrics = false;
                g_lastLyrics.clear();
            }
            PushJson("{\"type\":\"clear\"}");
            res.Json("{\"ok\":true}");
            return;
        }
        // 页面参数（字号、时间轴开关、面板不透明度、锁定、隐藏原生、全屏、氛围字密度、
        // 透明模式）。宿主是这些项的**唯一事实来源**：插件的 setConfig 只写它自己的
        // localStorage，到不了页面，所以改它们必须走这里。托盘菜单与插件设置页是同一批
        // 设置的两个入口。
        //
        // 只认下面这几个键，其余一律忽略 —— 老插件打过来的畸形载荷不会把设置改坏。
        // 真正的应用在 UI 线程上做（见 WM_SKY_APPLY 那段）：HTTP 服务跑在另一个线程，
        // ShowWindow / SetWindowLongPtr / 拖动循环都不能在这儿碰。
        if (req.path == "/settings") {
            PostApply(true, req.body);
            res.Json("{\"ok\":true}");
            return;
        }
        // 托盘菜单里那几个动作。插件够不到 WebView2 的消息通道，只能走 HTTP。
        if (req.path == "/command") {
            std::string name;
            if (!JsonStringField(req.body, "name", &name)) {
                res.status = 400;
                res.body = "missing name";
                return;
            }
            PostApply(false, name);
            res.Json("{\"ok\":true}");
            return;
        }
        res.status = 404;
        res.body = "unknown endpoint";
        return;
    }

    if (req.method == "get") {
        // 插件设置页的**初值**（它平时看不到宿主的 settings.ini）。
        // 老宿主上没有这条路由，插件那边会收到 404，于是把整块设置藏起来并提示 ——
        // 这比显示一堆点不动的开关强。
        //
        // 这里直接读 g_settings / g_visible：读取的是几个 POD，且写它们的只有 UI 线程
        // 与下面那两条写路由（都是「整份覆盖」，没有半更新状态可言）。
        if (req.path == "/settings") {
            if (!Authorized(req)) {
                res.status = 401;
                res.body = "unauthorized";
                return;
            }
            SettingsSnapshot snap;
            {
                std::lock_guard<std::mutex> lock(g_settingsSnapMutex);
                snap = g_settingsSnap;
            }
            // bgAlpha 给的是 0..95 的**整数百分比**（页面那边收到的是它除以 100），
            // 插件设置页的滑块直接用这个数。
            char buf[512];
            sprintf_s(buf,
                      "{\"ok\":true,\"version\":\"%s\",\"bgAlpha\":%d,\"locked\":%s,"
                      "\"hideNative\":%s,\"fullscreen\":%s,\"visible\":%s,"
                      "\"currentFontSize\":%d,\"secondaryFontSize\":%d,"
                      "\"preferWordTiming\":%s,"
                      "\"ambientMaxVisible\":%d,\"transparentBg\":%s,"
                      "\"glowPolarity\":\"%s\",\"glowAlpha\":%d,\"showTranslation\":%s}",
                      util::ToUtf8(kVersion).c_str(), snap.bgAlpha,
                      BoolStr(snap.locked), BoolStr(snap.hideNative),
                      BoolStr(snap.fullscreen), BoolStr(snap.visible),
                      snap.fontSize, snap.secondaryFontSize,
                      BoolStr(snap.preferWordTiming),
                      snap.ambientMaxVisible, BoolStr(snap.transparentBg),
                      snap.glowPolarity.c_str(), snap.glowAlpha,
                      BoolStr(snap.showTranslation));
            res.Json(buf);
            return;
        }
        // 工具栏那三个播放按钮攒下的命令，插件定时来取（取走就清空）。
        // 见 plugin/main.js 的 pollControl 与上面那个 g_controlQueue。
        if (req.path == "/control") {
            if (!Authorized(req)) {
                res.status = 401;
                res.body = "unauthorized";
                return;
            }
            res.Json(DrainControlCommands());
            return;
        }
        ServeStatic(req.path, res);
        return;
    }

    res.status = 405;
    res.body = "method not allowed";
}

// ── 点击穿透 ──────────────────────────────────────────────
//
// 需求是「锁定后歌词区点击穿透，悬停时还能点一个解锁入口」。这条路走下来只剩一个可行解，
// 下面是三次实测的结论，改这块之前先读完 —— 前两种写法都试过，都不行。
//
// 一、给歌词窗自己的 WM_NCHITTEST 分区（工具栏 HTCLIENT、歌词区 HTTRANSPARENT）。
//     不成立：WebView2 会在客户区里铺满自己的子窗口，鼠标先落到那层上，宿主的
//     WM_NCHITTEST 压根不会被问到。窗口类里那几个子窗口还不是都在本进程：
//
//         Chrome_WidgetWin_0            本进程       ← 只有这层能子类化成功
//         Chrome_WidgetWin_1            浏览器进程
//         Chrome_RenderWidgetHostHWND   浏览器进程
//         Intermediate D3D Window       GPU 进程     ← 最深的一层，命中测试先问它
//
//     子类化跨不了进程，而最深的那层偏偏在别的进程里。
//
// 二、把那些子窗口统统标成 WS_EX_TRANSPARENT，让命中测试跳过整棵 WebView2 子树。
//     也不成立：WS_EX_TRANSPARENT 对**非分层子窗口**的命中测试不起作用（那是它
//     针对分层窗口才有的语义）。实测证据是工具栏的光标 —— 标完之后光标仍是
//     IDC_HAND，说明子窗口照样收到了 WM_SETCURSOR。
//
// 三、把 WS_EX_TRANSPARENT 挂在**我们自己那个分层窗口**上。这个有效：实测工具栏
//     光标从 IDC_HAND(65567) 变回 IDC_ARROW(65539)，整棵 WebView2 子树都被跳过。
//     但它是整个窗口一刀切的，没法只留工具栏那一块 —— 所以歌词区与工具栏必须分在
//     两个顶层窗口里，工具栏那个窗口从不挂这个样式。
//
// 于是最终形态：
//   歌词窗（本文件的 g_hwnd，WS_EX_LAYERED）→ 按 locked 增删 WS_EX_TRANSPARENT
//   工具栏窗（g_hwndBar，见下一段）          → 从不穿透，原生绘制按钮
//
// 副作用是页面从此收不到「未被锁定」以外的鼠标事件流 —— 那正合需要：锁定时鼠标
// 本来就该穿到桌面去。未锁定时页面用低 alpha 命中底色保证分层窗口可接收鼠标事件，
// 拖动与缩放由页面发起（见 HandlePageCommand 里的 drag / resize-*）。
void ApplyLyricClickThrough() {
    if (!g_hwnd) return;
    const LONG_PTR ex = GetWindowLongPtrW(g_hwnd, GWL_EXSTYLE);
    const LONG_PTR want = g_settings.locked ? (ex | WS_EX_TRANSPARENT)
                                            : (ex & ~WS_EX_TRANSPARENT);
    if (want == ex) return;
    SetWindowLongPtrW(g_hwnd, GWL_EXSTYLE, want);
    // 样式改动必须配 SWP_FRAMECHANGED 才会让系统重新计算命中区域
    SetWindowPos(g_hwnd, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    util::Log(L"[宿主] 歌词窗 WS_EX_TRANSPARENT %s", g_settings.locked ? L"已加上" : L"已去掉");
}

// ── 面板几何 ──────────────────────────────────────────────
//
// 面板 = 工具栏那一条 + 歌词区，但只有歌词区是窗口。工具栏窗紧贴在歌词窗一侧，
// 宽度与它对齐，所以**几何以歌词窗为准**，工具栏只是「排」出来的：
//
//     工具栏在上：               工具栏在下：
//     panel.top ┌────────────┐   panel.top ┌────────────┐
//               │ 工具栏窗    │             │ 歌词窗     │
//               ├────────────┤             │            │
//               │ 歌词窗      │             ├────────────┤
//     panel.end └────────────┘   panel.end │ 工具栏窗   │
//                                          └────────────┘
//
// g_settings.windowedRect 存的是**整块面板**（含工具栏那一条），因为它才是用户
// 眼里的「窗口」；落到歌词窗时再按工具栏所在侧留出那一条。
//
// 顺带一提，拖动与缩放跑的都是歌词窗：工具栏窗收到 HTCAPTION / HT* 之后把这一下
// 转发过去（见 BarWndProc），否则系统动的会是工具栏自己，两个窗口立刻错位。
int ToolbarPhysicalHeight() {
    return LogicalToPhysical(g_settings.toolbarHeight);
}

bool ShouldPlaceToolbarAtBottom(const RECT& panel) {
    if (g_settings.fullscreen) return false;

    const HMONITOR monitor = MonitorFromRect(&panel, MONITOR_DEFAULTTONEAREST);
    MONITORINFO info{};
    info.cbSize = sizeof(info);
    if (!monitor || !GetMonitorInfoW(monitor, &info)) {
        const int centerY = panel.top + (panel.bottom - panel.top) / 2;
        return centerY < GetSystemMetrics(SM_CYSCREEN) / 2;
    }

    const int centerY = panel.top + (panel.bottom - panel.top) / 2;
    const int screenMidY = info.rcMonitor.top
        + (info.rcMonitor.bottom - info.rcMonitor.top) / 2;
    return centerY < screenMidY;
}

RECT PanelRectFromLyricRect(const RECT& lyric) {
    RECT panel = lyric;
    const int barH = ToolbarPhysicalHeight();
    if (g_barAtBottom) panel.bottom += barH;
    else panel.top -= barH;
    return panel;
}

void RefreshBar();    // 定义在工具栏那一段，这里只需要名字
void ResetBarIdle();  // 同上：把工具栏摆回空闲态（窗口化时隐去）
RECT BarLockIconRect(); // 同上：锁定悬停时小锁图标的矩形
void UpdateBarRegion(HWND hwnd, int width, int height);

void LayoutBar() {
    if (!g_hwnd || !g_hwndBar) return;
    RECT p{};
    GetWindowRect(g_hwnd, &p);
    const int barH = ToolbarPhysicalHeight();

    // 两种形态：锁定悬停时只占面板右上/右下角的小锁图标；其余情况贴在歌词窗
    // 靠屏幕中心的一侧。
    RECT want;
    if (g_barLockIcon) {
        want = BarLockIconRect();
    } else if (g_settings.fullscreen) {
        want = RECT{0, 0, GetSystemMetrics(SM_CXSCREEN), barH};
    } else if (g_barAtBottom) {
        want = RECT{p.left, p.bottom, p.right, p.bottom + barH};
    } else {
        want = RECT{p.left, p.top - barH, p.right, p.top};
    }

    RECT cur{};
    GetWindowRect(g_hwndBar, &cur);
    if (cur.left != want.left || cur.top != want.top ||
        cur.right != want.right || cur.bottom != want.bottom) {
        SetWindowPos(g_hwndBar, HWND_TOPMOST, want.left, want.top,
                     want.right - want.left, want.bottom - want.top,
                     SWP_NOACTIVATE);   // 可见性由 ShowWindow 单独管
    }
}


// ── 窗口 ──────────────────────────────────────────────────
void SetVisible(bool visible) {
    g_visible = visible;
    UpdateSettingsSnapshot();
    // 两个窗口是一体的，必须一起显隐 —— 只藏歌词窗会留一条工具栏孤零零挂在屏幕上
    ShowWindow(g_hwnd, visible ? SW_SHOWNOACTIVATE : SW_HIDE);
    if (visible) {
        // 工具栏的显隐平时由悬停决定（见 PollBarHover），这里先按**空闲态**摆好：
        // 刚被唤回来的那一刻鼠标未必在面板上，整条挂着就又把桌面挡住了。
        ResetBarIdle();
    } else {
        ShowWindow(g_hwndBar, SW_HIDE);
    }
    util::Log(L"[宿主] 悬浮窗 %s", visible ? L"显示" : L"隐藏");
}

void SetLocked(bool locked) {
    if (g_settings.locked == locked) return;
    g_settings.locked = locked;
    ApplyLyricClickThrough();
    PushSettings();
    SaveSettings();
    // 锁定与未锁定的工具栏**形态**本来就不同（锁定 = 悬停时的小锁图标，未锁定 = 悬停时整条），
    // 所以这里要摆回空闲态重来一遍，而不是只重排按钮。
    ResetBarIdle();
    RefreshBar();
    util::Log(L"[宿主] 桌面歌词%s",
              locked ? L"已锁定（歌词区点击穿透，悬停时显示锁图标）"
                     : L"已解锁（可拖动、可缩放）");
    // 锁定之后鼠标基本都穿到桌面去了，热键与托盘菜单是另外两条解锁路径
}

// ── 面板的拖动与缩放 ──────────────────────────────────────
//
// 未锁定时页面命中底色让分层歌词窗收得到鼠标事件；但那些事件到不了宿主的
// WM_NCHITTEST（WebView2 的子窗口铺满客户区，见点击穿透那段），所以由页面判断
// 这一下是拖动还是缩放哪条边，发命令过来，宿主在这里起系统的移动/缩放循环。
//
// 配方是经典的 ReleaseCapture + 自己给自己发 WM_NCLBUTTONDOWN：系统会照命中码
// 跑起一整套原生循环，贴边吸附、双击最大化之类的行为都是白送的。lParam 必须是
// 当前光标的屏幕坐标 —— 循环靠它算抓取点与窗口原点的偏移，给 0 会让窗口瞬移。
void StartPanelDragOrResize(WPARAM hitCode) {
    if (!g_hwnd) return;
    POINT pt{};
    if (!GetCursorPos(&pt)) return;
    ReleaseCapture();
    SendMessageW(g_hwnd, WM_NCLBUTTONDOWN, hitCode, MAKELPARAM(pt.x, pt.y));
}

// 页面发来的 zone 名字 → 命中码。名字与 overlay.html 里的 zoneAt() 一一对应。
WPARAM HitCodeForZone(const std::wstring& zone) {
    if (zone == L"left")         return HTLEFT;
    if (zone == L"right")        return HTRIGHT;
    if (zone == L"top")          return HTTOP;
    if (zone == L"bottom")       return HTBOTTOM;
    if (zone == L"topleft")      return HTTOPLEFT;
    if (zone == L"topright")     return HTTOPRIGHT;
    if (zone == L"bottomleft")   return HTBOTTOMLEFT;
    if (zone == L"bottomright")  return HTBOTTOMRIGHT;
    return HTCAPTION;
}

// ── 页面发来的命令 ────────────────────────────────────────
// 工具栏已经不在页面里了（见工具栏那段），所以页面发来的只剩拖动/缩放这一路。
// cmd 用固定串而不是带参数的对象：web_host 只把 cmd 字段解出来传进来，多余的
// 字段要自己再解一遍 JSON，不值当。
void HandlePageCommand(const std::wstring& cmd, const std::wstring&) {
    static const wchar_t* kResizePrefix = L"resize-";
    if (cmd == L"drag") {
        if (g_settings.locked) return;   // 锁定后窗口本来就穿不透，这一路不会来
        StartPanelDragOrResize(HTCAPTION);
    } else if (cmd.rfind(kResizePrefix, 0) == 0) {
        if (g_settings.locked || g_settings.fullscreen) return;
        StartPanelDragOrResize(HitCodeForZone(cmd.substr(wcslen(kResizePrefix))));
    } else {
        util::Log(L"[宿主] 未知的页面命令: %ls", cmd.c_str());
    }
}

// 把窗口尺寸夹进上下限。WM_GETMINMAXINFO 已经在拖拽缩放时管了一道，这里再兜
// 一次底：配置文件里存的旧 rect、或者上限变小了，都可能让窗口落在范围外。
void ClampRectToLimits(RECT& r) {
    RECT wa{};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &wa, 0);
    const int maxW = std::max<LONG>(1, wa.right - wa.left);
    const int maxH = std::max<LONG>(1, wa.bottom - wa.top);

    const int w = std::max(LogicalToPhysical(g_settings.minWidth),
                           std::min<int>(r.right - r.left, maxW));
    const int h = std::max(LogicalToPhysical(g_settings.minHeight),
                           std::min<int>(r.bottom - r.top, maxH));
    r.right  = r.left + w;
    r.bottom = r.top + h;
}

RECT CurrentTargetRect() {
    if (!g_settings.fullscreen) {
        RECT r = g_settings.windowedRect;
        ClampRectToLimits(r);
        return r;
    }
    // 主显示器全屏。多显示器暂不支持，见 README 的已知限制。
    return RECT{0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)};
}

void ApplyGeometry() {
    const RECT r = CurrentTargetRect();
    const int barH = ToolbarPhysicalHeight();
    // r 是整块面板；上半屏时把工具栏放在下边，歌词窗相应占上半块。
    const bool wasAtBottom = g_barAtBottom;
    g_barAtBottom = ShouldPlaceToolbarAtBottom(r);
    const int lyricTop = r.top + (g_barAtBottom ? 0 : barH);
    SetWindowPos(g_hwnd, HWND_TOPMOST, r.left, lyricTop,
                 std::max<LONG>(1, r.right - r.left),
                 std::max<LONG>(1, r.bottom - r.top - barH),
                 SWP_NOACTIVATE | SWP_SHOWWINDOW);
    if (wasAtBottom != g_barAtBottom && g_hwndBar) {
        RECT rc{};
        GetClientRect(g_hwndBar, &rc);
        UpdateBarRegion(g_hwndBar, rc.right, rc.bottom);
    }
    LayoutBar();
}

void ApplyVisibility() {
    ShowWindow(g_hwnd, SW_SHOWNOACTIVATE);
    SetWindowPos(g_hwnd, HWND_TOPMOST, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    ShowWindow(g_hwndBar, SW_SHOWNOACTIVATE);
    LayoutBar();
}

void ToggleVisible() { SetVisible(!g_visible); }

void ToggleFullscreen() {
    if (g_settings.fullscreen) {
        // 退出全屏前记下位置，下次切回来能回到原处。存的是整块面板，所以要把
        // 工具栏那一条加回来 —— 窗口本身只有歌词区。
        RECT lyric{};
        GetWindowRect(g_hwnd, &lyric);
        g_settings.windowedRect = PanelRectFromLyricRect(lyric);
    }
    g_settings.fullscreen = !g_settings.fullscreen;
    ApplyGeometry();
    // 全屏与窗口化的工具栏形态不一样（全屏时面板就是整个屏幕，恒等于悬停，整条常驻），
    // 摆回空闲态让它跟着切过去。
    ResetBarIdle();
    SaveSettings();
    util::Log(L"[宿主] %s", g_settings.fullscreen ? L"已切到全屏" : L"已切到窗口化");
}

/**
 * 隐藏 / 放回网易云的原生桌面歌词窗。
 *
 * 原本托盘菜单和 Ctrl+Alt+N 里各有一份一模一样的实现，插件设置页要当第三份 ——
 * 收成一个。放回时得**立刻**把它显示回来，否则用户按了开关却看不到任何变化，
 * 那一秒的定时压制（HideNativeLyricsWindow）会让人以为开关坏了。
 */
void SetHideNative(bool hide) {
    g_settings.hideNative = hide;
    SaveSettings();
    util::Log(L"[宿主] 隐藏原生歌词 = %s", hide ? L"开" : L"关");
    if (!hide) {
        HWND native = FindWindowW(L"DesktopLyrics", L"桌面歌词");
        if (native) ShowWindow(native, SW_SHOWNOACTIVATE);
    }
}

/**
 * 面板不透明度，0..95 的百分比（页面那边收到的是它除以 100）。
 *
 * 托盘菜单与热键是「加一点 / 减一点」（ChangeBgAlpha），插件设置页给的是绝对值，
 * 两条路都落到这里。幂等：设置页会把整份设置重推一遍，值没变就不该写盘重绘。
 */
void SetBgAlpha(int pct) {
    const int v = std::max(0, std::min(95, pct));
    if (v == g_settings.bgAlpha) return;
    g_settings.bgAlpha = v;
    PushSettings();
    SaveSettings();
    RefreshBar();   // 工具栏跟着面板一起调透明度，否则两块板子会分层
    util::Log(L"[宿主] 面板不透明度 = %d%%", v);
}

void ChangeBgAlpha(int delta) { SetBgAlpha(g_settings.bgAlpha + delta); }

// ── 托盘 ──────────────────────────────────────────────────
NOTIFYICONDATAW MakeTrayData() {
    NOTIFYICONDATAW nid{};
    nid.cbSize = sizeof(nid);
    nid.hWnd = g_hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    nid.uCallbackMessage = WM_SKY_TRAY;
    nid.hIcon = LoadIconW(nullptr, IDI_APPLICATION);
    wcscpy_s(nid.szTip, kAppName);
    return nid;
}

void AddTrayIcon() {
    NOTIFYICONDATAW nid = MakeTrayData();
    if (Shell_NotifyIconW(NIM_ADD, &nid)) {
        g_trayAdded = true;
        util::Log(L"[宿主] 托盘图标已添加");
    } else {
        util::Log(L"[宿主] 托盘图标添加失败, err=%lu", GetLastError());
    }
}

void RemoveTrayIcon() {
    if (!g_trayAdded) return;
    NOTIFYICONDATAW nid = MakeTrayData();
    Shell_NotifyIconW(NIM_DELETE, &nid);
    g_trayAdded = false;
}

void ShowTrayMenu() {
    enum : UINT { ID_VISIBLE = 1000, ID_LOCK, ID_NATIVE, ID_FULLSCREEN, ID_ALPHA_HI,
                  ID_ALPHA_LO, ID_RELOAD, ID_OPEN_LOG, ID_QUIT };

    HMENU menu = CreatePopupMenu();
    if (!menu) return;

    AppendMenuW(menu, MF_STRING, ID_VISIBLE, L"显示 / 隐藏悬浮窗\tCtrl+Alt+H");
    AppendMenuW(menu, MF_STRING | (g_settings.locked ? MF_CHECKED : 0), ID_LOCK,
                L"锁定桌面歌词（歌词区点击穿透）\tCtrl+Alt+L");
    AppendMenuW(menu, MF_STRING, ID_FULLSCREEN, L"全屏 / 窗口化\tCtrl+Alt+F");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING | (g_settings.hideNative ? MF_CHECKED : 0), ID_NATIVE,
                L"隐藏网易云原生歌词\tCtrl+Alt+N");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, ID_ALPHA_HI, L"面板更不透明\tCtrl+Alt+]");
    AppendMenuW(menu, MF_STRING, ID_ALPHA_LO, L"面板更透明\tCtrl+Alt+[");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, ID_RELOAD, L"重载页面\tCtrl+Alt+R");
    AppendMenuW(menu, MF_STRING, ID_OPEN_LOG, L"打开错误日志");
    AppendMenuW(menu, MF_STRING, ID_QUIT, L"退出");

    POINT pt{};
    GetCursorPos(&pt);
    // 托盘菜单的惯例：先抢前台，否则点别处菜单不消失
    SetForegroundWindow(g_hwnd);
    const UINT cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                                    pt.x, pt.y, 0, g_hwnd, nullptr);
    PostMessageW(g_hwnd, WM_NULL, 0, 0);
    DestroyMenu(menu);

    switch (cmd) {
        case ID_VISIBLE:    ToggleVisible(); break;
        case ID_LOCK:       SetLocked(!g_settings.locked); break;
        case ID_FULLSCREEN: ToggleFullscreen(); break;
        case ID_NATIVE:     SetHideNative(!g_settings.hideNative); break;
        case ID_ALPHA_HI: ChangeBgAlpha(+8); break;
        case ID_ALPHA_LO: ChangeBgAlpha(-8); break;
        case ID_RELOAD:     g_web.Reload(); break;
        case ID_OPEN_LOG:
            ShellExecuteW(nullptr, L"open", LogPath().c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            break;
        case ID_QUIT: DestroyWindow(g_hwnd); break;
        default: break;
    }
}

// ── 从 HTTP 线程回到 UI 线程 ──────────────────────────────
//
// 设置补丁与命令都可能动窗口（ShowWindow / SetWindowLongPtr / 拖动循环 / WebView2
// 的 Reload），而 HTTP 服务跑在自己的线程上。所以那边只把载荷堆分配后挂在
// WM_SKY_APPLY 上，真正的执行在 WndProc 里 —— 与 WM_SKY_PUSH 同一套做法。
//
// 反过来的代价是「响应先行」：HTTP 已经回了 {ok:true}，事情可能还没做完。对一条本地
// 控制通道来说没问题，而且设置页的权威值来自 GET /settings（读的是执行完之后的状态）。

struct PendingApply {
    bool settings = true;    // true = 设置补丁 JSON；false = 命令名
    std::string payload;
};

void PostApply(bool settings, const std::string& payload) {
    if (!g_hwnd) return;
    auto* p = new PendingApply{settings, payload};
    if (!PostMessageW(g_hwnd, WM_SKY_APPLY, 0, reinterpret_cast<LPARAM>(p))) delete p;
}

/**
 * 应用一份设置补丁（POST /settings 的载荷）。**在 UI 线程上执行。**
 *
 * 键不认识就保持原值不动，所以老插件、手写的 curl 都不会把设置改坏。
 * 新增一项设置时记得在这里加一行 —— 托盘菜单与设置页共用同一批 setter，
 * 逻辑不会分叉。
 */
void ApplySettingsPatch(const std::string& body) {
    bool any = false;

    int font = g_settings.fontSize;
    if (JsonIntField(body, "currentFontSize", &font)) {
        const int v = std::max(kMinFontSize, std::min(kMaxFontSize, font));
        if (v != g_settings.fontSize) { g_settings.fontSize = v; any = true; }
    }
    int secondaryFont = g_settings.secondaryFontSize;
    if (JsonIntField(body, "secondaryFontSize", &secondaryFont)) {
        const int v = std::max(kMinSecondaryFontSize,
            std::min(kMaxSecondaryFontSize, secondaryFont));
        if (v != g_settings.secondaryFontSize) {
            g_settings.secondaryFontSize = v;
            any = true;
        }
    }
    bool preferWord = g_settings.preferWordTiming;
    if (JsonBoolField(body, "preferWordTiming", &preferWord)
        && preferWord != g_settings.preferWordTiming) {
        g_settings.preferWordTiming = preferWord;
        any = true;
    }
    int ambient = g_settings.ambientMaxVisible;
    if (JsonIntField(body, "ambientMaxVisible", &ambient)) {
        const int v = std::max(kMinAmbientVisible, std::min(kMaxAmbientVisible, ambient));
        if (v != g_settings.ambientMaxVisible) { g_settings.ambientMaxVisible = v; any = true; }
    }
    bool transparent = g_settings.transparentBg;
    if (JsonBoolField(body, "transparentBg", &transparent)
        && transparent != g_settings.transparentBg) {
        g_settings.transparentBg = transparent;
        any = true;
    }
    // 辉光的明暗与浓度、副歌词开关：这三项纯属页面的事，宿主只负责落盘与推送，
    // 所以这里只改 g_settings —— 没有窗口副作用，不用走下面那批 setter。
    std::string polarity = g_settings.glowPolarity;
    if (JsonStringField(body, "glowPolarity", &polarity)) {
        const std::string v = polarity == "light" ? "light" : "dark";
        if (v != g_settings.glowPolarity) { g_settings.glowPolarity = v; any = true; }
    }
    int glow = g_settings.glowAlpha;
    if (JsonIntField(body, "glowAlpha", &glow)) {
        const int v = std::max(0, std::min(100, glow));
        if (v != g_settings.glowAlpha) { g_settings.glowAlpha = v; any = true; }
    }
    bool showTrans = g_settings.showTranslation;
    if (JsonBoolField(body, "showTranslation", &showTrans)
        && showTrans != g_settings.showTranslation) {
        g_settings.showTranslation = showTrans;
        any = true;
    }

    // 下面几项各自带副作用（重排工具栏、清穿透样式、挪窗口、动原生歌词窗），
    // 一律走托盘菜单用的那几个 setter —— 同一个动作只有一份实现。
    int alpha = 0;
    if (JsonIntField(body, "bgAlpha", &alpha)) { SetBgAlpha(alpha); any = true; }
    bool flag = false;
    if (JsonBoolField(body, "locked", &flag)) { SetLocked(flag); any = true; }
    if (JsonBoolField(body, "hideNative", &flag)) { SetHideNative(flag); any = true; }
    if (JsonBoolField(body, "fullscreen", &flag) && flag != g_settings.fullscreen) {
        ToggleFullscreen();
        any = true;
    }

    if (!any) {
        util::Log(L"[宿主] /settings 载荷里没有认识的键，忽略");
        return;
    }
    // 那几个 setter 自己已经存过盘了，这里再存一次是为了字号 / 时间轴等没有
    // 独立 setter 的设置。写同一个文件，幂等。
    SaveSettings();
    PushSettings();
    const std::string bodyBrief = TruncateUtf8(body, 512);
    util::Log(L"[宿主] 设置已更新：%hs", bodyBrief.c_str());
}

/** 插件设置页那几个动作按钮。名字与托盘菜单的一一对应。 */
void RunCommand(const std::string& name) {
    if (name == "reload") {
        g_web.Reload();
    } else if (name == "openLog") {
        ShellExecuteW(nullptr, L"open", LogPath().c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    } else if (name == "quit") {
        DestroyWindow(g_hwnd);
    } else if (name == "toggleVisible") {
        ToggleVisible();
    } else {
        util::Log(L"[宿主] 未知命令: %hs", name.c_str());
    }
}

// ── 工具栏窗口 ────────────────────────────────────────────
//
// 它是**原生绘制**的，不是页面。理由就是上面「点击穿透」那段的结论：它必须独立成
// 窗（穿透样式只能整窗生效），而为了画两个按钮再开一个 WebView2 的代价是第二个
// 浏览器进程（上百 MB）—— 而且 WebView2 不允许两个 Environment 共用同一个用户
// 数据目录，还得先把 web_host 改成共享 Environment。原生画几十行 GDI 就够了。
//
// 顺带白捡的好处：这个窗口里没有 WebView2 铺满客户区，它自己的 WM_NCHITTEST 与
// WM_LBUTTONDOWN 都是有效的，按钮命中、悬停、按下高亮、拖动、拉边缩放全都就近
// 处理，不用像歌词页那样绕一圈「页面发命令、宿主起循环」。
//
// 它永远不挂 WS_EX_TRANSPARENT —— 这正是整个设计的落点：锁定之后歌词区穿到桌面，
// 而这一条始终在，用户随时点得回来。

enum class BarCmd { Prev, PlayPause, Next, Lock, Unlock, Close };

struct BarButton {
    RECT           rc{};
    BarCmd         cmd = BarCmd::Lock;
    const wchar_t* text = L"";
};

// 5 = 中间那一组三个（上一曲 / 播放暂停 / 下一曲）+ 右侧最多两个（锁定或取消锁定、关闭）；
// 锁定悬停态则只有一个解锁图标按钮。
BarButton g_barButtons[5];
int       g_barCount = 0;          // 锁定悬停时 1，完整工具栏未锁定时 5
int       g_barHot = -1;           // 悬停的按钮下标，-1 = 不在按钮上
int       g_barPressed = -1;       // 按下时锁住的那一个；松开时要还是它才算数
bool      g_barTracking = false;
HFONT     g_barFont = nullptr;
// 标题能画到哪儿（右边界）。居中那组按钮的左沿与右侧那组的左沿取更靠左的那个 ——
// 长歌名得在钻到按钮底下之前就被省略号截住。
int       g_barTitleRight = 0;
// 那个播放/暂停按钮**当前画着**的是哪个字面（true = 「暂停」）。留着它是为了跟
// g_playing 比一下：插件每秒推一次进度，每次推都带来一个 playing，字面没变就不该
// 重排重画。由 RefreshBar 统一同步。
bool      g_barPlayingShown = true;

int BarButtonAt(POINT pt) {
    for (int i = 0; i < g_barCount; ++i) {
        if (PtInRect(&g_barButtons[i].rc, pt)) return i;
    }
    return -1;
}

/**
 * 量一段按钮文字要占多宽（含左右内边距）。
 *
 * 每次现开一个 DC：布局只在重排/重画时跑（不是每帧），几次 GetDC 的开销可以忽略，
 * 换来的是几个调用点不必各养一套「先 SelectObject 再 ReleaseDC」。
 *
 * GetDC 的判空是必要的：CreateWindowExW 会在返回之前就派发第一次 WM_SIZE，那时
 * g_hwndBar 还没赋值。用屏幕 DC 照样能量文字（字体是我们自己选进去的），后面
 * RefreshBar 还会再排一遍。
 */
int MeasureBarText(const wchar_t* text) {
    HDC dc = g_hwndBar ? GetDC(g_hwndBar) : GetDC(nullptr);
    HGDIOBJ oldFont = SelectObject(dc, g_barFont);
    SIZE sz{};
    GetTextExtentPoint32W(dc, text, static_cast<int>(wcslen(text)), &sz);
    SelectObject(dc, oldFont);
    ReleaseDC(g_hwndBar, dc);
    return sz.cx + LogicalToPhysical(10) * 2;   // 两侧各 10 逻辑像素的内边距
}

/** 那个「播放还是暂停」的按钮该写什么字：写的是**按下去会发生什么**。 */
const wchar_t* PlayPauseLabel() { return g_playing.load() ? L"暂停" : L"播放"; }

void LayoutBarButtons(int w, int h) {
    const int gap  = LogicalToPhysical(6);
    const int btnH = LogicalToPhysical(24);
    const int top  = (h - btnH) / 2;
    g_barCount = 0;

    // ── 锁定悬停态：小窗里只放一个原生绘制的锁图标按钮 ──
    if (g_barLockIcon) {
        const int side = std::max(1, std::min(LogicalToPhysical(22),
                                             h - LogicalToPhysical(8)));
        const int x = (w - side) / 2;
        const int y = (h - side) / 2;
        BarButton& b = g_barButtons[g_barCount++];
        b.cmd  = BarCmd::Unlock;
        b.text = L"";
        b.rc   = RECT{x, y, x + side, y + side};
        g_barTitleRight = 0;    // 图标态不画标题
        return;
    }

    // ── 中间那一组：上一曲 / 播放暂停 / 下一曲，**居中**排 ──
    // 播放控制是这一条上最常按的东西，跟锁定/关闭挤在右边不合适；
    // 标题从左往右画，正好在这组按钮的左沿收住。
    const wchar_t* midText[3] = {L"上一曲", PlayPauseLabel(), L"下一曲"};
    const BarCmd   midCmd[3]  = {BarCmd::Prev, BarCmd::PlayPause, BarCmd::Next};
    int midW = 0;
    for (int i = 0; i < 3; ++i) midW += MeasureBarText(midText[i]) + (i ? gap : 0);
    int left = (w - midW) / 2;
    const int midLeft = left;
    for (int i = 0; i < 3; ++i) {
        const int btnW = MeasureBarText(midText[i]);
        BarButton& b = g_barButtons[g_barCount++];
        b.cmd  = midCmd[i];
        b.text = midText[i];
        b.rc   = RECT{left, top, left + btnW, top + btnH};
        left += btnW + gap;
    }

    // ── 右侧那一组：从右往左排 ──
    // 锁定之后「关闭」不出现（理由见下面的 RunBarCommand），「取消锁定」自然落到最右。
    struct Def { BarCmd cmd; const wchar_t* text; };
    const bool locked = g_settings.locked;
    const Def defs[] = {
        {locked ? BarCmd::Unlock : BarCmd::Lock, locked ? L"取消锁定" : L"锁定"},
        {BarCmd::Close, L"关闭"},
    };
    const int margin = LogicalToPhysical(10);
    int right = w - margin;
    for (int i = ARRAYSIZE(defs) - 1; i >= 0; --i) {
        if (defs[i].cmd == BarCmd::Close && locked) continue;
        const int btnW = MeasureBarText(defs[i].text);
        BarButton& b = g_barButtons[g_barCount++];
        b.cmd  = defs[i].cmd;
        b.text = defs[i].text;
        b.rc   = RECT{right - btnW, top, right, top + btnH};
        right -= btnW + gap;
    }

    // 标题的右边界：两组按钮的左沿取更靠左的那个，再让开一个间距。
    // （right 出循环时已经是右侧那组最左按钮再往左一个 gap 了。）
    g_barTitleRight = std::min(midLeft, right + gap) - gap;
}

/** 标题栏那行字：`歌名 · 歌手`，缺一个就只写另一个，两个都没有才退回程序名。 */
std::wstring BarTitleText() {
    std::wstring s = g_trackTitle;
    if (!s.empty() && !g_trackArtist.empty()) s += L" · ";
    s += g_trackArtist;
    if (s.empty()) s = kAppName;
    return s;
}

/** 锁定悬停时的小锁图标窗：靠工具栏所在一侧的右角。 */
RECT BarLockIconRect() {
    const RECT panel = CurrentTargetRect();
    const int size = std::max(1, std::min({LogicalToPhysical(28),
        static_cast<int>(panel.right - panel.left),
        static_cast<int>(panel.bottom - panel.top)}));
    if (g_barAtBottom) {
        return RECT{panel.right - size, panel.bottom - size, panel.right, panel.bottom};
    }
    return RECT{panel.right - size, panel.top, panel.right, panel.top + size};
}

// 面板底色。歌词窗那边是 CSS 的 rgba(0,0,0,bgAlpha)，这边用整窗 LWA_ALPHA 做同样的
// 效果：窗口画纯黑，再按同一个百分比整体调透明度。这样按 Ctrl+Alt+[ ] 两块板子一起
// 变，不会分成上下两层。
//
// 下限 35%：bgAlpha 拧到 0 时歌词区就全透明了，工具栏要是跟着一起看不见，锁定时就
// 没有任何入口能把它点回来 —— 它是那一刻屏幕上唯一的按钮。
BYTE BarWindowAlpha() {
    const int pct = std::max(35, std::min(95, g_settings.bgAlpha));
    return static_cast<BYTE>(MulDiv(255, pct, 100));
}

void ApplyBarAlpha() {
    if (g_hwndBar) SetLayeredWindowAttributes(g_hwndBar, 0, BarWindowAlpha(), LWA_ALPHA);
}

// 锁定状态或面板透明度变了之后调用：重排按钮、重设整窗透明度，然后重画。
void RefreshBar() {
    if (!g_hwndBar) return;
    // 与 g_playing 对齐（见 g_barPlayingShown）：下一次 WM_SKY_PLAYSTATE 就有得比了
    g_barPlayingShown = g_playing.load();
    RECT rc{};
    GetClientRect(g_hwndBar, &rc);
    LayoutBarButtons(rc.right, rc.bottom);
    ApplyBarAlpha();
    InvalidateRect(g_hwndBar, nullptr, FALSE);
    util::Log(L"[工具栏] 重排：%d 个按钮（锁定=%d 形态=%ls）",
              g_barCount, g_settings.locked ? 1 : 0,
              g_barLockIcon ? L"锁图标" : L"整条");
}

// ── 工具栏的自动隐藏 ──────────────────────────────────────
//
// 需求是「平时别挡着桌面，鼠标移上来才出现」，而工具栏窗**收不到鼠标消息**：未锁定
// 时它干脆是隐的（WM_HIDE 之后没有 WM_MOUSEMOVE 可收），锁定时它可能只剩右侧角落一个
// 小锁图标、光标压根不在它上面。想靠它自己感知悬停是没有指望的，所以这里改成**轮询
// 光标**：拿着面板的矩形每 120ms 问一句「光标在不在里面」。
//
// 两种形态，由锁定状态与悬停状态决定：
//   未锁定 + 空闲 → 整条隐去（连窗口一起藏；工具栏所在侧空出来）
//   锁定   + 空闲 → 工具栏完全隐去
//   未锁定 + 悬停 → 显示完整工具栏
//   锁定   + 悬停 → 只显示右上/右下角的小锁图标，点击它可以解锁
//
// 锁定后歌词区会点击穿透，所以这里仍需要一个极简入口供用户解锁；它随面板悬停出现，
// 离开后收起，不常驻桌面，也不会在锁定时显示其它工具栏按钮。

void RevealBar() {
    g_barRevealed = true;
    g_barLockIcon = g_settings.locked;
    g_barHoverSince = 0;
    ShowWindow(g_hwndBar, SW_SHOWNOACTIVATE);
    LayoutBar();
    RefreshBar();
}

void CollapseBar() {
    g_barRevealed = false;
    g_barLeaveSince = 0;
    // 窗口要藏/要缩了，悬停与按下的下标就作废了 —— 不主动清掉的话，下次展开时
    // 那个按钮会带着上一次的「悬停高亮」画出来（WM_MOUSELEAVE 不一定还送得到）。
    g_barHot = -1;
    g_barTracking = false;
    g_barLockIcon = false;
    ShowWindow(g_hwndBar, SW_HIDE);
    util::Log(L"[工具栏] 隐去");
}

/**
 * 把工具栏摆回空闲态并重新计时。锁定 / 全屏 / 显隐切换之后都要走一遍 ——
 * 那几种切换都会让「空闲时该长什么样」变掉。
 */
void ResetBarIdle() {
    g_barRevealed = false;
    g_barHoverSince = 0;
    g_barLeaveSince = 0;
    if (!g_hwndBar || !g_visible) return;   // 整块面板都收着，别把工具栏单独弄出来

    if (g_settings.fullscreen && !g_settings.locked) {
        // 未锁定全屏时完整工具栏常驻，不参与自动隐藏。
        g_barRevealed = true;
        g_barLockIcon = false;
        ShowWindow(g_hwndBar, SW_SHOWNOACTIVATE);
        LayoutBar();
        RefreshBar();
        return;
    }
    g_barLockIcon = false;
    ShowWindow(g_hwndBar, SW_HIDE);
}

void PollBarHover() {
    if (!g_hwnd || !g_hwndBar || !g_visible) return;
    // 不自动隐藏的几种情况：
    //   未锁定全屏 —— 完整工具栏常驻；锁定全屏仍按屏幕矩形检测悬停
    //   按着按钮 —— 藏窗口会把鼠标捕获一起断掉，那次点击就废了
    //   系统正跑移动/缩放循环 —— 同理，那是宿主自己的窗口在收鼠标
    if (g_settings.fullscreen && !g_settings.locked) return;
    if (g_barPressed >= 0) return;
    if (GetCapture() == g_hwnd || GetCapture() == g_hwndBar) return;

    POINT pt{};
    if (!GetCursorPos(&pt)) return;
    // 整块面板（含工具栏那一条）：悬停工具栏自己也算。
    const RECT panel = CurrentTargetRect();
    const bool inside = PtInRect(&panel, pt) != 0;
    const DWORD now = GetTickCount();

    if (inside) {
        g_barLeaveSince = 0;
        if (!g_barHoverSince) g_barHoverSince = now;
    } else {
        g_barHoverSince = 0;
        if (!g_barLeaveSince) g_barLeaveSince = now;
    }

    if (g_barRevealed) {
        if (!inside && g_barLeaveSince && now - g_barLeaveSince >= kHideGraceMs) CollapseBar();
    } else if (inside && g_barHoverSince && now - g_barHoverSince >= kRevealDwellMs) {
        RevealBar();
    }
}

/** 用 GDI 几何图形画单色锁头，避免字体回退或彩色 emoji 带来的显示差异。 */
void PaintLockGlyph(HDC dc, const RECT& rc, COLORREF color) {
    const int cx = (rc.left + rc.right) / 2;
    const int cy = (rc.top + rc.bottom) / 2;
    const int stroke = std::max(1, LogicalToPhysical(2));

    HPEN pen = CreatePen(PS_SOLID, stroke, color);
    if (!pen) return;
    HGDIOBJ oldPen = SelectObject(dc, pen);
    HGDIOBJ oldBrush = SelectObject(dc, GetStockObject(HOLLOW_BRUSH));

    const int shackleWidth = LogicalToPhysical(9);
    const int shackleHeight = LogicalToPhysical(12);
    RoundRect(dc,
              cx - shackleWidth / 2, cy - LogicalToPhysical(8),
              cx + shackleWidth / 2, cy - LogicalToPhysical(8) + shackleHeight,
              LogicalToPhysical(8), LogicalToPhysical(8));

    HBRUSH bodyBrush = CreateSolidBrush(color);
    HPEN bodyPen = CreatePen(PS_SOLID, 1, color);
    if (bodyBrush && bodyPen) {
        SelectObject(dc, bodyBrush);
        SelectObject(dc, bodyPen);
        const int bodyWidth = LogicalToPhysical(14);
        const int bodyHeight = LogicalToPhysical(10);
        RoundRect(dc,
                  cx - bodyWidth / 2, cy - LogicalToPhysical(2),
                  cx + bodyWidth / 2, cy - LogicalToPhysical(2) + bodyHeight,
                  LogicalToPhysical(3), LogicalToPhysical(3));
    }

    SelectObject(dc, oldBrush);
    SelectObject(dc, oldPen);
    if (bodyPen) DeleteObject(bodyPen);
    if (bodyBrush) DeleteObject(bodyBrush);
    DeleteObject(pen);
}

void PaintBar(HWND hwnd, HDC dc) {
    RECT rc{};
    GetClientRect(hwnd, &rc);

    // 整窗透明度交给 LWA_ALPHA，这里画纯黑
    HBRUSH bg = CreateSolidBrush(RGB(0, 0, 0));
    FillRect(dc, &rc, bg);
    DeleteObject(bg);

    SetBkMode(dc, TRANSPARENT);
    HGDIOBJ oldFont = SelectObject(dc, g_barFont);

    if (!g_barLockIcon) {
        // 与歌词面板之间一条发丝线，让两块看起来是同一块板子；外侧边缘保持干净。
        // 锁图标态省掉：那时候它贴在角落，横线会从半路断开。
        RECT line = g_barAtBottom
            ? RECT{0, 0, rc.right, 1}
            : RECT{0, rc.bottom - 1, rc.right, rc.bottom};
        HBRUSH lb = CreateSolidBrush(RGB(48, 48, 52));
        FillRect(dc, &line, lb);
        DeleteObject(lb);

        // 左侧标题 = 正在放的歌名 · 歌手。它也是「这一条可以拖动」的视觉提示。
        // 右边界卡在居中那组按钮之前（见 LayoutBarButtons），长歌名会带省略号收住。
        const int margin = LogicalToPhysical(10);
        RECT title{margin, 0, std::max<LONG>(g_barTitleRight, margin), rc.bottom};
        const std::wstring text = BarTitleText();
        SetTextColor(dc, RGB(128, 128, 134));
        DrawTextW(dc, text.c_str(), -1, &title,
                  DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_NOPREFIX | DT_END_ELLIPSIS);
    }

    for (int i = 0; i < g_barCount; ++i) {
        const BarButton& b = g_barButtons[i];
        const bool down = (i == g_barPressed);
        const bool hot  = down || (i == g_barHot);
        if (g_barLockIcon) {
            if (hot) {
                HBRUSH fb = CreateSolidBrush(down ? RGB(61, 61, 64) : RGB(38, 38, 41));
                HPEN fp = CreatePen(PS_SOLID, 1, RGB(36, 36, 39));
                HGDIOBJ oldBrush = SelectObject(dc, fb);
                HGDIOBJ oldPen = SelectObject(dc, fp);
                RoundRect(dc, b.rc.left, b.rc.top, b.rc.right, b.rc.bottom,
                          LogicalToPhysical(8), LogicalToPhysical(8));
                SelectObject(dc, oldBrush);
                SelectObject(dc, oldPen);
                DeleteObject(fb);
                DeleteObject(fp);
            }
            PaintLockGlyph(dc, b.rc, hot ? RGB(255, 255, 255) : RGB(210, 210, 214));
            continue;
        }

        // 配色对着 skyline.css 里那套按钮给的：纯黑底上 rgba(255,255,255,.06)
        // 就是 15,15,15，悬停 .15 → 38，按下 .24 → 61；边框 rgba(255,255,255,.14)。
        const COLORREF fill = down ? RGB(61, 61, 64) : hot ? RGB(38, 38, 41)
                                                           : RGB(15, 15, 16);

        HBRUSH fb = CreateSolidBrush(fill);
        HPEN   fp = CreatePen(PS_SOLID, 1, RGB(36, 36, 39));
        HGDIOBJ of = SelectObject(dc, fb);
        HGDIOBJ op = SelectObject(dc, fp);
        // 12 = CSS 的 border-radius:6px（直径）
        RoundRect(dc, b.rc.left, b.rc.top, b.rc.right, b.rc.bottom,
                  LogicalToPhysical(12), LogicalToPhysical(12));
        SelectObject(dc, of);
        SelectObject(dc, op);
        DeleteObject(fb);
        DeleteObject(fp);

        SetTextColor(dc, hot ? RGB(255, 255, 255) : RGB(178, 178, 182));
        RECT tr = b.rc;
        DrawTextW(dc, b.text, -1, &tr, DT_SINGLELINE | DT_VCENTER | DT_CENTER | DT_NOPREFIX);
    }

    SelectObject(dc, oldFont);
}

void RunBarCommand(BarCmd cmd) {
    switch (cmd) {
        // 三个播放按钮：宿主不碰网易云的内部结构，只把命令排进队列（见 g_controlQueue），
        // 插件每 250ms 来取一次。所以按下之后**这里是不会有任何反应的** —— 队列空着还是
        // 被取走了，都看 skyline.log 里的错误记录。
        case BarCmd::Prev:
        case BarCmd::PlayPause:
        case BarCmd::Next: {
            const char* name = cmd == BarCmd::Prev ? "prev"
                             : cmd == BarCmd::Next ? "next" : "playPause";
            const wchar_t* label = cmd == BarCmd::Prev ? L"上一曲"
                                 : cmd == BarCmd::Next ? L"下一曲" : L"播放/暂停";
            const size_t n = PushControlCommand(name);
            util::Log(L"[工具栏] 按钮「%ls」→ 交给插件（队列 %zu）", label, n);
            break;
        }
        case BarCmd::Lock:
            util::Log(L"[工具栏] 按钮「锁定」");
            SetLocked(true);
            break;
        case BarCmd::Unlock:
            util::Log(L"[工具栏] 按钮「取消锁定」");
            SetLocked(false);
            break;
        case BarCmd::Close:
            // 「关闭悬浮歌词」= 收起窗口，不是退出进程 —— 真退出了用户就没有回来的
            // 路径了（托盘图标还在，但一般人不会去翻）。托盘菜单与 Ctrl+Alt+H 都能唤回。
            // 锁定态里这个按钮根本不出现（见 LayoutBarButtons）：那一刻误触一下，
            // 屏幕上就再没有能点的东西了。
            util::Log(L"[工具栏] 按钮「关闭」");
            SetVisible(false);
            break;
    }
}

LRESULT BarHitTest() {
    POINT pt{};
    GetCursorPos(&pt);
    ScreenToClient(g_hwndBar, &pt);

    // 按钮先判：它们在客户区里，要走 WM_LBUTTONDOWN 那一套
    if (BarButtonAt(pt) >= 0) return HTCLIENT;

    // 锁图标窗只有按钮本身响应点击。窄边空白处不执行拖动或缩放，歌词窗锁定后
    // 本来就不应该再被鼠标移动。
    if (g_barLockIcon) return HTCLIENT;

    // 其余部分归「拖动面板」和「拉边缩放」。工具栏窗里没有 WebView2 铺满客户区，
    // 所以只把朝屏幕外侧的一条边作为上下缩放边；内侧工具栏区域仍按拖动处理。
    if (!g_settings.fullscreen) {
        RECT rc{};
        GetClientRect(g_hwndBar, &rc);
        const int b = LogicalToPhysical(kResizeBorder);
        const bool left = pt.x < b;
        const bool right = pt.x >= rc.right - b;
        const bool top = pt.y < b;
        const bool bottom = pt.y >= rc.bottom - b;
        const bool outer = g_barAtBottom ? bottom : top;
        if (outer && left)  return g_barAtBottom ? HTBOTTOMLEFT : HTTOPLEFT;
        if (outer && right) return g_barAtBottom ? HTBOTTOMRIGHT : HTTOPRIGHT;
        if (left)         return HTLEFT;
        if (right)        return HTRIGHT;
        if (outer)         return g_barAtBottom ? HTBOTTOM : HTTOP;
    }
    return HTCAPTION;
}

void UpdateBarRegion(HWND hwnd, int width, int height) {
    if (!hwnd) return;
    // 外侧两个角要圆，内侧边延伸一个半径以裁掉内侧圆角。
    const int r = LogicalToPhysical(10);
    HRGN rgn = g_barAtBottom
        ? CreateRoundRectRgn(0, -r, width + 1, height + 1, 2 * r, 2 * r)
        : CreateRoundRectRgn(0, 0, width + 1, height + r + 1, 2 * r, 2 * r);
    SetWindowRgn(hwnd, rgn, TRUE);   // 交给系统，不用自己删
}

LRESULT CALLBACK BarWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_SIZE: {
            const int w = LOWORD(lp), h = HIWORD(lp);
            LayoutBarButtons(w, h);
            // 区域会一并裁掉命中测试，角上那几像素点不到 —— 无所谓。
            UpdateBarRegion(hwnd, w, h);
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        }

        case WM_NCHITTEST:
            return BarHitTest();

        // 系统把这一下判成了「非客户区」（HTCAPTION / HTLEFT …），但被拖的会是工具栏
        // 自己 —— 它是独立窗口。转给歌词窗，让整套原生循环去动面板，工具栏再在
        // LayoutBar 里跟着重新排。lParam 必须给当前光标的屏幕坐标（循环靠它算偏移）。
        case WM_NCLBUTTONDOWN: {
            if (!g_hwnd) return 0;
            POINT pt{};
            GetCursorPos(&pt);
            ReleaseCapture();
            SendMessageW(g_hwnd, WM_NCLBUTTONDOWN, wp, MAKELPARAM(pt.x, pt.y));
            return 0;
        }

        case WM_SETCURSOR: {
            if (LOWORD(lp) == HTCLIENT) {
                POINT pt{};
                GetCursorPos(&pt);
                ScreenToClient(hwnd, &pt);
                SetCursor(LoadCursorW(nullptr, BarButtonAt(pt) >= 0 ? IDC_HAND : IDC_ARROW));
                return TRUE;
            }
            // 缩放边/标题栏的光标交给 DefWindowProc，它按命中码自己给
            return DefWindowProcW(hwnd, msg, wp, lp);
        }

        case WM_MOUSEMOVE: {
            const POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
            const int hot = g_barPressed >= 0 ? g_barPressed : BarButtonAt(pt);
            if (hot != g_barHot) {
                g_barHot = hot;
                InvalidateRect(hwnd, nullptr, FALSE);
            }
            if (!g_barTracking) {
                TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
                if (TrackMouseEvent(&tme)) g_barTracking = true;
            }
            return 0;
        }
        case WM_MOUSELEAVE:
            g_barTracking = false;
            if (g_barHot != -1 || g_barPressed != -1) {
                g_barHot = -1;
                g_barPressed = -1;
                InvalidateRect(hwnd, nullptr, FALSE);
            }
            return 0;

        case WM_LBUTTONDOWN: {
            const POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
            g_barPressed = BarButtonAt(pt);
            g_barHot = g_barPressed;
            SetCapture(hwnd);
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        }
        case WM_LBUTTONUP: {
            const POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
            ReleaseCapture();
            const int pressed = g_barPressed;
            g_barPressed = -1;
            g_barHot = BarButtonAt(pt);
            InvalidateRect(hwnd, nullptr, FALSE);
            // 按下与松开必须落在同一个按钮上才算数，中途滑出去就取消 —— 和系统按钮一致
            if (pressed >= 0 && pressed == g_barHot) RunBarCommand(g_barButtons[pressed].cmd);
            return 0;
        }

        case WM_ERASEBKGND:
            return 1;   // 整块都在 WM_PAINT 里画，不刷背景免闪

        case WM_PAINT: {
            PAINTSTRUCT ps{};
            HDC dc = BeginPaint(hwnd, &ps);
            PaintBar(hwnd, dc);
            EndPaint(hwnd, &ps);
            return 0;
        }

        case WM_DESTROY:
            if (g_barFont) {
                DeleteObject(g_barFont);
                g_barFont = nullptr;
            }
            return 0;

        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

// 工具栏窗的创建。字体必须先建好：LayoutBarButtons 要靠它量文字宽度才能定按钮大小，
// 而 CreateWindowExW 会立刻触发一次 WM_SIZE。
bool CreateBarWindow(HINSTANCE hInst) {
    // 12px 对应 CSS 那边 12px 的字号。微软雅黑是 Windows 上中文小字号最稳的选择，
    // 而且不带 emoji —— GDI 的 DrawText 画彩色 emoji 要看字体链接，不可靠，
    // 所以原生工具栏这边的按钮文案是纯文字。
    g_barFont = CreateFontW(-LogicalToPhysical(12), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
                            DEFAULT_CHARSET, OUT_TT_PRECIS, CLIP_DEFAULT_PRECIS,
                            CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_DONTCARE,
                            L"Microsoft YaHei UI");
    if (!g_barFont) util::Log(L"[工具栏] 字体创建失败，退回系统默认字体");

    // WS_EX_LAYERED 是给整窗 LWA_ALPHA 用的（工具栏没有 WebView2，用不上逐像素透明）
    const DWORD exStyle = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_LAYERED;
    g_hwndBar = CreateWindowExW(exStyle, kWndClassBar, kAppName, WS_POPUP,
                                0, 0, 100, LogicalToPhysical(g_settings.toolbarHeight),
                                nullptr, nullptr, hInst, nullptr);
    if (!g_hwndBar) return false;
    ApplyBarAlpha();
    return true;
}

// ── 热键 ──────────────────────────────────────────────────
// 悬浮窗带 WS_EX_NOACTIVATE，永远拿不到键盘焦点，所以只能注册全局热键。
void RegisterHotkeys() {    // key 是给人看的按键名，不要从 vk 反推：字母键的 VK 码恰好等于其 ASCII
    // 大写（VK_R == 'R'），但 OEM 键不是 —— VK_OEM_4/6 是 0xDB/0xDD，当字符
    // 打印出来是 Û/Ý。
    struct Key { int id; UINT vk; const wchar_t* key; const wchar_t* desc; };
    const Key keys[] = {
        {HK_QUIT,             'Q',      L"Q", L"退出"},
        {HK_TOGGLE_LOCK,      'L',      L"L", L"锁定/解锁桌面歌词"},
        {HK_ALPHA_DOWN,       VK_OEM_4, L"[", L"面板更透明"},
        {HK_ALPHA_UP,         VK_OEM_6, L"]", L"面板更不透明"},
        {HK_TOGGLE_VISIBLE,   'H',      L"H", L"显示/隐藏悬浮窗"},
        {HK_TOGGLE_NATIVE,    'N',      L"N", L"隐藏/恢复原生歌词"},
        {HK_TOGGLE_FULLSCREEN,'F',      L"F", L"全屏/窗口化"},
        {HK_RELOAD,           'R',      L"R", L"重载页面"},
    };
    const UINT mod = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT;
    util::Log(L"[热键]");
    for (const auto& k : keys) {
        const BOOL ok = RegisterHotKey(g_hwnd, k.id, mod, k.vk);
        util::Log(L"  Ctrl+Alt+%-2ls %-16ls %s",
                  k.key, k.desc, ok ? L"√" : L"注册失败（可能被占用）");
    }
}

// ── 窗口过程 ──────────────────────────────────────────────
/** WM_SKY_TRACK 的载荷落地：只改「说了话」的那几项，然后重画标题栏。 */
void ApplyTrackUpdate(const TrackUpdate& t) {
    if (t.haveTitle)  g_trackTitle  = t.title;
    if (t.haveArtist) g_trackArtist = t.artist;
    util::Log(L"[工具栏] 曲目：%ls", BarTitleText().c_str());
    RefreshBar();
}

/** 网易云正常退出时主进程与渲染进程都会消失；插件心跳只用来确认本窗曾由 NCM 驱动。 */
bool IsNcmProcessRunning() {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return true;  // 查询失败时宁可保留窗口

    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (!Process32FirstW(snapshot, &entry)) {
        CloseHandle(snapshot);
        return true;  // 查询失败时宁可保留窗口
    }

    bool found = false;
    do {
        if (CompareStringOrdinal(entry.szExeFile, -1, L"cloudmusic.exe", -1, TRUE) == CSTR_EQUAL
            || CompareStringOrdinal(entry.szExeFile, -1, L"cloudmusicn.exe", -1, TRUE) == CSTR_EQUAL) {
            found = true;
            break;
        }
        SetLastError(ERROR_SUCCESS);
    } while (Process32NextW(snapshot, &entry));
    const DWORD enumerationError = GetLastError();
    CloseHandle(snapshot);

    // 正常遍历结束时是 ERROR_NO_MORE_FILES；其他错误视为「状态未知」，避免误关窗。
    return found || enumerationError != ERROR_NO_MORE_FILES;
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_SIZE: {
            RECT rc{};
            GetClientRect(hwnd, &rc);
            g_web.Resize(rc);
            LayoutBar();   // 工具栏紧贴歌词窗，尺寸一变就得跟着排
            return 0;
        }
        case WM_MOVE:
            LayoutBar();
            return 0;

        case sky::WM_SKY_PUSH:
            g_web.HandlePushMessage(lp);
            return 0;

        // HTTP 线程递过来的「照着办」（插件设置页的写路径，见 PostApply）。
        // 载荷的所有权在这一刻移交过来，不管走哪条分支都得释放。
        case WM_SKY_APPLY: {
            std::unique_ptr<PendingApply> p(reinterpret_cast<PendingApply*>(lp));
            if (p) {
                if (p->settings) ApplySettingsPatch(p->payload);
                else RunCommand(p->payload);
            }
            return 0;
        }

        // 曲目信息（歌名/歌手）：与上面同一套所有权规矩
        case WM_SKY_TRACK: {
            std::unique_ptr<TrackUpdate> t(reinterpret_cast<TrackUpdate*>(lp));
            if (t) ApplyTrackUpdate(*t);
            return 0;
        }

        // 播放状态变了：只是那个按钮的字面要在「播放」与「暂停」之间翻一下。
        // 状态本身是 g_playing（HTTP 线程已经写好了），这里读它就行。
        //
        // 只有字面**真的**变了才重排重画：插件每秒推一次进度，playing 就在载荷里，
        // 只在状态变化时更新，避免不必要的重绘。
        case WM_SKY_PLAYSTATE: {
            const bool playing = g_playing.load();
            if (playing != g_barPlayingShown) {
                RefreshBar();
                util::Log(L"[工具栏] 播放状态 → %ls", playing ? L"在播" : L"暂停");
            }
            return 0;
        }

        // 这里没有 WM_NCHITTEST，是有意的：WebView2 会在客户区里铺满自己的子窗口，
        // 本窗口的命中测试压根不会被问到（详见「点击穿透」那段）。未锁定时页面自己
        // 判断拖动还是缩放，发命令过来走 StartPanelDragOrResize；锁定后整窗
        // WS_EX_TRANSPARENT，鼠标直接穿到桌面。两条路都不经过这里。

        // 拖边框缩放时系统会来问尺寸上下限，钳制就发生在这一刻。
        // 注意这里量的是歌词窗，而上下限是给**整块面板**定的，所以高度要把工具栏
        // 那一条减掉 —— 否则最小高度会变成「歌词区的最小高度」，面板整体偏高。
        case WM_GETMINMAXINFO: {
            auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
            if (mmi && !g_settings.fullscreen) {
                RECT wa{};
                SystemParametersInfoW(SPI_GETWORKAREA, 0, &wa, 0);
                const int barH = ToolbarPhysicalHeight();
                mmi->ptMaxTrackSize.x = wa.right - wa.left;   // 上限 = 主屏工作区
                mmi->ptMaxTrackSize.y = std::max<LONG>(1, wa.bottom - wa.top - barH);
                mmi->ptMinTrackSize.x = LogicalToPhysical(g_settings.minWidth);
                mmi->ptMinTrackSize.y = std::max<LONG>(1, LogicalToPhysical(g_settings.minHeight) - barH);
            }
            return 0;
        }

        case WM_TIMER:
            if (wp == TIMER_HIDE_NATIVE) {
                HideNativeLyricsWindow();
            } else if (wp == TIMER_HOVER) {
                PollBarHover();
            } else if (wp == TIMER_NCM_PROCESS_POLL) {
                if (g_pluginHeartbeatSeen.load() && !IsNcmProcessRunning()) {
                    util::Log(L"[宿主] 检测到网易云进程已退出，关闭天际屏歌词");
                    DestroyWindow(hwnd);
                }
            }
            return 0;

        case WM_HOTKEY:
            switch (LOWORD(wp)) {
                case HK_QUIT:              DestroyWindow(hwnd); return 0;
                case HK_TOGGLE_LOCK:       SetLocked(!g_settings.locked); return 0;
                case HK_ALPHA_UP:          ChangeBgAlpha(+8); return 0;
                case HK_ALPHA_DOWN:        ChangeBgAlpha(-8); return 0;
                case HK_TOGGLE_VISIBLE:    ToggleVisible(); return 0;
                case HK_TOGGLE_FULLSCREEN: ToggleFullscreen(); return 0;
                case HK_TOGGLE_NATIVE:
                    SetHideNative(!g_settings.hideNative);
                    return 0;
                case HK_RELOAD:
                    g_web.Reload();
                    return 0;
                default: return 0;
            }

        case WM_SKY_TRAY:
            if (lp == WM_RBUTTONUP || lp == WM_LBUTTONUP) ShowTrayMenu();
            return 0;

        // 拖动与缩放都由页面/工具栏发起（见 StartPanelDragOrResize、BarWndProc），
        // 系统跑完那套原生循环、用户松开鼠标之后会走到这里。这一刻才是落盘的好时机：
        // 拖动途中 WM_MOVE 会来上百次，每次写文件既没必要也拖慢拖动。
        case WM_EXITSIZEMOVE:
            if (!g_settings.fullscreen) {
                RECT lyric{};
                GetWindowRect(hwnd, &lyric);
                // 量到的是歌词窗，存的是整块面板 —— 按工具栏所在侧补回那一条。
                RECT r = PanelRectFromLyricRect(lyric);
                ClampRectToLimits(r);
                // WM_GETMINMAXINFO 已经在拖的时候管了一道，这里是第二道：夹完尺寸
                // 若真的变了，得把窗口挪回去才算数。走 ApplyGeometry 而不是直接
                // SetWindowPos，是因为它还会把工具栏窗一起排好。
                g_settings.windowedRect = r;
                ApplyGeometry();
                SaveSettings();
                util::Log(L"[宿主] 面板位置已保存: %ld,%ld %ldx%ld",
                          r.left, r.top, r.right - r.left, r.bottom - r.top);
            }
            return 0;

        case WM_CLOSE:
            DestroyWindow(hwnd);
            return 0;

        case WM_DESTROY:
            KillTimer(hwnd, TIMER_HIDE_NATIVE);
            KillTimer(hwnd, TIMER_HOVER);
            KillTimer(hwnd, TIMER_NCM_PROCESS_POLL);
            for (int id : {HK_QUIT, HK_TOGGLE_LOCK, HK_ALPHA_UP, HK_ALPHA_DOWN,
                           HK_TOGGLE_VISIBLE, HK_TOGGLE_NATIVE, HK_TOGGLE_FULLSCREEN,
                           HK_RELOAD}) {
                UnregisterHotKey(hwnd, id);
            }
            RemoveTrayIcon();
            g_web.Close();
            g_http.Stop();
            if (g_hwndBar) DestroyWindow(g_hwndBar);
            SaveSettings();
            PostQuitMessage(0);
            return 0;

        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

// ── 单实例 ────────────────────────────────────────────────
HANDLE g_instanceMutex = nullptr;

bool AcquireSingleInstance() {
    g_instanceMutex = CreateMutexW(nullptr, TRUE, L"Local\\SkylineLyricOverlay_SingleInstance");
    if (!g_instanceMutex) return true;
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        util::Log(L"[宿主] 已有一个实例在运行，本次退出");
        return false;
    }
    return true;
}

}  // namespace

int APIENTRY wWinMain(HINSTANCE hInst, HINSTANCE, LPWSTR, int) {
    g_exeDir = util::ExeDir();
    g_webDir = util::JoinPath(g_exeDir, L"web");
    g_dataDir = util::JoinPath(util::DataDir(), L"skyline-overlay");

    RemoveLegacyLogs();
    util::LogInit(LogPath());
    util::Log(L"===== 天际屏宿主 v%ls =====", kVersion);
    util::Log(L"[宿主] exe 目录 = %ls", g_exeDir.c_str());
    util::Log(L"[宿主] 数据目录 = %ls", g_dataDir.c_str());

    if (!AcquireSingleInstance()) return 0;

    // 进程声明自己懂 DPI（优先 Per-Monitor V2），WebView2 才会按真实缩放渲染而不是被系统拉伸。
    // 必须在建任何窗口之前调用。
    if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
        SetProcessDPIAware();
    }

    // WebView2 要求线程先初始化 COM，否则 CreateCoreWebView2Environment 返回
    // CO_E_NOTINITIALIZED (0x800401F0)。
    const HRESULT hrCo = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    LoadSettings();
    util::Log(L"[设置] 背景=%d%% 锁定=%d 隐藏原生=%d 全屏=%d 最小=%dx%d 工具栏=%dpx",
              g_settings.bgAlpha, g_settings.locked, g_settings.hideNative,
              g_settings.fullscreen, g_settings.minWidth, g_settings.minHeight,
              g_settings.toolbarHeight);
    // %hs：util::Log 是宽格式，glowPolarity 是窄字符串（"dark"/"light"），用 %ls 会把
    // 四个字节当成一个 UTF-16 字来读，日志里就成了乱码。
    util::Log(L"[设置] 透明=%d 文字辉光=%hs/%d 副歌词=%d",
              g_settings.transparentBg ? 1 : 0, g_settings.glowPolarity.c_str(),
              g_settings.glowAlpha, g_settings.showTranslation ? 1 : 0);
    {
        const RECT& r = g_settings.windowedRect;
        util::Log(L"[设置] 窗口=%ld,%ld %ldx%ld 系统DPI=%u",
                  r.left, r.top, r.right - r.left, r.bottom - r.top, GetDpiForSystem());
    }

    // ── 窗口 ──
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    wc.lpszClassName = kWndClass;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = nullptr;   // 不刷背景，避免闪白
    if (!RegisterClassExW(&wc)) {
        util::Log(L"[致命] RegisterClassExW 失败, err=%lu", GetLastError());
        return 1;
    }

    // 工具栏窗另立一个窗口类。它不挂 WS_EX_LAYERED —— 那个样式是给 WebView2 的
    // 逐像素透明用的，工具栏没有 WebView2，透明改用整窗 LWA_ALPHA（见 RefreshBar）。
    WNDCLASSEXW wcb{};
    wcb.cbSize = sizeof(wcb);
    wcb.lpfnWndProc = BarWndProc;
    wcb.hInstance = hInst;
    wcb.lpszClassName = kWndClassBar;
    wcb.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wcb.hbrBackground = nullptr;
    if (!RegisterClassExW(&wcb)) {
        util::Log(L"[致命] 工具栏 RegisterClassExW 失败, err=%lu", GetLastError());
        return 1;
    }

    // 歌词窗本身不带 WS_EX_TRANSPARENT，穿透是按锁定状态增删的（ApplyLyricClickThrough）。
    // WS_EX_LAYERED 必须保留：WebView2 的逐像素透明靠它。
    const DWORD exStyle = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_LAYERED;

    // target 是整块面板（含工具栏那一条）；歌词窗按垂直位置留出工具栏区域。
    const RECT target = CurrentTargetRect();
    const int barH = ToolbarPhysicalHeight();
    g_barAtBottom = ShouldPlaceToolbarAtBottom(target);
    const int lyricTop = target.top + (g_barAtBottom ? 0 : barH);
    g_hwnd = CreateWindowExW(exStyle, kWndClass, kAppName, WS_POPUP,
                             target.left, lyricTop,
                             std::max<LONG>(1, target.right - target.left),
                             std::max<LONG>(1, target.bottom - target.top - barH),
                             nullptr, nullptr, hInst, nullptr);
    if (!g_hwnd) {
        util::Log(L"[致命] CreateWindowExW 失败, err=%lu", GetLastError());
        return 1;
    }

    if (!CreateBarWindow(hInst)) {
        util::Log(L"[致命] 工具栏窗创建失败, err=%lu", GetLastError());
        return 1;
    }

    // ── HTTP ──
    g_token = util::RandomToken(16);
    if (!g_http.Start(0, HandleHttp)) {
        util::Log(L"[致命] HTTP 服务启动失败");
        return 1;
    }

    // 把端口和令牌写给插件。插件读这个文件来找到我们。
    {
        char buf[256];
        sprintf_s(buf, "{\"port\":%u,\"token\":\"%s\",\"pid\":%lu,\"version\":\"%s\"}\n",
                  static_cast<unsigned>(g_http.Port()), g_token.c_str(),
                  GetCurrentProcessId(), util::ToUtf8(kVersion).c_str());
        if (util::WriteFile(PortPath(), buf)) {
            util::Log(L"[宿主] port.json 已写入: %ls", PortPath().c_str());
        } else {
            util::Log(L"[宿主] port.json 写入失败: %ls", PortPath().c_str());
        }
    }

    // ── WebView2 ──
    bool enableDevTools = false;
    {
        const LPWSTR cmdLine = GetCommandLineW();
        if (cmdLine && wcsstr(cmdLine, L"--devtools")) enableDevTools = true;
        wchar_t envBuf[16]{};
        const DWORD n = GetEnvironmentVariableW(L"SKYLINE_DEVTOOLS", envBuf, ARRAYSIZE(envBuf));
        if (n > 0 && wcscmp(envBuf, L"1") == 0) enableDevTools = true;
    }
    const std::wstring url =
        L"http://127.0.0.1:" + std::to_wstring(g_http.Port()) + L"/overlay.html";
    g_web.SetOnReady(FlushPendingToPage);
    g_web.SetOnCommand(HandlePageCommand);
    if (!g_web.Init(g_hwnd, util::JoinPath(g_dataDir, L"webview2"), url, enableDevTools)) {
        util::Log(L"[致命] WebView2 初始化失败");
        return 1;
    }

    // betterncm.app.exec 默认走 SW_HIDE，所以这里必须自己显示
    ShowWindow(g_hwnd, SW_SHOWNOACTIVATE);
    SetWindowPos(g_hwnd, HWND_TOPMOST, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);

    // 配置里存着 locked=1 的话，启动时就该是穿透的 —— 建窗时的样式是固定的，
    // 得在这里补一次。
    ApplyLyricClickThrough();
    // 工具栏按**空闲态**摆好：窗口化时先完全隐去，锁定状态也等悬停再显示小锁图标。
    // 刚启动时鼠标未必在面板上，整条挂着就又挡桌面了。
    ResetBarIdle();
    RefreshBar();

    AddTrayIcon();
    RegisterHotkeys();

    // 网易云会在切歌、切页面时把原生歌词窗重新显示出来，必须反复压
    SetTimer(g_hwnd, TIMER_HIDE_NATIVE, 1000, nullptr);
    HideNativeLyricsWindow();
    // 工具栏的悬停轮询（见 PollBarHover）：工具栏窗自己收不到鼠标消息，只能这边问
    SetTimer(g_hwnd, TIMER_HOVER, kHoverPollMs, nullptr);
    SetTimer(g_hwnd, TIMER_NCM_PROCESS_POLL, 1000, nullptr);

    util::Log(L"[宿主] 启动完成，等插件推送");
    util::Log(L"       健康检查: curl http://127.0.0.1:%u/health",
              static_cast<unsigned>(g_http.Port()));

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    if (g_instanceMutex) CloseHandle(g_instanceMutex);
    if (SUCCEEDED(hrCo)) CoUninitialize();

    // 正常退出时把 port.json 删掉。
    //
    // 它记录的是「宿主在哪儿」，进程没了这份信息就该跟着消失。留着会有两个后果：
    //   1. 插件下次启动会拿着一个死端口去连，白等一轮；
    //   2. 更要紧的 —— 插件分不清「宿主崩了」和「用户按了 Ctrl+Alt+Q 主动关的」。
    //      有了这个删除动作两者就能分开：文件还在却连不上 = 崩了，该拉起来；
    //      文件没了 = 用户关的，插件就不该在十秒后又把它拉回来。
    //
    // 只在正常退出这条路上删。单实例检查失败的那次是提前 return 的，走不到这里 ——
    // 那正是必须的：它会抹掉正在运行的那个实例的 port.json。
    if (!DeleteFileW(PortPath().c_str()) && GetLastError() != ERROR_FILE_NOT_FOUND) {
        util::Log(L"[宿主] port.json 删除失败（%lu），下次启动可能认成异常退出",
                  GetLastError());
    }

    util::Log(L"===== 宿主退出 =====");
    return 0;
}
