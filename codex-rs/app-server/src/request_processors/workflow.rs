use super::*;
use codex_app_server_protocol::WorkflowParams;
use codex_app_server_protocol::WorkflowResponse;
use codex_app_server_protocol::WorkflowUpdatedNotification;
use codex_workflow::Store;
use codex_workflow_extension::WorkflowHandle;

pub(super) mod host;

impl ThreadRequestProcessor {
    pub(crate) async fn workflow(
        &self,
        request_id: &ConnectionRequestId,
        params: WorkflowParams,
        disconnect: tokio_util::sync::CancellationToken,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let store = self
            .workflow_store
            .get_or_try_init(|| Store::open(&self.config.codex_home))
            .await
            .map_err(|error| internal_error(error.to_string()))?;
        self.workflow_runtime
            .get_or_try_init(|| async {
                host::RuntimeTask::start(
                    store.clone(),
                    self.thread_manager.clone(),
                    self.config.clone(),
                    ThreadRequestProcessor {
                        workflow_runtime: Arc::new(tokio::sync::OnceCell::new()),
                        ..self.clone()
                    },
                )
            })
            .await
            .map_err(|error| internal_error(error.to_string()))?;
        if params.request["action"] == "unsubscribe" {
            if let Some(task) = self
                .workflow_subscriptions
                .lock()
                .await
                .remove(&request_id.connection_id)
            {
                task.abort();
            }
            return Ok(Some(
                WorkflowResponse {
                    result: serde_json::json!({"subscribed":false}),
                }
                .into(),
            ));
        }
        if params.request["action"] == "subscribe" {
            let project = params.request["project"]
                .as_str()
                .filter(|project| !project.is_empty() && project.len() <= 4096)
                .ok_or_else(|| invalid_request("A project of at most 4096 bytes is required"))?
                .to_owned();
            let store = self
                .workflow_store
                .get_or_try_init(|| Store::open(&self.config.codex_home))
                .await
                .map_err(|error| internal_error(error.to_string()))?;
            let mut receiver = store.subscribe();
            let connection_id = request_id.connection_id;
            let outgoing = self.outgoing.clone();
            let mut subscriptions = self.workflow_subscriptions.lock().await;
            if disconnect.is_cancelled() {
                return Err(invalid_request("Connection closed before subscribing"));
            }
            if let Some(task) = subscriptions.remove(&connection_id) {
                task.abort();
            }
            let task = tokio::spawn(async move {
                let recipients = [connection_id];
                loop {
                    let change = tokio::select! {
                        _ = disconnect.cancelled() => break,
                        change = receiver.recv() => change,
                    };
                    let (id, revision, resync_required) = match change {
                        Ok(change) if change.project == project => {
                            (Some(change.id), Some(change.revision), false)
                        }
                        Ok(_) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            (None, None, true)
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    };
                    let notification = outgoing.send_server_notification_to_connections(
                        &recipients,
                        ServerNotification::WorkflowUpdated(WorkflowUpdatedNotification {
                            project: project.clone(),
                            id,
                            revision,
                            resync_required,
                        }),
                    );
                    tokio::select! {
                        _ = disconnect.cancelled() => break,
                        _ = notification => {},
                    }
                }
            });
            subscriptions.insert(connection_id, task);
            return Ok(Some(
                WorkflowResponse {
                    result: serde_json::json!({"subscribed":true}),
                }
                .into(),
            ));
        }
        let result = if params.request["action"] == "bind" {
            let thread_id = params.request["thread_id"]
                .as_str()
                .ok_or_else(|| invalid_request("thread_id is required"))?;
            let id = params.request["id"]
                .as_str()
                .ok_or_else(|| invalid_request("id is required"))?;
            let role: codex_workflow::AgentRole = serde_json::from_value(
                params
                    .request
                    .get("role")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!("designer")),
            )
            .map_err(|_| invalid_request("role must be designer or supervisor"))?;
            let (_, thread) = self.load_thread(thread_id).await?;
            if matches!(thread.agent_status().await, AgentStatus::Running) {
                return Err(invalid_request(
                    "Wait for the active turn before binding a blueprint design conversation",
                ));
            }
            let handle = thread
                .thread_extension_data()
                .get::<WorkflowHandle>()
                .ok_or_else(|| {
                    invalid_request("Blueprint design is unavailable for this session")
                })?;
            handle
                .bind_role(id.to_string(), role)
                .await
                .map_err(|error| invalid_request(error.to_string()))?;
            thread.ensure_rollout_materialized().await;
            thread
                .checkpoint_thread_settings()
                .await
                .map_err(|error| internal_error(error.to_string()))?;
            serde_json::json!({"id":id,"thread_id":thread_id})
        } else {
            let store = self
                .workflow_store
                .get_or_try_init(|| Store::open(&self.config.codex_home))
                .await
                .map_err(|error| internal_error(error.to_string()))?;
            if params.request["action"] == "run_control"
                && ["retry", "cancel"]
                    .contains(&params.request["control"].as_str().unwrap_or_default())
            {
                let run_id = params.request["id"]
                    .as_str()
                    .ok_or_else(|| invalid_request("id is required"))?;
                let run = store.run(run_id).await.map_err(workflow_error)?;
                for attempt in run
                    .attempts
                    .iter()
                    .filter(|attempt| attempt.status == "recovery_required")
                {
                    if let Ok(thread_id) = ThreadId::from_string(&attempt.thread_id)
                        && let Ok(thread) = self.thread_manager.get_thread(thread_id).await
                    {
                        match tokio::time::timeout(
                            Duration::from_secs(3),
                            thread.shutdown_and_wait(),
                        )
                        .await
                        {
                            Ok(Ok(())) => {}
                            _ => {
                                return Err(invalid_request(
                                    "The interrupted worker has not stopped yet; retry after it terminates",
                                ));
                            }
                        }
                    }
                }
            }
            store.handle(params.request).await.map_err(workflow_error)?
        };
        Ok(Some(WorkflowResponse { result }.into()))
    }
}

impl ThreadRequestProcessor {
    pub(super) async fn workflow_load_worker(
        &self,
        thread_id: &str,
    ) -> Result<Arc<CodexThread>, JSONRPCErrorError> {
        if let Ok((id, thread)) = self.load_thread(thread_id).await {
            if !thread.has_shutdown_status() {
                return Ok(thread);
            }
            tokio::time::timeout(Duration::from_secs(3), thread.wait_until_terminated())
                .await
                .map_err(|_| invalid_request("The previous worker is still stopping"))?;
            self.thread_manager
                .remove_thread_if_matches(&id, &thread)
                .await;
        }
        let managed = if let Some(store) = self.workflow_store.get() {
            store
                .worker_binding(thread_id)
                .await
                .map_err(workflow_error)?
                .is_some()
        } else {
            false
        };
        let mut request = serde_json::json!({"threadId":thread_id,"excludeTurns":true});
        if managed {
            request["config"] =
                serde_json::json!({"features.multi_agent":false,"features.multi_agent_v2":false});
        }
        let params: ThreadResumeParams =
            serde_json::from_value(request).map_err(|error| invalid_request(error.to_string()))?;
        self.thread_resume(
            super::thread_processor::ThreadResumeTarget::DaemonRecovery(None),
            params,
            None,
            None,
            Default::default(),
        )
        .await?;
        self.load_thread(thread_id).await.map(|(_, thread)| thread)
    }
}

fn workflow_error(error: codex_workflow::Error) -> JSONRPCErrorError {
    let mut response = invalid_request(error.to_string());
    response.data = Some(serde_json::json!({"kind":error.code,"details":error.details}));
    response
}
