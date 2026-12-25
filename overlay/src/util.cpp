#include "util.h"

#include <windows.h>
#include <bcrypt.h>

#include <algorithm>
#include <cstdarg>
#include <cstdio>
#include <cwctype>
#include <iterator>
#include <share.h>   // _SH_DENYNO
#include <vector>

#pragma comment(lib, "bcrypt.lib")

namespace sky {
namespace {

FILE*       g_log = nullptr;
SRWLOCK     g_logLock = SRWLOCK_INIT;

bool IsImportantLog(const wchar_t* message) {
    std::wstring lower = message ? message : L"";
    std::transform(lower.begin(), lower.end(), lower.begin(),
                   [](wchar_t c) { return static_cast<wchar_t>(std::towlower(c)); });
    static constexpr const wchar_t* markers[] = {
        L"失败", L"错误", L"异常", L"致命", L"警告", L"无法", L"未能", L"不支持",
        L"未知", L"不存在", L"收不到", L"没有字段",
        L"warning", L"warn", L"error", L"fatal", L"failed", L"exception", L"unable",
    };
    return std::any_of(std::begin(markers), std::end(markers), [&](const wchar_t* marker) {
        return lower.find(marker) != std::wstring::npos;
    });
}

void ClearIfPreviousDay(const std::wstring& path) {
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &data)) return;

    FILETIME localTime{};
    SYSTEMTIME modified{}, today{};
    if (!FileTimeToLocalFileTime(&data.ftLastWriteTime, &localTime)
        || !FileTimeToSystemTime(&localTime, &modified)) return;
    GetLocalTime(&today);
    if (modified.wYear == today.wYear && modified.wMonth == today.wMonth
        && modified.wDay == today.wDay) return;

    HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    LARGE_INTEGER zero{};
    SetFilePointerEx(file, zero, nullptr, FILE_BEGIN);
    SetEndOfFile(file);
    CloseHandle(file);
}

}  // namespace

void LogInit(const std::wstring& path) {
    EnsureDir(path.substr(0, path.find_last_of(L"\\/")));
    ClearIfPreviousDay(path);
    // 与插件共用一个日志文件。插件通常经由 /log 交给本进程串行追加；共享模式也
    // 允许查看日志的编辑器读取文件，并允许插件在宿主不可用时写入关键错误。
    g_log = _wfsopen(path.c_str(), L"ab", _SH_DENYNO);
}

void Log(const wchar_t* fmt, ...) {
    wchar_t buf[4096];
    va_list ap;
    va_start(ap, fmt);
    _vsnwprintf_s(buf, ARRAYSIZE(buf), _TRUNCATE, fmt, ap);
    va_end(ap);
    buf[ARRAYSIZE(buf) - 1] = L'\0';

    if (!IsImportantLog(buf)) return;

    SYSTEMTIME st{};
    GetLocalTime(&st);

    wchar_t line[4300];
    _snwprintf_s(line, ARRAYSIZE(line), _TRUNCATE,
                 L"[%04d-%02d-%02d %02d:%02d:%02d.%03d] %ls\n",
                 st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond,
                 st.wMilliseconds, buf);
    line[ARRAYSIZE(line) - 1] = L'\0';

    // 自己转成 UTF-8 再按字节写。
    // 用 fwprintf 会踩坑：MSVC 在 _wfopen 打开的流上按宽字符写，落盘是 UTF-16LE，
    // 编辑器打开全是隔字符的乱码，grep 也搜不到。ccs=UTF-8 又会带 BOM。
    const std::string utf8 = ToUtf8(line);

    AcquireSRWLockExclusive(&g_logLock);
    if (g_log) {
        fwrite(utf8.data(), 1, utf8.size(), g_log);
        fflush(g_log);
    }
    ReleaseSRWLockExclusive(&g_logLock);
}

void LogFlush() {
    AcquireSRWLockExclusive(&g_logLock);
    if (g_log) fflush(g_log);
    ReleaseSRWLockExclusive(&g_logLock);
}

std::wstring ExeDir() {
    wchar_t buf[MAX_PATH * 2]{};
    const DWORD n = GetModuleFileNameW(nullptr, buf, ARRAYSIZE(buf));
    if (n == 0) return L".";
    std::wstring p(buf, n);
    const size_t slash = p.find_last_of(L"\\/");
    return slash == std::wstring::npos ? L"." : p.substr(0, slash);
}

std::wstring JoinPath(const std::wstring& a, const std::wstring& b) {
    if (a.empty()) return b;
    if (b.empty()) return a;
    std::wstring out = a;
    if (out.back() != L'\\' && out.back() != L'/') out += L'\\';
    // b 可能有前导分隔符，去掉避免出现双斜杠
    size_t i = 0;
    while (i < b.size() && (b[i] == L'\\' || b[i] == L'/')) ++i;
    out.append(b, i, std::wstring::npos);
    return out;
}

std::wstring DataDir() {
    wchar_t buf[32768]{};
    const DWORD n = GetEnvironmentVariableW(L"BETTERNCM_PROFILE", buf, ARRAYSIZE(buf));
    if (n > 0 && n < ARRAYSIZE(buf)) return std::wstring(buf, n);
    return L"C:\\betterncm";
}

bool FileExists(const std::wstring& path) {
    const DWORD attr = GetFileAttributesW(path.c_str());
    return attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY);
}

bool EnsureDir(const std::wstring& path) {
    if (path.empty()) return false;
    std::wstring cur;
    for (size_t i = 0; i <= path.size(); ++i) {
        if (i == path.size() || path[i] == L'\\' || path[i] == L'/') {
            if (cur.empty()) continue;
            // 形如 "C:" 的前缀不能直接建目录
            if (cur.size() == 2 && cur[1] == L':') continue;
            if (!CreateDirectoryW(cur.c_str(), nullptr)) {
                const DWORD err = GetLastError();
                if (err != ERROR_ALREADY_EXISTS) return false;
            }
        }
        if (i < path.size()) cur += path[i];
    }
    return true;
}

std::string ReadFile(const std::wstring& path, bool* ok) {
    if (ok) *ok = false;
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                           nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return {};

    LARGE_INTEGER size{};
    if (!GetFileSizeEx(h, &size) || size.QuadPart > (64ll << 20)) {
        CloseHandle(h);
        return {};
    }

    std::string out(static_cast<size_t>(size.QuadPart), '\0');
    DWORD read = 0;
    // 必须写 :: —— sky::ReadFile 会把 Win32 的 ReadFile 遮蔽掉
    const BOOL good = out.empty() ||
        ::ReadFile(h, out.data(), static_cast<DWORD>(out.size()), &read, nullptr);
    CloseHandle(h);
    if (!good) return {};
    out.resize(read);
    if (ok) *ok = true;
    return out;
}

bool WriteFile(const std::wstring& path, const std::string& data) {
    EnsureDir(path.substr(0, path.find_last_of(L"\\/")));
    HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    const BOOL good = data.empty() ||
        ::WriteFile(h, data.data(), static_cast<DWORD>(data.size()), &written, nullptr);
    CloseHandle(h);
    return good && written == data.size();
}

std::string ToUtf8(const std::wstring& w) {
    if (w.empty()) return {};
    const int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()),
                                      nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string out(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()),
                        out.data(), n, nullptr, nullptr);
    return out;
}

std::wstring ToUtf16(const std::string& s) {
    if (s.empty()) return {};
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()),
                                      nullptr, 0);
    if (n <= 0) return {};
    std::wstring out(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()),
                        out.data(), n);
    return out;
}

std::string RandomToken(size_t bytes) {
    std::vector<unsigned char> raw(bytes);
    if (BCryptGenRandom(nullptr, raw.data(), static_cast<ULONG>(raw.size()),
                        BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        // 退路：拿不到系统 RNG 也别让进程起不来（这里只是本地防误触，不是密钥）
        for (auto& b : raw) b = static_cast<unsigned char>(rand() & 0xff);
    }
    static const char* kHex = "0123456789abcdef";
    std::string out;
    out.reserve(bytes * 2);
    for (unsigned char b : raw) {
        out += kHex[b >> 4];
        out += kHex[b & 0x0f];
    }
    return out;
}

}  // namespace sky
