// 通用工具：路径、日志、编码、随机数。
//
// 这层存在的主要理由是「进程从网易云被拉起」这个上下文：
//   * 没有控制台（最终是 /SUBSYSTEM:WINDOWS），所有诊断必须落盘
//   * CWD 继承自 D:\CloudMusic，任何路径都不能依赖相对目录
#pragma once

#include <string>

namespace sky {

// ── 日志 ─────────────────────────────────────────────────
// 打开唯一日志文件（追加）；Log 只写警告和错误。
void LogInit(const std::wstring& path);
void Log(const wchar_t* fmt, ...);
void LogFlush();

// ── 路径 ─────────────────────────────────────────────────
std::wstring ExeDir();                                   // 不含结尾反斜杠
std::wstring JoinPath(const std::wstring& a, const std::wstring& b);

// BetterNCM 的数据目录：BETTERNCM_PROFILE 优先，否则 C:\betterncm。
// 与 src/dllmain.cpp 里的规则保持一致。
std::wstring DataDir();

bool FileExists(const std::wstring& path);
bool EnsureDir(const std::wstring& path);                // 递归创建

// ── 文件 ─────────────────────────────────────────────────
std::string ReadFile(const std::wstring& path, bool* ok = nullptr);
bool WriteFile(const std::wstring& path, const std::string& data);

// ── 编码 ─────────────────────────────────────────────────
std::string ToUtf8(const std::wstring& w);
std::wstring ToUtf16(const std::string& s);

// ── 杂项 ─────────────────────────────────────────────────
// 密码学强度的随机串，用作本地 API 的令牌。
std::string RandomToken(size_t bytes);

}  // namespace sky
