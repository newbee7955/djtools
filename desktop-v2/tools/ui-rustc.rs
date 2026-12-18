//! Cargo workspace compiler wrapper for the Windows UI targets only.
//! The GPUI dylib and its clients must import the same Rust standard library.
//! Applying prefer-dynamic globally would also change controllers and workers.
use std::{
    env,
    process::{Command, ExitCode},
};

fn main() -> ExitCode {
    let mut iter = env::args_os().skip(1);
    let compiler = iter.next().expect("rustc");
    let args: Vec<_> = iter.collect();
    let shared = args.windows(2).any(|a| {
        a[0] == "--crate-name" && matches!(a[1].to_str(), Some("dj_gpui_v1" | "dj_ui" | "view"))
    });
    let mut cmd = Command::new(compiler);
    cmd.args(args);
    if shared {
        cmd.arg("-Cprefer-dynamic");
    }
    let result = cmd.status().expect("run Rust compiler");
    ExitCode::from(result.code().unwrap_or(1) as u8)
}
