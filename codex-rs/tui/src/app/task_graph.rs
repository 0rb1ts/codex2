use super::*;
use crate::bottom_pane::SelectionItem;
use crate::bottom_pane::SelectionViewParams;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::ThreadTaskGraphParams;
use codex_app_server_protocol::ThreadTaskGraphResponse;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::future::Future;

const LOADING_VIEW_ID: &str = "task-graph-loading";
const GRAPH_VIEW_ID: &str = "task-graph";

#[derive(Debug, Deserialize, Serialize)]
struct GraphSnapshot {
    revision: u64,
    enabled: bool,
    #[serde(default)]
    reconciliation_required: bool,
    total_nodes: usize,
    nodes: Vec<GraphNode>,
    next_offset: Option<usize>,
}

#[derive(Debug, Deserialize, Serialize)]
struct GraphNode {
    id: String,
    parent: Option<String>,
    position: i64,
    title: String,
    status: String,
    owner: Option<String>,
    #[serde(default)]
    needs_review: bool,
    assignment: Option<Value>,
}

async fn load_graph_pages<F, Fut>(mut request: F) -> Result<Value, String>
where
    F: FnMut(Value) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    for _attempt in 0..3 {
        let mut snapshot: Option<GraphSnapshot> = None;
        let mut offset = 0;
        loop {
            let value =
                request(json!({"op":"read", "view":"ui", "offset":offset, "limit":100})).await?;
            let mut page: GraphSnapshot = serde_json::from_value(value)
                .map_err(|error| format!("Invalid task graph response: {error}"))?;
            if let Some(snapshot) = &snapshot
                && snapshot.revision != page.revision
            {
                break;
            }
            let next = page.next_offset;
            if let Some(snapshot) = &mut snapshot {
                snapshot.nodes.append(&mut page.nodes);
                snapshot.next_offset = next;
            } else {
                snapshot = Some(page);
            }
            let Some(next) = next else {
                let snapshot = snapshot.expect("first graph page is present");
                if snapshot.nodes.len() != snapshot.total_nodes {
                    return Err("Incomplete task graph response. Refresh to retry.".into());
                }
                return serde_json::to_value(snapshot).map_err(|error| error.to_string());
            };
            if next <= offset {
                return Err("Task graph pagination did not advance.".into());
            }
            offset = next;
        }
    }
    Err("The task graph changed while loading. Refresh to retry.".into())
}

impl App {
    pub(super) fn open_task_graph(
        &mut self,
        app_server: &AppServerSession,
        node_id: Option<String>,
    ) {
        let Some(thread_id) = self.current_displayed_thread_id() else {
            self.chat_widget.add_info_message(
                "Select a session before opening its task graph.".into(),
                None,
            );
            return;
        };
        let request_id = Uuid::new_v4();
        self.pending_task_graph_request = Some(request_id);
        self.chat_widget.show_selection_view(SelectionViewParams {
            view_id: Some(LOADING_VIEW_ID),
            title: Some("Task graph".into()),
            subtitle: Some(if node_id.is_some() {
                "Loading node details...".into()
            } else {
                "Loading tasks...".into()
            }),
            items: vec![SelectionItem {
                name: "Cancel".into(),
                dismiss_on_select: true,
                ..Default::default()
            }],
            ..SelectionViewParams::picker()
        });
        let request_handle = app_server.request_handle();
        let backend_id = app_server.backend_id();
        let app_event_tx = self.app_event_tx.clone();
        tokio::spawn(async move {
            let request = |args| {
                let handle = request_handle.clone();
                async move {
                    handle
                        .request_typed::<ThreadTaskGraphResponse>(ClientRequest::ThreadTaskGraph {
                            request_id: RequestId::String(Uuid::new_v4().to_string()),
                            params: ThreadTaskGraphParams {
                                thread_id: thread_id.to_string(),
                                request: args,
                            },
                        })
                        .await
                        .map(|response| response.result)
                        .map_err(|error| error.to_string())
                }
            };
            let result = match &node_id {
                Some(id) => request(json!({"op":"read", "id":id})).await,
                None => load_graph_pages(request).await,
            };
            app_event_tx.send(AppEvent::TaskGraphLoaded {
                backend_id,
                thread_id,
                request_id,
                node_id,
                result,
            });
        });
    }

    pub(super) fn finish_task_graph_request(
        &mut self,
        tui: &mut tui::Tui,
        thread_id: ThreadId,
        node_id: Option<String>,
        result: Result<Value, String>,
    ) -> std::io::Result<()> {
        let loading_active = self.chat_widget.active_view_is(LOADING_VIEW_ID);
        if !loading_active
            && self
                .chat_widget
                .selected_index_for_present_view(LOADING_VIEW_ID)
                .is_none()
        {
            return Ok(());
        }
        let result = result.and_then(|value| {
            if node_id.is_some() {
                Ok(value)
            } else {
                serde_json::from_value::<GraphSnapshot>(value)
                    .map_err(|error| error.to_string())
                    .map(|snapshot| {
                        self.chat_widget.replace_selection_view_if_present(
                            LOADING_VIEW_ID,
                            graph_list_params(thread_id, snapshot),
                        );
                        Value::Null
                    })
            }
        });
        match result {
            Ok(node) if node_id.is_some() => {
                if loading_active && self.overlay.is_none() {
                    self.chat_widget.dismiss_bottom_pane_view(LOADING_VIEW_ID);
                    self.show_task_graph_node(tui, node)?;
                } else {
                    self.chat_widget.replace_selection_view_if_present(
                        LOADING_VIEW_ID,
                        SelectionViewParams {
                            title: Some(node["title"].as_str().unwrap_or("Task").into()),
                            items: vec![SelectionItem {
                                name: "View details".into(),
                                actions: vec![Box::new(move |tx| {
                                    tx.send(AppEvent::ShowTaskGraphNode {
                                        thread_id,
                                        node: node.clone(),
                                    });
                                })],
                                dismiss_on_select: true,
                                ..Default::default()
                            }],
                            ..SelectionViewParams::picker()
                        },
                    );
                }
            }
            Ok(_) => {}
            Err(error) => {
                self.chat_widget.replace_selection_view_if_present(
                    LOADING_VIEW_ID,
                    SelectionViewParams {
                        title: Some("Unable to load task graph".into()),
                        subtitle: Some(error),
                        items: vec![SelectionItem {
                            name: "Retry".into(),
                            actions: vec![Box::new(move |tx| {
                                tx.send(match &node_id {
                                    Some(id) => AppEvent::InspectTaskGraphNode {
                                        thread_id,
                                        node_id: id.clone(),
                                    },
                                    None => AppEvent::OpenTaskGraph,
                                });
                            })],
                            dismiss_on_select: true,
                            ..Default::default()
                        }],
                        ..SelectionViewParams::picker()
                    },
                );
            }
        }
        tui.frame_requester().schedule_frame();
        Ok(())
    }

    pub(super) fn show_task_graph_node(
        &mut self,
        tui: &mut tui::Tui,
        node: Value,
    ) -> std::io::Result<()> {
        tui.enter_alt_screen()?;
        self.overlay = Some(Overlay::new_static_with_lines(
            node_detail_lines(&node),
            "Task details".into(),
            self.keymap.pager.clone(),
        ));
        tui.frame_requester().schedule_frame();
        Ok(())
    }
}

fn ordered_nodes(nodes: &[GraphNode]) -> Vec<(&GraphNode, usize)> {
    let ids: HashSet<_> = nodes.iter().map(|node| node.id.as_str()).collect();
    let mut children: HashMap<Option<&str>, Vec<&GraphNode>> = HashMap::new();
    for node in nodes {
        let parent = node.parent.as_deref().filter(|id| ids.contains(id));
        children.entry(parent).or_default().push(node);
    }
    for siblings in children.values_mut() {
        siblings.sort_by_key(|node| (node.position, node.id.as_str()));
    }
    let mut visited = HashSet::new();
    let mut ordered = Vec::new();
    let roots = children.get(&None).into_iter().flatten().copied();
    for root in roots.chain(nodes.iter()) {
        let mut pending = vec![(root, 0)];
        while let Some((node, depth)) = pending.pop() {
            if !visited.insert(node.id.as_str()) {
                continue;
            }
            ordered.push((node, depth));
            if let Some(children) = children.get(&Some(node.id.as_str())) {
                pending.extend(children.iter().rev().map(|child| (*child, depth + 1)));
            }
        }
    }
    ordered
}

fn graph_list_params(thread_id: ThreadId, snapshot: GraphSnapshot) -> SelectionViewParams {
    let mut items: Vec<_> = ordered_nodes(&snapshot.nodes)
        .into_iter()
        .map(|(node, depth)| {
            let id = node.id.clone();
            let mut metadata = format!("{} · {}", node.id, node.status.replace('_', " "));
            if node.needs_review {
                metadata.push_str(" · Review required");
            }
            if let Some(assignment) = &node.assignment {
                metadata.push_str(&format!(
                    " · Agent {}",
                    assignment["state"].as_str().unwrap_or("assigned")
                ));
            }
            SelectionItem {
                name: format!("{}{}", "  ".repeat(depth.min(12)), node.title),
                description: Some(metadata),
                search_value: Some(format!("{} {} {}", node.title, node.id, node.status)),
                actions: vec![Box::new(move |tx| {
                    tx.send(AppEvent::InspectTaskGraphNode {
                        thread_id,
                        node_id: id.clone(),
                    });
                })],
                ..Default::default()
            }
        })
        .collect();
    items.push(SelectionItem {
        name: "Refresh".into(),
        actions: vec![Box::new(|tx| tx.send(AppEvent::OpenTaskGraph))],
        dismiss_on_select: true,
        ..Default::default()
    });
    let subtitle = if !snapshot.enabled {
        "Task graph is disabled for this session. Enable features.task_graph in config.toml for new sessions.".into()
    } else if snapshot.nodes.is_empty() {
        "No tasks recorded yet.".into()
    } else {
        format!(
            "{} tasks · revision {}{}",
            snapshot.total_nodes,
            snapshot.revision,
            if snapshot.reconciliation_required {
                " · Review required"
            } else {
                ""
            }
        )
    };
    SelectionViewParams {
        view_id: Some(GRAPH_VIEW_ID),
        title: Some("Task graph".into()),
        subtitle: Some(subtitle),
        items,
        is_searchable: true,
        search_placeholder: Some("Search tasks".into()),
        ..SelectionViewParams::picker()
    }
}

fn node_detail_lines(node: &Value) -> Vec<Line<'static>> {
    let mut lines = vec![Line::from(
        node["title"].as_str().unwrap_or("Task").to_string().bold(),
    )];
    for (label, key) in [
        ("Node", "id"),
        ("Status", "status"),
        ("Parent", "parent"),
        ("Owner", "owner"),
        ("Visibility", "visibility"),
    ] {
        if let Some(value) = node[key].as_str() {
            let value = if key == "status" {
                value.replace('_', " ")
            } else {
                value.to_string()
            };
            lines.push(Line::from(format!("{label}: {value}")));
        }
    }
    if node["needs_review"] == true {
        lines.push(Line::from("Review required".yellow()));
    }
    for (label, key) in [
        ("Summary", "summary"),
        ("Details", "details"),
        ("Result", "result"),
        ("Validation", "validation"),
        ("Next step", "next_step"),
    ] {
        if let Some(text) = node[key].as_str().filter(|text| !text.is_empty()) {
            lines.push(Line::default());
            lines.push(Line::from(label.bold()));
            lines.extend(text.lines().map(|line| Line::from(line.to_string())));
        }
    }
    for (label, key) in [
        ("Dependencies", "depends_on"),
        ("Related tasks", "related_to"),
    ] {
        if let Some(values) = node[key].as_array().filter(|values| !values.is_empty()) {
            let ids: Vec<_> = values.iter().filter_map(Value::as_str).collect();
            lines.push(Line::default());
            lines.push(Line::from(format!("{label}: {}", ids.join(", "))));
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    fn node(id: &str, parent: Option<&str>, position: i64) -> GraphNode {
        GraphNode {
            id: id.into(),
            parent: parent.map(str::to_string),
            position,
            title: format!("Task {id}"),
            status: "pending".into(),
            owner: None,
            needs_review: false,
            assignment: None,
        }
    }

    fn page(revision: u64, nodes: Vec<GraphNode>, next: Option<usize>, total: usize) -> Value {
        json!({"revision":revision, "enabled":true, "total_nodes":total,
            "nodes":nodes, "next_offset":next})
    }

    #[test]
    fn task_graph_orders_hierarchy_and_keeps_orphans_and_cycles_visible() {
        let nodes = vec![
            node("child", Some("root"), 1),
            node("root", None, 0),
            node("first", Some("root"), 0),
            node("orphan", Some("missing"), 1),
            node("cycle", Some("cycle"), 0),
        ];
        let ordered: Vec<_> = ordered_nodes(&nodes)
            .into_iter()
            .map(|(node, depth)| (node.id.as_str(), depth))
            .collect();
        assert_eq!(
            ordered,
            vec![
                ("root", 0),
                ("first", 1),
                ("child", 1),
                ("orphan", 0),
                ("cycle", 0)
            ]
        );
    }

    #[tokio::test]
    async fn task_graph_loads_all_pages_and_retries_changed_revisions() {
        let mut pages = VecDeque::from([
            page(1, vec![node("old", None, 0)], Some(1), 2),
            page(2, vec![node("b", None, 0)], None, 2),
            page(2, vec![node("a", None, 0)], Some(1), 2),
            page(2, vec![node("b", None, 0)], None, 2),
        ]);
        let mut offsets = Vec::new();
        let result = load_graph_pages(|args| {
            offsets.push(args["offset"].as_u64().unwrap());
            std::future::ready(Ok(pages.pop_front().unwrap()))
        })
        .await
        .unwrap();
        assert_eq!(offsets, vec![0, 1, 0, 1]);
        assert_eq!(result["nodes"][0]["id"], "a");
        assert_eq!(result["nodes"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn task_graph_rejects_stuck_and_incomplete_pagination() {
        let result =
            load_graph_pages(|_| std::future::ready(Ok(page(1, vec![], Some(0), 2)))).await;
        assert!(result.unwrap_err().contains("did not advance"));
        let result = load_graph_pages(|_| std::future::ready(Ok(page(1, vec![], None, 2)))).await;
        assert!(result.unwrap_err().contains("Incomplete"));
    }

    #[test]
    fn task_graph_list_exposes_search_status_and_node_action() {
        let thread_id = ThreadId::new();
        let mut task = node("root", None, 0);
        task.needs_review = true;
        let params = graph_list_params(
            thread_id,
            GraphSnapshot {
                revision: 1,
                enabled: true,
                reconciliation_required: false,
                total_nodes: 1,
                nodes: vec![task],
                next_offset: None,
            },
        );
        assert!(params.is_searchable);
        assert!(
            params.items[0]
                .description
                .as_deref()
                .unwrap()
                .contains("Review required")
        );
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let sender = crate::app_event_sender::AppEventSender::new(sender);
        (params.items[0].actions[0])(&sender);
        assert!(
            matches!(receiver.try_recv().unwrap(), AppEvent::InspectTaskGraphNode { thread_id: id, node_id } if id == thread_id && node_id == "root")
        );
    }

    #[test]
    fn task_graph_details_keep_complete_text_and_identifiers() {
        let lines = node_detail_lines(
            &json!({"id":"my_task", "title":"Task", "status":"in_progress",
            "summary":"Summary", "details":"one\ntwo", "result":"Done", "validation":"Passed",
            "next_step":"Next", "depends_on":["dependency"], "needs_review":true}),
        );
        let text = lines
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Node: my_task"));
        assert!(text.contains("one\ntwo"));
        assert!(text.contains("Dependencies: dependency"));
        assert!(text.contains("Review required"));
    }

    #[tokio::test]
    async fn task_graph_completion_does_not_reopen_dismissed_loading_view() {
        let mut app = crate::app::test_support::make_test_app().await;
        let mut tui = crate::tui::test_support::make_test_tui().unwrap();
        app.finish_task_graph_request(
            &mut tui,
            ThreadId::new(),
            None,
            Ok(page(1, vec![node("root", None, 0)], None, 1)),
        )
        .unwrap();
        assert!(!app.chat_widget.active_view_is(GRAPH_VIEW_ID));
        assert!(app.overlay.is_none());
    }

    #[tokio::test]
    async fn task_graph_background_response_does_not_replace_another_modal() {
        for node_id in [None, Some("root".to_string())] {
            let (mut app, mut events, _) =
                Box::pin(crate::app::tests::make_test_app_with_channels()).await;
            let mut tui = crate::tui::test_support::make_test_tui().unwrap();
            app.chat_widget.show_selection_view(SelectionViewParams {
                view_id: Some(LOADING_VIEW_ID),
                items: vec![SelectionItem {
                    name: "Cancel".into(),
                    ..Default::default()
                }],
                ..SelectionViewParams::picker()
            });
            app.chat_widget.show_selection_view(SelectionViewParams {
                view_id: Some("other-modal"),
                ..SelectionViewParams::picker()
            });
            let value = if node_id.is_some() {
                json!({"id":"root", "title":"Task root", "details":"Ready"})
            } else {
                page(1, vec![node("root", None, 0)], None, 1)
            };
            app.finish_task_graph_request(&mut tui, ThreadId::new(), node_id.clone(), Ok(value))
                .unwrap();
            assert!(app.chat_widget.active_view_is("other-modal"));
            assert!(app.overlay.is_none());
            app.chat_widget
                .handle_key_event(crossterm::event::KeyCode::Esc.into());
            let rendered = crate::chatwidget::tests::render_bottom_popup(&app.chat_widget, 100);
            assert!(rendered.contains("Task root"));
            assert!(!rendered.contains("Loading"));
            if node_id.is_some() {
                app.chat_widget
                    .handle_key_event(crossterm::event::KeyCode::Enter.into());
                assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                    event, AppEvent::ShowTaskGraphNode { node, .. } if node["details"] == "Ready"
                )));
            }
        }
    }

    #[tokio::test]
    async fn task_graph_list_renders_and_opens_details_without_losing_parent() {
        let (mut app, mut events, _) = crate::app::tests::make_test_app_with_channels().await;
        let mut tui = crate::tui::test_support::make_test_tui().unwrap();
        let thread_id = ThreadId::new();
        app.chat_widget.show_selection_view(SelectionViewParams {
            view_id: Some(LOADING_VIEW_ID),
            ..SelectionViewParams::picker()
        });
        app.finish_task_graph_request(
            &mut tui,
            thread_id,
            None,
            Ok(page(
                1,
                vec![node("root", None, 0), node("child", Some("root"), 0)],
                None,
                2,
            )),
        )
        .unwrap();
        let rendered = crate::chatwidget::tests::render_bottom_popup(&app.chat_widget, 100);
        assert!(rendered.contains("Task root"));
        assert!(rendered.contains("Task child"));
        assert!(rendered.contains("pending"));
        assert!(rendered.contains("Refresh"));
        app.chat_widget
            .handle_key_event(crossterm::event::KeyCode::Enter.into());
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                event, AppEvent::InspectTaskGraphNode { node_id, .. } if node_id == "root"
            ))
        );
        assert!(app.chat_widget.active_view_is(GRAPH_VIEW_ID));
        app.chat_widget.show_selection_view(SelectionViewParams {
            view_id: Some(LOADING_VIEW_ID),
            ..SelectionViewParams::picker()
        });
        app.finish_task_graph_request(
            &mut tui,
            thread_id,
            Some("root".into()),
            Ok(json!({"id":"root", "title":"Task root", "details":"Full details"})),
        )
        .unwrap();
        assert!(app.overlay.is_some());
        assert!(app.chat_widget.active_view_is(GRAPH_VIEW_ID));
    }

    #[test]
    fn task_graph_empty_and_disabled_sessions_are_explicit() {
        for enabled in [false, true] {
            let params = graph_list_params(
                ThreadId::new(),
                GraphSnapshot {
                    revision: 0,
                    enabled,
                    reconciliation_required: false,
                    total_nodes: 0,
                    nodes: vec![],
                    next_offset: None,
                },
            );
            assert!(params.subtitle.unwrap().contains(if enabled {
                "No tasks"
            } else {
                "disabled"
            }));
            assert_eq!(params.items.len(), 1);
            assert_eq!(params.items[0].name, "Refresh");
        }
    }

    #[tokio::test]
    async fn task_graph_view_reads_from_backend_without_starting_a_turn() -> Result<()> {
        let (mut app, mut events, _) =
            Box::pin(crate::app::tests::make_test_app_with_channels()).await;
        let mut session =
            Box::pin(crate::start_embedded_app_server_for_picker(&app.config)).await?;
        let handle = session.request_handle();
        let started = handle
            .request_typed::<codex_app_server_protocol::ThreadStartResponse>(
                ClientRequest::ThreadStart {
                    request_id: RequestId::String(Uuid::new_v4().to_string()),
                    params: codex_app_server_protocol::ThreadStartParams {
                        config: Some(HashMap::from([("features.task_graph".into(), json!(true))])),
                        ..Default::default()
                    },
                },
            )
            .await?;
        let thread_id = ThreadId::from_string(&started.thread.id)?;
        handle.request_typed::<ThreadTaskGraphResponse>(ClientRequest::ThreadTaskGraph {
            request_id: RequestId::String(Uuid::new_v4().to_string()),
            params: ThreadTaskGraphParams {
                thread_id: started.thread.id,
                request: json!({"op":"apply", "operations":[
                    {"op":"add", "id":"probe", "title":"Backend task"},
                    {"op":"update", "id":"probe", "fields":{"details":"Complete backend details"}}
                ]}),
            },
        }).await?;
        app.active_thread_id = Some(thread_id);
        let mut tui = crate::tui::test_support::make_test_tui()?;
        for node_id in [None, Some("probe".into())] {
            app.open_task_graph(&session, node_id.clone());
            let event = tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let event = events.recv().await.expect("app event channel stays open");
                    if matches!(event, AppEvent::TaskGraphLoaded { .. }) {
                        break event;
                    }
                }
            })
            .await?;
            assert!(matches!(
                &event,
                AppEvent::TaskGraphLoaded { result: Ok(_), .. }
            ));
            Box::pin(app.handle_event(&mut tui, &mut session, event)).await?;
            assert!(app.chat_widget.active_view_is(GRAPH_VIEW_ID));
            assert_eq!(app.overlay.is_some(), node_id.is_some());
        }
        session.shutdown().await?;
        Ok(())
    }
}
