#define UNICODE
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <io.h>
#include <fcntl.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "d3dcompiler.lib")
using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

struct Size { UINT width, height; };
struct Header {
    uint32_t magic = 0x32474a44, kind = 0, width = 0, height = 0, dropped = 0, cursor = 0;
    uint64_t timestamp = 0;
};
static_assert(sizeof(Header) == 32);

static Size fit(Size source, Size limit) {
    const double factor = std::min({1., limit.width ? double(limit.width)/source.width : 1.,
                                        limit.height ? double(limit.height)/source.height : 1.});
    return {std::max(1u, UINT(source.width * factor)), std::max(1u, UINT(source.height * factor))};
}
static bool validToken(const std::string& s) {
    return s.size() == 64 && s.find_first_not_of("0123456789abcdef") == std::string::npos;
}
static void emit(Header header, const std::vector<uint8_t>& pixels = {}) {
    header.timestamp = std::chrono::duration_cast<std::chrono::microseconds>(Clock::now().time_since_epoch()).count();
    std::cout.write(reinterpret_cast<const char*>(&header),sizeof(header));
    if (!pixels.empty()) std::cout.write(reinterpret_cast<const char*>(pixels.data()),pixels.size());
    std::cout.flush();
}
static UINT cursorShape(HMONITOR monitor) {
    CURSORINFO info{sizeof(CURSORINFO)};
    if (!GetCursorInfo(&info) || !(info.flags & CURSOR_SHOWING) ||
        MonitorFromPoint(info.ptScreenPos,MONITOR_DEFAULTTONULL) != monitor) return 0;
    const LPCWSTR ids[] = {IDC_ARROW,IDC_IBEAM,IDC_HAND,IDC_WAIT,IDC_CROSS,IDC_SIZEWE,IDC_SIZENS,
                           IDC_SIZENWSE,IDC_SIZENESW,IDC_SIZEALL,IDC_NO,IDC_APPSTARTING};
    for (UINT i=0;i<_countof(ids);++i) if (info.hCursor == LoadCursorW(nullptr,ids[i])) return i+1;
    return 1;
}

class Capture {
    HMONITOR monitor = nullptr;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<IDXGIOutputDuplication> duplication;
    ComPtr<ID3D11Texture2D> source, target, staging;
    ComPtr<ID3D11ShaderResourceView> view;
    ComPtr<ID3D11RenderTargetView> renderTarget;
    ComPtr<ID3D11VertexShader> vs;
    ComPtr<ID3D11PixelShader> ps;
    ComPtr<ID3D11SamplerState> sampler;
    Size screen{}, output{};
    bool hasDesktop = false;
    std::vector<uint8_t> bytes;

    bool allocateOutput(Size size) {
        target.Reset(); staging.Reset(); renderTarget.Reset();
        D3D11_TEXTURE2D_DESC d{};
        d.Width=size.width; d.Height=size.height; d.MipLevels=1; d.ArraySize=1;
        d.Format=DXGI_FORMAT_B8G8R8A8_UNORM; d.SampleDesc.Count=1; d.BindFlags=D3D11_BIND_RENDER_TARGET;
        if (FAILED(device->CreateTexture2D(&d,nullptr,&target)) ||
            FAILED(device->CreateRenderTargetView(target.Get(),nullptr,&renderTarget))) return false;
        d.BindFlags=0; d.Usage=D3D11_USAGE_STAGING; d.CPUAccessFlags=D3D11_CPU_ACCESS_READ;
        if (FAILED(device->CreateTexture2D(&d,nullptr,&staging))) return false;
        output=size; bytes.resize(size_t(size.width)*size.height*4);
        return true;
    }
public:
    bool open(POINT point) {
        monitor=MonitorFromPoint(point,MONITOR_DEFAULTTONULL);
        if (!monitor) return false;
        ComPtr<IDXGIFactory1> factory;
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;
        ComPtr<IDXGIOutput1> selected;
        ComPtr<IDXGIAdapter1> adapter;
        for (UINT a=0;!selected;++a) {
            adapter.Reset();
            if (factory->EnumAdapters1(a,&adapter)!=S_OK) return false;
            for (UINT o=0;;++o) {
                ComPtr<IDXGIOutput> item;
                if (adapter->EnumOutputs(o,&item)!=S_OK) break;
                DXGI_OUTPUT_DESC desc{};
                if (FAILED(item->GetDesc(&desc)) || !desc.AttachedToDesktop || desc.Monitor!=monitor) continue;
                // DXGI exposes unrotated texture memory. Chromium handles rotated outputs correctly.
                if (desc.Rotation != DXGI_MODE_ROTATION_IDENTITY && desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED) return false;
                if (FAILED(item.As(&selected))) return false;
                break;
            }
        }
        if (FAILED(D3D11CreateDevice(adapter.Get(),D3D_DRIVER_TYPE_UNKNOWN,nullptr,D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            nullptr,0,D3D11_SDK_VERSION,&device,nullptr,&context)) ||
            FAILED(selected->DuplicateOutput(device.Get(),&duplication))) return false;
        DXGI_OUTDUPL_DESC desktop{}; duplication->GetDesc(&desktop);
        screen={desktop.ModeDesc.Width,desktop.ModeDesc.Height};
        if (!screen.width || !screen.height) return false;
        D3D11_TEXTURE2D_DESC src{};
        src.Width=screen.width; src.Height=screen.height; src.MipLevels=1; src.ArraySize=1;
        src.Format=DXGI_FORMAT_B8G8R8A8_UNORM; src.SampleDesc.Count=1; src.BindFlags=D3D11_BIND_SHADER_RESOURCE;
        if (FAILED(device->CreateTexture2D(&src,nullptr,&source)) ||
            FAILED(device->CreateShaderResourceView(source.Get(),nullptr,&view))) return false;
        const char shader[] =
            "struct V{float4 p:SV_Position;float2 uv:TEXCOORD0;};"
            "V vertex(uint i:SV_VertexID){V v;float2 t=float2((i<<1)&2,i&2);v.uv=t;"
            "v.p=float4(t*float2(2,-2)+float2(-1,1),0,1);return v;}"
            "Texture2D tex:register(t0);SamplerState samp:register(s0);"
            "float4 pixel(V v):SV_Target{return tex.Sample(samp,v.uv);}";
        ComPtr<ID3DBlob> v,p;
        if (FAILED(D3DCompile(shader,sizeof(shader)-1,nullptr,nullptr,nullptr,"vertex","vs_4_0",0,0,&v,nullptr)) ||
            FAILED(D3DCompile(shader,sizeof(shader)-1,nullptr,nullptr,nullptr,"pixel","ps_4_0",0,0,&p,nullptr)) ||
            FAILED(device->CreateVertexShader(v->GetBufferPointer(),v->GetBufferSize(),nullptr,&vs)) ||
            FAILED(device->CreatePixelShader(p->GetBufferPointer(),p->GetBufferSize(),nullptr,&ps))) return false;
        D3D11_SAMPLER_DESC sd{}; sd.Filter=D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        sd.AddressU=sd.AddressV=sd.AddressW=D3D11_TEXTURE_ADDRESS_CLAMP; sd.MaxLOD=D3D11_FLOAT32_MAX;
        return SUCCEEDED(device->CreateSamplerState(&sd,&sampler));
    }
    bool next(Size limit, bool refresh) {
        DXGI_OUTDUPL_FRAME_INFO info{};
        ComPtr<IDXGIResource> resource;
        const HRESULT hr=duplication->AcquireNextFrame(100,&info,&resource);
        const Size size=fit(screen,limit);
        if (size_t(size.width)*size.height>16777216 || size.width>8192 || size.height>8192) return false;
        const bool resized=size.width!=output.width || size.height!=output.height;
        bool updated=false;
        if (hr==S_OK) {
            if (resource && (!hasDesktop || info.LastPresentTime.QuadPart!=0)) {
                ComPtr<ID3D11Texture2D> texture;
                if (FAILED(resource.As(&texture))) {duplication->ReleaseFrame();return false;}
                context->CopyResource(source.Get(),texture.Get()); updated=hasDesktop=true;
            }
            if (FAILED(duplication->ReleaseFrame())) return false;
        } else if (hr!=DXGI_ERROR_WAIT_TIMEOUT) return false;
        Header header{}; header.cursor=cursorShape(monitor);
        if (!hasDesktop || (!updated && !resized && !refresh)) {header.kind=1;emit(header);return true;}
        if (resized && !allocateOutput(size)) return false;
        if (size.width==screen.width && size.height==screen.height) {
            context->CopyResource(staging.Get(),source.Get());
        } else {
            D3D11_VIEWPORT vp{0,0,float(size.width),float(size.height),0,1};
            context->RSSetViewports(1,&vp);
            context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context->OMSetRenderTargets(1,renderTarget.GetAddressOf(),nullptr);
            context->VSSetShader(vs.Get(),nullptr,0); context->PSSetShader(ps.Get(),nullptr,0);
            context->PSSetShaderResources(0,1,view.GetAddressOf()); context->PSSetSamplers(0,1,sampler.GetAddressOf());
            context->Draw(3,0); context->OMSetRenderTargets(0,nullptr,nullptr);
            context->CopyResource(staging.Get(),target.Get());
        }
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context->Map(staging.Get(),0,D3D11_MAP_READ,0,&mapped))) return false;
        const size_t pitch=size_t(size.width)*4;
        for (UINT y=0;y<size.height;++y) memcpy(bytes.data()+y*pitch,
            static_cast<const uint8_t*>(mapped.pData)+size_t(y)*mapped.RowPitch,pitch);
        context->Unmap(staging.Get(),0);
        header.width=size.width; header.height=size.height;
        header.dropped=info.AccumulatedFrames ? info.AccumulatedFrames-1 : 0;
        emit(header,bytes);
        return bool(std::cout);
    }
};

int main(int argc,char** argv) {
    if (argc==2 && std::string(argv[1])=="--self-test") {
        const auto size=fit({1920,1080},{1280,720});
        if (size.width!=1280 || size.height!=720 || validToken("x") || !validToken(std::string(64,'a'))) return 1;
        std::cout<<"private-pipe 1280x720 30fps self-test PASS\n";
        return 0;
    }
    const bool still=argc==2 && std::string(argv[1])=="--synthetic-static";
    const bool synthetic=still || (argc==2 && std::string(argv[1])=="--synthetic");
    if (argc!=1 && !synthetic) return 1;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    _setmode(_fileno(stdout),_O_BINARY);
    std::string line,command,token;
    POINT point{};
    if (!std::getline(std::cin,line)) return 1;
    std::istringstream hello(line);
    if (!(hello>>command>>token>>point.x>>point.y) || command!="HELLO" || !validToken(token)) return 1;
    Capture capture;
    if (!synthetic && !capture.open(point)) return 1;
    Header ready{}; ready.kind=2; emit(ready);
    auto previous=Clock::now()-std::chrono::seconds(1);
    uint8_t color=0;
    int lastFps=0;
    while (std::getline(std::cin,line)) {
        std::string secret; int w,h,fps;
        std::istringstream in(line);
        if (!(in>>command>>secret>>w>>h>>fps) || command!="FRAME" || secret!=token ||
            w<0 || h<0 || w>8192 || h>8192 || (fps!=15 && fps!=30 && fps!=60)) return 1;
        std::string option;
        const bool profileChanged=fps!=lastFps;
        const bool requested=bool(in>>option);
        if (requested && (option!="refresh" || (in>>option))) return 1;
        std::this_thread::sleep_until(previous+std::chrono::microseconds(1000000/fps));
        previous=Clock::now();
        const Size limit{UINT(w),UINT(h)};
        if (synthetic) {
            const Size size=fit({1920,1080},limit);
            Header hd{};
            if (still && !profileChanged && !requested) { hd.kind=1;emit(hd); }
            else {
                hd.width=size.width;hd.height=size.height;
                emit(hd,std::vector<uint8_t>(size_t(size.width)*size.height*4,still?42:++color));
            }
        } else if (!capture.next(limit,profileChanged || requested)) { Header err{};err.kind=3;emit(err);return 1; }
        lastFps=fps;
    }
    return 0;
}
