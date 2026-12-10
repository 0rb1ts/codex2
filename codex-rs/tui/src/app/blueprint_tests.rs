use super::*;
use crate::app_event_sender::AppEventSender;
use codex_app_server_client::AppServerRequestHandle;
use crossterm::event::KeyCode;
use pretty_assertions::assert_eq;

fn context() -> BlueprintContext {
    BlueprintContext {
        backend_id: BackendId::new(),
        thread_id: Some(ThreadId::new()),
        project: "/project".into(),
    }
}

fn blueprint() -> Value {
    json!({
        "id":"b_test", "title":"Release", "goal":"Ship safely", "project":"/project",
        "revision":7, "published_revision":3, "event_cursor":7,
        "nodes":[
            {"id":"a", "kind":"task", "title":"Implement", "goal":"Make it work",
                "acceptance":"Tests pass", "workspace":"source", "parent":null},
            {"id":"b", "kind":"gate", "title":"Review", "goal":"Check changes", "acceptance":"Approved"},
            {"id":"g", "kind":"group", "title":"Release group"}
        ],
        "workspaces":[{"id":"source", "title":"Source tree", "kind":"worktree", "path":"/project/source"}],
        "edges":[{"from":"a", "to":"b"}]
    })
}

fn select(params: &SelectionViewParams, name: &str) -> (BlueprintContext, BlueprintAction) {
    let (sender, mut events) = tokio::sync::mpsc::unbounded_channel();
    let sender = AppEventSender::new(sender);
    let entry = params
        .items
        .iter()
        .find(|entry| entry.name == name)
        .expect(name);
    (entry.actions[0])(&sender);
    match events.try_recv().unwrap() {
        AppEvent::BlueprintAction { context, action } => (context, action),
        event => panic!("Unexpected event: {event:?}"),
    }
}

#[test]
fn blueprint_commands_use_current_project_and_do_not_ask_for_revisions() {
    let context = context();
    let BlueprintAction::Request(request) = parse_command("", &context).unwrap() else {
        panic!("expected list");
    };
    assert_eq!(request, json!({"action":"list", "project":"/project"}));
    let BlueprintAction::Prompt(mut input) = parse_command("new 中文 蓝图", &context).unwrap()
    else {
        panic!("expected create prompt");
    };
    assert_eq!(input.text, "中文 蓝图");
    input.text = "  中文\n蓝图  ".into();
    assert_eq!(
        input.request(),
        json!({"action":"create", "project":"/project", "title":"  中文\n蓝图  "})
    );
    assert!(parse_command("publish 7", &context).is_err());
}

#[test]
fn blueprint_field_edits_and_dependency_actions_keep_observed_baseline() {
    let context = context();
    let snapshot = Arc::new(blueprint());
    let params = node_params(&context, snapshot.clone(), "a");
    let (selected_context, BlueprintAction::Prompt(mut input)) = select(&params, "Edit goal")
    else {
        panic!("expected goal prompt");
    };
    assert_eq!(selected_context.backend_id, context.backend_id);
    assert_eq!(selected_context.thread_id, context.thread_id);
    assert_eq!(input.text, "Make it work");
    input.text = "保留我的输入\nNew goal".into();
    let request = input.request();
    assert_eq!(request["base_revision"], 7);
    assert_eq!(
        request["operations"],
        json!([{"op":"update_node", "id":"a", "fields":{"goal":"保留我的输入\nNew goal"}}])
    );
    let failed = failure_params(&context, request.clone(), Some(input));
    let (_, BlueprintAction::Prompt(recovered)) =
        select(&failed, "Edit preserved input (original baseline)")
    else {
        panic!("expected recovery prompt");
    };
    assert_eq!(recovered.request(), request);
    let (_, BlueprintAction::Confirm { request, .. }) = select(&params, "Delete node") else {
        panic!("expected node deletion confirmation");
    };
    assert_eq!(
        request,
        json!({"action":"apply", "id":"b_test", "base_revision":7,
        "operations":[{"op":"delete_node", "id":"a"}]})
    );

    let params = dependency_params(&context, snapshot.clone(), None);
    assert!(
        !params
            .items
            .iter()
            .any(|entry| entry.name.contains("Release group"))
    );
    let (_, BlueprintAction::Confirm { request, .. }) =
        select(&params, "Remove a (Implement) → b (Review)")
    else {
        panic!("expected removal confirmation");
    };
    assert_eq!(
        request,
        json!({"action":"apply", "id":"b_test", "base_revision":7,
        "operations":[{"op":"delete_edge", "from":"a", "to":"b"}]})
    );
    let params = dependency_params(&context, snapshot, Some("b".into()));
    let (_, BlueprintAction::Request(request)) = select(&params, "Then a (Implement)") else {
        panic!("expected dependency addition");
    };
    assert_eq!(
        request["operations"][0],
        json!({"op":"add_edge", "from":"b", "to":"a"})
    );
    assert_eq!(request["base_revision"], 7);
}

#[test]
fn blueprint_details_show_fields_workspaces_and_dependency_direction() {
    let text = blueprint_details(&blueprint());
    for expected in [
        "Ship safely",
        "Tests pass",
        "Source tree",
        "worktree",
        "/project/source",
        "a (Implement) → b (Review)",
    ] {
        assert!(text.contains(expected), "Missing {expected}: {text}");
    }
    let context = context();
    let params = blueprint_params(&context, blueprint());
    for (name, action) in [
        ("Undo last design revision", "undo"),
        ("Publish design", "publish"),
    ] {
        let (_, BlueprintAction::Confirm { request, .. }) = select(&params, name) else {
            panic!("expected confirmation");
        };
        assert_eq!(
            request,
            json!({"action":action, "id":"b_test", "base_revision":7})
        );
    }
    let (_, BlueprintAction::Confirm { request, .. }) =
        select(&params, "Bind current idle session as design agent")
    else {
        panic!("expected binding confirmation");
    };
    assert_eq!(
        request,
        json!({"action":"bind", "id":"b_test", "thread_id":context.thread_id.unwrap().to_string()})
    );
}

#[tokio::test]
async fn blueprint_list_renders_and_selects_a_scoped_read() {
    let (mut app, mut events, _) = Box::pin(crate::app::tests::make_test_app_with_channels()).await;
    let context = context();
    app.chat_widget
        .show_selection_view(list_params(&context, &json!({"blueprints":[blueprint()]})));
    let rendered = crate::chatwidget::tests::render_bottom_popup(&app.chat_widget, 100);
    for expected in ["Release", "revision 7", "Create blueprint", "Refresh"] {
        assert!(
            rendered.contains(expected),
            "Missing {expected}: {rendered}"
        );
    }
    app.chat_widget.handle_key_event(KeyCode::Enter.into());
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event,
        AppEvent::BlueprintAction { context: selected, action: BlueprintAction::Request(request) }
            if selected.backend_id == context.backend_id && selected.thread_id == context.thread_id
                && request == json!({"action":"read", "id":"b_test"})
    )));
    let empty = list_params(&context, &json!({"blueprints":[]}));
    assert!(empty.subtitle.unwrap().contains("No blueprints yet"));
    assert_eq!(empty.items[0].name, "Create blueprint");
}

#[tokio::test]
async fn blueprint_failure_preserves_input_after_closing_loading_view() {
    let (mut app, _, _) = Box::pin(crate::app::tests::make_test_app_with_channels()).await;
    let context = context();
    let params = node_params(&context, Arc::new(blueprint()), "a");
    let (_, BlueprintAction::Prompt(mut input)) = select(&params, "Edit acceptance") else {
        panic!("expected acceptance prompt");
    };
    input.text = "我的验收输入".into();
    app.finish_blueprint_request(
        context.clone(),
        input.request(),
        Some(input.clone()),
        Err("conflict".into()),
    );
    let recovery = app.blueprint_recovery.as_ref().unwrap();
    assert_eq!(recovery.context.backend_id, context.backend_id);
    assert_eq!(recovery.request["base_revision"], 7);
    assert_eq!(recovery.input.as_ref().unwrap().text, "我的验收输入");
    assert!(app.pending_blueprint_request.is_none());

    app.chat_widget.show_selection_view(SelectionViewParams {
        view_id: Some(LOADING_VIEW_ID),
        ..menu("Loading", vec![])
    });
    app.chat_widget.show_selection_view(SelectionViewParams {
        view_id: Some("unrelated"),
        ..menu("Other menu", vec![])
    });
    app.finish_blueprint_request(
        context,
        input.request(),
        Some(input),
        Err("conflict".into()),
    );
    assert!(app.chat_widget.active_view_is("unrelated"));
    app.chat_widget.handle_key_event(KeyCode::Esc.into());
    let rendered = crate::chatwidget::tests::render_bottom_popup(&app.chat_widget, 100);
    assert!(rendered.contains("Edit preserved input"));
}

async fn rpc(handle: &AppServerRequestHandle, request: Value) -> Result<Value> {
    Ok(handle
        .request_typed::<WorkflowResponse>(ClientRequest::Workflow {
            request_id: RequestId::String(Uuid::new_v4().to_string()),
            params: WorkflowParams { request },
        })
        .await?
        .result)
}

#[tokio::test]
async fn blueprint_rpc_merges_distinct_fields_and_retains_conflicts_without_starting_turns()
-> Result<()> {
    let (mut app, mut events, mut ops) =
        Box::pin(crate::app::tests::make_test_app_with_channels()).await;
    let mut session = Box::pin(crate::start_embedded_app_server_for_picker(&app.config)).await?;
    let handle = session.request_handle();
    let project = app.config.cwd.to_string_lossy().into_owned();
    let initial = rpc(
        &handle,
        json!({"action":"create", "project":project, "title":"Original"}),
    )
    .await?["blueprint"]
        .clone();
    rpc(
        &handle,
        apply(
            &initial,
            json!({"op":"update_blueprint", "fields":{"goal":"Remote goal"}}),
        ),
    )
    .await?;
    let merged = rpc(
        &handle,
        apply(
            &initial,
            json!({"op":"update_blueprint", "fields":{"title":"Local title"}}),
        ),
    )
    .await?["blueprint"]
        .clone();
    assert_eq!(merged["title"], "Local title");
    assert_eq!(merged["goal"], "Remote goal");

    let params = blueprint_params(
        &BlueprintContext {
            project: project.clone(),
            ..context()
        },
        initial.clone(),
    );
    let (_, BlueprintAction::Prompt(mut input)) = select(&params, "Edit title") else {
        panic!("expected title prompt");
    };
    input.text = "Conflicting local title".into();
    let context = BlueprintContext {
        backend_id: session.backend_id(),
        thread_id: app.current_displayed_thread_id(),
        project,
    };
    app.blueprint_action(&session, context.clone(), BlueprintAction::Submit(input));
    let receipt = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let event = events.recv().await.unwrap();
            if matches!(event, AppEvent::BlueprintLoaded { .. }) {
                break event;
            }
        }
    })
    .await?;
    assert!(
        matches!(&receipt, AppEvent::BlueprintLoaded { result: Err(error), .. } if error.contains("conflict"))
    );
    let mut tui = crate::tui::test_support::make_test_tui()?;
    app.reconnect.offline = true;
    Box::pin(app.handle_event(&mut tui, &mut session, receipt)).await?;
    app.reconnect.offline = false;
    assert!(app.pending_blueprint_request.is_none());
    let recovery = app.blueprint_recovery.as_ref().unwrap();
    assert_eq!(recovery.request["base_revision"], initial["revision"]);
    assert_eq!(
        recovery.input.as_ref().unwrap().text,
        "Conflicting local title"
    );
    assert_eq!(
        rpc(&handle, json!({"action":"read", "id":initial["id"]})).await?["blueprint"],
        merged
    );
    assert!(ops.try_recv().is_err());

    let started = handle
        .request_typed::<codex_app_server_protocol::ThreadStartResponse>(
            ClientRequest::ThreadStart {
                request_id: RequestId::String(Uuid::new_v4().to_string()),
                params: codex_app_server_protocol::ThreadStartParams::default(),
            },
        )
        .await?;
    rpc(
        &handle,
        json!({"action":"bind", "thread_id":started.thread.id, "id":initial["id"]}),
    )
    .await?;
    assert_eq!(
        rpc(
            &handle,
            json!({"action":"binding", "thread_id":started.thread.id})
        )
        .await?["id"],
        initial["id"]
    );
    assert_eq!(
        rpc(&handle, json!({"action":"designers", "id":initial["id"]})).await?["threads"],
        json!([started.thread.id])
    );

    for (backend_id, thread_id) in [
        (BackendId::new(), context.thread_id),
        (context.backend_id, Some(ThreadId::new())),
    ] {
        let request_id = Uuid::new_v4();
        app.pending_blueprint_request = Some(request_id);
        Box::pin(app.handle_event(
            &mut tui,
            &mut session,
            AppEvent::BlueprintLoaded {
                context: BlueprintContext {
                    backend_id,
                    thread_id,
                    project: context.project.clone(),
                },
                request_id,
                request: json!({"action":"read", "id":initial["id"]}),
                input: None,
                result: Err("must not replace recovery".into()),
            },
        ))
        .await?;
        assert_eq!(
            app.blueprint_recovery
                .as_ref()
                .unwrap()
                .input
                .as_ref()
                .unwrap()
                .text,
            "Conflicting local title"
        );
    }
    let stale_id = Uuid::new_v4();
    app.pending_blueprint_request = Some(stale_id);
    Box::pin(app.handle_event(
        &mut tui,
        &mut session,
        AppEvent::BlueprintLoaded {
            context,
            request_id: Uuid::new_v4(),
            request: json!({"action":"list"}),
            input: None,
            result: Err("stale receipt".into()),
        },
    ))
    .await?;
    assert_eq!(app.pending_blueprint_request, Some(stale_id));
    session.shutdown().await?;
    Ok(())
}
