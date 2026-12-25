// WebView2 宿主：把渲染器页面挂到一个窗口上，并提供一条从任意线程向页面
// 推消息的通道。
//
// 线程约束：WebView2 的所有接口只能在创建它的线程（UI 线程）上调用。HTTP 服务
// 跑在另一个线程，所以 PostJson() 走 PostMessage 把字符串丢回 UI 线程再发。
#pragma once

#include <windows.h>

#include <functional>
#include <string>

namespace sky {

// 回调线程把待发送的 JSON 挂在 lParam 上（堆分配，由 UI 线程释放）。
// 消息循环里必须处理它，否则消息会一直堆积。
constexpr UINT WM_SKY_PUSH = WM_APP + 1;

class WebHost {
public:
    WebHost() = default;
    ~WebHost();

    WebHost(const WebHost&) = delete;
    WebHost& operator=(const WebHost&) = delete;

    // 异步创建环境与控制器。窗口必须已经创建。
    // enableDevTools 在发行版默认关闭，仅调试参数/环境变量开启。
    bool Init(HWND hwnd, const std::wstring& userDataDir, const std::wstring& url,
              bool enableDevTools = false);

    // 页面加载完成且脚本已就绪（页面主动上报）时回调，在 UI 线程上执行。
    void SetOnReady(std::function<void()> cb) { onReady_ = std::move(cb); }

    // 页面 → 宿主的通用命令通道：页面发 {type:'cmd', cmd:'lock'}，宿主在这里
    // 收到取出来的命令名。json 是原样的整条消息，带参数的命令自己再解析。
    // 在 UI 线程上执行 —— 回调里可以直接动窗口。
    void SetOnCommand(std::function<void(const std::wstring& cmd,
                                         const std::wstring& json)> cb) {
        onCommand_ = std::move(cb);
    }

    void Resize(const RECT& bounds);

    // 线程安全。字符串必须是合法 JSON 对象，宿主会原样转交给页面。
    void PostJson(const std::string& json);

    // 在 UI 线程上处理 WM_SKY_PUSH。返回 true 表示消息已被消费。
    bool HandlePushMessage(LPARAM lp);

    // 重新加载页面。必须在 UI 线程调用；页面就绪后会再次触发 OnReady，
    // 缓存的状态会在那时补发。
    void Reload();

    bool Ready() const { return ready_; }
    void Close();

private:
    struct Impl;
    Impl* impl_ = nullptr;

    HWND hwnd_ = nullptr;
    bool ready_ = false;
    std::wstring allowedPrefix_;
    std::function<void()> onReady_;
    std::function<void(const std::wstring&, const std::wstring&)> onCommand_;
};

}  // namespace sky
