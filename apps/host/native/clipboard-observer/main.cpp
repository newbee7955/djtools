#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <algorithm>
#include <iostream>
#include <mutex>
#include <string>
#include <thread>

static bool reportApplications = false;
static DWORD lastSequence = 0;
static std::mutex outputMutex;

static void emit(const std::string& line) {
    std::lock_guard<std::mutex> lock(outputMutex);
    std::cout << line << std::endl;
}

// Emit only a UTF-8 basename. Hex keeps the pipe protocol independent of the console code page.
static std::string basenameHex(const std::wstring& path) {
    const auto offset = path.find_last_of(L"\\/");
    const std::wstring name = path.substr(offset == std::wstring::npos ? 0 : offset + 1);
    const int count = WideCharToMultiByte(CP_UTF8, 0, name.data(), static_cast<int>(name.size()), nullptr, 0, nullptr, nullptr);
    std::string bytes(count, 0);
    if (count) WideCharToMultiByte(CP_UTF8, 0, name.data(), static_cast<int>(name.size()), bytes.data(), count, nullptr, nullptr);
    const char* digits = "0123456789abcdef";
    std::string hex;
    for (unsigned char c : bytes) { hex.push_back(digits[c >> 4]); hex.push_back(digits[c & 15]); }
    return hex;
}

static std::string executableName(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return {};
    std::wstring path(32768, L'\0');
    DWORD length = static_cast<DWORD>(path.size());
    const bool ok = QueryFullProcessImageNameW(process, 0, path.data(), &length) != FALSE;
    CloseHandle(process);
    return ok ? basenameHex(path.substr(0,length)) : std::string{};
}

static std::string processName(HWND window) {
    DWORD pid = 0;
    return window && GetWindowThreadProcessId(window, &pid) ? executableName(pid) : std::string{};
}

static LRESULT CALLBACK observe(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_CLIPBOARDUPDATE) {
        const DWORD seq = GetClipboardSequenceNumber();
        if (seq != lastSequence) {
            lastSequence = seq;
            const std::string foreground = reportApplications ? processName(GetForegroundWindow()) : "";
            const std::string owner = reportApplications ? processName(GetClipboardOwner()) : "";
            emit("change " + std::to_string(seq) + " " + foreground + " " + owner);
        }
        return 0;
    }
    return DefWindowProcW(window,msg,wParam,lParam);
}

int main(int argc, char** argv) {
    if (argc == 2 && std::string(argv[1]) == "--self-test") {
        const std::string ownImage = executableName(GetCurrentProcessId());
        return basenameHex(L"C:\\Synthetic\\Example.EXE") == "4578616d706c652e455845" &&
            ownImage == basenameHex(L"doujiao-clipboard-observer.exe") ? 0 : 1;
    }
    reportApplications = argc == 2 && std::string(argv[1]) == "--applications";
    WNDCLASSW klass{};
    klass.lpfnWndProc = observe;
    klass.hInstance = GetModuleHandleW(nullptr);
    klass.lpszClassName = L"DoujiaoClipboardObserver";
    if (!RegisterClassW(&klass)) return 1;
    const HWND window = CreateWindowExW(0,klass.lpszClassName,L"",0,0,0,0,0,HWND_MESSAGE,nullptr,klass.hInstance,nullptr);
    if (!window || !AddClipboardFormatListener(window)) return 1;
    lastSequence = GetClipboardSequenceNumber();
    const DWORD messageThread = GetCurrentThreadId();
    std::thread([messageThread] {
        std::string id;
        while (std::getline(std::cin,id)) {
            if (!id.empty() && id.size() < 16 && id.find_first_not_of("0123456789") == std::string::npos)
                emit("current " + id + " " + std::to_string(GetClipboardSequenceNumber()));
        }
        PostThreadMessageW(messageThread,WM_QUIT,0,0);
    }).detach();
    MSG message{};
    while (GetMessageW(&message,nullptr,0,0)>0) { TranslateMessage(&message); DispatchMessageW(&message); }
    RemoveClipboardFormatListener(window);
    DestroyWindow(window);
    return 0;
}
