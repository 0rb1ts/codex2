use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::Query;
use axum::extract::State;
use axum::extract::ws::Message as BrowserMessage;
use axum::extract::ws::WebSocket;
use axum::extract::ws::WebSocketUpgrade;
use axum::http::HeaderMap;
use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::response::Html;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::get;
use clap::Parser;
use codex_uds::UnixStream;
use codex_utils_home_dir::find_codex_home;
use futures::SinkExt;
use futures::StreamExt;
use serde::Deserialize;
use serde::Serialize;
use std::collections::BTreeMap;
use std::hash::DefaultHasher;
use std::hash::Hash;
use std::hash::Hasher;
use std::net::IpAddr;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::client_async_with_config;
use tokio_tungstenite::tungstenite::Message as CodexMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

const DEFAULT_PORT: u16 = 4178;
const MAX_MESSAGE_SIZE: usize = 128 << 20;

mod usage;
mod worker_log;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerLogQuery {
    thread_id: String,
}

async fn saved_worker_log(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WorkerLogQuery>,
) -> Response {
    if !local_request(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match tokio::task::spawn_blocking(move || {
        worker_log::read_worker_log(&std::env::temp_dir(), &query.thread_id)
    })
    .await
    {
        Ok(Ok(Some(log))) => ([(CACHE_CONTROL, "no-store")], Json(log)).into_response(),
        Ok(Ok(None)) => (StatusCode::NOT_FOUND, "No matching external worker log").into_response(),
        Ok(Err(error)) => (StatusCode::BAD_REQUEST, error).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "codex-web",
    version,
    about = "Serve the Codex browser UI on loopback"
)]
struct WebOptions {
    /// HTTP port (0 tries 4178–4197, then an available port).
    #[arg(long, env = "CODEX_WEB_UI_PORT", default_value_t = 0)]
    port: u16,

    /// Address to bind (default loopback; use 0.0.0.0 for WSL/Windows access).
    #[arg(long, env = "CODEX_WEB_UI_BIND", default_value = "127.0.0.1")]
    bind: IpAddr,

    /// Existing app-server control socket (defaults to CODEX_HOME/app-server-control/app-server-control.sock).
    #[arg(long, env = "CODEX_APP_SERVER_SOCKET", value_name = "PATH")]
    socket: Option<PathBuf>,

    /// Directory for Web UI branch metadata.
    #[arg(long, env = "CODEX_WEB_UI_STATE_DIR", value_name = "DIR")]
    state_dir: Option<PathBuf>,
}

#[derive(Clone)]
struct AppState {
    origin: String,
    host: String,
    socket_path: PathBuf,
    branches_path: PathBuf,
    branches_lock: Arc<tokio::sync::Mutex<()>>,
    codex_home: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageQuery {
    thread_id: String,
    path: PathBuf,
}

async fn saved_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageQuery>,
) -> Response {
    if !local_request(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let result = tokio::task::spawn_blocking(move || {
        usage::read_saved_usage(&state.codex_home, &query.path, &query.thread_id)
    })
    .await;
    match result {
        Ok(Ok(token_usage)) => (
            [(CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({"tokenUsage": token_usage})),
        )
            .into_response(),
        Ok(Err(error)) => (StatusCode::BAD_REQUEST, error).into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BranchLink {
    thread_id: String,
    parent_id: String,
    turn_id: String,
    item_id: String,
    kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BranchDelete {
    thread_id: String,
}

async fn read_branches(path: &std::path::Path) -> Result<BTreeMap<String, BranchLink>, String> {
    match tokio::fs::read(path).await {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(error) => Err(error.to_string()),
    }
}

async fn write_branches(
    state: &AppState,
    links: &BTreeMap<String, BranchLink>,
) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(links).map_err(|error| error.to_string())?;
    let parent = state.branches_path.parent().ok_or("Invalid state path")?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|error| error.to_string())?;
    let temporary = state.branches_path.with_extension("tmp");
    tokio::fs::write(&temporary, bytes)
        .await
        .map_err(|error| error.to_string())?;
    tokio::fs::rename(temporary, &state.branches_path)
        .await
        .map_err(|error| error.to_string())
}

async fn delete_branch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<BranchDelete>,
) -> Response {
    if !local_request(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let _lock = state.branches_lock.lock().await;
    let result: Result<(), String> = async {
        let mut links = read_branches(&state.branches_path).await?;
        // Surviving children become independent sessions when their parent is deleted.
        links.remove(&query.thread_id);
        for link in links.values_mut() {
            if link.parent_id == query.thread_id {
                link.kind = "independent".into();
            }
        }
        write_branches(&state, &links).await
    }
    .await;
    match result {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error).into_response(),
    }
}

fn local_request(state: &AppState, headers: &HeaderMap) -> bool {
    headers.get("host").and_then(|v| v.to_str().ok()) == Some(state.host.as_str())
        && headers
            .get("origin")
            .is_none_or(|v| v == state.origin.as_str())
        && headers
            .get("sec-fetch-site")
            .is_none_or(|v| v == "same-origin" || v == "none")
}

async fn list_branches(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !local_request(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let _lock = state.branches_lock.lock().await;
    match read_branches(&state.branches_path).await {
        Ok(links) => ([(CACHE_CONTROL, "no-store")], Json(links)).into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error).into_response(),
    }
}

async fn save_branch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(link): Json<BranchLink>,
) -> Response {
    if !local_request(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if [&link.thread_id, &link.parent_id]
        .iter()
        .any(|id| id.len() > 128 || id.is_empty())
        || [&link.turn_id, &link.item_id]
            .iter()
            .any(|id| id.len() > 128 || (link.kind != "independent" && id.is_empty()))
        || !matches!(
            link.kind.as_str(),
            "question" | "rewindBackup" | "independent"
        )
        || link.thread_id == link.parent_id
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let _lock = state.branches_lock.lock().await;
    let result: Result<(), String> = async {
        let mut links = read_branches(&state.branches_path).await?;
        let mut ancestor = link.parent_id.as_str();
        for _ in 0..=links.len() {
            if ancestor == link.thread_id {
                return Err("Branch cycle rejected".to_string());
            }
            match links.get(ancestor) {
                Some(parent) if parent.kind != "independent" => ancestor = &parent.parent_id,
                _ => break,
            }
        }
        links.insert(link.thread_id.clone(), link);
        write_branches(&state, &links).await
    }
    .await;
    match result {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error).into_response(),
    }
}

#[derive(Deserialize)]
struct DirectoryQuery {
    path: PathBuf,
    #[serde(default)]
    prefix: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let options = WebOptions::parse();
    let listener = bind_listener(options.port, options.bind).await?;
    let address = listener.local_addr()?;
    let home = find_codex_home()?;
    let socket_path = options.socket.unwrap_or_else(|| {
        home.as_path()
            .join("app-server-control")
            .join("app-server-control.sock")
    });
    let state = AppState {
        codex_home: home.as_path().to_path_buf(),
        origin: format!("http://127.0.0.1:{}", address.port()),
        host: format!("127.0.0.1:{}", address.port()),
        socket_path: socket_path.clone(),
        branches_path: options
            .state_dir
            .unwrap_or_else(|| {
                std::env::var_os("XDG_STATE_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| {
                        PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                            .join(".local/state")
                    })
                    .join("codex-web-ui")
            })
            .join("branches.json"),
        branches_lock: Arc::new(tokio::sync::Mutex::new(())),
    };
    let app = Router::new()
        .route("/", get(index))
        .route("/app.js", get(script))
        .route("/agents.js", get(agents_script))
        .route("/graph.js", get(graph_script))
        .route("/vendor.js", get(vendor_script))
        .route("/transcript.js", get(transcript_script))
        .route("/diff-view.js", get(diff_script))
        .route("/style.css", get(styles))
        .route("/math.css", get(math_styles))
        .route("/healthz", get(health))
        .route("/api/directories", get(list_directories))
        .route("/api/session-usage", get(saved_usage))
        .route("/api/worker-log", get(saved_worker_log))
        .route(
            "/api/branches",
            get(list_branches).post(save_branch).delete(delete_branch),
        )
        .route("/ws", get(websocket))
        .with_state(state);

    eprintln!("Codex Web UI: http://127.0.0.1:{}/", address.port());
    eprintln!("App-server socket: {}", socket_path.display());
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn bind_listener(port: u16, bind: IpAddr) -> std::io::Result<TcpListener> {
    if port != 0 {
        return TcpListener::bind(SocketAddr::new(bind, port)).await;
    }

    for candidate in DEFAULT_PORT..DEFAULT_PORT.saturating_add(20) {
        match TcpListener::bind(SocketAddr::new(bind, candidate)).await {
            Ok(listener) => return Ok(listener),
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => continue,
            Err(error) => return Err(error),
        }
    }

    TcpListener::bind(SocketAddr::new(bind, 0)).await
}

fn asset_version() -> &'static str {
    static VERSION: OnceLock<String> = OnceLock::new();
    VERSION.get_or_init(|| {
        let mut hasher = DefaultHasher::new();
        for asset in [
            include_str!("../static/index.html"),
            include_str!("../static/app.js"),
            include_str!("../static/transcript.js"),
            include_str!("../static/style.css"),
            include_str!("../static/math.css"),
            include_str!("../static/agents.js"),
            include_str!("../static/graph.js"),
            include_str!("../static/vendor.js"),
            include_str!("../static/diff-view.js"),
        ] {
            asset.hash(&mut hasher);
        }
        format!("{:016x}", hasher.finish())
    })
}

async fn index() -> impl IntoResponse {
    (
        [(CACHE_CONTROL, "no-store")],
        Html(
            include_str!("../static/index.html")
                .replace("__CODEX_ASSET_VERSION__", asset_version()),
        ),
    )
}

async fn script() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/app.js"),
    )
}

async fn styles() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/css; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/style.css"),
    )
}

async fn agents_script() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/agents.js"),
    )
}

async fn graph_script() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/graph.js"),
    )
}

async fn math_styles() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/css; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/math.css"),
    )
}

async fn vendor_script() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/vendor.js"),
    )
}

async fn transcript_script() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/transcript.js"),
    )
}

async fn health() -> StatusCode {
    StatusCode::OK
}

async fn diff_script() -> impl IntoResponse {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        include_str!("../static/diff-view.js"),
    )
}

async fn list_directories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<DirectoryQuery>,
) -> Response<Body> {
    let host = headers.get("host").and_then(|value| value.to_str().ok());
    let origin = headers.get("origin").and_then(|value| value.to_str().ok());
    let fetch_site = headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok());
    if host != Some(state.host.as_str())
        || origin.is_some_and(|origin| origin != state.origin.as_str())
        || fetch_site.is_some_and(|site| site != "same-origin" && site != "none")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !query.path.is_absolute()
        || query.prefix.contains('/')
        || query.prefix.contains('\\')
        || query.prefix.len() > 255
    {
        return (
            StatusCode::BAD_REQUEST,
            "Expected an absolute directory path and a single path prefix",
        )
            .into_response();
    }

    let mut entries = match tokio::fs::read_dir(&query.path).await {
        Ok(entries) => entries,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                format!("Could not read directory {}: {error}", query.path.display()),
            )
                .into_response();
        }
    };
    let mut directories = Vec::new();
    loop {
        let entry = match entries.next_entry().await {
            Ok(Some(entry)) => entry,
            Ok(None) => break,
            Err(error) => {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("Could not read directory: {error}"),
                )
                    .into_response();
            }
        };
        let is_directory = tokio::fs::metadata(entry.path())
            .await
            .is_ok_and(|metadata| metadata.is_dir());
        if !is_directory {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(&query.prefix) {
            directories.push(name);
        }
    }
    directories.sort_unstable_by(|left, right| {
        left.to_lowercase()
            .cmp(&right.to_lowercase())
            .then_with(|| left.cmp(right))
    });
    Json(serde_json::json!({ "directories": directories })).into_response()
}

async fn websocket(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response<Body> {
    let host = headers.get("host").and_then(|value| value.to_str().ok());
    let origin = headers.get("origin").and_then(|value| value.to_str().ok());
    if host != Some(state.host.as_str()) || origin != Some(state.origin.as_str()) {
        return StatusCode::FORBIDDEN.into_response();
    }

    upgrade
        .max_message_size(MAX_MESSAGE_SIZE)
        .max_frame_size(MAX_MESSAGE_SIZE)
        .on_upgrade(move |browser| proxy_connection(browser, state.socket_path))
        .into_response()
}

async fn proxy_connection(browser: WebSocket, socket_path: PathBuf) {
    let mut browser = browser;
    let codex = match connect_to_app_server(&socket_path).await {
        Ok(socket) => socket,
        Err(error) => {
            let message = serde_json::json!({
                "type": "bridgeError",
                "message": format!("Could not connect to the local app-server: {error}")
            });
            let _ = browser
                .send(BrowserMessage::Text(message.to_string().into()))
                .await;
            let _ = browser.send(BrowserMessage::Close(None)).await;
            return;
        }
    };
    let (mut browser_sink, mut browser_stream) = browser.split();
    let (mut codex_sink, mut codex_stream) = codex.split();

    loop {
        tokio::select! {
            incoming = browser_stream.next() => {
                let Some(Ok(message)) = incoming else { break; };
                let outgoing = match message {
                    BrowserMessage::Text(text) => CodexMessage::Text(text.to_string().into()),
                    BrowserMessage::Binary(bytes) => CodexMessage::Binary(bytes),
                    BrowserMessage::Ping(bytes) => CodexMessage::Ping(bytes),
                    BrowserMessage::Pong(bytes) => CodexMessage::Pong(bytes),
                    BrowserMessage::Close(_) => {
                        let _ = codex_sink.send(CodexMessage::Close(None)).await;
                        break;
                    }
                };
                if codex_sink.send(outgoing).await.is_err() {
                    break;
                }
            }
            incoming = codex_stream.next() => {
                let Some(Ok(message)) = incoming else { break; };
                let outgoing = match message {
                    CodexMessage::Text(text) => BrowserMessage::Text(text.to_string().into()),
                    CodexMessage::Binary(bytes) => BrowserMessage::Binary(bytes),
                    CodexMessage::Ping(bytes) => BrowserMessage::Ping(bytes),
                    CodexMessage::Pong(bytes) => BrowserMessage::Pong(bytes),
                    CodexMessage::Close(_) => {
                        let _ = browser_sink.send(BrowserMessage::Close(None)).await;
                        break;
                    }
                    CodexMessage::Frame(_) => continue,
                };
                if browser_sink.send(outgoing).await.is_err() {
                    break;
                }
            }
        }
    }
}

async fn connect_to_app_server(
    socket_path: &std::path::Path,
) -> Result<WebSocketStream<UnixStream>, Box<dyn std::error::Error + Send + Sync>> {
    let request = "ws://localhost/rpc".into_client_request()?;
    let stream = timeout(Duration::from_secs(5), UnixStream::connect(socket_path)).await??;
    let config = WebSocketConfig::default()
        .max_frame_size(Some(MAX_MESSAGE_SIZE))
        .max_message_size(Some(MAX_MESSAGE_SIZE));
    let (socket, _) = timeout(
        Duration::from_secs(5),
        client_async_with_config(request, stream, Some(config)),
    )
    .await??;
    Ok(socket)
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn index_versions_all_embedded_assets_without_caching() {
        let response = index().await.into_response();
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
        let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let html = String::from_utf8(body.to_vec()).unwrap();
        assert!(!html.contains("__CODEX_ASSET_VERSION__"));
        assert_eq!(asset_version().len(), 16);
        for name in [
            "style.css",
            "math.css",
            "vendor.js",
            "diff-view.js",
            "transcript.js",
            "agents.js",
            "graph.js",
            "app.js",
        ] {
            assert!(html.contains(&format!("/{name}?v={}", asset_version())));
        }
    }

    #[test]
    fn host_options_accept_explicit_paths_and_reject_invalid_ports() {
        let options = WebOptions::try_parse_from([
            "codex-web",
            "--port",
            "4200",
            "--socket",
            "/tmp/socket path",
            "--state-dir",
            "/tmp/state dir",
        ])
        .unwrap();
        assert_eq!(options.port, 4200);
        assert_eq!(options.socket, Some(PathBuf::from("/tmp/socket path")));
        assert_eq!(options.state_dir, Some(PathBuf::from("/tmp/state dir")));
        assert!(WebOptions::try_parse_from(["codex-web", "--port", "65536"]).is_err());
        assert!(WebOptions::try_parse_from(["codex-web", "--unknown"]).is_err());
    }

    fn test_state() -> AppState {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        AppState {
            codex_home: std::env::temp_dir(),
            origin: "http://127.0.0.1:4178".into(),
            host: "127.0.0.1:4178".into(),
            socket_path: PathBuf::new(),
            branches_path: std::env::temp_dir()
                .join(format!("codex-web-branches-{}-{nonce}", std::process::id()))
                .join("branches.json"),
            branches_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    fn headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("host", "127.0.0.1:4178".parse().unwrap());
        headers.insert("origin", "http://127.0.0.1:4178".parse().unwrap());
        headers
    }

    fn link(id: &str, parent: &str) -> BranchLink {
        BranchLink {
            thread_id: id.into(),
            parent_id: parent.into(),
            turn_id: "turn".into(),
            item_id: "item".into(),
            kind: "question".into(),
        }
    }

    #[tokio::test]
    async fn branch_updates_persist_without_lost_writes_and_reject_cycles() {
        let state = test_state();
        let (first, second) = tokio::join!(
            save_branch(State(state.clone()), headers(), Json(link("a", "root"))),
            save_branch(State(state.clone()), headers(), Json(link("b", "root"))),
        );
        assert_eq!(first.status(), StatusCode::NO_CONTENT);
        assert_eq!(second.status(), StatusCode::NO_CONTENT);
        let links = read_branches(&state.branches_path).await.unwrap();
        assert_eq!(links.len(), 2);
        assert_eq!(links["a"].parent_id, "root");
        let cycle = save_branch(State(state.clone()), headers(), Json(link("root", "a"))).await;
        assert!(!cycle.status().is_success());
        assert_eq!(read_branches(&state.branches_path).await.unwrap().len(), 2);
        let mut restarted = state.clone();
        restarted.branches_lock = Arc::new(tokio::sync::Mutex::new(()));
        assert_eq!(
            list_branches(State(restarted), headers()).await.status(),
            StatusCode::OK
        );
        tokio::fs::write(&state.branches_path, "invalid JSON")
            .await
            .unwrap();
        let invalid = save_branch(State(state.clone()), headers(), Json(link("c", "root"))).await;
        assert_eq!(invalid.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            tokio::fs::read_to_string(&state.branches_path)
                .await
                .unwrap(),
            "invalid JSON"
        );
        tokio::fs::remove_dir_all(state.branches_path.parent().unwrap())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn branch_requests_reject_foreign_origins_and_invalid_links() {
        let state = test_state();
        let mut foreign = headers();
        foreign.insert("origin", "https://example.com".parse().unwrap());
        assert_eq!(
            list_branches(State(state.clone()), foreign.clone())
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            save_branch(State(state.clone()), foreign, Json(link("a", "root")))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            save_branch(State(state.clone()), headers(), Json(link("a", "a")))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert!(!state.branches_path.exists());
    }

    #[tokio::test]
    async fn independent_forks_persist_without_a_selected_record() {
        let state = test_state();
        let mut fork = link("fork", "root");
        fork.kind = "independent".into();
        fork.turn_id.clear();
        fork.item_id.clear();
        assert_eq!(
            save_branch(State(state.clone()), headers(), Json(fork.clone()))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            read_branches(&state.branches_path).await.unwrap()["fork"].kind,
            "independent"
        );
        fork.kind = "question".into();
        assert_eq!(
            save_branch(State(state.clone()), headers(), Json(fork))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        tokio::fs::remove_dir_all(state.branches_path.parent().unwrap())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn deleting_parent_detaches_children_without_deleting_descendant_links() {
        let state = test_state();
        for (id, parent) in [("a", "root"), ("b", "root"), ("c", "a")] {
            assert_eq!(
                save_branch(State(state.clone()), headers(), Json(link(id, parent)))
                    .await
                    .status(),
                StatusCode::NO_CONTENT
            );
        }
        assert_eq!(
            delete_branch(
                State(state.clone()),
                headers(),
                Query(BranchDelete {
                    thread_id: "root".into()
                })
            )
            .await
            .status(),
            StatusCode::NO_CONTENT
        );
        let links = read_branches(&state.branches_path).await.unwrap();
        assert_eq!(links.len(), 3);
        assert_eq!(links["a"].kind, "independent");
        assert_eq!(links["b"].kind, "independent");
        assert_eq!(links["c"].parent_id, "a");
        tokio::fs::remove_dir_all(state.branches_path.parent().unwrap())
            .await
            .unwrap();
    }
}
