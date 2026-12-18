#![windows_subsystem = "windows"]
#[path = "../center.rs"]
mod center;
use anyhow::{bail, ensure, Context, Result};
use dj_native::{profile_dir, public_key, Action, App, Store, PROFILE};
use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use windows_sys::Win32::{Foundation::*, UI::WindowsAndMessaging::*};
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
fn find(name: &str) -> HWND {
    unsafe { FindWindowW(wide(name).as_ptr(), std::ptr::null()) }
}
struct Host {
    profile: String,
    store: Store,
    base: PathBuf,
    ui: dj_native::UiSession,
}
impl Host {
    fn catalog(&self) -> PathBuf {
        self.base.join("plugins")
    }
    fn handle(&self, id: &str) -> HWND {
        find(&format!("Doujiao2.Native.{}.{}", self.profile, id))
    }
    fn runtime(&self, app: &App) -> Result<Option<PathBuf>> {
        match &app.runtime {
            Some(r) => {
                let start = std::time::Instant::now();
                let result = self.ui.resolve(r)?;
                dj_native::timing::record(&self.profile, "runtime", start);
                Ok(Some(result))
            }
            None => Ok(None),
        }
    }
    fn command(&self, id: &str) -> Result<Command> {
        let start = std::time::Instant::now();
        let image = self.store.entry(id)?;
        dj_native::timing::record(&self.profile, "plugin_check", start);
        let mut c = Command::new(&image);
        let rt = self.runtime(&self.store.list()?.get(id).context("未安装插件")?.current)?;
        c.env_remove("DOUJIAO_UI");
        if let Some(engine) = rt {
            c.env("DOUJIAO_UI", engine);
        }
        c.current_dir(image.parent().unwrap())
            .arg("--profile")
            .arg(&self.profile)
            .env("DOUJIAO_HOST", env::current_exe()?)
            .env("DOUJIAO_PROFILE", &self.profile)
            .env("DOUJIAO_ID", id)
            .env("DOUJIAO_DOCK", id);
        Ok(c)
    }
    fn launch(&self, id: &str, args: &[String]) -> Result<()> {
        let command = &mut self.command(id)?;
        // An existing, verified controller can open or focus its own view.
        // Preserve the normal delivery path for ingest, links and other arguments.
        if args.is_empty() {
            let handle = self.handle(id);
            if !handle.is_null() && center::activate_controller(handle, command.get_program()) {
                return Ok(());
            }
        }
        let start = std::time::Instant::now();
        command.args(args).spawn().context("插件启动失败")?;
        dj_native::timing::record(&self.profile, "controller_spawn", start);
        Ok(())
    }
    fn start_background(&self) -> Result<()> {
        for s in self
            .store
            .list()?
            .values()
            .filter(|s| s.enabled && s.current.background)
        {
            if self.handle(&s.current.id).is_null() {
                if let Err(e) = self.launch(&s.current.id, &["--hidden".into()]) {
                    center::alert(&format!("{} 无法启动\n{e:#}", s.current.title))
                }
            }
        }
        Ok(())
    }
    fn stop(&self, id: &str) -> Result<()> {
        let w = self.handle(id);
        if w.is_null() {
            return Ok(());
        }
        unsafe { PostMessageW(w, WM_CLOSE, 0, 0) };
        for _ in 0..60 {
            if self.handle(id).is_null() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(45))
        }
        bail!("请先处理插件窗口中未保存的内容并关闭该窗口，然后重试")
    }
    fn install(&self, p: &Path, expected: Option<&App>) -> Result<()> {
        let app = self.store.inspect(p)?;
        ensure!(
            expected.is_none_or(|e| e == &app),
            "安装文件已改变，请重新选择"
        );
        let runtime = self.runtime(&app)?;
        self.store.install_validated(p, Some(&app), |exe| {
            // Reject broken packages while the previous application is still open.
            let mut prepare = Command::new(exe);
            prepare.env_remove("DOUJIAO_UI");
            if let Some(path) = &runtime {
                prepare.env("DOUJIAO_UI", path);
            }
            let mut child = prepare
                .arg(if app.api == 3 {
                    "--check-ui"
                } else {
                    "--check"
                })
                .arg("--profile")
                .arg(&self.profile)
                .env("DOUJIAO_PROFILE", &self.profile)
                .env("DOUJIAO_ID", &app.id)
                .env("DOUJIAO_HOST", env::current_exe()?)
                .current_dir(exe.parent().unwrap())
                .spawn()
                .context("插件预检未能启动")?;
            let deadline = std::time::Instant::now() + Duration::from_secs(45);
            loop {
                if let Some(status) = child.try_wait()? {
                    ensure!(status.success(), "插件自检失败，现有版本未切换");
                    break;
                }
                if std::time::Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    bail!("插件自检超时，现有版本未切换")
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            self.stop(&app.id)
        })?;
        Ok(())
    }
    fn change(&self, id: &str, a: Action) -> Result<()> {
        if matches!(a, Action::Rollback | Action::Enable) {
            let idx = self.store.list()?;
            let slot = idx.get(id).context("插件未安装")?;
            self.runtime(if matches!(a, Action::Rollback) {
                slot.previous.as_ref().context("没有上一个版本")?
            } else {
                &slot.current
            })?;
        }
        self.stop(id)?;
        if matches!(a, Action::Disable | Action::Remove)
            && self
                .store
                .list()?
                .get(id)
                .is_some_and(|s| s.enabled && s.current.background)
        {
            if let Ok(mut command) = self.command(id) {
                ensure!(
                    command.arg("--deactivate").status()?.success(),
                    "插件未能移除系统集成，操作已取消"
                );
            }
        }
        self.store.change(id, a)
    }
    fn initialize(&self) -> Result<()> {
        if !self.store.initialized() {
            let packages = self.store.available(&self.catalog())?;
            for (a, _) in &packages {
                self.runtime(a)?;
            }
            for (a, p) in packages {
                self.store.install_checked(&p, Some(&a))?;
            }
        }
        Ok(())
    }
    fn verify(&self) -> Result<()> {
        for s in self.store.list()?.values().filter(|s| s.enabled) {
            self.runtime(&s.current)?;
            self.store.entry(&s.current.id)?;
        }
        Ok(())
    }
}
fn run() -> Result<()> {
    let mut args = env::args().skip(1).filter(|a| a != "--batch").peekable();
    let profile = if args.peek().is_some_and(|a| a == "--profile") {
        args.next();
        args.next().context("缺少配置名")?
    } else {
        PROFILE.into()
    };
    let root = profile_dir(&profile)?;
    let base = env::current_exe()?.parent().unwrap().to_owned();
    let host = Host {
        store: Store::new(root, public_key()?),
        profile,
        ui: dj_native::UiSession::new(base.join("runtime"), public_key()?),
        base,
    };
    let op = args.next().unwrap_or_default();
    let mut arg = || args.peek().cloned().context("缺少插件或文件参数");
    match op.as_str() {
        "--list" => {
            println!("{}", serde_json::to_string_pretty(&host.store.list()?)?);
            Ok(())
        }
        "--init" => host.initialize(),
        "--verify" => host.verify(),
        "--install" | "--upgrade" => host.install(Path::new(&arg()?), None),
        "--enable" => host.change(&arg()?, Action::Enable),
        "--disable" => host.change(&arg()?, Action::Disable),
        "--rollback" => host.change(&arg()?, Action::Rollback),
        "--uninstall" => host.change(&arg()?, Action::Remove),
        "--open" => {
            let id = args.next().context("缺少插件号")?;
            let more = args.collect::<Vec<String>>();
            ensure!(
                more.iter()
                    .all(|s| s.starts_with("--kb-ingest=") || s == "--receive" || s == "--ask"),
                "不支持的插件参数"
            );
            manager(host, true, Some((id, more)), false)
        }
        "--check-app" | "--check-ui" => {
            let id = arg()?;
            ensure!(
                host.command(&id)?
                    .arg(if op == "--check-ui" {
                        "--check-ui"
                    } else {
                        "--check"
                    })
                    .status()?
                    .success(),
                "插件自检失败"
            );
            Ok(())
        }
        "--stop" => host.stop(&arg()?),
        "--self-test" => {
            let tmp = tempfile::tempdir()?;
            let store = Store::new(tmp.path().to_owned(), public_key()?);
            for (a, file) in host.store.available(&host.catalog())? {
                host.runtime(&a)?;
                store.install(&file)?;
                store.entry(&a.id)?;
                store.change(&a.id, Action::Disable)?;
                ensure!(store.entry(&a.id).is_err());
                store.change(&a.id, Action::Enable)?;
                store.change(&a.id, Action::Remove)?;
                ensure!(store.list()?.is_empty());
            }
            Ok(())
        }
        "--hidden" | "" | "--center" => manager(host, op == "--hidden", None, op == "--center"),
        _ => bail!("未知参数"),
    }
}
fn main() {
    if let Err(err) = run() {
        if env::args().any(|s| s == "--batch") {
            eprintln!("{err:#}");
        } else {
            center::alert(&format!("{err:#}"))
        }
        std::process::exit(1)
    }
}

fn manager(
    host: Host,
    hidden: bool,
    request: Option<(String, Vec<String>)>,
    center: bool,
) -> Result<()> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let name = format!("Doujiao2.Manager.{}", host.profile);
    let id = wide(&format!("Local\\{name}"));
    let lock = unsafe { CreateMutexW(std::ptr::null(), 0, id.as_ptr()) };
    let exists = unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
    ensure!(!lock.is_null(), "插件中心单实例锁不可用");
    let _mutex = unsafe { OwnedHandle::from_raw_handle(lock) };
    if exists {
        if hidden && request.is_none() {
            return Ok(());
        }
        for _ in 0..200 {
            let other = find(&name);
            if !other.is_null() {
                if let Some((ref id, ref args)) = request {
                    return host.launch(id, args);
                }
                unsafe {
                    PostMessageW(other, WM_APP + 2, center as usize, 0);
                    SetForegroundWindow(other);
                }
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(50))
        }
        bail!("插件中心正在初始化，请稍候")
    }
    let begin = std::time::Instant::now();
    host.initialize()?;
    dj_native::timing::record(&host.profile, "initialize", begin);
    center::run(host, &name, hidden, request)
}
