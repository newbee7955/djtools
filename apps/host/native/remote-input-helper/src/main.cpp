#define NOMINMAX
#define OEMRESOURCE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <iostream>
#include <string>
#include <sstream>
#include <vector>
#include <set>
#include <chrono>
#include <cmath>
#include <map>
#include <algorithm>

// Lightweight JSON field extraction helpers
static std::string extractString(const std::string& json, const std::string& key) {
    std::string search = "\"" + key + "\":\"";
    size_t pos = json.find(search);
    if (pos == std::string::npos) return "";
    pos += search.length();
    size_t endPos = json.find("\"", pos);
    if (endPos == std::string::npos) return "";
    return json.substr(pos, endPos - pos);
}

static double extractDouble(const std::string& json, const std::string& key, double defaultValue = 0.0) {
    std::string search = "\"" + key + "\":";
    size_t pos = json.find(search);
    if (pos == std::string::npos) return defaultValue;
    pos += search.length();
    while (pos < json.length() && (json[pos] == ' ' || json[pos] == '\t')) pos++;
    try {
        return std::stod(json.substr(pos));
    } catch (...) {
        return defaultValue;
    }
}

static bool extractBool(const std::string& json, const std::string& key, bool defaultValue = false) {
    std::string search = "\"" + key + "\":";
    size_t pos = json.find(search);
    if (pos == std::string::npos) return defaultValue;
    pos += search.length();
    while (pos < json.length() && (json[pos] == ' ' || json[pos] == '\t')) pos++;
    if (json.compare(pos, 4, "true") == 0) return true;
    if (json.compare(pos, 5, "false") == 0) return false;
    return defaultValue;
}

// Map DOM key code to Win32 Virtual-Key Code
static WORD mapDomCodeToVk(const std::string& code) {
    static const std::map<std::string, WORD> keyMap = {
        {"KeyA", 'A'}, {"KeyB", 'B'}, {"KeyC", 'C'}, {"KeyD", 'D'}, {"KeyE", 'E'},
        {"KeyF", 'F'}, {"KeyG", 'G'}, {"KeyH", 'H'}, {"KeyI", 'I'}, {"KeyJ", 'J'},
        {"KeyK", 'K'}, {"KeyL", 'L'}, {"KeyM", 'M'}, {"KeyN", 'N'}, {"KeyO", 'O'},
        {"KeyP", 'P'}, {"KeyQ", 'Q'}, {"KeyR", 'R'}, {"KeyS", 'S'}, {"KeyT", 'T'},
        {"KeyU", 'U'}, {"KeyV", 'V'}, {"KeyW", 'W'}, {"KeyX", 'X'}, {"KeyY", 'Y'}, {"KeyZ", 'Z'},
        {"Digit0", '0'}, {"Digit1", '1'}, {"Digit2", '2'}, {"Digit3", '3'}, {"Digit4", '4'},
        {"Digit5", '5'}, {"Digit6", '6'}, {"Digit7", '7'}, {"Digit8", '8'}, {"Digit9", '9'},
        {"Enter", VK_RETURN}, {"NumpadEnter", VK_RETURN},
        {"Escape", VK_ESCAPE},
        {"Backspace", VK_BACK},
        {"Tab", VK_TAB},
        {"Space", VK_SPACE},
        {"ArrowUp", VK_UP}, {"ArrowDown", VK_DOWN}, {"ArrowLeft", VK_LEFT}, {"ArrowRight", VK_RIGHT},
        {"ShiftLeft", VK_LSHIFT}, {"ShiftRight", VK_RSHIFT},
        {"ControlLeft", VK_LCONTROL}, {"ControlRight", VK_RCONTROL},
        {"AltLeft", VK_LMENU}, {"AltRight", VK_RMENU},
        {"MetaLeft", VK_LWIN}, {"MetaRight", VK_RWIN},
        {"Delete", VK_DELETE}, {"Insert", VK_INSERT},
        {"Home", VK_HOME}, {"End", VK_END},
        {"PageUp", VK_PRIOR}, {"PageDown", VK_NEXT},
        {"CapsLock", VK_CAPITAL},
        {"F1", VK_F1}, {"F2", VK_F2}, {"F3", VK_F3}, {"F4", VK_F4},
        {"F5", VK_F5}, {"F6", VK_F6}, {"F7", VK_F7}, {"F8", VK_F8},
        {"F9", VK_F9}, {"F10", VK_F10}, {"F11", VK_F11}, {"F12", VK_F12},
        {"Minus", VK_OEM_MINUS}, {"Equal", VK_OEM_PLUS},
        {"BracketLeft", VK_OEM_4}, {"BracketRight", VK_OEM_6},
        {"Backslash", VK_OEM_5}, {"Semicolon", VK_OEM_1},
        {"Quote", VK_OEM_7}, {"Backquote", VK_OEM_3},
        {"Comma", VK_OEM_COMMA}, {"Period", VK_OEM_PERIOD}, {"Slash", VK_OEM_2}
    };

    auto it = keyMap.find(code);
    if (it != keyMap.end()) {
        return it->second;
    }
    return 0;
}

// Global state tracking
static std::string g_sessionToken = "";
static std::set<WORD> g_heldKeys;
static bool g_leftDown = false;
static bool g_rightDown = false;
static bool g_middleDown = false;

static int g_lastInjectedX = 0;
static int g_lastInjectedY = 0;
// 判定"本地物理移动"的像素容差：高 DPI 缩放下归一化坐标舍入误差可达 10px+
static const int kLocalMoveThresholdPx = 15;
static bool g_hasInjectedOnce = false;
static auto g_lastInjectTime = std::chrono::steady_clock::now();
static auto g_suppressedUntil = std::chrono::steady_clock::now();
static HMONITOR g_monitor = nullptr;
static RECT g_selected{};
static bool g_cursorsHidden = false;
static bool g_wantCursorHidden = false;

// Capture controls cursor compositing. Local system cursors always remain usable.
static void restoreSystemCursors() { g_cursorsHidden = false; }
static void hideSystemCursors() { g_cursorsHidden = false; }

static void releaseAll() {
    // Release held mouse buttons
    if (g_leftDown) {
        INPUT input = {0};
        input.type = INPUT_MOUSE;
        input.mi.dwFlags = MOUSEEVENTF_LEFTUP;
        SendInput(1, &input, sizeof(INPUT));
        g_leftDown = false;
    }
    if (g_rightDown) {
        INPUT input = {0};
        input.type = INPUT_MOUSE;
        input.mi.dwFlags = MOUSEEVENTF_RIGHTUP;
        SendInput(1, &input, sizeof(INPUT));
        g_rightDown = false;
    }
    if (g_middleDown) {
        INPUT input = {0};
        input.type = INPUT_MOUSE;
        input.mi.dwFlags = MOUSEEVENTF_MIDDLEUP;
        SendInput(1, &input, sizeof(INPUT));
        g_middleDown = false;
    }

    // Release held keyboard keys
    for (WORD vk : g_heldKeys) {
        INPUT input = {0};
        input.type = INPUT_KEYBOARD;
        input.ki.wVk = vk;
        input.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(1, &input, sizeof(INPUT));
    }
    g_heldKeys.clear();
    restoreSystemCursors();
}

static bool checkLocalOverride() {
    auto now = std::chrono::steady_clock::now();
    if (now < g_suppressedUntil) {
        if (g_wantCursorHidden) restoreSystemCursors();
        return true; // Still within local override suppression window
    }
    if (g_wantCursorHidden && !g_cursorsHidden) hideSystemCursors();

    if (g_hasInjectedOnce) {
        POINT pt;
        if (GetCursorPos(&pt)) {
            // 容差判定：SendInput 的归一化坐标回映射到像素可能有 ±1px 取整误差，
            // 精确不等会把我们自己注入的移动误判为本地操作（导致频繁误触发）。
            int ddx = pt.x - g_lastInjectedX;
            int ddy = pt.y - g_lastInjectedY;
            if (ddx < 0) ddx = -ddx;
            if (ddy < 0) ddy = -ddy;

            if (ddx > kLocalMoveThresholdPx || ddy > kLocalMoveThresholdPx) {
                auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - g_lastInjectTime).count();
                if (elapsedMs >= 0) {
                    // 超出自注入容差窗口，判定为本地物理操作：
                    // 同时把基线对齐到当前真实位置，避免用户持续移动时反复重复触发
                    releaseAll();
                    g_lastInjectedX = pt.x;
                    g_lastInjectedY = pt.y;
                    g_suppressedUntil = now + std::chrono::milliseconds(500);
                    if (g_wantCursorHidden) restoreSystemCursors();
                    std::cout << "{\"type\":\"local-override\",\"durationMs\":500}\n" << std::flush;
                    return true;
                }
            }
        }
    }
    return false;
}

static void sendAck(const std::string& op, bool success = true) {
    std::cout << "{\"type\":\"ack\",\"op\":\"" << op << "\",\"success\":" << (success ? "true" : "false") << "}\n" << std::flush;
}

static void sendError(const std::string& message) {
    std::cout << "{\"type\":\"error\",\"message\":\"" << message << "\"}\n" << std::flush;
}

static bool absoluteMousePosition(const RECT& desktop, POINT point, INPUT& out) {
    if (!PtInRect(&desktop, point)) return false;
    // Windows SendInput maps the 16-bit absolute range to half-open physical pixels.
    const auto scale = [](LONG p, LONG start, LONG size) {
        return std::clamp<LONG>(LONG((double(p-start)+0.5)*65536./size),0,65535);
    };
    out={};out.type=INPUT_MOUSE;
    out.mi.dwFlags=MOUSEEVENTF_MOVE|MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK;
    out.mi.dx=scale(point.x,desktop.left,desktop.right-desktop.left);
    out.mi.dy=scale(point.y,desktop.top,desktop.bottom-desktop.top);
    return true;
}

static bool mousePosition(const RECT& selected, const RECT& desktop, double x, double y, INPUT& out) {
    if (!std::isfinite(x) || !std::isfinite(y) || x < 0 || x > 1 || y < 0 || y > 1 ||
        IsRectEmpty(&selected)) return false;
    const POINT target{selected.left + LONG(std::lround(x * (selected.right-selected.left-1))),
                       selected.top + LONG(std::lround(y * (selected.bottom-selected.top-1)))};
    return absoluteMousePosition(desktop, target, out);
}

static bool approvedDesktop(RECT& desktop) {
    MONITORINFO info{sizeof(MONITORINFO)};
    if (!g_monitor || !GetMonitorInfo(g_monitor,&info) || !EqualRect(&info.rcMonitor,&g_selected)) return false;
    desktop.left = GetSystemMetrics(SM_XVIRTUALSCREEN);
    desktop.top = GetSystemMetrics(SM_YVIRTUALSCREEN);
    desktop.right = desktop.left + GetSystemMetrics(SM_CXVIRTUALSCREEN);
    desktop.bottom = desktop.top + GetSystemMetrics(SM_CYVIRTUALSCREEN);
    return !IsRectEmpty(&desktop);
}

static bool position(const std::string& line, INPUT& out) {
    RECT desktop{};
    return approvedDesktop(desktop) &&
        mousePosition(g_selected,desktop,extractDouble(line,"x",-1),extractDouble(line,"y",-1),out);
}

static bool wheelHasPosition(const std::string& line) {
    return line.find("\"x\":") != std::string::npos || line.find("\"y\":") != std::string::npos;
}

static bool wheelRouteAllowed(UINT routing, bool focusOnSelected) {
    return routing == MOUSEWHEEL_ROUTING_MOUSE_POS || focusOnSelected;
}

static bool wheelFocusOnApprovedDisplay() {
    UINT routing = MOUSEWHEEL_ROUTING_FOCUS;
    SystemParametersInfoW(SPI_GETMOUSEWHEELROUTING, 0, &routing, 0);
    GUITHREADINFO gui{sizeof(gui)};
    bool focusOnSelected = false;
    if (routing != MOUSEWHEEL_ROUTING_MOUSE_POS && GetGUIThreadInfo(0, &gui)) {
        HWND focus = gui.hwndFocus ? gui.hwndFocus : gui.hwndActive;
        focusOnSelected = focus && MonitorFromWindow(focus, MONITOR_DEFAULTTONULL) == g_monitor;
    }
    return wheelRouteAllowed(routing, focusOnSelected);
}

static UINT wheelBatch(const std::string& line, const RECT& selected, const RECT& desktop,
                      const POINT* legacyCursor, INPUT (&batch)[3]) {
    const double dx = extractDouble(line, "deltaX"), dy = extractDouble(line, "deltaY");
    if (!std::isfinite(dx) || !std::isfinite(dy) || std::abs(dx) > 1000 || std::abs(dy) > 1000) return 0;
    const LONG horizontal = static_cast<LONG>(dx), vertical = static_cast<LONG>(-dy);
    if (!horizontal && !vertical) return 0;

    if (wheelHasPosition(line)) {
        if (!mousePosition(selected, desktop, extractDouble(line,"x",-1), extractDouble(line,"y",-1), batch[0])) return 0;
    } else if (!legacyCursor || !PtInRect(&selected, *legacyCursor) ||
               !absoluteMousePosition(desktop, *legacyCursor, batch[0])) {
        return 0;
    }

    UINT count = 1;
    const auto addAxis = [&](DWORD flag, LONG delta) {
        if (!delta) return;
        INPUT& input = batch[count++];
        input = {};
        input.type = INPUT_MOUSE;
        input.mi.dwFlags = flag;
        input.mi.mouseData = static_cast<DWORD>(delta);
    };
    addAxis(MOUSEEVENTF_WHEEL, vertical);
    addAxis(MOUSEEVENTF_HWHEEL, horizontal);
    return count;
}
static void recordInjection() {
    POINT pt{};
    if (GetCursorPos(&pt)) { g_lastInjectedX=pt.x;g_lastInjectedY=pt.y;g_hasInjectedOnce=true; }
    g_lastInjectTime=std::chrono::steady_clock::now();
}
// Only report a Boolean hint for a mobile click on the approved monitor.
// Do not read window titles, field contents, selection or clipboard.
static bool windowOnMonitor(HWND hwnd, HMONITOR monitor) {
    if (!hwnd || !monitor) return false;
    HWND root = GetAncestor(hwnd, GA_ROOT);
    HWND candidate = root ? root : hwnd;
    HMONITOR actual = MonitorFromWindow(candidate, MONITOR_DEFAULTTONULL);
    if (!actual && candidate != hwnd) actual = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL);
    return actual == monitor;
}

static bool anyFocusedOnApproved(bool focusMatch, bool activeMatch, bool foregroundMatch) {
    return focusMatch || activeMatch || foregroundMatch;
}

static bool focusedOnDisplay(GUITHREADINFO& gui) {
    RECT desktop{};
    if (!approvedDesktop(desktop)) return false;
    bool focusMatch = false;
    bool activeMatch = false;
    if (GetGUIThreadInfo(0, &gui)) {
        focusMatch = windowOnMonitor(gui.hwndFocus, g_monitor);
        activeMatch = windowOnMonitor(gui.hwndActive, g_monitor);
    }
    return anyFocusedOnApproved(focusMatch, activeMatch, windowOnMonitor(GetForegroundWindow(), g_monitor));
}

static bool likelyEditing() {
    GUITHREADINFO gui{sizeof(gui)};
    if (!focusedOnDisplay(gui)) return false;
    if (gui.hwndCaret && MonitorFromWindow(gui.hwndCaret, MONITOR_DEFAULTTONULL) == g_monitor) return true;
    CURSORINFO cursor{sizeof(cursor)};
    return GetCursorInfo(&cursor) && PtInRect(&g_selected, cursor.ptScreenPos) &&
        cursor.hCursor == LoadCursorW(nullptr, MAKEINTRESOURCEW(32513)); // IDC_IBEAM
}

static std::vector<INPUT> unicodeBatch(const std::string& hex) {
    if (hex.empty() || hex.size() > 256 * 4 || hex.size() % 4) return {};
    std::vector<INPUT> batch;
    bool high = false;
    for (size_t i = 0; i < hex.size(); i += 4) {
        unsigned value = 0;
        for (size_t j = 0; j < 4; ++j) {
            const char c = hex[i+j];
            if (c >= '0' && c <= '9') value = value * 16 + (c-'0');
            else if (c >= 'a' && c <= 'f') value = value * 16 + (c-'a'+10);
            else return {};
        }
        if (high != (value >= 0xdc00 && value <= 0xdfff)) return {};
        high = value >= 0xd800 && value <= 0xdbff;
        if ((value < 32 && value != 9 && value != 10 && value != 13) || value == 127) return {};
        INPUT key{};
        key.type = INPUT_KEYBOARD;
        key.ki.dwFlags = KEYEVENTF_UNICODE;
        key.ki.wScan = static_cast<WORD>(value == 10 ? 13 : value);
        batch.push_back(key);
        key.ki.dwFlags |= KEYEVENTF_KEYUP;
        batch.push_back(key);
    }
    if (high) return {};
    return batch;
}

static int runSelfTest() {
    const auto text = unicodeBatch("4f60d83dde42000a");
    if (text.size()!=8 || text[0].ki.wScan!=0x4f60 || text[2].ki.wScan!=0xd83d ||
        text[4].ki.wScan!=0xde42 || text[6].ki.wScan!=13 || text[0].ki.wVk ||
        text[1].ki.dwFlags!=(KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)) return 1;
    for (const auto bad : {"", "zzzz", "0000", "d800", "dc00", "d8010058", "123"})
        if (!unicodeBatch(bad).empty()) return 1;
    std::cout << "IME Unicode batch self-test: PASS\n";
    const RECT desktop{-2560,-160,1920,1440}, selected{-2560,-160,0,1280};
    for (double f : {0.,0.5,1.}) {
        INPUT input{};
        if (!mousePosition(selected,desktop,f,f,input)) return 1;
        const LONG x=desktop.left+LONG(double(input.mi.dx)*(desktop.right-desktop.left)/65536.);
        const LONG y=desktop.top+LONG(double(input.mi.dy)*(desktop.bottom-desktop.top)/65536.);
        if (x!=selected.left+std::lround(f*2559) || y!=selected.top+std::lround(f*1439)) return 1;
    }
    if (mapDomCodeToVk("KeyA")!='A') return 1;
    std::cout<<"mixed-DPI negative-origin click mapping self-test: PASS\n";
    const POINT otherScreen{320,200}, onSelected{-1200,300};
    const std::string positioned = R"({"x":0.25,"y":0.75,"deltaX":35,"deltaY":120})";
    const std::string legacy = R"({"deltaX":0,"deltaY":-120})";
    INPUT batch[3]{}, expected{};
    if (wheelBatch(positioned, selected, desktop, &otherScreen, batch) != 3 ||
        !mousePosition(selected, desktop, .25, .75, expected) ||
        batch[0].mi.dx != expected.mi.dx || batch[0].mi.dy != expected.mi.dy ||
        batch[0].mi.dwFlags != expected.mi.dwFlags ||
        batch[1].mi.dwFlags != MOUSEEVENTF_WHEEL || static_cast<LONG>(batch[1].mi.mouseData) != -120 ||
        batch[2].mi.dwFlags != MOUSEEVENTF_HWHEEL || batch[2].mi.mouseData != 35) return 1;
    if (wheelBatch(legacy, selected, desktop, &onSelected, batch) != 2 ||
        !absoluteMousePosition(desktop, onSelected, expected) ||
        batch[0].mi.dx != expected.mi.dx || batch[0].mi.dy != expected.mi.dy ||
        batch[1].mi.dwFlags != MOUSEEVENTF_WHEEL || batch[1].mi.mouseData != 120) return 1;
    if (wheelBatch(legacy, selected, desktop, &otherScreen, batch) ||
        wheelBatch(legacy, selected, desktop, nullptr, batch) ||
        wheelBatch(R"({"y":0.5,"deltaY":120})", selected, desktop, &onSelected, batch) ||
        wheelBatch(positioned, RECT{}, desktop, &onSelected, batch) ||
        wheelBatch(legacy, RECT{}, desktop, &onSelected, batch)) return 1;
    std::cout << "approved-display wheel batches: PASS\n";
    if (!wheelRouteAllowed(MOUSEWHEEL_ROUTING_MOUSE_POS, false) ||
        wheelRouteAllowed(MOUSEWHEEL_ROUTING_FOCUS, false) ||
        wheelRouteAllowed(MOUSEWHEEL_ROUTING_HYBRID, false) ||
        !wheelRouteAllowed(MOUSEWHEEL_ROUTING_FOCUS, true) ||
        !wheelRouteAllowed(MOUSEWHEEL_ROUTING_HYBRID, true)) return 1;
    std::cout << "approved-display wheel focus routing: PASS\n";
    if (anyFocusedOnApproved(false, false, false) ||
        !anyFocusedOnApproved(true, false, false) ||
        !anyFocusedOnApproved(false, true, false) ||
        !anyFocusedOnApproved(false, false, true)) return 1;
    std::cout << "approved-display text focus fallback: PASS\n";
    return 0;
}

int main(int argc, char* argv[]) {
    // Check for self-test argument
    for (int i = 1; i < argc; ++i) {
        if (std::string(argv[i]) == "--self-test") {
            return runSelfTest();
        }
    }

    // Ensure clean exit releases all keys on unexpected termination
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    std::atexit(releaseAll);
    restoreSystemCursors();

    long long focusSeq = -1;
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;

        std::string type = extractString(line, "type");
        std::string token = extractString(line, "token");

        if (type == "hello") {
            if (token.empty() || !g_sessionToken.empty()) {
                sendError("Missing session token in hello");
                continue;
            }
            g_sessionToken = token;
            sendAck("hello", true);
            continue;
        }

        // Validate session token
        if (g_sessionToken.empty() || token != g_sessionToken) {
            sendError("Invalid or unauthorized session token");
            continue;
        }

        if (type == "select-display" || type == "release-all" || type == "pointer-button") focusSeq = -1;
        if (type == "select-display") {
            releaseAll();
            g_monitor=nullptr;
            if (extractBool(line,"selected")) {
                POINT pt{LONG(extractDouble(line,"px")),LONG(extractDouble(line,"py"))};
                HMONITOR m=MonitorFromPoint(pt,MONITOR_DEFAULTTONULL);
                MONITORINFO info{sizeof(MONITORINFO)};
                if (m && GetMonitorInfo(m,&info)) {g_monitor=m;g_selected=info.rcMonitor;}
            }
            g_hasInjectedOnce=false;
            continue;
        }
        if (type == "release-all") {
            releaseAll();
            sendAck("release-all", true);
            continue;
        }

        if (type == "hide-cursor") {
            g_wantCursorHidden = extractBool(line, "hidden", false);
            if (g_wantCursorHidden) hideSystemCursors();
            else restoreSystemCursors();
            sendAck("hide-cursor", true);
            continue;
        }

        if (type == "shutdown") {
            releaseAll();
            sendAck("shutdown", true);
            break;
        }

        // Check local override suppression before injecting
        if (!g_monitor || checkLocalOverride()) {
            continue;
        }

        if (type == "query-focus") {
            if (focusSeq >= 0 && extractDouble(line,"seq",-1) == focusSeq) {
                std::cout << "{\"type\":\"keyboard-focus\",\"seq\":" << focusSeq
                          << ",\"editable\":" << (likelyEditing() ? "true" : "false") << "}" << std::endl;
                focusSeq = -1;
            }
        } else if (type == "pointer-move") {
            INPUT move{};
            if (position(line,move) && SendInput(1,&move,sizeof(INPUT))==1) recordInjection();
        } else if (type == "pointer-button") {
            std::string button = extractString(line, "button");
            bool pressed = extractBool(line, "pressed", false);

            INPUT input = {0};
            input.type = INPUT_MOUSE;

            if (button == "left") {
                input.mi.dwFlags = pressed ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
                g_leftDown = pressed;
            } else if (button == "right") {
                input.mi.dwFlags = pressed ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
                g_rightDown = pressed;
            } else if (button == "middle") {
                input.mi.dwFlags = pressed ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
                g_middleDown = pressed;
            }

            if (input.mi.dwFlags != 0) {
                INPUT move{};
                if (position(line,move)) {
                    move.mi.dwFlags |= input.mi.dwFlags;
                    if (SendInput(1,&move,sizeof(INPUT))==1) {
                        recordInjection();
                        if (button == "left" && !pressed && extractBool(line,"keyboardHint"))
                            focusSeq = static_cast<long long>(extractDouble(line,"seq",-1));
                    }
                } else {
                    POINT local{};
                    const bool legacy = line.find("\"x\":") == std::string::npos;
                    if (!pressed || (legacy && g_hasInjectedOnce && GetCursorPos(&local) && PtInRect(&g_selected,local))) {
                        SendInput(1,&input,sizeof(INPUT));
                    }
                }
            }
        } else if (type == "wheel") {
            RECT desktop{};
            if (!approvedDesktop(desktop) || !wheelFocusOnApprovedDisplay()) continue;
            POINT cursor{};
            const POINT* legacyCursor = !wheelHasPosition(line) && GetCursorPos(&cursor) ? &cursor : nullptr;
            INPUT batch[3]{};
            const UINT count = wheelBatch(line, g_selected, desktop, legacyCursor, batch);
            // Win32 inserts a single batch serially, keeping its anchor together with both wheel axes.
            if (count && SendInput(count, batch, sizeof(INPUT)) == count) recordInjection();
        } else if (type == "text") {
            GUITHREADINFO gui{sizeof(gui)};
            if (!focusedOnDisplay(gui)) continue;
            auto batch = unicodeBatch(extractString(line, "utf16"));
            if (!batch.empty() && SendInput(static_cast<UINT>(batch.size()), batch.data(), sizeof(INPUT)))
                g_lastInjectTime = std::chrono::steady_clock::now();
        } else if (type == "key") {
            std::string code = extractString(line, "code");
            bool pressed = extractBool(line, "pressed", false);

            WORD vk = mapDomCodeToVk(code);
            if (vk != 0) {
                INPUT input = {0};
                input.type = INPUT_KEYBOARD;
                input.ki.wVk = vk;
                input.ki.dwFlags = pressed ? 0 : KEYEVENTF_KEYUP;
                SendInput(1, &input, sizeof(INPUT));

                if (pressed) {
                    g_heldKeys.insert(vk);
                } else {
                    g_heldKeys.erase(vk);
                }
                g_lastInjectTime = std::chrono::steady_clock::now();
            }
        }
    }

    releaseAll();
    return 0;
}
