use anyhow::Context;
use clap::Parser;
use std::ffi::OsStr;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;

#[derive(Debug, Parser)]
pub struct WebCommand {
    /// Path to the separately installed codex-web executable.
    #[arg(long, env = "CODEX_WEB_BIN", value_name = "PATH")]
    web_bin: Option<PathBuf>,

    /// HTTP port (0 tries 4178–4197, then an available port).
    #[arg(long)]
    port: Option<u16>,

    /// Existing app-server control socket.
    #[arg(long, value_name = "PATH")]
    socket: Option<PathBuf>,

    /// Directory for Web UI branch metadata.
    #[arg(long, value_name = "DIR")]
    state_dir: Option<PathBuf>,

    /// Print the installed Web UI version.
    #[arg(long, short = 'V')]
    version: bool,
}

fn find_web_binary(
    explicit: Option<&Path>,
    current_exe: &Path,
    search_path: Option<&OsStr>,
    working_dir: &Path,
) -> anyhow::Result<PathBuf> {
    if let Some(path) = explicit {
        return which::which_in(path, search_path, working_dir)
            .with_context(|| format!("Cannot run codex-web at {}", path.display()));
    }
    let name = format!("codex-web{}", std::env::consts::EXE_SUFFIX);
    if let Some(parent) = current_exe.parent() {
        let sibling = parent.join(&name);
        if sibling.exists() {
            return which::which_in(&sibling, search_path, working_dir)
                .with_context(|| format!("Cannot run codex-web at {}", sibling.display()));
        }
    }
    which::which_in(name, search_path, working_dir).context(
        "codex-web is installed separately. Install the Web UI binary beside codex or on PATH, \
         or select it with `codex web --web-bin /path/to/codex-web` (CODEX_WEB_BIN). \
         From a source checkout: cargo build --manifest-path codex-rs/Cargo.toml \
         -p codex-web-ui --bin codex-web",
    )
}

fn command_for(binary: &Path, options: WebCommand) -> Command {
    let mut command = Command::new(binary);
    if let Some(port) = options.port {
        command.arg("--port").arg(port.to_string());
    }
    if let Some(socket) = options.socket {
        command.arg("--socket").arg(socket);
    }
    if let Some(state_dir) = options.state_dir {
        command.arg("--state-dir").arg(state_dir);
    }
    if options.version {
        command.arg("--version");
    }
    command
}

pub fn run(options: WebCommand) -> anyhow::Result<()> {
    let binary = find_web_binary(
        options.web_bin.as_deref(),
        &std::env::current_exe()?,
        std::env::var_os("PATH").as_deref(),
        &std::env::current_dir()?,
    )?;
    let mut command = command_for(&binary, options);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        Err(command.exec()).with_context(|| format!("Failed to launch {}", binary.display()))
    }
    #[cfg(not(unix))]
    {
        let status = command
            .status()
            .with_context(|| format!("Failed to launch {}", binary.display()))?;
        std::process::exit(status.code().unwrap_or(1));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn executable(directory: &Path, name: &str) -> PathBuf {
        std::fs::create_dir_all(directory).unwrap();
        let path = directory.join(name);
        std::fs::write(&path, "#!/bin/sh\nexit 23\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn explicit_binary_takes_priority_and_missing_override_does_not_fall_back() {
        let temporary = tempfile::tempdir().unwrap();
        let current = temporary.path().join("cli/codex");
        executable(current.parent().unwrap(), "codex-web");
        let explicit = executable(&temporary.path().join("custom"), "custom-web");
        assert_eq!(
            find_web_binary(Some(&explicit), &current, None, temporary.path()).unwrap(),
            explicit
        );
        let error = find_web_binary(
            Some(&temporary.path().join("missing")),
            &current,
            None,
            temporary.path(),
        )
        .unwrap_err();
        assert!(error.to_string().contains("Cannot run codex-web"));
    }

    #[test]
    fn sibling_precedes_path_and_path_is_used_without_sibling() {
        let temporary = tempfile::tempdir().unwrap();
        let current = temporary.path().join("cli/codex");
        let sibling = executable(current.parent().unwrap(), "codex-web");
        let from_path = executable(&temporary.path().join("path"), "codex-web");
        let search_path = from_path.parent().unwrap().as_os_str();
        assert_eq!(
            find_web_binary(None, &current, Some(search_path), temporary.path()).unwrap(),
            sibling
        );
        std::fs::remove_file(sibling).unwrap();
        assert_eq!(
            find_web_binary(None, &current, Some(search_path), temporary.path()).unwrap(),
            from_path
        );
    }

    #[test]
    fn missing_installation_gives_an_actionable_error() {
        let temporary = tempfile::tempdir().unwrap();
        let error = find_web_binary(
            None,
            &temporary.path().join("codex"),
            Some(temporary.path().as_os_str()),
            temporary.path(),
        )
        .unwrap_err();
        assert!(error.to_string().contains("installed separately"));
        assert!(error.to_string().contains("--web-bin"));
    }

    #[test]
    fn arguments_preserve_paths_with_spaces_and_child_exit_code() {
        let temporary = tempfile::tempdir().unwrap();
        let binary = executable(temporary.path(), "codex-web");
        let options = WebCommand::try_parse_from([
            "web",
            "--port",
            "4200",
            "--socket",
            "/tmp/socket path",
            "--state-dir",
            "/tmp/state dir",
        ])
        .unwrap();
        let mut command = command_for(&binary, options);
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [
                "--port",
                "4200",
                "--socket",
                "/tmp/socket path",
                "--state-dir",
                "/tmp/state dir"
            ]
            .map(OsStr::new)
        );
        assert_eq!(command.status().unwrap().code(), Some(23));
    }
}
