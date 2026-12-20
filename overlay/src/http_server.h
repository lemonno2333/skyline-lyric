// 最小 HTTP 服务，只监听 127.0.0.1。
//
// 只做插件 → 宿主这一条通道需要的部分：请求行 + 头 + Content-Length 定长 body。
// 不支持 chunked、不支持 keep-alive、不支持 HTTPS —— 本地回环上用不到，
// 少写这些就少一堆出错的地方。
//
// 连接是「一次一个、串行处理」：不 accept 后另起线程。本地请求都很小，
// 串行带来的延迟可以忽略，换来的是 Stop() 时不会有悬挂线程碰已释放的对象。
#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <string>
#include <thread>

namespace sky {

struct HttpRequest {
    std::string method;                              // 已转大写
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

    uintptr_t  listenSock_ = ~uintptr_t(0);   // INVALID_SOCKET，避免在这里引 winsock2.h
    uint16_t   port_ = 0;
    bool       stopping_ = false;
    Handler    handler_;
    std::thread thread_;
};

}  // namespace sky
