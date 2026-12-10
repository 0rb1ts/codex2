use super::*;
use codex_protocol::models::ContentItem;

const BUDGET: usize = presentation::READ_BYTES;

#[tokio::test]
async fn supervisor_messages_completed_workers_and_question_scope_cannot_report_or_manage_execution()
 {
    let fixture = fixture().await;
    fixture.bind().await;
    fixture.handle().read(None, None, 0, BUDGET).await.unwrap();
    fixture
        .handle()
        .apply(
            vec![json!({"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}})],
            BUDGET,
        )
        .await
        .unwrap();
    let supervisor = ExtensionData::new("supervisor");
    start(&fixture.extension, &fixture.session, &supervisor).await;
    let control = supervisor.get::<WorkflowHandle>().unwrap();
    control
        .bind_role(fixture.id.clone(), AgentRole::Supervisor)
        .await
        .unwrap();
    let result = control
        .runtime_action(json!({"action":"start"}))
        .await
        .unwrap();
    let run_id = result["run"]["id"].as_str().unwrap();
    let store = &control.store;
    let original = store.claim_node(run_id, "worker").await.unwrap().unwrap();
    store
        .report_worker(
            "worker",
            codex_workflow::runtime::Report {
                status: "done".into(),
                summary: "Saved result".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .finish_attempt(run_id, &original.id, None, 10)
        .await
        .unwrap();
    let request=control.runtime_action(json!({"action":"message","node_id":"task","mode":"question","text":"Explain the saved result"})).await.unwrap();
    let question = store
        .claim_conversation(run_id, request["attempt_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    let worker = ExtensionData::new("worker");
    start(&fixture.extension, &fixture.session, &worker).await;
    let handle = worker.get::<WorkflowHandle>().unwrap();
    handle.refresh_worker_binding().await.unwrap();
    let tools = fixture.extension.tools(&fixture.session, &worker);
    assert_eq!(
        tools
            .iter()
            .map(|tool| tool.tool_name())
            .collect::<Vec<_>>(),
        vec![ToolName::plain("workflow_runtime")]
    );
    let (_, fragment) = handle
        .rules_section()
        .unwrap()
        .render_diff(PreviousWorldStateSection::Absent);
    assert!(fragment_text(&fragment.unwrap()).contains("read-only question"));
    assert!(
        handle
            .runtime_action(json!({"action":"message","node_id":"task","text":"Reassign work"}))
            .await
            .is_err()
    );
    store
        .finish_attempt(run_id, &question.id, None, 15)
        .await
        .unwrap();
    let next=control.runtime_action(json!({"action":"message","node_id":"task","mode":"continue","text":"Add the missing check"})).await.unwrap();
    store
        .claim_conversation(run_id, next["attempt_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    handle.refresh_worker_binding().await.unwrap();
    assert!(
        fixture
            .extension
            .tools(&fixture.session, &worker)
            .iter()
            .any(|tool| tool.tool_name() == ToolName::plain("workflow_report"))
    );
}

struct Fixture {
    _home: tempfile::TempDir,
    extension: WorkflowExtension<()>,
    session: ExtensionData,
    thread: ExtensionData,
    id: String,
}

async fn start(extension: &WorkflowExtension<()>, session: &ExtensionData, thread: &ExtensionData) {
    extension
        .on_thread_start(ThreadStartInput {
            config: &(),
            session_source: &SessionSource::Exec,
            persistent_thread_state_available: true,
            environments: &[],
            mcp_resource_client: None,
            extension_metrics: None,
            session_store: session,
            thread_store: thread,
        })
        .await;
}

async fn fixture() -> Fixture {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().to_path_buf();
    let extension = WorkflowExtension {
        config: Arc::new(move |_| WorkflowConfig {
            home: root.clone(),
            ephemeral: false,
        }),
        stores: Default::default(),
    };
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("designer");
    start(&extension, &session, &thread).await;
    let store = &thread.get::<WorkflowHandle>().unwrap().store;
    let created = store.handle(json!({"action":"create","project":"/project","title":"Design","goal":"Design a small workflow"})).await.unwrap();
    let id = created["blueprint"]["id"].as_str().unwrap().to_owned();
    Fixture {
        _home: home,
        extension,
        session,
        thread,
        id,
    }
}

impl Fixture {
    fn handle(&self) -> Arc<WorkflowHandle> {
        self.thread.get::<WorkflowHandle>().unwrap()
    }

    async fn bind(&self) {
        self.handle().bind(self.id.clone()).await.unwrap();
    }

    async fn snapshot(&self) -> Value {
        self.handle()
            .store
            .handle(json!({"action":"read","id":self.id}))
            .await
            .unwrap()["blueprint"]
            .clone()
    }

    async fn external(&self, operations: Vec<Value>) {
        let revision = self.snapshot().await["revision"].clone();
        self.handle().store.handle(json!({"action":"apply","id":self.id,"base_revision":revision,"operations":operations})).await.unwrap();
    }

    async fn seed_node(&self) {
        self.external(vec![json!({"op":"add_node","node":{"id":"task","kind":"task","title":"Original","goal":"User goal","acceptance":"Keep this","agent":{"model":"existing"}}})]).await;
    }

    async fn overview(&self) -> Value {
        self.handle().read(None, None, 0, BUDGET).await.unwrap()
    }

    async fn detail(&self) -> Value {
        self.handle()
            .read(Some("task".into()), None, 0, BUDGET)
            .await
            .unwrap()
    }
}

fn observed_revision(handle: &WorkflowHandle) -> Option<i64> {
    handle
        .state()
        .observation
        .as_ref()
        .map(|observed| observed.blueprint["revision"].as_i64().unwrap())
}

fn fragment_text(fragment: &RenderedWorldStateFragment) -> &str {
    match fragment.body() {
        ContentItem::InputText { text } => text,
        _ => panic!("expected blueprint text"),
    }
}

#[tokio::test]
async fn unbound_threads_expose_no_tools_prompts_or_context() {
    let fixture = fixture().await;
    assert!(
        fixture
            .extension
            .tools(&fixture.session, &fixture.thread)
            .is_empty()
    );
    assert!(
        fixture
            .extension
            .contribute_thread_context(&fixture.session, &fixture.thread)
            .await
            .is_empty()
    );
    assert!(fixture.handle().context_section().await.is_none());
    assert!(fixture.handle().rules_section().is_none());
    assert!(
        fixture
            .handle()
            .read(None, None, 0, BUDGET)
            .await
            .unwrap_err()
            .contains("not bound")
    );
    fixture.bind().await;
    let tools = fixture.extension.tools(&fixture.session, &fixture.thread);
    let names: Vec<_> = tools.iter().map(|tool| tool.tool_name()).collect();
    assert_eq!(
        names,
        vec![
            ToolName::plain("blueprint_read"),
            ToolName::plain("blueprint_apply"),
            ToolName::plain("workflow_runtime")
        ]
    );
    let section = fixture.handle().rules_section().unwrap();
    assert!(section.is_window_prefix());
    assert!(section.include_in_full_context());
    let (marker, fragment) = section.render_diff(PreviousWorldStateSection::Absent);
    let fragment = fragment.unwrap();
    assert_eq!(fragment.role(), "developer");
    assert_eq!(
        fragment_text(&fragment),
        schema::instructions(AgentRole::Designer)
    );
    assert!(
        section
            .render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()))
            .1
            .is_none()
    );
}

#[tokio::test]
async fn ephemeral_threads_do_not_open_the_store() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("unused");
    let config_root = root.clone();
    let extension = WorkflowExtension {
        config: Arc::new(move |_| WorkflowConfig {
            home: config_root.clone(),
            ephemeral: true,
        }),
        stores: Default::default(),
    };
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("ephemeral");
    start(&extension, &session, &thread).await;
    assert!(thread.get::<WorkflowHandle>().is_none());
    assert!(!root.exists());
}

#[tokio::test]
async fn internal_sessions_do_not_attach_design_capabilities() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("unused");
    let config_root = root.clone();
    let extension = WorkflowExtension {
        config: Arc::new(move |_| WorkflowConfig {
            home: config_root.clone(),
            ephemeral: false,
        }),
        stores: Default::default(),
    };
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("internal");
    extension
        .on_thread_start(ThreadStartInput {
            config: &(),
            session_source: &SessionSource::Internal(
                codex_protocol::protocol::InternalSessionSource::MemoryConsolidation,
            ),
            persistent_thread_state_available: true,
            environments: &[],
            mcp_resource_client: None,
            extension_metrics: None,
            session_store: &session,
            thread_store: &thread,
        })
        .await;
    assert!(thread.get::<WorkflowHandle>().is_none());
    assert!(extension.tools(&session, &thread).is_empty());
    assert!(
        extension
            .contribute_thread_context(&session, &thread)
            .await
            .is_empty()
    );
    assert!(!root.exists());
}

#[tokio::test]
async fn bind_is_persistent_idempotent_and_cannot_switch_designs() {
    let fixture = fixture().await;
    fixture.bind().await;
    fixture.overview().await;
    let baseline = observed_revision(&fixture.handle());
    fixture.bind().await;
    assert_eq!(observed_revision(&fixture.handle()), baseline);
    assert!(
        fixture
            .handle()
            .bind("different".into())
            .await
            .unwrap_err()
            .contains("another blueprint")
    );
    let resumed = ExtensionData::new("designer");
    start(&fixture.extension, &fixture.session, &resumed).await;
    let handle = resumed.get::<WorkflowHandle>().unwrap();
    assert_eq!(handle.bound_id().unwrap(), fixture.id);
    assert_eq!(observed_revision(&handle), None);
    assert_eq!(fixture.extension.tools(&fixture.session, &resumed).len(), 3);
    assert!(
        handle
            .apply(
                vec![json!({"op":"update_blueprint","fields":{"title":"Unread"}})],
                BUDGET
            )
            .await
            .unwrap_err()
            .contains("Read the blueprint")
    );
}

#[tokio::test]
async fn supervisor_has_persistent_distinct_rules_and_edits_the_same_graph() {
    let fixture = fixture().await;
    fixture.bind().await;
    let supervisor = ExtensionData::new("supervisor");
    start(&fixture.extension, &fixture.session, &supervisor).await;
    let handle = supervisor.get::<WorkflowHandle>().unwrap();
    handle
        .bind_role(fixture.id.clone(), AgentRole::Supervisor)
        .await
        .unwrap();
    let section = handle.rules_section().unwrap();
    let (_, fragment) = section.render_diff(PreviousWorldStateSection::Absent);
    let fragment = fragment.unwrap();
    let instructions = fragment_text(&fragment);
    assert!(instructions.contains("You are the Supervisor"));
    assert!(instructions.contains("workflow_runtime"));
    assert!(instructions.contains("do not duplicate its workers"));
    assert!(instructions.contains("Only the user can decide human gates"));
    assert!(instructions.contains("not after every tool call"));
    assert!(!instructions.contains("You are the Blueprint agent"));
    handle.read(None, None, 0, BUDGET).await.unwrap();
    handle.apply(vec![json!({"op":"add_node","node":{"id":"supervisor_check","kind":"task","title":"Check evidence"}})], BUDGET).await.unwrap();
    assert_eq!(
        fixture.overview().await["nodes"][0]["id"],
        "supervisor_check"
    );
    let restored = ExtensionData::new("supervisor");
    start(&fixture.extension, &fixture.session, &restored).await;
    let restored = restored.get::<WorkflowHandle>().unwrap();
    assert_eq!(restored.state().role, AgentRole::Supervisor);
    assert_eq!(restored.bound_id().unwrap(), fixture.id);
    assert!(restored.bind(fixture.id).await.is_err());
}

#[tokio::test]
async fn write_requires_an_explicit_read_and_summary_is_not_a_read() {
    let fixture = fixture().await;
    fixture.bind().await;
    let handle = fixture.handle();
    let section = handle.context_section().await.unwrap();
    let (_, fragment) = section.render_diff(PreviousWorldStateSection::Absent);
    assert!(fragment.is_some());
    assert_eq!(observed_revision(&handle), None);
    let operation = json!({"op":"update_blueprint","fields":{"title":"New design"}});
    assert!(
        handle
            .apply(vec![operation.clone()], BUDGET)
            .await
            .unwrap_err()
            .contains("Read the blueprint")
    );
    fixture.overview().await;
    handle.apply(vec![operation], BUDGET).await.unwrap();
    assert_eq!(observed_revision(&handle), Some(2));
}

#[tokio::test]
async fn macros_do_not_authorize_replacing_hidden_fields_or_deleting_nodes() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    let overview = fixture.overview().await;
    assert!(overview["nodes"][0].get("agent").is_none());
    for operation in [
        json!({"op":"update_node","id":"task","fields":{"agent":{}}}),
        json!({"op":"update_node","id":"task","fields":{"goal":"Overwrite"}}),
        json!({"op":"delete_node","id":"task"}),
    ] {
        assert!(
            fixture
                .handle()
                .apply(vec![operation], BUDGET)
                .await
                .unwrap_err()
                .contains("Unread design field")
        );
    }
    fixture
        .handle()
        .apply(
            vec![json!({"op":"update_node","id":"task","fields":{"title":"Visible title"}})],
            BUDGET,
        )
        .await
        .unwrap();
    assert_eq!(
        fixture.snapshot().await["nodes"][0]["agent"]["model"],
        "existing"
    );
}

#[tokio::test]
async fn conflicts_and_failed_batches_keep_the_real_read_baseline() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    fixture.detail().await;
    let handle = fixture.handle();
    let revision = observed_revision(&handle);
    fixture
        .external(vec![
            json!({"op":"update_node","id":"task","fields":{"title":"Human edit"}}),
        ])
        .await;
    let error = handle.apply(vec![
        json!({"op":"add_node","node":{"id":"uncommitted","kind":"task","title":"Must roll back"}}),
        json!({"op":"update_node","id":"task","fields":{"title":"Agent edit"}})
    ], BUDGET).await.unwrap_err();
    assert!(error.contains("Human edit"), "{error}");
    assert!(error.len() < 1500);
    assert_eq!(observed_revision(&handle), revision);
    assert_eq!(
        fixture.snapshot().await["nodes"].as_array().unwrap().len(),
        1
    );
    assert_eq!(fixture.snapshot().await["nodes"][0]["title"], "Human edit");
    assert!(
        handle
            .apply(
                vec![json!({"op":"update_node","id":"task","fields":{"title":"Retry blind"}})],
                BUDGET
            )
            .await
            .is_err()
    );
    assert_eq!(observed_revision(&handle), revision);
    fixture.detail().await;
    let revision = observed_revision(&handle);
    assert!(
        handle
            .apply(
                vec![json!({"op":"update_node","id":"task","fields":{"workspace":"missing"}})],
                BUDGET
            )
            .await
            .is_err()
    );
    assert_eq!(observed_revision(&handle), revision);
}

#[tokio::test]
async fn disjoint_user_edits_merge_and_success_uses_the_returned_snapshot() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    fixture.detail().await;
    fixture
        .external(vec![
            json!({"op":"update_node","id":"task","fields":{"goal":"Human goal"}}),
        ])
        .await;
    let result = fixture
        .handle()
        .apply(
            vec![json!({"op":"update_node","id":"task","fields":{"title":"Agent title"}})],
            BUDGET,
        )
        .await
        .unwrap();
    assert_eq!(result["nodes"][0]["goal"], "Human goal");
    assert_eq!(fixture.snapshot().await["nodes"][0]["title"], "Agent title");
    assert_eq!(observed_revision(&fixture.handle()), Some(4));
    fixture
        .handle()
        .apply(
            vec![json!({"op":"update_node","id":"task","fields":{"acceptance":"Next own edit"}})],
            BUDGET,
        )
        .await
        .unwrap();
    assert_eq!(observed_revision(&fixture.handle()), Some(5));
}

#[tokio::test]
async fn reading_a_new_revision_does_not_keep_unseen_old_node_details() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    fixture.detail().await;
    fixture
        .external(vec![
            json!({"op":"update_node","id":"task","fields":{"goal":"Unseen goal"}}),
        ])
        .await;
    fixture.overview().await;
    assert!(
        fixture
            .handle()
            .apply(
                vec![json!({"op":"update_node","id":"task","fields":{"goal":"Guess"}})],
                BUDGET
            )
            .await
            .unwrap_err()
            .contains("Unread design field")
    );
    assert_eq!(fixture.snapshot().await["nodes"][0]["goal"], "Unseen goal");
}

#[tokio::test]
async fn external_context_probes_invalidate_writes_without_advancing_observation() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    let initial = fixture.handle().context_section().await.unwrap();
    let (marker, _) = initial.render_diff(PreviousWorldStateSection::Absent);
    fixture.detail().await;
    let revision = observed_revision(&fixture.handle());
    fixture
        .external(vec![
            json!({"op":"update_node","id":"task","fields":{"title":"User changed"}}),
        ])
        .await;
    let section = fixture.handle().context_section().await.unwrap();
    let (new_marker, fragment) =
        section.render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()));
    assert!(fragment_text(&fragment.unwrap()).contains("external edits"));
    assert_eq!(observed_revision(&fixture.handle()), revision);
    assert!(
        fixture
            .handle()
            .apply(
                vec![
                    json!({"op":"update_node","id":"task","fields":{"acceptance":"Even disjoint"}})
                ],
                BUDGET
            )
            .await
            .unwrap_err()
            .contains("Call blueprint_read")
    );
    let next = fixture.handle().context_section().await.unwrap();
    assert!(
        next.render_diff(PreviousWorldStateSection::Known(
            new_marker.as_ref().unwrap()
        ))
        .1
        .is_none()
    );
    fixture.detail().await;
    fixture
        .handle()
        .apply(
            vec![json!({"op":"update_node","id":"task","fields":{"acceptance":"Read first"}})],
            BUDGET,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn own_writes_do_not_repeat_graph_context_and_compaction_requires_read() {
    let fixture = fixture().await;
    fixture.bind().await;
    let initial = fixture.handle().context_section().await.unwrap();
    assert!(!initial.include_in_full_context());
    assert!(initial.matches_retained_fragment("user", "<workflow_blueprint>"));
    let (marker, _) = initial.render_diff(PreviousWorldStateSection::Absent);
    fixture.overview().await;
    fixture
        .handle()
        .apply(
            vec![json!({"op":"update_blueprint","fields":{"title":"Own edit"}})],
            BUDGET,
        )
        .await
        .unwrap();
    let section = fixture.handle().context_section().await.unwrap();
    let (marker, fragment) =
        section.render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()));
    assert!(fragment.is_none());
    let next = fixture.handle().context_section().await.unwrap();
    assert!(
        next.render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()))
            .1
            .is_none()
    );
    let compacted = fixture.handle().context_section().await.unwrap();
    let (_, fragment) = compacted.render_diff(PreviousWorldStateSection::Unknown);
    assert!(fragment_text(&fragment.unwrap()).contains("Own edit"));
    assert_eq!(observed_revision(&fixture.handle()), None);
}

#[tokio::test]
async fn conversation_rewind_refreshes_current_facts_without_undoing_design() {
    let fixture = fixture().await;
    fixture.bind().await;
    let first = fixture.handle().context_section().await.unwrap();
    let (old, _) = first.render_diff(PreviousWorldStateSection::Absent);
    fixture.overview().await;
    fixture
        .handle()
        .apply(
            vec![json!({"op":"update_blueprint","fields":{"title":"Still current"}})],
            BUDGET,
        )
        .await
        .unwrap();
    let current = fixture.handle().context_section().await.unwrap();
    current.render_diff(PreviousWorldStateSection::Known(old.as_ref().unwrap()));
    let rewind = fixture.handle().context_section().await.unwrap();
    let (_, fragment) = rewind.render_diff(PreviousWorldStateSection::Known(old.as_ref().unwrap()));
    let fragment = fragment.unwrap();
    assert!(fragment_text(&fragment).contains("Still current"));
    assert!(fragment_text(&fragment).contains("does not undo"));
    assert_eq!(fixture.snapshot().await["title"], "Still current");
    assert_eq!(observed_revision(&fixture.handle()), None);
}

#[tokio::test]
async fn omitted_fields_cannot_be_overwritten_even_after_a_full_host_read() {
    let fixture = fixture().await;
    fixture.external(vec![json!({"op":"add_node","node":{"id":"task","kind":"task","title":"Large","goal":"中".repeat(10_000)}})]).await;
    fixture.bind().await;
    let detail = fixture.detail().await;
    assert!(detail.to_string().len() <= BUDGET);
    assert!(
        detail["omitted_node_fields"]
            .as_array()
            .unwrap()
            .contains(&json!("goal"))
    );
    assert!(
        fixture
            .handle()
            .apply(
                vec![json!({"op":"update_node","id":"task","fields":{"goal":"Lost data"}})],
                BUDGET
            )
            .await
            .unwrap_err()
            .contains("Unread design field")
    );
    assert!(
        fixture
            .handle()
            .apply(vec![json!({"op":"delete_node","id":"task"})], BUDGET)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn paged_overviews_and_workspace_details_preserve_replace_fields() {
    let fixture = fixture().await;
    let operations: Vec<_> = (0..30).map(|index| json!({"op":"put_workspace","workspace":{"id":format!("w{index}"),"kind":"directory","title":format!("Workspace {index}"),"path":format!("/path/{index}")}})).collect();
    fixture.external(operations).await;
    fixture.bind().await;
    let overview = fixture.overview().await;
    assert_eq!(overview["next_offset"], 20);
    let replace = json!({"op":"put_workspace","workspace":{"id":"w29","kind":"shared","title":"New declaration","path":null}});
    assert!(
        fixture
            .handle()
            .apply(vec![replace.clone()], BUDGET)
            .await
            .is_err()
    );
    let detail = fixture
        .handle()
        .read(None, Some("w29".into()), 0, BUDGET)
        .await
        .unwrap();
    assert_eq!(detail["workspace"]["path"], "/path/29");
    fixture.handle().apply(vec![replace], BUDGET).await.unwrap();
}

#[test]
fn schemas_and_instructions_explain_design_only_defaults_and_actual_operations() {
    let read: ReadArguments = serde_json::from_value(json!({})).unwrap();
    assert!(read.node_id.is_none());
    assert_eq!(read.offset, 0);
    assert!(
        serde_json::from_value::<ApplyArguments>(json!({"operations":[],"base_revision":1}))
            .is_err()
    );
    assert!(
        serde_json::from_value::<ApplyArguments>(json!({"operations":[],"revision":1})).is_err()
    );
    let apply = schema::parameters("apply");
    let variants = apply["properties"]["operations"]["items"]["oneOf"]
        .as_array()
        .unwrap();
    assert_eq!(variants.len(), 8);
    for variant in variants {
        let operation = variant["properties"]["op"]["enum"][0].as_str().unwrap();
        assert!(schema::INSTRUCTIONS.contains(operation));
    }
    for phrase in [
        "same shared graph",
        "workspaces",
        "defaults",
        "not write baselines",
        "rewind",
        "agent and position replace",
    ] {
        assert!(
            schema::INSTRUCTIONS
                .to_lowercase()
                .contains(&phrase.to_lowercase()),
            "missing {phrase}"
        );
    }
    assert!(!schema::INSTRUCTIONS.contains("task_graph_node"));
    assert!(matches!(schema::tool_spec("read"), ToolSpec::Function(_)));
    assert!(matches!(schema::tool_spec("apply"), ToolSpec::Function(_)));
}

#[tokio::test]
async fn unseen_merged_fields_stay_protected_when_write_output_is_bounded() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    fixture.detail().await;
    fixture
        .external(vec![
            json!({"op":"update_node","id":"task","fields":{"goal":"User fact ".repeat(2000)}}),
        ])
        .await;
    let output = fixture
        .handle()
        .apply(
            vec![json!({"op":"update_node","id":"task","fields":{"title":"Own title"}})],
            BUDGET,
        )
        .await
        .unwrap();
    assert!(output.to_string().len() < BUDGET);
    assert_eq!(output["omitted_changes"], 1);
    assert_eq!(observed_revision(&fixture.handle()), Some(4));
    assert!(
        fixture
            .handle()
            .apply(
                vec![json!({"op":"update_node","id":"task","fields":{"goal":"Blind overwrite"}})],
                BUDGET
            )
            .await
            .unwrap_err()
            .contains("Unread design field")
    );
    assert_eq!(
        fixture.snapshot().await["nodes"][0]["goal"],
        "User fact ".repeat(2000)
    );
}

#[tokio::test]
async fn stale_captured_context_cannot_replace_a_newer_explicit_read() {
    let fixture = fixture().await;
    fixture.bind().await;
    let captured = fixture.handle().context_section().await.unwrap();
    fixture.overview().await;
    assert!(
        captured
            .render_diff(PreviousWorldStateSection::Absent)
            .1
            .is_none()
    );
    assert_eq!(observed_revision(&fixture.handle()), Some(1));
}

#[test]
fn schema_and_output_serialization_preserve_typed_results_and_read_facts() {
    let output = BlueprintOutput(JsonToolOutput::new(json!({"node":{"title":"设计"}})));
    let payload = ToolPayload::Function {
        arguments: "{}".into(),
    };
    assert_eq!(
        output.code_mode_result(&payload),
        json!({"node":{"title":"设计"}})
    );
    assert_eq!(output.fallback_token_limit_override(), Some(BUDGET));
}

#[tokio::test]
async fn rewind_across_reads_at_the_same_design_revision_clears_observation() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    let first = fixture.handle().context_section().await.unwrap();
    let (before_read, _) = first.render_diff(PreviousWorldStateSection::Absent);
    fixture.detail().await;
    let next = fixture.handle().context_section().await.unwrap();
    let (after_read, fragment) = next.render_diff(PreviousWorldStateSection::Known(
        before_read.as_ref().unwrap(),
    ));
    assert!(fragment.is_none());
    assert_eq!(
        before_read.as_ref().unwrap()["revision"],
        after_read.as_ref().unwrap()["revision"]
    );
    assert_ne!(
        before_read.as_ref().unwrap()["epoch"],
        after_read.as_ref().unwrap()["epoch"]
    );
    let rewind = fixture.handle().context_section().await.unwrap();
    assert!(
        rewind
            .render_diff(PreviousWorldStateSection::Known(
                before_read.as_ref().unwrap()
            ))
            .1
            .is_some()
    );
    assert_eq!(observed_revision(&fixture.handle()), None);
    assert_eq!(fixture.snapshot().await["revision"], 2);
}

#[tokio::test]
async fn threads_with_the_same_home_share_one_cached_store() {
    let fixture = fixture().await;
    for index in 0..5 {
        let thread = ExtensionData::new(format!("unbound{index}"));
        start(&fixture.extension, &fixture.session, &thread).await;
        assert!(thread.get::<WorkflowHandle>().is_some());
        assert!(
            fixture
                .extension
                .tools(&fixture.session, &thread)
                .is_empty()
        );
    }
    assert_eq!(fixture.extension.stores.lock().await.len(), 1);
}

#[tokio::test]
async fn design_rules_become_available_after_late_bind_and_return_after_compaction() {
    let fixture = fixture().await;
    assert!(fixture.handle().rules_section().is_none());
    fixture.bind().await;
    let section = fixture.handle().rules_section().unwrap();
    let (marker, fragment) = section.render_diff(PreviousWorldStateSection::Absent);
    assert!(fragment.is_some());
    let next = fixture.handle().rules_section().unwrap();
    assert!(
        next.render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()))
            .1
            .is_none()
    );
    assert!(
        next.render_diff(PreviousWorldStateSection::Unknown)
            .1
            .is_some()
    );
    assert!(
        next.render_diff(PreviousWorldStateSection::Absent)
            .1
            .is_some()
    );
}

#[tokio::test]
async fn position_edits_and_publishing_keep_read_readiness_and_the_actual_baseline() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    let initial = fixture.handle().context_section().await.unwrap();
    let (mut marker, _) = initial.render_diff(PreviousWorldStateSection::Absent);
    fixture.detail().await;
    let revision = observed_revision(&fixture.handle());
    let position = json!({"x":123.0,"y":456.0});
    fixture
        .external(vec![
            json!({"op":"update_node","id":"task","fields":{"position":position}}),
        ])
        .await;
    for publish in [false, true] {
        if publish {
            let current = fixture.snapshot().await["revision"].clone();
            fixture
                .handle()
                .store
                .handle(json!({"action":"publish","id":fixture.id,"base_revision":current}))
                .await
                .unwrap();
        }
        let section = fixture.handle().context_section().await.unwrap();
        let (next_marker, fragment) =
            section.render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()));
        assert!(fragment.is_none());
        assert_eq!(
            next_marker.as_ref().unwrap()["semantic"],
            marker.as_ref().unwrap()["semantic"]
        );
        assert_ne!(
            next_marker.as_ref().unwrap()["revision"],
            marker.as_ref().unwrap()["revision"]
        );
        assert!(!fixture.handle().state().needs_read);
        assert_eq!(observed_revision(&fixture.handle()), revision);
        assert_eq!(
            fixture
                .handle()
                .state()
                .observation
                .as_ref()
                .unwrap()
                .blueprint["nodes"][0]["position"],
            json!({"x":0.0,"y":0.0})
        );
        marker = next_marker;
    }
    fixture
        .handle()
        .apply(
            vec![json!({"op":"update_node","id":"task","fields":{"goal":"Agent design goal"}})],
            BUDGET,
        )
        .await
        .unwrap();
    let current = fixture.snapshot().await;
    assert_eq!(current["nodes"][0]["goal"], "Agent design goal");
    assert_eq!(current["nodes"][0]["position"], position);
    assert_eq!(
        observed_revision(&fixture.handle()),
        current["revision"].as_i64()
    );
}

#[tokio::test]
async fn ignored_layout_changes_still_conflict_with_position_writes_at_the_old_baseline() {
    let fixture = fixture().await;
    fixture.seed_node().await;
    fixture.bind().await;
    let initial = fixture.handle().context_section().await.unwrap();
    let (marker, _) = initial.render_diff(PreviousWorldStateSection::Absent);
    fixture.detail().await;
    let revision = observed_revision(&fixture.handle());
    let position = json!({"x":7.0,"y":9.0});
    fixture
        .external(vec![
            json!({"op":"update_node","id":"task","fields":{"position":position}}),
        ])
        .await;
    let section = fixture.handle().context_section().await.unwrap();
    assert!(
        section
            .render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()))
            .1
            .is_none()
    );
    let error = fixture
        .handle()
        .apply(
            vec![json!({"op":"update_node","id":"task","fields":{"position":{"x":80.0,"y":90.0}}})],
            BUDGET,
        )
        .await
        .unwrap_err();
    assert!(error.contains("Shared design conflict"), "{error}");
    assert_eq!(observed_revision(&fixture.handle()), revision);
    assert_eq!(fixture.snapshot().await["nodes"][0]["position"], position);
}

#[tokio::test]
async fn external_title_and_goal_edits_change_semantics_and_require_an_explicit_read() {
    for operation in [
        json!({"op":"update_blueprint","fields":{"title":"User blueprint title"}}),
        json!({"op":"update_blueprint","fields":{"goal":"User blueprint goal"}}),
        json!({"op":"update_node","id":"task","fields":{"title":"User node title"}}),
        json!({"op":"update_node","id":"task","fields":{"goal":"User node goal"}}),
    ] {
        let fixture = fixture().await;
        fixture.seed_node().await;
        fixture.bind().await;
        let initial = fixture.handle().context_section().await.unwrap();
        let (marker, _) = initial.render_diff(PreviousWorldStateSection::Absent);
        fixture.detail().await;
        let revision = observed_revision(&fixture.handle());
        fixture.external(vec![operation]).await;
        let section = fixture.handle().context_section().await.unwrap();
        let (next_marker, fragment) =
            section.render_diff(PreviousWorldStateSection::Known(marker.as_ref().unwrap()));
        assert!(fragment_text(&fragment.unwrap()).contains("external edits"));
        assert_ne!(
            next_marker.as_ref().unwrap()["semantic"],
            marker.as_ref().unwrap()["semantic"]
        );
        assert!(fixture.handle().state().needs_read);
        assert_eq!(observed_revision(&fixture.handle()), revision);
        assert!(fixture.handle().apply(vec![json!({"op":"update_node","id":"task","fields":{"acceptance":"Wait for read"}})], BUDGET).await.unwrap_err().contains("Call blueprint_read"));
    }
}

#[test]
fn semantic_fingerprint_excludes_layout_and_metadata_but_keeps_design_fields() {
    let blueprint = json!({
        "id":"blueprint","title":"Design","goal":"Goal","revision":2,
        "published_revision":null,"updated_at":10,"event_cursor":2,
        "nodes":[{"id":"node","title":"Task","position":{"x":0,"y":0},"agent":{"position":"semantic option"}}],
        "workspaces":[{"id":"workspace","path":"/original"}],"edges":[]
    });
    let fingerprint = presentation::semantic_fingerprint(&blueprint);
    assert_eq!(fingerprint.len(), 64);
    let mut layout = blueprint.clone();
    layout["nodes"][0]["position"] = json!({"x":100,"y":200});
    layout["revision"] = json!(9);
    layout["published_revision"] = json!(9);
    layout["updated_at"] = json!(20);
    layout["event_cursor"] = json!(9);
    assert_eq!(presentation::semantic_fingerprint(&layout), fingerprint);
    for pointer in [
        "/title",
        "/goal",
        "/nodes/0/title",
        "/nodes/0/agent/position",
        "/workspaces/0/path",
    ] {
        let mut changed = blueprint.clone();
        *changed.pointer_mut(pointer).unwrap() = json!("Changed design");
        assert_ne!(
            presentation::semantic_fingerprint(&changed),
            fingerprint,
            "{pointer}"
        );
    }
    let mut changed = blueprint;
    changed["edges"] = json!([{"from":"node","to":"other"}]);
    assert_ne!(presentation::semantic_fingerprint(&changed), fingerprint);
}
