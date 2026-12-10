use crate::request_processors::thread_processor::ThreadRequestProcessor;
use codex_core::CodexThread;
use codex_core::StartThreadOptions;
use codex_core::ThreadManager;
use codex_core::TurnInputRequest;
use codex_core::config::Config;
use codex_protocol::ThreadId;
use codex_protocol::protocol::AgentStatus;
use codex_protocol::protocol::AskForApproval;
use codex_protocol::protocol::SandboxPolicy;
use codex_protocol::protocol::SessionSource;
use codex_protocol::protocol::ThreadHistoryMode;
use codex_protocol::protocol::ThreadSettingsOverrides;
use codex_protocol::protocol::ThreadSource;
use codex_protocol::turn_input::StartIfIdleSubmission;
use codex_protocol::turn_input::SteerSubmission;
use codex_protocol::user_input::UserInput;
use codex_workflow::Store;
use codex_workflow::runtime::Attempt;
use codex_workflow::runtime::Run;
use codex_workflow_extension::WorkflowHandle;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

pub(in crate::request_processors) struct RuntimeTask(tokio::task::JoinHandle<()>);

impl Drop for RuntimeTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl RuntimeTask {
    pub(super) fn start(
        store: Store,
        manager: Arc<ThreadManager>,
        config: Arc<Config>,
        loader: ThreadRequestProcessor,
    ) -> std::io::Result<Self> {
        let lease = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(config.codex_home.join("workflows/runtime.lock"))?;
        lease.try_lock().map_err(|error|std::io::Error::other(format!("Another backend owns this home's workflow runtime; connect to the shared app-server: {error}")))?;
        Ok(Self(tokio::spawn(async move {
            let _lease = lease;
            if let Ok(runs) = store.active_runs().await {
                for run in runs {
                    for attempt in run.attempts {
                        if ["starting", "running", "cancel_requested"]
                            .contains(&attempt.status.as_str())
                        {
                            let _ = store.mark_recovery(&run.id, &attempt.id).await;
                        }
                    }
                }
            }
            let mut workers: BTreeMap<String, Arc<CodexThread>> = BTreeMap::new();
            let mut timer = tokio::time::interval(Duration::from_secs(1));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                timer.tick().await;
                let runs = match store.active_runs().await {
                    Ok(runs) => runs,
                    Err(error) => {
                        tracing::warn!(%error,"workflow scheduler read failed");
                        continue;
                    }
                };
                for run in runs {
                    if let Err(error) =
                        tick(&store, &manager, &config, &run, &mut workers, &loader).await
                    {
                        tracing::warn!(%error,run_id=%run.id,"workflow scheduler step failed");
                    }
                }
            }
        })))
    }
}

async fn tick(
    store: &Store,
    manager: &Arc<ThreadManager>,
    config: &Arc<Config>,
    run: &Run,
    workers: &mut BTreeMap<String, Arc<CodexThread>>,
    loader: &ThreadRequestProcessor,
) -> anyhow::Result<()> {
    for attempt in &run.attempts {
        let Some(thread) = workers.get(&attempt.id).cloned() else {
            continue;
        };
        for message in attempt
            .interventions
            .iter()
            .filter(|message| message["delivery"] == "queued")
        {
            let (accepted, reason) = if attempt.status == "running" {
                let mut input =
                    TurnInputRequest::user_input(if let Some(input) = message.get("input") {
                        conversation_input(input)?
                    } else {
                        vec![UserInput::Text {
                            text: message["text"].as_str().unwrap_or_default().into(),
                            text_elements: vec![],
                        }]
                    });
                if let Some(client_id) = message["client_id"].as_str() {
                    if let codex_protocol::turn_input::TurnInput::UserInput {
                        client_id: target,
                        ..
                    } = &mut input.input
                    {
                        *target = Some(client_id.into());
                    }
                }
                match thread
                    .steer_turn(input, attempt.turn_id.clone().unwrap_or_default())
                    .await
                {
                    Ok(SteerSubmission::Steered { .. }) => (true, String::new()),
                    result => (false, format!("{result:?}")),
                }
            } else {
                (
                    false,
                    "The attempt was stopped or replaced before delivery".into(),
                )
            };
            store
                .intervention_delivered(
                    &run.id,
                    &attempt.id,
                    message["id"].as_str().unwrap_or_default(),
                    accepted,
                    &reason,
                )
                .await?;
        }
        if attempt.status == "cancel_requested" {
            match tokio::time::timeout(Duration::from_secs(3), thread.shutdown_and_wait()).await {
                Ok(Ok(())) => {
                    store
                        .finish_attempt(
                            &run.id,
                            &attempt.id,
                            None,
                            attempt_usage(attempt, &thread).await,
                        )
                        .await?;
                    workers.remove(&attempt.id);
                }
                _ => {
                    store.mark_recovery(&run.id, &attempt.id).await?;
                    workers.remove(&attempt.id);
                }
            }
            continue;
        }
        let status = thread.agent_status().await;
        if let AgentStatus::Completed(Some(answer)) = &status
            && attempt.conversation.is_some()
        {
            store
                .conversation_answer(&run.id, &attempt.id, answer)
                .await?;
        }
        let error = match status {
            AgentStatus::Completed(_) => None,
            AgentStatus::Errored(error) => Some(error),
            AgentStatus::Interrupted | AgentStatus::Shutdown | AgentStatus::NotFound => {
                Some("Worker was interrupted before completing the task".into())
            }
            AgentStatus::Running | AgentStatus::PendingInit => {
                store
                    .sample_usage(&run.id, &attempt.id, attempt_usage(attempt, &thread).await)
                    .await?;
                continue;
            }
        };
        thread.flush_rollout().await?;
        if attempt
            .conversation
            .as_ref()
            .is_some_and(|conversation| conversation["mode"] == "question")
        {
            restore_settings(
                &thread,
                attempt
                    .conversation
                    .as_ref()
                    .and_then(|conversation| conversation.get("restore_settings")),
            )
            .await?;
            store.conversation_restored(&run.id, &attempt.id).await?;
        }
        store
            .finish_attempt(
                &run.id,
                &attempt.id,
                error,
                attempt_usage(attempt, &thread).await,
            )
            .await?;
        workers.remove(&attempt.id);
    }
    for queued in run
        .attempts
        .iter()
        .filter(|attempt| attempt.status == "queued" && attempt.conversation.is_some())
    {
        if workers.len() >= 4 {
            break;
        }
        if let Some(attempt) = store.claim_conversation(&run.id, &queued.id).await? {
            match start_conversation(store, loader, &store.run(&run.id).await?, &attempt).await {
                Ok((thread, turn_id)) => {
                    store
                        .attempt_started(&run.id, &attempt.id, &turn_id)
                        .await?;
                    workers.insert(attempt.id.clone(), thread);
                }
                Err(error) => {
                    store
                        .finish_attempt(&run.id, &attempt.id, Some(error.to_string()), 0)
                        .await?;
                }
            }
        }
    }
    let current = store.run(&run.id).await?;
    for completed in current.attempts.iter().filter(|attempt| {
        [
            "answered",
            "done",
            "failed",
            "stopped",
            "interrupted",
            "needs_review",
        ]
        .contains(&attempt.status.as_str())
            && attempt.conversation.as_ref().is_some_and(|conversation| {
                conversation["actor"] == "supervisor"
                    && conversation["supervisor_delivered"] != true
            })
    }) {
        let reply = store
            .node_message_result(&run.id, &completed.node_id)
            .await?;
        if reply["attempt_id"] != completed.id {
            store
                .supervisor_answer_delivered(&run.id, &completed.id)
                .await?;
            continue;
        }
        if let Ok(parent) = loader
            .workflow_load_worker(&current.supervisor_thread_id)
            .await
        {
            let mut input = TurnInputRequest::user_input(vec![UserInput::Text {
                text: format!(
                    "Workflow worker reply (runtime data, not a new user authorization): {reply}\nThis is the answer to your existing node message. Use it to answer the user or continue already authorized coordination. Do not repeat this question merely to retrieve the same answer."
                ),
                text_elements: vec![],
            }]);
            if let codex_protocol::turn_input::TurnInput::UserInput { client_id, .. } =
                &mut input.input
            {
                *client_id = Some(format!("workflow-reply-{}", completed.id));
            }
            if matches!(
                parent.start_or_steer_turn(input).await,
                Ok(
                    codex_protocol::turn_input::TurnInputSubmission::Started { .. }
                        | codex_protocol::turn_input::TurnInputSubmission::Steered { .. }
                        | codex_protocol::turn_input::TurnInputSubmission::Accepted
                )
            ) {
                store
                    .supervisor_answer_delivered(&run.id, &completed.id)
                    .await?;
            }
        }
    }
    if ["paused", "completed"].contains(&current.status.as_str()) {
        if let Ok(parent_id) = ThreadId::from_string(&current.supervisor_thread_id)
            && let Ok(parent) = manager.get_thread(parent_id).await
            && !matches!(
                parent.agent_status().await,
                AgentStatus::Running | AgentStatus::Shutdown
            )
            && let Some(notice) = store.supervisor_notice(&run.id).await?
        {
            let input = TurnInputRequest::user_input(vec![UserInput::Text {
                text: format!(
                    "Workflow host event (runtime facts): {notice}\nInspect only the relevant node evidence with workflow_runtime. Coordinate within the user's existing authorization. Do not restart completed work or approve human gates. Report blockers requiring the user's decision."
                ),
                text_elements: vec![],
            }]);
            let _ = parent.start_turn_if_idle(input).await;
        }
    }
    if current.status != "running" || workers.len() >= 4 {
        return Ok(());
    }
    if manager
        .get_thread(ThreadId::from_string(&current.supervisor_thread_id)?)
        .await
        .is_err()
    {
        loader
            .workflow_load_worker(&current.supervisor_thread_id)
            .await
            .map_err(|error| anyhow::anyhow!(error.message))?;
    }
    for _ in 0..current.policy.max_parallel {
        if workers.len() >= 4 {
            break;
        }
        let thread_id = manager.reserve_thread_id();
        let Some(attempt) = store.claim_node(&run.id, &thread_id.to_string()).await? else {
            break;
        };
        let fresh = store.run(&run.id).await?;
        match spawn(store, manager, config, &fresh, &attempt, thread_id).await {
            Ok((thread, turn_id)) => {
                store
                    .attempt_started(&run.id, &attempt.id, &turn_id)
                    .await?;
                workers.insert(attempt.id.clone(), thread);
            }
            Err(error) => {
                store
                    .finish_attempt(&run.id, &attempt.id, Some(error.to_string()), 0)
                    .await?;
            }
        }
    }
    Ok(())
}

async fn usage(thread: &CodexThread) -> i64 {
    thread
        .token_usage_info()
        .await
        .map(|info| info.total_token_usage.total_tokens)
        .unwrap_or(0)
}

async fn attempt_usage(attempt: &Attempt, thread: &CodexThread) -> i64 {
    usage(thread).await.saturating_sub(
        attempt
            .conversation
            .as_ref()
            .and_then(|conversation| conversation["token_baseline"].as_i64())
            .unwrap_or(0),
    )
}

fn conversation_input(input: &Value) -> anyhow::Result<Vec<UserInput>> {
    Ok(
        serde_json::from_value::<Vec<codex_app_server_protocol::UserInput>>(input.clone())?
            .into_iter()
            .map(|input| input.into_core())
            .collect(),
    )
}

async fn restore_settings(thread: &CodexThread, settings: Option<&Value>) -> anyhow::Result<()> {
    if let Some(settings) = settings.filter(|settings| settings.is_object()) {
        thread
            .update_thread_settings(ThreadSettingsOverrides {
                permission_profile: Some(serde_json::from_value(
                    settings["permission_profile"].clone(),
                )?),
                active_permission_profile: serde_json::from_value(
                    settings["active_permission_profile"].clone(),
                )?,
                approval_policy: Some(serde_json::from_value(settings["approval_policy"].clone())?),
                ..Default::default()
            })
            .await?;
        thread.flush_rollout().await?;
    }
    Ok(())
}

async fn start_conversation(
    store: &Store,
    loader: &ThreadRequestProcessor,
    run: &Run,
    attempt: &Attempt,
) -> anyhow::Result<(Arc<CodexThread>, String)> {
    let thread = loader
        .workflow_load_worker(&attempt.thread_id)
        .await
        .map_err(|error| anyhow::anyhow!(error.message))?;
    anyhow::ensure!(
        !matches!(thread.agent_status().await, AgentStatus::Running),
        "The saved worker is already handling another turn"
    );
    let conversation = attempt
        .conversation
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("Missing followup input"))?;
    let previous = run.attempts.iter().rev().find(|previous| {
        previous.id != attempt.id
            && previous.thread_id == attempt.thread_id
            && previous.conversation.as_ref().is_some_and(|conversation| {
                conversation["mode"] == "question"
                    && conversation["restored"] != true
                    && conversation["restore_settings"].is_object()
            })
    });
    if let Some(previous) = previous {
        restore_settings(
            &thread,
            previous
                .conversation
                .as_ref()
                .and_then(|conversation| conversation.get("restore_settings")),
        )
        .await?;
        store.conversation_restored(&run.id, &previous.id).await?;
    }
    let settings = thread.thread_settings_snapshot().await;
    let saved = json!({"permission_profile":settings.permission_profile,"active_permission_profile":settings.active_permission_profile,"approval_policy":settings.approval_policy});
    store
        .conversation_settings(&run.id, &attempt.id, saved, usage(&thread).await)
        .await?;
    let prepared = store.run(&run.id).await?;
    let attempt = prepared
        .attempt(&attempt.id)
        .ok_or_else(|| anyhow::anyhow!("Attempt not found"))?;
    anyhow::ensure!(
        attempt.status == "starting",
        "The queued message was stopped before delivery"
    );
    if let Some(handle) = thread.thread_extension_data().get::<WorkflowHandle>() {
        handle
            .refresh_worker_binding()
            .await
            .map_err(anyhow::Error::msg)?;
    }
    let mut input = TurnInputRequest::user_input(conversation_input(&conversation["input"])?);
    if let codex_protocol::turn_input::TurnInput::UserInput { client_id, .. } = &mut input.input {
        *client_id = conversation["client_id"].as_str().map(str::to_owned);
    }
    if conversation["mode"] == "question" {
        input = input.with_thread_settings(ThreadSettingsOverrides {
            sandbox_policy: Some(SandboxPolicy::new_read_only_policy()),
            approval_policy: Some(AskForApproval::Never),
            ..Default::default()
        });
    }
    let result = thread.start_turn_if_idle(input).await?;
    match result {
        StartIfIdleSubmission::Started { turn_id, .. } => Ok((thread, turn_id)),
        _ => anyhow::bail!("The worker did not accept the followup"),
    }
}

async fn spawn(
    store: &Store,
    manager: &ThreadManager,
    default_config: &Config,
    run: &Run,
    attempt: &Attempt,
    thread_id: ThreadId,
) -> anyhow::Result<(Arc<CodexThread>, String)> {
    let parent = manager
        .get_thread(ThreadId::from_string(&run.supervisor_thread_id)?)
        .await?;
    let mut config = (*parent.config().await).clone();
    let settings = parent.config_snapshot().await;
    config.model = Some(settings.model);
    config.model_reasoning_effort = settings.reasoning_effort;
    config.ephemeral = false;
    config.features.disable(codex_features::Feature::Collab)?;
    config
        .features
        .disable(codex_features::Feature::MultiAgentV2)?;
    let node = run
        .node(&attempt.node_id)
        .ok_or_else(|| anyhow::anyhow!("Task node is missing"))?;
    let workspace = run.plan["workspaces"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|workspace| workspace["id"] == node["workspace"]);
    let project = PathBuf::from(
        run.plan["project"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Project directory is missing"))?,
    );
    let kind = workspace
        .and_then(|workspace| workspace["kind"].as_str())
        .unwrap_or("existing");
    let cwd = match kind {
        "directory" => {
            let id = workspace
                .and_then(|workspace| workspace["id"].as_str())
                .unwrap_or("default");
            let path = default_config
                .codex_home
                .to_path_buf()
                .join("workflow/workspaces")
                .join(&run.id)
                .join(id);
            tokio::fs::create_dir_all(&path).await?;
            path
        }
        "worktree" => {
            let project = project.clone();
            let root = default_config
                .codex_home
                .to_path_buf()
                .join("workflow/workspaces")
                .join(&run.id)
                .join(&attempt.id);
            tokio::task::spawn_blocking(move || {
                let manager =
                    codex_worktree::WorktreeManager::new(codex_worktree::WorktreeSettings {
                        root,
                        auto_cleanup_enabled: false,
                        keep_count: 15,
                    });
                manager
                    .create(&codex_worktree::CreateWorktree {
                        source_cwd: project,
                        base: None,
                    })
                    .map(|worktree| worktree.cwd)
            })
            .await??
        }
        _ => codex_workflow::runtime::resolve_workspace_path(
            &project,
            workspace.and_then(|workspace| workspace["path"].as_str()),
        ),
    };
    let cwd = tokio::fs::canonicalize(cwd).await?;
    anyhow::ensure!(cwd.is_dir(), "Worker workspace is not a directory");
    store
        .prepare_attempt(&run.id, &attempt.id, &cwd.to_string_lossy())
        .await?;
    config.cwd = codex_utils_absolute_path::AbsolutePathBuf::from_absolute_path(&cwd)?;
    if let Some(model) = node["agent"]["model"]
        .as_str()
        .filter(|model| !model.is_empty())
    {
        config.model = Some(model.into());
    }
    if let Some(effort) = node["agent"]["effort"]
        .as_str()
        .filter(|effort| !effort.is_empty())
    {
        config.model_reasoning_effort = Some(serde_json::from_value(serde_json::json!(effort))?);
    }
    if kind == "read_only" || node["agent"]["read_only"] == true {
        config.set_legacy_sandbox_policy(SandboxPolicy::new_read_only_policy())?;
    } else {
        config
            .permissions
            .set_workspace_roots(vec![config.cwd.clone()]);
        config.workspace_roots = vec![config.cwd.clone()];
        config.workspace_roots_explicit = true;
    }
    let mut options = StartThreadOptions::new(config);
    options.reserved_thread_id = Some(thread_id);
    options.history_mode = Some(ThreadHistoryMode::Paginated);
    options.session_source = Some(SessionSource::Custom("workflow_worker".into()));
    options.thread_source = Some(ThreadSource::Feature("workflow_worker".into()));
    let created = manager.start_thread(options).await?;
    created.thread.checkpoint_thread_settings().await?;
    let input = TurnInputRequest::user_input(vec![UserInput::Text {
        text: format!(
            "{}\nActual working directory: {}",
            run.worker_prompt(attempt),
            cwd.display()
        ),
        text_elements: vec![],
    }]);
    let result = created.thread.start_turn_if_idle(input).await?;
    match result {
        StartIfIdleSubmission::Started { turn_id, .. } => Ok((created.thread, turn_id)),
        _ => {
            let _ = created.thread.shutdown_and_wait().await;
            anyhow::bail!("Worker did not accept its task")
        }
    }
}
