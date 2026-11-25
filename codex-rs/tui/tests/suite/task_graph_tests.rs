use super::*;
use serde_json::Value;
use serde_json::json;

#[test]
fn task_graph_lists_all_pages_and_opens_searchable_node_details() -> Result<()> {
    let workspace = tempfile::tempdir()?;
    let home = tempfile::tempdir()?;
    write_test_config(home.path(), workspace.path())?;
    let mut terminal = PtyCodex::start_cli(
        workspace.path(),
        home,
        &[
            "--no-daemon",
            "--no-alt-screen",
            "-c",
            "features.task_graph=true",
        ],
    )?;
    terminal.wait_for_startup()?;
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    let graph_path = loop {
        let graph_path = std::fs::read_dir(terminal._codex_home.path().join("task-graphs"))
            .ok()
            .into_iter()
            .flatten()
            .filter_map(std::result::Result::ok)
            .map(|entry| entry.path())
            .find(|path| {
                path.extension()
                    .is_some_and(|extension| extension == "json")
            });
        if let Some(path) = graph_path {
            break path;
        }
        ensure!(
            Instant::now() < deadline,
            "session graph was not initialized; screen:\n{}",
            terminal.screen_contents()
        );
        terminal.read_output(Duration::from_millis(50))?;
        terminal.answer_startup_queries()?;
    };
    terminal.read_output(Duration::from_millis(200))?;
    open_graph(&mut terminal)?;
    terminal.wait_for_screen("No tasks recorded yet.")?;
    terminal.write_input(b"\x1b")?;
    terminal.read_output(Duration::from_millis(100))?;

    let lock = File::options()
        .read(true)
        .write(true)
        .open(graph_path.with_extension("lock"))?;
    lock.lock()?;
    let mut graph: Value = serde_json::from_slice(&std::fs::read(&graph_path)?)?;
    let owner = graph["root_thread_id"].clone();
    let mut nodes = serde_json::Map::new();
    for index in 0..102 {
        let (id, parent, title) = if index == 0 {
            ("root".to_string(), None, "Graph parent task".to_string())
        } else {
            let id = format!("child_{index:03}");
            (id.clone(), Some("root"), format!("Task {id}"))
        };
        nodes.insert(
            id.clone(),
            json!({
                "id":id, "parent":parent, "position":index, "title":title,
                "status":if index == 100 { "failed" } else { "done" },
                "summary":"Task summary", "details":format!("Full detail text for {id}"),
                "result":"Saved result", "validation":"Validation notes", "next_step":"",
                "owner":owner, "assignment_id":null, "visibility":"macro",
                "depends_on":[], "related_to":[], "needs_review":false, "deleted":false, "version":1
            }),
        );
    }
    graph["nodes"] = Value::Object(nodes);
    graph["revision"] = json!(2);
    std::fs::write(&graph_path, serde_json::to_vec(&graph)?)?;
    drop(lock);

    open_graph(&mut terminal)?;
    terminal.wait_for_screen("102 tasks")?;
    ensure!(terminal.screen_contains("Graph parent task"));
    terminal.write_input(b"\r")?;
    terminal.wait_for_screen("Full detail text for root")?;
    terminal.write_input(b"q")?;
    terminal.wait_for_screen("102 tasks")?;
    terminal.write_input(b"child_100")?;
    terminal.wait_for_screen("Task child_100")?;
    ensure!(terminal.screen_contains("failed"));
    terminal.write_input(b"\r")?;
    terminal.wait_for_screen("Full detail text for child_100")?;
    ensure!(terminal.screen_contains("Saved result"));
    terminal.write_input(b"q")?;
    terminal.wait_for_screen("102 tasks")?;
    ensure!(!terminal.screen_contains("Graph parent task"));
    terminal.ensure_running()?;
    Ok(())
}

fn open_graph(terminal: &mut PtyCodex) -> Result<()> {
    terminal.write_input(b"/graph")?;
    terminal.wait_for_screen("browse the task graph")?;
    terminal.write_input(b"\r")?;
    Ok(())
}
