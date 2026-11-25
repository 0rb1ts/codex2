use super::*;
use codex_protocol::ThreadId;
use codex_protocol::config_types::CollaborationMode;
use codex_protocol::config_types::ModeKind;
use codex_protocol::config_types::Settings;
use codex_protocol::protocol::SubAgentSource;
use codex_protocol::protocol::TurnAbortReason;

fn extension(home: &std::path::Path, enabled: bool) -> GraphExtension<()> {
    let home = home.to_path_buf();
    GraphExtension {
        modes: Default::default(),
        config: Arc::new(move |_| GraphConfig {
            home: home.clone(),
            enabled,
            ephemeral: false,
        }),
    }
}

async fn start(
    extension: &GraphExtension<()>,
    session: &ExtensionData,
    thread: &ExtensionData,
    source: &SessionSource,
) {
    if thread
        .get::<codex_task_graph::GraphSessionStart>()
        .is_none()
    {
        thread.insert(codex_task_graph::GraphSessionStart { is_new: true });
    }
    extension
        .on_thread_start(ThreadStartInput {
            config: &(),
            session_source: source,
            persistent_thread_state_available: true,
            environments: &[],
            mcp_resource_client: None,
            extension_metrics: None,
            session_store: session,
            thread_store: thread,
        })
        .await;
}

async fn fixture() -> (
    tempfile::TempDir,
    GraphExtension<()>,
    ExtensionData,
    ExtensionData,
    ExtensionData,
    SessionSource,
) {
    let home = tempfile::tempdir().unwrap();
    let extension = extension(home.path(), true);
    let root = ThreadId::new();
    let child = ThreadId::new();
    let session = ExtensionData::new(root.to_string());
    let parent = ExtensionData::new(root.to_string());
    start(&extension, &session, &parent, &SessionSource::Exec).await;
    parent.get::<GraphHandle>().unwrap().request(json!({"op":"apply","operations":[{"op":"add","id":"main","title":"Assigned phase","parent":null}]}),Some("parent-turn".into()),"create".into()).await.unwrap();
    parent
        .get::<GraphRuntime>()
        .unwrap()
        .bind_child(
            "parent-turn".into(),
            "spawn".into(),
            codex_task_graph::SpawnNode {
                id: "main".into(),
                expected_version: 1,
            },
            child.to_string(),
        )
        .await
        .unwrap();
    let child = ExtensionData::new(child.to_string());
    let source = SessionSource::SubAgent(SubAgentSource::ThreadSpawn {
        parent_thread_id: root,
        depth: 1,
        agent_path: None,
        agent_nickname: None,
        agent_role: None,
    });
    start(&extension, &session, &child, &source).await;
    assert!(child.get::<GraphUnavailable>().is_none());
    (home, extension, session, parent, child, source)
}

fn mode() -> CollaborationMode {
    CollaborationMode {
        mode: ModeKind::Default,
        settings: Settings {
            model: "test".into(),
            reasoning_effort: None,
            developer_instructions: None,
        },
    }
}

#[tokio::test]
async fn optional_edit_versions_preserve_ownership_and_batch_atomicity() {
    let (_home, extension, session, parent, child, _source) = fixture().await;
    let handle = child.get::<GraphHandle>().unwrap();
    handle
        .request(
            json!({"op":"apply","operations":[
                {"op":"add","id":"leaf","title":"Leaf","parent":"main"}
            ]}),
            Some("work".into()),
            "create".into(),
        )
        .await
        .unwrap();
    handle
        .request(
            json!({"op":"apply","operations":[
                {"op":"update","id":"leaf","expected_version":1,"fields":{"status":"in_progress"}},
                {"op":"update","id":"leaf","fields":{"summary":"Owned progress"}}
            ]}),
            Some("work".into()),
            "edit".into(),
        )
        .await
        .unwrap();
    let node = handle
        .request(json!({"op":"read","id":"leaf"}), None, "read".into())
        .await
        .unwrap();
    assert_eq!(node["version"], 3);
    assert_eq!(node["summary"], "Owned progress");
    assert_eq!(node["status"], "in_progress");
    handle
        .request(
            json!({"op":"apply","operations":[
                {"op":"move","id":"leaf","position":7},
                {"op":"move","id":"leaf","parent":"main"},
                {"op":"delete","id":"leaf"},
                {"op":"restore","id":"leaf"}
            ]}),
            Some("work".into()),
            "owned-structure".into(),
        )
        .await
        .unwrap();
    let node = handle
        .request(
            json!({"op":"read","id":"leaf"}),
            None,
            "read-structure".into(),
        )
        .await
        .unwrap();
    assert_eq!(node["version"], 7);
    assert_eq!(node["position"], 7);
    assert_eq!(node["parent"], "main");
    let error = handle
        .request(
            json!({"op":"apply","operations":[
                {"op":"delete","id":"main","subtree":true}
            ]}),
            Some("work".into()),
            "protected-main".into(),
        )
        .await
        .unwrap_err();
    assert!(error.contains("lifecycle anchors"), "{error}");
    let error = parent
        .get::<GraphHandle>()
        .unwrap()
        .request(
            json!({"op":"apply","operations":[
                {"op":"add","id":"rollback","title":"Must not be committed"},
                {"op":"update","id":"leaf","fields":{"summary":"not authorized"}}
            ]}),
            Some("parent-turn".into()),
            "steal-without-version".into(),
        )
        .await
        .unwrap_err();
    assert!(error.contains("read-only"), "{error}");
    assert!(
        parent
            .get::<GraphHandle>()
            .unwrap()
            .request(
                json!({"op":"read","id":"rollback"}),
                None,
                "read-rollback".into()
            )
            .await
            .is_err()
    );
    let after = handle
        .request(json!({"op":"read","id":"leaf"}), None, "read-after".into())
        .await
        .unwrap();
    assert_eq!(after, node);
    let tools = extension.tools(&session, &child);
    let ToolSpec::Function(tool) = tools
        .iter()
        .find(|tool| tool.tool_name().name == "task_graph_apply")
        .unwrap()
        .spec()
    else {
        panic!("expected apply function");
    };
    assert_eq!(
        tool.parameters.required.as_deref(),
        Some(["operations".to_string()].as_slice())
    );
    assert!(tool.description.contains("Omit position"));
    let schema = serde_json::to_string(&tool.parameters).unwrap();
    assert!(!schema.contains("expected_version"));
    assert!(!schema.contains("expected_revision"));
}

#[tokio::test]
async fn empty_enabled_graph_does_not_request_graph_refresh_on_rewind() {
    let home = tempfile::tempdir().unwrap();
    let thread_id = ThreadId::new();
    let runtime = codex_task_graph::GraphRuntime::root(home.path(), &thread_id.to_string());
    runtime
        .with_graph(|graph| graph.configure(true))
        .await
        .unwrap();
    let handle = GraphHandle {
        store: codex_task_graph::GraphStore::new(home.path()),
        graph_id: thread_id.to_string(),
        thread_id: thread_id.to_string(),
        runtime,
    };
    handle
        .record_conversation_rewind(
            "turn-1".into(),
            std::collections::BTreeSet::from(["turn-1".into()]),
        )
        .await
        .unwrap();
    let graph = handle.store.lock(&handle.graph_id).unwrap();
    assert!(!graph.graph().reconciliation_required);
    assert!(graph.graph().nodes.is_empty());
    assert!(graph.graph().events.is_empty());
}

#[tokio::test]
async fn graph_edit_in_rewound_turn_requests_refresh_without_removing_nodes() {
    let home = tempfile::tempdir().unwrap();
    let thread_id = ThreadId::new();
    let runtime = codex_task_graph::GraphRuntime::root(home.path(), &thread_id.to_string());
    let root_id = thread_id.to_string();
    runtime
        .with_graph(move |graph| {
            graph.bind_root(&root_id)?;
            graph.configure(true)
        })
        .await
        .unwrap();
    runtime.set_enabled(true);
    let handle = GraphHandle {
        store: codex_task_graph::GraphStore::new(home.path()),
        graph_id: thread_id.to_string(),
        thread_id: thread_id.to_string(),
        runtime,
    };
    handle
        .request(
            json!({"op":"apply","operations":[{"op":"add","id":"kept","title":"Keep me"}]}),
            Some("turn-1".into()),
            "create-kept".into(),
        )
        .await
        .unwrap();
    handle
        .record_conversation_rewind(
            "turn-1".into(),
            std::collections::BTreeSet::from(["turn-1".into()]),
        )
        .await
        .unwrap();
    let graph = handle.store.lock(&handle.graph_id).unwrap();
    assert!(graph.graph().reconciliation_required);
    assert!(graph.graph().nodes.contains_key("kept"));
    assert!(graph.graph().events.iter().any(|event| matches!(
        event,
        codex_task_graph::Event::Rewind {
            conversation_only: true,
            ..
        }
    )));
}

#[tokio::test]
async fn apply_schema_exposes_only_operation_specific_arguments() {
    let (_home, extension, session, _parent, child, _source) = fixture().await;
    let tools = extension.tools(&session, &child);
    let ToolSpec::Function(tool) = tools
        .iter()
        .find(|tool| tool.tool_name().name == "task_graph_apply")
        .unwrap()
        .spec()
    else {
        panic!("expected apply function");
    };
    let schema = serde_json::to_value(&tool.parameters).unwrap();
    let variants = schema["definitions"]["Operation"]["oneOf"]
        .as_array()
        .unwrap();
    for (name, fields) in [
        ("add", vec!["op", "id", "title"]),
        ("update", vec!["op", "id", "fields"]),
        ("move", vec!["op", "id"]),
        ("delete", vec!["op", "id"]),
        ("restore", vec!["op", "id"]),
        ("result", vec!["op", "action"]),
    ] {
        let variant = variants
            .iter()
            .find(|variant| variant["properties"]["op"]["enum"][0] == name)
            .unwrap();
        let required: std::collections::BTreeSet<String> =
            serde_json::from_value(variant["required"].clone()).unwrap();
        assert_eq!(
            required,
            fields.into_iter().map(str::to_string).collect(),
            "{name}"
        );
    }
    let variants = schema["definitions"]["ResultOperation"]["oneOf"]
        .as_array()
        .unwrap();
    for (name, fields) in [
        ("create", vec!["op", "id", "node_id", "key", "title"]),
        ("update", vec!["op", "id", "fields"]),
        ("section_put", vec!["op", "id", "section_id", "text"]),
        ("section_remove", vec!["op", "id", "section_id"]),
        ("move", vec!["op", "id", "node_id"]),
        ("delete", vec!["op", "id"]),
        ("restore", vec!["op", "id"]),
        ("publish", vec!["op", "id"]),
    ] {
        let variant = variants
            .iter()
            .find(|variant| variant["properties"]["op"]["enum"][0] == name)
            .unwrap();
        let required: std::collections::BTreeSet<String> =
            serde_json::from_value(variant["required"].clone()).unwrap();
        assert_eq!(
            required,
            fields.into_iter().map(str::to_string).collect(),
            "{name}"
        );
    }
    let encoded = serde_json::to_string(&schema).unwrap();
    assert!(!encoded.contains("expected_version"));
    assert!(!encoded.contains("expected_revision"));
}

#[tokio::test]
async fn malformed_batches_name_the_operation_without_partial_edits() {
    let (_home, _extension, _session, parent, _child, _source) = fixture().await;
    let handle = parent.get::<GraphHandle>().unwrap();
    for invalid in [
        json!({"op":"add","id":"broken"}),
        json!({"op":"result","action":{"op":"section_put","id":"broken","text":"Body"}}),
    ] {
        let error = handle
            .request(
                json!({"op":"apply","operations":[
                    {"op":"add","id":"uncommitted","title":"Must not be added"}, invalid
                ]}),
                Some("work".into()),
                "malformed".into(),
            )
            .await
            .unwrap_err();
        assert!(error.contains("operations[1]"), "{error}");
        assert!(error.contains("broken"), "{error}");
        assert!(error.contains("no graph edits were committed"), "{error}");
        assert!(
            handle
                .request(
                    json!({"op":"read","id":"uncommitted"}),
                    None,
                    "check".into()
                )
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn model_views_use_short_owners_and_keep_raw_ui_identities() {
    let (_home, _extension, _session, parent, child, _source) = fixture().await;
    let child_handle = child.get::<GraphHandle>().unwrap();
    let parent_handle = parent.get::<GraphHandle>().unwrap();
    let owned = child_handle
        .model_request(json!({"op":"read","id":"main"}), None, "owned".into())
        .await
        .unwrap();
    assert_eq!(owned["owner"], "agent:main");
    assert_eq!(owned["viewer"], "agent:main");
    assert_eq!(owned["access"], "write");
    for field in ["version", "assignment_id", "details", "result"] {
        assert!(owned.get(field).is_none(), "{field}");
    }
    let readonly = parent_handle
        .model_request(json!({"op":"read","id":"main"}), None, "readonly".into())
        .await
        .unwrap();
    assert_eq!(readonly["owner"], "agent:main");
    assert_eq!(readonly["viewer"], "root");
    assert_eq!(readonly["access"], "read_only");
    for args in [
        json!({"op":"read"}),
        json!({"op":"read","all":true}),
        json!({"op":"search","query":"Assigned"}),
        json!({"op":"read","view":"macro"}),
    ] {
        let value = parent_handle
            .model_request(args, None, "list".into())
            .await
            .unwrap();
        let node = value["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|node| node["id"] == "main")
            .unwrap();
        assert_eq!(node["access"], "read_only");
        assert_eq!(node["owner"], "agent:main");
        let encoded = serde_json::to_string(&value).unwrap();
        assert!(!encoded.contains(parent.level_id()));
        assert!(!encoded.contains(child.level_id()));
    }
    let request =
        json!({"op":"apply","operations":[{"op":"add","id":"local","title":"Local work"}]});
    let receipt = parent_handle
        .model_request(request.clone(), Some("work".into()), "local".into())
        .await
        .unwrap();
    assert_eq!(receipt["changed"], json!(["local"]));
    assert!(receipt.get("transaction_id").is_none());
    let raw_receipt = parent_handle
        .request(request, Some("work".into()), "local".into())
        .await
        .unwrap();
    assert!(raw_receipt["transaction_id"].is_string());
    assert_eq!(raw_receipt["already_applied"], true);
    let raw = parent_handle
        .request(json!({"op":"read","view":"ui"}), None, "ui".into())
        .await
        .unwrap();
    let node = raw["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["id"] == "main")
        .unwrap();
    assert_eq!(node["owner"], child.level_id());
    assert_eq!(node["assignment"]["child_thread_id"], child.level_id());
    assert_eq!(node["version"], 2);
}

#[tokio::test]
async fn model_result_views_preserve_published_versions_and_user_text() {
    let (_home, _extension, _session, parent, child, _source) = fixture().await;
    let handle = child.get::<GraphHandle>().unwrap();
    let body = format!("Literal identifier: {}", parent.level_id());
    handle.model_request(json!({"op":"apply","operations":[
        {"op":"result","action":{"op":"create","id":"saved","node_id":"main","title":"Saved work","key":{
            "task_scope":"main","canonical_source_id":"source:1","source_revision":"1","processing_spec_revision":"1"}}},
        {"op":"result","action":{"op":"section_put","id":"saved","section_id":"body","text":body}},
        {"op":"result","action":{"op":"update","id":"saved","fields":{"status":"done"}}},
        {"op":"result","action":{"op":"publish","id":"saved"}}
    ]}), Some("work".into()), "save".into()).await.unwrap();
    let value = handle
        .model_request(
            json!({"op":"result","result_id":"saved"}),
            None,
            "result".into(),
        )
        .await
        .unwrap();
    assert_eq!(value["owner"], "agent:main");
    assert!(value.get("owner_thread_id").is_none());
    assert_eq!(value["version"], 4);
    assert_eq!(value["published_version"], 4);
    let section = handle
        .model_request(
            json!({"op":"section","result_id":"saved","section_id":"body"}),
            None,
            "body".into(),
        )
        .await
        .unwrap();
    assert_eq!(section["text"], body);
}

#[tokio::test]
async fn global_default_only_initializes_fresh_root_sessions() {
    let home = tempfile::tempdir().unwrap();
    let enabled = extension(home.path(), true);
    let session = ExtensionData::new("session");
    let old = ExtensionData::new(ThreadId::new().to_string());
    old.insert(codex_task_graph::GraphSessionStart { is_new: false });
    start(&enabled, &session, &old, &SessionSource::Exec).await;
    assert!(enabled.tools(&session, &old).is_empty());
    assert!(
        enabled
            .contribute_thread_context(&session, &old)
            .await
            .is_empty()
    );
    let fresh = ExtensionData::new(ThreadId::new().to_string());
    start(&enabled, &session, &fresh, &SessionSource::Exec).await;
    assert_eq!(enabled.tools(&session, &fresh).len(), 3);
    assert!(
        !enabled
            .contribute_thread_context(&session, &fresh)
            .await
            .is_empty()
    );
    let disabled = extension(home.path(), false);
    let resumed = ExtensionData::new(fresh.level_id());
    resumed.insert(codex_task_graph::GraphSessionStart { is_new: false });
    start(&disabled, &session, &resumed, &SessionSource::Exec).await;
    assert_eq!(disabled.tools(&session, &resumed).len(), 3);
    let initially_off = ExtensionData::new(ThreadId::new().to_string());
    start(&disabled, &session, &initially_off, &SessionSource::Exec).await;
    assert!(disabled.tools(&session, &initially_off).is_empty());
    let later = ExtensionData::new(initially_off.level_id());
    later.insert(codex_task_graph::GraphSessionStart { is_new: false });
    start(&enabled, &session, &later, &SessionSource::Exec).await;
    assert!(enabled.tools(&session, &later).is_empty());
}

#[tokio::test]
async fn lifecycle_callbacks_track_work_and_keep_completed_child_ownership() {
    let (_home, extension, session, parent, child, _source) = fixture().await;
    assert_eq!(extension.tools(&session, &child).len(), 3);
    let turn = ExtensionData::new("child-turn");
    extension
        .on_turn_start(TurnStartInput {
            turn_id: "child-turn",
            collaboration_mode: &mode(),
            token_usage_at_turn_start: None,
            session_store: &session,
            thread_store: &child,
            turn_store: &turn,
        })
        .await;
    assert!(turn.get::<GraphTurn>().is_some());
    extension
        .on_turn_stop(TurnStopInput {
            session_store: &session,
            thread_store: &child,
            turn_store: &turn,
        })
        .await;
    let error = parent
        .get::<GraphHandle>()
        .unwrap()
        .request(
            json!({"op":"configure","enabled":false}),
            None,
            "off".into(),
        )
        .await
        .unwrap_err();
    assert!(error.contains("config.toml"));
    assert_eq!(extension.tools(&session, &child).len(), 3);
    parent
        .get::<GraphHandle>()
        .unwrap()
        .request(json!({"op":"configure","enabled":true}), None, "on".into())
        .await
        .unwrap_err();
    assert_eq!(extension.tools(&session, &child).len(), 3);
    let actor = child.level_id().to_string();
    parent
        .get::<GraphRuntime>()
        .unwrap()
        .with_graph(move |graph| {
            assert_eq!(
                graph.graph().nodes["main"].owner.as_deref(),
                Some(actor.as_str())
            );
            assert!(
                graph
                    .graph()
                    .assignments
                    .values()
                    .all(|assignment| assignment.state == ExecutionState::Completed)
            );
            Ok(())
        })
        .await
        .unwrap();
    assert!(parent.get::<GraphHandle>().unwrap().request(json!({"op":"apply","operations":[{"op":"update","id":"main","expected_version":2,"fields":{"summary":"not authorized"}}]}),Some("next".into()),"steal".into()).await.is_err());
}

#[tokio::test]
async fn interruption_protects_the_graph_until_the_runtime_is_explicitly_stopped() {
    let (_home, extension, session, parent, child, _source) = fixture().await;
    let turn = ExtensionData::new("interrupted");
    extension
        .on_turn_start(TurnStartInput {
            turn_id: "interrupted",
            collaboration_mode: &mode(),
            token_usage_at_turn_start: None,
            session_store: &session,
            thread_store: &child,
            turn_store: &turn,
        })
        .await;
    extension
        .on_turn_abort(TurnAbortInput {
            reason: TurnAbortReason::Interrupted,
            session_store: &session,
            thread_store: &child,
            turn_store: &turn,
        })
        .await;
    let actor = parent.level_id().to_string();
    parent
        .get::<GraphRuntime>()
        .unwrap()
        .with_graph(move |graph| {
            assert!(
                !graph
                    .preview_rewind(
                        &actor,
                        &std::collections::BTreeSet::from(["parent-turn".into()])
                    )
                    .protected
                    .is_empty()
            );
            Ok(())
        })
        .await
        .unwrap();
    child
        .get::<GraphRuntime>()
        .unwrap()
        .stopped()
        .await
        .unwrap();
    assert!(child.get::<GraphUnavailable>().is_none());
}

#[tokio::test]
async fn cold_resume_uses_the_existing_graph_and_rejects_unbound_children() {
    let (_home, extension, session, parent, child, source) = fixture().await;
    let reloaded = ExtensionData::new(child.level_id());
    start(&extension, &session, &reloaded, &source).await;
    assert_eq!(
        reloaded.get::<GraphRuntime>().unwrap().binding.graph_id,
        parent.level_id()
    );
    let unbound = ExtensionData::new(ThreadId::new().to_string());
    start(&extension, &session, &unbound, &source).await;
    assert!(unbound.get::<GraphUnavailable>().is_some());
    assert!(extension.tools(&session, &unbound).is_empty());
}

#[tokio::test]
async fn inherited_history_gets_child_scope_without_polling_or_rebroadcasting_the_graph() {
    let (_home, extension, session, parent, child, _source) = fixture().await;
    let catalog: codex_protocol::openai_models::ModelsResponse =
        serde_json::from_str(include_str!("../../../models-manager/models.json")).unwrap();
    let model = &catalog.models[0];
    let turn = ExtensionData::new("context-turn");
    let step = ExtensionData::new("step");
    let input = |previous| WorldStateContributionInput {
        thread_id: ThreadId::from_string(child.level_id()).unwrap(),
        turn_id: "context-turn",
        model_info: model,
        environments: &[],
        extension_metrics: None,
        session_store: &session,
        thread_store: &child,
        turn_store: &turn,
        step_store: &step,
        previous_world_state: previous,
    };
    let mut previous = serde_json::Map::new();
    previous.insert("task_graph".into(), json!({"inherited_from":"parent"}));
    let sections = extension
        .contribute_world_state(input(Some(&previous)))
        .await;
    let scope = sections
        .iter()
        .find(|section| section.id() == "task_graph_scope")
        .unwrap();
    let (snapshot, fragment) = scope.render_diff(PreviousWorldStateSection::Absent);
    let fragment = fragment.unwrap();
    assert_eq!(fragment.role(), "user");
    let encoded = serde_json::to_string(fragment.body()).unwrap();
    assert!(encoded.contains("agent:main"));
    assert!(!encoded.contains(child.level_id()));
    assert!(!encoded.contains("assignment_id"));
    let rules = extension.contribute_thread_context(&session, &child).await;
    let encoded = serde_json::to_string(rules[0].content()).unwrap();
    assert!(!encoded.contains(child.level_id()));
    assert!(!encoded.contains(parent.level_id()));
    assert!(!encoded.contains("Host task graph identity"));
    assert_eq!(snapshot.as_ref().unwrap()["thread_id"], child.level_id());
    assert_eq!(snapshot.as_ref().unwrap()["main_node_id"], "main");
    let mut with_scope = previous.clone();
    with_scope.insert("task_graph_scope".into(), snapshot.unwrap());
    assert!(
        sections
            .iter()
            .find(|section| section.id() == "task_graph")
            .unwrap()
            .render_diff(PreviousWorldStateSection::Known(&previous["task_graph"]))
            .1
            .is_none()
    );
    child.get::<GraphHandle>().unwrap().request(json!({"op":"apply","operations":[{"op":"update","id":"main","expected_version":2,"fields":{"status":"in_progress"}}]}),Some("context-turn".into()),"progress".into()).await.unwrap();
    let parent_runtime = parent.get::<GraphRuntime>().unwrap();
    let held = parent_runtime
        .store
        .lock(&parent_runtime.binding.graph_id)
        .unwrap();
    let unchanged = tokio::time::timeout(
        std::time::Duration::from_millis(100),
        extension.contribute_world_state(input(Some(&with_scope))),
    )
    .await
    .expect("known snapshots do not query storage");
    assert!(unchanged.iter().all(|section| {
        section
            .render_diff(PreviousWorldStateSection::Known(&with_scope[section.id()]))
            .1
            .is_none()
    }));
    drop(held);
    let rebuilt = extension.contribute_world_state(input(None)).await;
    let macro_section = rebuilt
        .iter()
        .find(|section| section.id() == "task_graph")
        .unwrap();
    let (_, fragment) = macro_section.render_diff(PreviousWorldStateSection::Absent);
    assert!(
        serde_json::to_string(fragment.unwrap().body())
            .unwrap()
            .contains("in_progress")
    );
}
