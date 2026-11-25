//! Owns a provisional child until the spawn result can be returned without yielding.
//! Graph publication stays owned through cancellation and settles before cleanup closes its edge.

use super::AgentTreeMembership;
use crate::thread_manager::ThreadManagerState;
use crate::thread_manager::thread_store_error_kind;
use codex_agent_graph_store::AgentGraphStoreError;
use codex_agent_graph_store::ThreadSpawnEdgeStatus;
use codex_protocol::ThreadId;
use codex_protocol::error::CodexErrKind;
use codex_protocol::error::Result as CodexResult;
use codex_thread_store::ThreadStoreError;
use std::sync::Arc;
use tokio::task::JoinHandle;
use tracing::warn;

pub(in crate::agent) enum SpawnOwner {
    Local,
    Host,
}

pub(in crate::agent) struct PendingSpawn {
    state: Arc<ThreadManagerState>,
    pending: Option<(ThreadId, AgentTreeMembership)>,
    edge_write: Option<JoinHandle<CodexResult<bool>>>,
    close_spawn_edge: bool,
    owner: SpawnOwner,
    graph_spawn: Option<(codex_task_graph::GraphRuntime, String)>,
    graph_write: Option<JoinHandle<std::io::Result<codex_task_graph::GraphRuntime>>>,
}

impl PendingSpawn {
    pub(in crate::agent) fn new(
        state: Arc<ThreadManagerState>,
        child: ThreadId,
        membership: AgentTreeMembership,
        owner: SpawnOwner,
    ) -> Self {
        Self {
            state,
            pending: Some((child, membership)),
            edge_write: None,
            close_spawn_edge: false,
            owner,
            graph_spawn: None,
            graph_write: None,
        }
    }

    pub(super) fn set_edge_write(&mut self, edge_write: JoinHandle<CodexResult<bool>>) {
        self.edge_write = Some(edge_write);
    }

    pub(super) async fn bind_task_graph(
        &mut self,
        parent: codex_task_graph::GraphRuntime,
        turn: String,
        operation: String,
        node: codex_task_graph::SpawnNode,
    ) -> CodexResult<codex_task_graph::GraphRuntime> {
        let child = self
            .pending
            .as_ref()
            .expect("pending spawn owns a child")
            .0
            .to_string();
        self.graph_spawn = Some((parent.clone(), operation.clone()));
        self.graph_write = Some(tokio::spawn(async move {
            parent.bind_child(turn, operation, node, child).await
        }));
        let result = self
            .graph_write
            .as_mut()
            .expect("graph write was just installed")
            .await;
        self.graph_write = None;
        result?.map_err(|error| {
            codex_protocol::error::CodexErr::InvalidRequest(format!(
                "Task Graph spawn failed: {error}"
            ))
        })
    }

    pub(super) async fn wait_for_edge(&mut self) -> CodexResult<()> {
        let Some(edge_write) = self.edge_write.as_mut() else {
            return Ok(());
        };
        // Keep ownership while waiting, then clear the completed handle before returning errors.
        let result = edge_write.await;
        self.edge_write = None;
        // An error may follow a committed write; only an explicit skip rules it out.
        self.close_spawn_edge = !matches!(&result, Ok(Ok(false)));
        result??;
        Ok(())
    }

    pub(in crate::agent) fn disarm(mut self) -> AgentTreeMembership {
        let Some((_child, membership)) = self.pending.take() else {
            unreachable!("pending spawn must own agent-tree membership");
        };
        membership
    }
}

impl Drop for PendingSpawn {
    fn drop(&mut self) {
        let Some((child, membership)) = self.pending.take() else {
            return;
        };
        let state = Arc::clone(&self.state);
        let teardown = membership.into_teardown_guard("child_spawn_cleanup", Some(child));
        let edge_write = self.edge_write.take();
        let close_spawn_edge = self.close_spawn_edge;
        let local_owner = matches!(self.owner, SpawnOwner::Local);
        let graph_write = self.graph_write.take();
        let graph_spawn = self.graph_spawn.take();
        drop(tokio::spawn(async move {
            if let Some(write) = graph_write {
                let _ = write.await;
            }
            let mut stopped = true;
            if let Some(thread) = state.remove_thread(&child).await {
                if let Err(error) = thread.shutdown_and_wait().await {
                    stopped = false;
                    teardown
                        .record_shutdown_failure("stop_child", CodexErrKind::from(&error).into());
                    warn!("failed to stop cancelled child spawn: {error}");
                }
                if let Some(live_thread) = thread.session.live_thread() {
                    match live_thread.discard().await {
                        Ok(()) | Err(ThreadStoreError::ThreadNotFound { .. }) => {}
                        Err(error) => {
                            teardown.record_shutdown_failure(
                                "discard_child_persistence",
                                thread_store_error_kind(&error),
                            );
                            warn!("failed to discard cancelled child spawn: {error}");
                        }
                    }
                }
            }
            if stopped && let Some((parent, operation)) = graph_spawn {
                if let Err(error) = parent.abort_spawn(operation, child.to_string()).await {
                    warn!("could not reconcile cancelled task graph spawn {child}: {error}");
                }
            }
            // A pending Open write must finish before cleanup writes Closed.
            let close_spawn_edge = match edge_write {
                Some(edge_write) => !matches!(edge_write.await, Ok(Ok(false))),
                None => close_spawn_edge,
            };
            if local_owner
                && close_spawn_edge
                && let Some(store) = state.agent_graph_store()
                && let Err(error) = store
                    .set_thread_spawn_edge_status(child, ThreadSpawnEdgeStatus::Closed)
                    .await
            {
                let error_kind = match &error {
                    AgentGraphStoreError::InvalidRequest { .. } => {
                        "agent_graph_store_invalid_request"
                    }
                    AgentGraphStoreError::Internal { .. } => "agent_graph_store_internal",
                };
                teardown.record_shutdown_failure("close_spawn_edge", error_kind);
                warn!("failed to close cancelled child spawn edge: {error}");
            }
            teardown.complete();
        }));
    }
}
