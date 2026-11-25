use crate::store::invalid;
use crate::*;
use std::collections::BTreeMap;
use std::io;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::Weak;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

#[derive(Default)]
pub struct GraphModeRegistry(Mutex<BTreeMap<(PathBuf, String), Weak<AtomicBool>>>);

impl GraphModeRegistry {
    pub fn attach(&self, runtime: &mut GraphRuntime) {
        let mut modes = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        modes.retain(|_, mode| mode.strong_count() > 0);
        let key = (
            runtime.store.directory.clone(),
            runtime.binding.graph_id.clone(),
        );
        if let Some(mode) = modes.get(&key).and_then(Weak::upgrade) {
            runtime.enabled = mode;
        } else {
            modes.insert(key, Arc::downgrade(&runtime.enabled));
        }
    }
}

#[derive(Clone, Debug)]
pub struct GraphUnavailable(pub String);

pub struct GraphSessionStart {
    pub is_new: bool,
}

#[derive(Clone, Debug)]
pub struct GraphRuntime {
    pub store: GraphStore,
    pub binding: ThreadBinding,
    enabled: Arc<AtomicBool>,
    epoch: Arc<AtomicU64>,
}

impl GraphRuntime {
    pub fn root(home: &Path, thread: &str) -> Self {
        Self::new(
            GraphStore::new(home),
            ThreadBinding {
                graph_id: thread.into(),
                thread_id: thread.into(),
                parent_thread_id: None,
                assignment_id: None,
            },
            0,
            false,
        )
    }

    fn new(store: GraphStore, binding: ThreadBinding, epoch: u64, enabled: bool) -> Self {
        Self {
            store,
            binding,
            enabled: Arc::new(AtomicBool::new(enabled)),
            epoch: Arc::new(AtomicU64::new(epoch)),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Release);
    }

    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    pub async fn node_for_task_name(&self, task_name: &str) -> io::Result<SpawnNode> {
        let runtime = self.clone();
        let id = task_name.to_string();
        self.with_graph(move |graph| {
            runtime.validate(graph)?;
            let node = graph.graph().nodes.get(&id).filter(|node| !node.deleted)
                .ok_or_else(|| invalid("create a task graph node whose id exactly matches task_name before spawning this agent"))?;
            if node.owner.as_deref() != Some(runtime.binding.thread_id.as_str()) {
                return Err(invalid("the spawn task node is not owned by this agent"));
            }
            Ok(SpawnNode { id, expected_version: node.version })
        }).await
    }

    pub async fn restore(
        home: &Path,
        thread: &str,
        parent: Option<&str>,
    ) -> io::Result<Option<Self>> {
        let store = GraphStore::new(home);
        let thread = thread.to_string();
        let parent = parent.map(str::to_string);
        tokio::task::spawn_blocking(move || {
            let resolved = resolve_retry(&store, &thread)?;
            if let Some((binding, epoch, enabled)) = resolved {
                if binding.parent_thread_id != parent {
                    return Err(invalid(
                        "graph binding does not match the host's parent thread",
                    ));
                }
                return Ok(Some(Self::new(store, binding, epoch, enabled)));
            }
            if let Some(parent) = parent
                && resolve_retry(&store, &parent)?.is_some_and(|(_, _, enabled)| enabled)
            {
                return Err(invalid(
                    "graph-enabled subagent is missing its durable assignment binding",
                ));
            }
            Ok(None)
        })
        .await
        .map_err(io::Error::other)?
    }

    pub async fn with_graph<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut GraphGuard) -> io::Result<T> + Send + 'static,
    ) -> io::Result<T> {
        let runtime = self.clone();
        tokio::task::spawn_blocking(move || {
            if runtime.is_enabled() && !runtime.store.exists(&runtime.binding.graph_id) {
                return Err(invalid(
                    "enabled task graph memory is missing; refusing to recreate it implicitly",
                ));
            }
            let mut attempts = 0;
            let mut graph = loop {
                match runtime.store.lock(&runtime.binding.graph_id) {
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock && attempts < 200 => {
                        attempts += 1;
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    result => break result?,
                }
            };
            operation(&mut graph)
        })
        .await
        .map_err(io::Error::other)?
    }

    pub fn validate(&self, graph: &GraphGuard) -> io::Result<()> {
        if graph.validate_binding(&self.binding)? != self.epoch() {
            return Err(invalid("task graph execution epoch is stale"));
        }
        Ok(())
    }

    pub async fn bind_child(
        &self,
        turn: String,
        operation: String,
        node: SpawnNode,
        child: String,
    ) -> io::Result<Self> {
        let runtime = self.clone();
        self.with_graph(move |graph| {
            runtime.validate(graph)?;
            let task = graph
                .graph()
                .nodes
                .get(&node.id)
                .ok_or_else(|| invalid("main task node was not found"))?;
            let contract = TaskContract {
                objective: format!("{}\n{}", task.title, task.summary),
                acceptance: task.validation.clone(),
                inputs: task.depends_on.clone(),
            };
            let assignment = graph.reserve_assignment(
                &runtime.binding.thread_id,
                &turn,
                &operation,
                &node.id,
                node.expected_version,
                contract,
            )?;
            if !assignment.state.is_active() {
                return Err(invalid(
                    "this spawn operation was already cancelled or completed",
                ));
            }
            let assignment = graph.activate_assignment(&assignment.id, &child)?;
            let binding = ThreadBinding {
                graph_id: runtime.binding.graph_id.clone(),
                thread_id: child,
                parent_thread_id: Some(runtime.binding.thread_id.clone()),
                assignment_id: Some(assignment.id),
            };
            runtime.store.persist_binding(&binding)?;
            let mut child = Self::new(runtime.store, binding, assignment.execution_epoch, true);
            child.enabled = runtime.enabled.clone();
            Ok(child)
        })
        .await
    }

    pub async fn spawn_input(&self, state: SpawnInputState) -> io::Result<()> {
        let binding = self.binding.clone();
        self.with_graph(move |graph| {
            graph.validate_binding(&binding)?;
            graph.set_spawn_input_state(
                binding
                    .assignment_id
                    .as_deref()
                    .ok_or_else(|| invalid("root has no spawn input"))?,
                state,
            )
        })
        .await
    }

    pub async fn abort_spawn(&self, operation: String, child: String) -> io::Result<()> {
        let parent = self.binding.thread_id.clone();
        self.with_graph(move |graph| graph.abort_unaccepted_spawn(&parent, &operation, &child))
            .await
    }

    pub async fn begin_turn(&self, turn: String) -> io::Result<u64> {
        let binding = self.binding.clone();
        let expected = self.epoch();
        let epoch = self
            .with_graph(move |graph| graph.begin_execution(&binding, expected, &turn))
            .await?;
        self.epoch.store(epoch, Ordering::Release);
        Ok(epoch)
    }

    pub async fn finish_turn(
        &self,
        epoch: u64,
        turn: String,
        state: ExecutionState,
    ) -> io::Result<()> {
        let binding = self.binding.clone();
        self.with_graph(move |graph| graph.finish_execution(&binding, epoch, &turn, state))
            .await
    }

    pub async fn stopped(&self) -> io::Result<()> {
        if self.binding.assignment_id.is_none() {
            return Ok(());
        }
        let binding = self.binding.clone();
        let epoch = self.epoch();
        self.with_graph(move |graph| {
            if graph.validate_binding(&binding)? != epoch {
                return Err(invalid("stale runtime cannot stop a new execution"));
            }
            if let Some(id) = &binding.assignment_id
                && graph.graph().assignments[id].state.is_active()
            {
                graph.set_execution_state(id, epoch, ExecutionState::Cancelled)?;
            }
            Ok(())
        })
        .await
    }
}

fn resolve_retry(
    store: &GraphStore,
    thread: &str,
) -> io::Result<Option<(ThreadBinding, u64, bool)>> {
    for attempt in 0..=200 {
        match store.resolve_binding(thread) {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock && attempt < 200 => {
                std::thread::sleep(std::time::Duration::from_millis(10))
            }
            result => return result,
        }
    }
    unreachable!()
}
