#include "web_host.h"

#include <wrl/client.h>
#include <wrl/event.h>
#include <WebView2.h>

#include <string>

#include "util.h"

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

namespace sky {

struct WebHost::Impl {
    ComPtr<ICoreWebView2Controller> controller;
    ComPtr<ICoreWebView2>           webview;
    EventRegistrationToken          msgToken{};
    EventRegistrationToken          navToken{};
    EventRegistrationToken          newWindowToken{};
};

namespace {

// 从消息里取一个顶层字符串字段。页面发来的都是 {"type":"cmd","cmd":"lock"}
// 这种扁平对象，用不着完整 JSON 解析器；反过来，自己拼字符串也不安全，
// 所以统一走这里，按 JSON 的转义规则读。
bool JsonStringField(const std::wstring& json, const wchar_t* key, std::wstring* out) {
    const std::wstring needle = L"\"" + std::wstring(key) + L"\"";
    size_t pos = json.find(needle);
    if (pos == std::wstring::npos) return false;
    pos = json.find(L':', pos + needle.size());
    if (pos == std::wstring::npos) return false;
    pos = json.find(L'"', pos);
    if (pos == std::wstring::npos) return false;

    std::wstring value;
    for (++pos; pos < json.size(); ++pos) {
        const wchar_t c = json[pos];
        if (c == L'\\' && pos + 1 < json.size()) {
            value.push_back(json[++pos]);
            continue;
        }
        if (c == L'"') {
            *out = std::move(value);
            return true;
        }
        value.push_back(c);
    }
    return false;
}

}  // namespace

WebHost::~WebHost() { Close(); }

bool WebHost::Init(HWND hwnd, const std::wstring& userDataDir, const std::wstring& url) {
    hwnd_ = hwnd;
    impl_ = new Impl();

    EnsureDir(userDataDir);
    Log(L"[webview] user data folder = %ls", userDataDir.c_str());
    Log(L"[webview] 导航到 %ls", url.c_str());

    const HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(
        nullptr, userDataDir.c_str(), nullptr,
        Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [this, url](HRESULT res, ICoreWebView2Environment* env) -> HRESULT {
                if (FAILED(res) || !env) {
                    Log(L"[webview] 创建 Environment 失败 hr=0x%08lX —— WebView2 Runtime 是否已安装？",
                        static_cast<unsigned long>(res));
                    return res;
                }

                return env->CreateCoreWebView2Controller(
                    hwnd_,
                    Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [this, url](HRESULT res2, ICoreWebView2Controller* controller) -> HRESULT {
                            if (FAILED(res2) || !controller) {
                                Log(L"[webview] 创建 Controller 失败 hr=0x%08lX",
                                    static_cast<unsigned long>(res2));
                                return res2;
                            }

                            impl_->controller = controller;
                            impl_->controller->get_CoreWebView2(&impl_->webview);

                            RECT rc{};
                            GetClientRect(hwnd_, &rc);
                            impl_->controller->put_Bounds(rc);
                            impl_->controller->put_IsVisible(TRUE);

                            // 逐像素透明：Phase 0 已验证在窗口化宿主下生效
                            ComPtr<ICoreWebView2Controller2> c2;
                            if (SUCCEEDED(impl_->controller.As(&c2)) && c2) {
                                const COREWEBVIEW2_COLOR clear{0, 0, 0, 0};
                                const HRESULT h = c2->put_DefaultBackgroundColor(clear);
                                Log(L"[webview] 背景设为全透明 hr=0x%08lX",
                                    static_cast<unsigned long>(h));
                            } else {
                                Log(L"[webview] ICoreWebView2Controller2 不可用，"
                                    L"无法逐像素透明（会退回不透明黑）");
                            }

                            ComPtr<ICoreWebView2Settings> settings;
                            if (SUCCEEDED(impl_->webview->get_Settings(&settings)) && settings) {
                                settings->put_AreDefaultContextMenusEnabled(FALSE);
                                settings->put_IsStatusBarEnabled(FALSE);
                                settings->put_IsZoomControlEnabled(FALSE);
                                settings->put_AreDevToolsEnabled(TRUE);   // 出问题时要能查
                            }

                            // 页面 → 宿主
                            impl_->webview->add_WebMessageReceived(
                                Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                                    [this](ICoreWebView2*,
                                           ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                                        // 必须用 get_WebMessageAsJson：页面发的是对象，
                                        // TryGetWebMessageAsString 只对字符串消息有效，会直接失败。
                                        LPWSTR raw = nullptr;
                                        if (SUCCEEDED(args->get_WebMessageAsJson(&raw)) && raw) {
                                            const std::wstring msg(raw);
                                            CoTaskMemFree(raw);

                                            std::wstring type;
                                            if (JsonStringField(msg, L"type", &type)) {
                                                if (type == L"ready") {
                                                    if (!ready_) {
                                                        ready_ = true;
                                                        Log(L"[webview] 页面已就绪");
                                                        if (onReady_) onReady_();
                                                    }
                                                } else if (type == L"cmd" && onCommand_) {
                                                    std::wstring cmd;
                                                    if (JsonStringField(msg, L"cmd", &cmd)) {
                                                        onCommand_(cmd, msg);
                                                    } else {
                                                        Log(L"[webview] cmd 消息里没有 cmd 字段: %ls",
                                                            msg.c_str());
                                                    }
                                                } else {
                                                    Log(L"[webview] 页面发来未知消息: %ls",
                                                        msg.c_str());
                                                }
                                            }
                                        }
                                        return S_OK;
                                    }).Get(),
                                &impl_->msgToken);

                            // 只允许留在本机页面上，防止页面被导航到外站
                            impl_->webview->add_NavigationStarting(
                                Callback<ICoreWebView2NavigationStartingEventHandler>(
                                    [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                                        LPWSTR uri = nullptr;
                                        if (SUCCEEDED(args->get_Uri(&uri)) && uri) {
                                            const std::wstring u(uri);
                                            CoTaskMemFree(uri);
                                            if (u.rfind(L"http://127.0.0.1:", 0) != 0 &&
                                                u != L"about:blank") {
                                                Log(L"[webview] 拦截外部导航: %ls", u.c_str());
                                                args->put_Cancel(TRUE);
                                            }
                                        }
                                        return S_OK;
                                    }).Get(),
                                &impl_->navToken);

                            impl_->webview->add_NewWindowRequested(
                                Callback<ICoreWebView2NewWindowRequestedEventHandler>(
                                    [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
                                        args->put_Handled(TRUE);   // 不允许弹窗
                                        return S_OK;
                                    }).Get(),
                                &impl_->newWindowToken);

                            impl_->webview->Navigate(url.c_str());
                            return S_OK;
                        }).Get());
            }).Get());

    if (FAILED(hr)) {
        Log(L"[webview] CreateCoreWebView2EnvironmentWithOptions 失败 hr=0x%08lX",
            static_cast<unsigned long>(hr));
        return false;
    }
    return true;
}

void WebHost::Resize(const RECT& bounds) {
    if (impl_ && impl_->controller) impl_->controller->put_Bounds(bounds);
}

void WebHost::PostJson(const std::string& json) {
    if (!hwnd_) return;
    // 堆分配，所有权交给 UI 线程；UI 线程不处理这条消息就会泄漏，所以
    // 消息循环里必须调用 HandlePushMessage。
    auto* payload = new std::string(json);
    if (!PostMessageW(hwnd_, WM_SKY_PUSH, 0, reinterpret_cast<LPARAM>(payload))) {
        delete payload;
    }
}

bool WebHost::HandlePushMessage(LPARAM lp) {
    std::string* payload = reinterpret_cast<std::string*>(lp);
    if (!payload) return false;

    if (impl_ && impl_->webview) {
        const std::wstring wide = ToUtf16(*payload);
        const HRESULT hr = impl_->webview->PostWebMessageAsJson(wide.c_str());
        if (FAILED(hr)) {
            Log(L"[webview] PostWebMessageAsJson 失败 hr=0x%08lX",
                static_cast<unsigned long>(hr));
        }
    } else {
        // 页面还没建好 —— 这时丢消息是正常的，插件会在就绪后重推
        Log(L"[webview] 页面未就绪，丢弃一条推送（%zu 字节）", payload->size());
    }

    delete payload;
    return true;
}

void WebHost::Reload() {
    if (!impl_ || !impl_->webview) {
        Log(L"[webview] 重载被忽略：页面还没建好");
        return;
    }
    // 重载会重新走一遍加载流程，页面脚本再次上报就绪 —— 那时会把缓存的
    // 歌词与设置补发回去，所以这里不需要自己做任何状态恢复。
    ready_ = false;
    const HRESULT hr = impl_->webview->Reload();
    Log(L"[webview] 已请求重载 hr=0x%08lX", static_cast<unsigned long>(hr));
}

void WebHost::Close() {
    if (!impl_) return;
    if (impl_->controller) {
        impl_->controller->Close();
    }
    delete impl_;
    impl_ = nullptr;
    hwnd_ = nullptr;
    ready_ = false;
}

}  // namespace sky
