#include "http_server.h"

#include <winsock2.h>
#include <ws2tcpip.h>

#include <atomic>
#include <cctype>
#include <cstring>

#include "util.h"

#pragma comment(lib, "ws2_32.lib")

namespace sky {
namespace {

constexpr size_t    kMaxHeaderBytes    = 16 * 1024;
constexpr size_t    kMaxBodyBytes      = 2 * 1024 * 1024;  // 带逐字的歌词也就几百 KB，留足余量
constexpr int       kRecvTimeoutMs     = 1500;
constexpr int       kSendTimeoutMs     = 1500;
constexpr ULONGLONG kMaxRequestTotalMs = 3000;
constexpr int       kMaxConcurrentConns = 8;

std::atomic<int> g_wsaRefs{0};

bool WsaAcquire() {
    if (g_wsaRefs.fetch_add(1) == 0) {
        WSADATA wsa{};
        if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
            g_wsaRefs.fetch_sub(1);
            return false;
        }
    }
    return true;
}

void WsaRelease() {
    if (g_wsaRefs.fetch_sub(1) == 1) WSACleanup();
}

std::string ToLower(std::string s) {
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

std::string Trim(const std::string& s) {
    size_t a = 0;
    size_t b = s.size();
    while (a < b && (s[a] == ' ' || s[a] == '\t')) ++a;
    while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\t' || s[b - 1] == '\r')) --b;
    return s.substr(a, b - a);
}

const char* StatusText(int code) {
    switch (code) {
        case 200: return "OK";
        case 204: return "No Content";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 408: return "Request Timeout";
        case 413: return "Payload Too Large";
        case 500: return "Internal Server Error";
        case 503: return "Service Unavailable";
        default:  return "OK";
    }
}

bool SendAll(SOCKET s, const std::string& data) {
    size_t sent = 0;
    while (sent < data.size()) {
        const int n = send(s, data.data() + sent,
                           static_cast<int>(data.size() - sent), 0);
        if (n <= 0) return false;
        sent += static_cast<size_t>(n);
    }
    return true;
}

void SendResponse(SOCKET c, const HttpResponse& res) {
    std::string out = "HTTP/1.1 " + std::to_string(res.status) + " " + StatusText(res.status) + "\r\n";
    out += "Content-Type: " + res.contentType + "\r\n";
    out += "Content-Length: " + std::to_string(res.body.size()) + "\r\n";
    out += "Connection: close\r\n";
    for (const auto& [k, v] : res.headers) out += k + ": " + v + "\r\n";
    out += "\r\n";
    out += res.body;

    SendAll(c, out);
    shutdown(c, SD_SEND);
    closesocket(c);
}

}  // namespace

HttpServer::~HttpServer() { Stop(); }

bool HttpServer::Start(uint16_t port, Handler handler) {
    if (!WsaAcquire()) {
        Log(L"[http] WSAStartup 失败");
        return false;
    }
    handler_ = std::move(handler);

    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) {
        Log(L"[http] socket() 失败, err=%d", WSAGetLastError());
        WsaRelease();
        return false;
    }

    // Windows 下使用 SO_EXCLUSIVEADDRUSE 防止其他本地进程抢占同一回环端口
    BOOL yes = TRUE;
    setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE,
               reinterpret_cast<const char*>(&yes), sizeof(yes));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);   // 只听回环，不对外暴露

    if (bind(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == SOCKET_ERROR) {
        Log(L"[http] bind 失败, err=%d", WSAGetLastError());
        closesocket(s);
        WsaRelease();
        return false;
    }

    int len = sizeof(addr);
    if (getsockname(s, reinterpret_cast<sockaddr*>(&addr), &len) == SOCKET_ERROR) {
        Log(L"[http] getsockname 失败, err=%d", WSAGetLastError());
        closesocket(s);
        WsaRelease();
        return false;
    }
    port_ = ntohs(addr.sin_port);

    if (listen(s, 16) == SOCKET_ERROR) {
        Log(L"[http] listen 失败, err=%d", WSAGetLastError());
        closesocket(s);
        WsaRelease();
        return false;
    }

    listenSock_ = static_cast<uintptr_t>(s);
    stopping_.store(false);
    thread_ = std::thread([this] { Loop(); });
    Log(L"[http] 已监听 127.0.0.1:%u", static_cast<unsigned>(port_));
    return true;
}

void HttpServer::Stop() {
    if (listenSock_ == ~uintptr_t(0)) return;
    stopping_.store(true);
    if (thread_.joinable()) thread_.join();     // Loop 自己关监听 socket

    std::unique_lock<std::mutex> lock(connMutex_);
    connCv_.wait(lock, [this] { return activeConns_ == 0; });
    lock.unlock();

    WsaRelease();
}

void HttpServer::HandleClient(uintptr_t sock) {
    struct ConnGuard {
        HttpServer* self;
        ~ConnGuard() {
            std::lock_guard<std::mutex> lock(self->connMutex_);
            --self->activeConns_;
            self->connCv_.notify_all();
        }
    } guard{this};

    const SOCKET c = static_cast<SOCKET>(sock);
    DWORD timeout = kRecvTimeoutMs;
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeout), sizeof(timeout));
    timeout = kSendTimeoutMs;
    setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&timeout), sizeof(timeout));

    const ULONGLONG deadline = GetTickCount64() + kMaxRequestTotalMs;
    HttpResponse res;

    // ── 读头 ──
    std::string raw;
    char buf[8192];
    size_t headerEnd = std::string::npos;
    bool timedOut = false;
    while (headerEnd == std::string::npos) {
        if (GetTickCount64() > deadline) {
            timedOut = true;
            break;
        }
        const int n = recv(c, buf, sizeof(buf), 0);
        if (n <= 0) break;
        raw.append(buf, static_cast<size_t>(n));
        headerEnd = raw.find("\r\n\r\n");
        if (raw.size() > kMaxHeaderBytes) break;
    }

    if (timedOut) {
        res.status = 408;
        res.body = "request timeout";
    } else if (headerEnd != std::string::npos && headerEnd > kMaxHeaderBytes) {
        res.status = 413;
        res.body = "header too large";
    } else if (headerEnd == std::string::npos) {
        res.status = raw.size() > kMaxHeaderBytes ? 413 : 400;
        res.body = res.status == 413 ? "header too large" : "bad request";
    }

    HttpRequest req;
    size_t bodyStart = 0;
    if (res.status == 200) {
        const std::string head = raw.substr(0, headerEnd);
        bodyStart = headerEnd + 4;

        // 请求行
        size_t lineEnd = head.find("\r\n");
        const std::string reqLine = head.substr(0, lineEnd);
        size_t sp1 = reqLine.find(' ');
        size_t sp2 = reqLine.find(' ', sp1 == std::string::npos ? sp1 : sp1 + 1);
        if (sp1 == std::string::npos || sp2 == std::string::npos) {
            res.status = 400;
            res.body = "bad request line";
        } else {
            req.method = ToLower(reqLine.substr(0, sp1));
            const std::string target = reqLine.substr(sp1 + 1, sp2 - sp1 - 1);
            const size_t q = target.find('?');
            req.path = q == std::string::npos ? target : target.substr(0, q);
            req.query = q == std::string::npos ? "" : target.substr(q + 1);

            // 头
            size_t pos = lineEnd == std::string::npos ? head.size() : lineEnd + 2;
            while (pos < head.size()) {
                size_t eol = head.find("\r\n", pos);
                if (eol == std::string::npos) eol = head.size();
                if (eol == pos) break;
                const std::string ln = head.substr(pos, eol - pos);
                const size_t colon = ln.find(':');
                if (colon != std::string::npos) {
                    req.headers[ToLower(Trim(ln.substr(0, colon)))] = Trim(ln.substr(colon + 1));
                }
                pos = eol + 2;
            }
        }
    }

    // ── 读 body ──
    if (res.status == 200) {
        size_t contentLength = 0;
        auto it = req.headers.find("content-length");
        if (it != req.headers.end()) {
            try {
                contentLength = static_cast<size_t>(std::stoull(it->second));
            } catch (...) {
                contentLength = 0;
            }
        }
        if (contentLength > kMaxBodyBytes) {
            res.status = 413;
            res.body = "body too large";
        } else if (contentLength > 0) {
            std::string body = raw.substr(bodyStart);
            while (body.size() < contentLength) {
                if (GetTickCount64() > deadline) {
                    timedOut = true;
                    break;
                }
                const int n = recv(c, buf, sizeof(buf), 0);
                if (n <= 0) break;
                body.append(buf, static_cast<size_t>(n));
            }
            if (timedOut) {
                res.status = 408;
                res.body = "request timeout";
            } else if (body.size() < contentLength) {
                res.status = 400;
                res.body = "incomplete body";
            } else {
                req.body = body.substr(0, contentLength);
            }
        }
    }

    // ── 分发 ──
    if (res.status == 200) {
        if (handler_) {
            try {
                handler_(req, res);
            } catch (const std::exception& e) {
                Log(L"[http] 处理 %ls 时抛异常: %s", ToUtf16(req.path).c_str(), e.what());
                res.status = 500;
                res.body = "internal error";
            } catch (...) {
                res.status = 500;
                res.body = "internal error";
            }
        } else {
            res.status = 404;
        }
    }

    SendResponse(c, res);
}

void HttpServer::Loop() {
    const SOCKET ls = static_cast<SOCKET>(listenSock_);

    while (!stopping_.load()) {
        // 用 select 带超时等待，Stop() 才能及时生效
        fd_set rd;
        FD_ZERO(&rd);
        FD_SET(ls, &rd);
        timeval tv{0, 200 * 1000};
        const int sel = select(0, &rd, nullptr, nullptr, &tv);
        if (sel <= 0) continue;

        sockaddr_in peer{};
        int peerLen = sizeof(peer);
        SOCKET c = accept(ls, reinterpret_cast<sockaddr*>(&peer), &peerLen);
        if (c == INVALID_SOCKET) continue;

        {
            std::lock_guard<std::mutex> lock(connMutex_);
            if (stopping_.load() || activeConns_ >= kMaxConcurrentConns) {
                HttpResponse busy;
                busy.status = 503;
                busy.body = "server busy";
                SendResponse(c, busy);
                continue;
            }
            ++activeConns_;
        }

        try {
            std::thread(&HttpServer::HandleClient, this, static_cast<uintptr_t>(c)).detach();
        } catch (...) {
            {
                std::lock_guard<std::mutex> lock(connMutex_);
                --activeConns_;
                connCv_.notify_all();
            }
            HttpResponse err;
            err.status = 503;
            err.body = "server busy";
            SendResponse(c, err);
        }
    }

    closesocket(ls);
    listenSock_ = ~uintptr_t(0);
    Log(L"[http] 已停止");
}

}  // namespace sky
