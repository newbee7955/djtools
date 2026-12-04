#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <algorithm>
#include <iostream>
#include <string>
#include <vector>

static std::string utf8(const std::wstring& text) {
    const int len = static_cast<int>(text.size());
    const int n = WideCharToMultiByte(CP_UTF8, 0, text.data(), len, nullptr, 0, nullptr, nullptr);
    std::string out(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, text.data(), len, out.data(), n, nullptr, nullptr);
    return out;
}

static LONGLONG combine(DWORD high, DWORD low) {
    LARGE_INTEGER n{};
    n.HighPart = static_cast<LONG>(high);
    n.LowPart = low;
    return n.QuadPart;
}

// Only enumerate directory records. Opening every file for its size and date
// would require thousands of extra round trips on an SMB drive.
int wmain(int argc, wchar_t** argv) {
    if (argc != 2 || !argv[1][0]) return ERROR_INVALID_PARAMETER;
    std::wstring root = argv[1];
    std::replace(root.begin(), root.end(), L'/', L'\\');
    if (root.compare(0, 4, L"\\\\?\\") != 0) {
        root = root.compare(0, 2, L"\\\\") == 0
            ? L"\\\\?\\UNC\\" + root.substr(2) : L"\\\\?\\" + root;
    }
    if (root.back() != L'\\') root += L'\\';
    std::vector<std::wstring> pending{L""};
    while (!pending.empty()) {
        std::wstring prefix = pending.back();
        pending.pop_back();
        const std::wstring pattern = root + prefix + L"*";
        std::replace(prefix.begin(), prefix.end(), L'\\', L'/');
        WIN32_FIND_DATAW data{};
        HANDLE handle = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &data,
                                         FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
        if (handle == INVALID_HANDLE_VALUE) {
            const DWORD error = GetLastError();
            if (error == ERROR_FILE_NOT_FOUND) continue; // Empty directory.
            if (error != ERROR_INVALID_PARAMETER && error != ERROR_NOT_SUPPORTED) return error;
            handle = FindFirstFileW(pattern.c_str(), &data);
            if (handle == INVALID_HANDLE_VALUE) return GetLastError();
        }
        do {
            if (data.cFileName[0] == L'.' || (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
                || wcscmp(data.cFileName, L"node_modules") == 0) continue;
            std::wstring relative = prefix + data.cFileName;
            if (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                std::replace(relative.begin(), relative.end(), L'/', L'\\');
                pending.push_back(relative + L'\\');
                continue;
            }
            const auto& time = data.ftLastWriteTime;
            const auto ms = combine(time.dwHighDateTime, time.dwLowDateTime) / 10000 - 11644473600000LL;
            const auto size = combine(data.nFileSizeHigh, data.nFileSizeLow);
            // Windows file names cannot contain a pipe or a newline.
            std::cout << size << '|' << ms << '|' << utf8(relative) << std::endl;
            if (!std::cout) {
                FindClose(handle);
                return ERROR_BROKEN_PIPE;
            }
        } while (FindNextFileW(handle, &data));
        const DWORD error = GetLastError();
        FindClose(handle);
        if (error != ERROR_NO_MORE_FILES) return error;
    }
    return 0;
}
