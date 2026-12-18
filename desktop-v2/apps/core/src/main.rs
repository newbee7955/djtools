#![windows_subsystem = "windows"]
mod ai;
mod ai_tools;
mod net;
mod prefs;
mod remote;
mod session;
mod smoke;
mod studio;
mod tray;
mod vault;
use anyhow::{bail, ensure, Context, Result};
use dj_contract::{valid_profile, Reply, Request};
use dj_studio::{read, write, Client, Server};
use ed25519_dalek::VerifyingKey;
use session::{Interrupt, Session};
use std::{
    io::Write,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, Sender},
    thread,
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

enum Event {
    Open,
    User(u64, Client),
    Gone(u64),
    RequestQuit(isize),
    Exit,
}
struct Window {
    child: Child,
    id: u64,
    session: Session,
    docs: studio::Studio,
}
impl Drop for Window {
    fn drop(&mut self) {
        let _ = self.session.dispatch(Request::Exit);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Window {
    fn send(&mut self, msg: Reply) -> Result<()> {
        self.respond(Server::Tools(Box::new(msg)))
    }
    fn respond(&mut self, msg: Server) -> Result<()> {
        write(self.child.stdin.as_mut().context("桌面连接中断")?, &msg)
    }
    fn launch(
        root: &Path,
        profile: &str,
        dir: &Path,
        key: VerifyingKey,
        tx: Sender<Event>,
    ) -> Result<Self> {
        let kill = Interrupt::default();
        let session = Session::new(root, profile, &dir.join("bundled"), key, kill.clone())?;
        let docs = studio::Studio::new(root, profile, &dir.join("bundled"), key)?;
        let mut child = Command::new(dir.join("dj-desktop.exe"))
            .arg("--from-core")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .context("无法启动原生界面")?;
        let mut stdout = child.stdout.take().unwrap();
        let id = rand::random();
        thread::spawn(move || {
            while let Ok(req) = read::<Client>(&mut stdout) {
                if matches!(&req,Client::Tools(x) if matches!(**x, Request::Cancel | Request::Exit))
                {
                    if let Some(k) = kill.lock().unwrap().take() {
                        k.stop();
                        if matches!(&req,Client::Tools(x) if matches!(**x, Request::Cancel)) {
                            continue;
                        }
                    }
                }
                if tx.send(Event::User(id, req)).is_err() {
                    break;
                }
            }
            if let Some(k) = kill.lock().unwrap().take() {
                k.stop();
            }
            let _ = tx.send(Event::Gone(id));
        });
        Ok(Self {
            child,
            id,
            session,
            docs,
        })
    }
}
fn serve(
    profile: String,
    dir: PathBuf,
    root: PathBuf,
    key: VerifyingKey,
    tx: Sender<Event>,
    rx: Receiver<Event>,
) {
    let mut window: Option<Window> = None;
    let mut tray_handle = None;
    let mut local_tools = ai_tools::Service::open(&root);
    while let Ok(event) = rx.recv() {
        match event {
            Event::RequestQuit(handle) => {
                if let Some(w) = window.as_mut() {
                    tray_handle = Some((w.id, handle));
                    if w.respond(Server::RequestQuit).is_ok() {
                        continue;
                    }
                }
                tray::finish(handle);
            }
            Event::Open => {
                if let Some(w) = window.as_mut() {
                    if w.child.try_wait().ok() == Some(None) && w.send(Reply::Focus).is_ok() {
                        continue;
                    }
                }
                if let Ok(service) = &local_tools {
                    service.panels(&Default::default());
                }
                window.take();
                match Window::launch(&root, &profile, &dir, key, tx.clone()) {
                    Ok(w) => window = Some(w),
                    Err(e) => tray::alert(&format!("{e:#}")),
                }
            }
            Event::Gone(id) if window.as_ref().is_some_and(|w| w.id == id) => {
                if let Ok(service) = &local_tools {
                    service.panels(&Default::default());
                }
                window.take();
            }
            Event::User(id, req) => {
                let Some(w) = window.as_mut().filter(|w| w.id == id) else {
                    continue;
                };
                let req = match req {
                    Client::Quit => {
                        if let Some((_, handle)) =
                            tray_handle.take().filter(|(target, _)| *target == id)
                        {
                            tray::finish(handle);
                        }
                        continue;
                    }
                    Client::Tools(x) => {
                        w.docs.stop();
                        *x
                    }
                    Client::Studio(op) => {
                        w.session.close();
                        let result = match *op {
                            dj_studio::Op::Tools(action) => match &mut local_tools {
                                Ok(service) => service
                                    .handle(*action)
                                    .map(|view| dj_studio::Update::Tools(Box::new(view))),
                                Err(_) => Err(anyhow::anyhow!(
                                    "无法载入本机 AI 工具配置，请检查当前用户和数据目录"
                                )),
                            },
                            op => w.docs.apply(op),
                        };
                        if let (
                            Ok(service),
                            Ok(
                                dj_studio::Update::Ready { profile, .. }
                                | dj_studio::Update::Managed(profile),
                            ),
                        ) = (&local_tools, &result)
                        {
                            service.panels(profile);
                        }
                        let response = match result {
                            Ok(u) => Server::Studio(Box::new(u)),
                            Err(e) => Server::Failed(e.to_string()),
                        };
                        if w.respond(response).is_err() {
                            if let Ok(service) = &local_tools {
                                service.panels(&Default::default());
                            }
                            window.take();
                        }
                        continue;
                    }
                };
                let event = match &req {
                    Request::Install { .. } => "install",
                    Request::Enable { .. } => "enable",
                    Request::Rollback => "rollback",
                    Request::Uninstall => "uninstall",
                    Request::Copy { .. } => "clipboard",
                    Request::Save { .. } => "save",
                    Request::Run { .. } => "run",
                    Request::Permissions { .. } => "permission",
                    Request::Open => "open",
                    Request::Stop => "stop",
                    _ => "session",
                };
                let reply = w.session.dispatch(req).unwrap_or_else(|e| Reply::Error {
                    reason: e.to_string(),
                });
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .append(true)
                    .create(true)
                    .open(root.join("events.log"))
                {
                    let _ = writeln!(
                        f,
                        "{} actor=desktop plugin=dev-toys version={} event={} result={}",
                        dj_catalog::now(),
                        w.session.audit_version(),
                        event,
                        match &reply {
                            Reply::Error { .. } => "error",
                            Reply::Status { .. } if event == "run" => "interrupted",
                            _ => "ok",
                        }
                    );
                }
                if w.send(reply).is_err() {
                    if let Ok(service) = &local_tools {
                        service.panels(&Default::default());
                    }
                    window.take();
                }
            }
            Event::Exit => break,
            _ => {}
        }
    }
}
fn run() -> Result<()> {
    let mut profile = "phase2".to_string();
    let mut hidden = false;
    let mut smoke = false;
    let mut args = std::env::args().skip(1);
    while let Some(opt) = args.next() {
        match opt.as_str() {
            "--profile" => profile = args.next().context("缺少配置名")?,
            "--hidden" => hidden = true,
            "--self-test" => smoke = true,
            _ => bail!("不支持的启动参数"),
        }
    }
    ensure!(
        valid_profile(&profile),
        "配置名仅接受小写英文、数字和短横线"
    );
    let bytes = hex::decode(
        option_env!("DJ_VERIFY_KEY").context("请运行 build.ps1 构建含离线公钥的宿主")?,
    )?;
    let key = VerifyingKey::from_bytes(bytes.as_slice().try_into()?)?;
    let dir = std::env::current_exe()?.parent().unwrap().to_owned();
    if smoke {
        smoke::check(&dir, key)?;
        return studio::check(&dir, key);
    }
    let root = PathBuf::from(std::env::var_os("LOCALAPPDATA").context("缺少本地应用目录")?)
        .join("Doujiao2/profiles")
        .join(&profile);
    let (tx, rx) = mpsc::channel();
    let sender = tx.clone();
    let worker = profile.clone();
    let shortcut = crate::vault::load::<dj_studio::Options>(&root.join("general.dat"))
        .unwrap_or_default()
        .shortcut;
    let controller = thread::spawn(move || serve(worker, dir, root, key, tx, rx));
    let r = tray::run(&profile, hidden, sender.clone(), shortcut);
    let _ = sender.send(Event::Exit);
    let _ = controller.join();
    r
}
fn main() {
    if let Err(err) = run() {
        if std::env::args().any(|a| a == "--self-test") {
            eprintln!("{err:#}");
        } else {
            tray::alert(&format!("{err:#}"));
        }
        std::process::exit(1);
    }
}
