// 最小 HTTP 服务，只监听 127.0.0.1。
//
// 只做插件 → 宿主这一条通道需要的部分：请求行 + 头 + Content-Length 定长 body。
// 不支持 chunked、不支持 keep-alive、不支持 HTTPS —— 本地回环上用不到，
// 少写这些就少一堆出错的地方。
//
// 每个连接起独立短生命周期线程，并限制最大并发数与总请求超时，避免慢连接
// 拖死控制面；Stop() 会等待所有在途连接线程退出后再释放资源。
#pragma once

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <thread>

namespace sky {

struct HttpRequest {
    std::string method;                              // 已转小写
    std::string path;                                // 不含 query
    std::string query;
    std::string body;
    std::map<std::string, std::string> headers;      // 键已转小写
};

struct HttpResponse {
    int status = 200;
    std::string contentType = "text/plain; charset=utf-8";
    std::string body;
    std::map<std::string, std::string> headers;

    void Json(const std::string& s) {
        contentType = "application/json; charset=utf-8";
        body = s;
    }
};

class HttpServer {
public:
    using Handler = std::function<void(const HttpRequest&, HttpResponse&)>;

    HttpServer() = default;
    ~HttpServer();

    HttpServer(const HttpServer&) = delete;
    HttpServer& operator=(const HttpServer&) = delete;

    // port 传 0 表示让系统分配。绑定成功后 Port() 才有意义。
    bool Start(uint16_t port, Handler handler);
    void Stop();

    uint16_t Port() const { return port_; }

private:
    void Loop();
    void HandleClient(uintptr_t sock);

    uintptr_t                listenSock_ = ~uintptr_t(0);   // INVALID_SOCKET，避免在这里引 winsock2.h
    uint16_t                 port_ = 0;
    std::atomic<bool>        stopping_{false};
    std::mutex               connMutex_;
    std::condition_variable  connCv_;
    int                      activeConns_ = 0;
    Handler                  handler_;
    std::thread              thread_;
};

}  // namespace sky
