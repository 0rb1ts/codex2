use crate::store::invalid;
use crate::*;
use std::fs::File;
use std::io;
use std::io::Read;
use std::io::Write;

impl GraphStore {
    pub fn resolve_binding(&self, thread: &str) -> io::Result<Option<(ThreadBinding, u64, bool)>> {
        uuid::Uuid::parse_str(thread).map_err(|_| invalid("invalid thread identity"))?;
        let path = self
            .directory
            .join("bindings")
            .join(format!("{thread}.json"));
        let binding = match File::open(path) {
            Ok(file) => {
                if file.metadata()?.len() > 4096 {
                    return Err(invalid("thread binding exceeds its limit"));
                }
                let mut bytes = Vec::new();
                file.take(4097).read_to_end(&mut bytes)?;
                serde_json::from_slice::<ThreadBinding>(&bytes).map_err(io::Error::other)?
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if !self.exists(thread) {
                    return Ok(None);
                }
                ThreadBinding {
                    graph_id: thread.into(),
                    thread_id: thread.into(),
                    parent_thread_id: None,
                    assignment_id: None,
                }
            }
            Err(error) => return Err(error),
        };
        if binding.thread_id != thread || !self.exists(&binding.graph_id) {
            return Err(invalid("thread binding is inconsistent with its graph"));
        }
        let graph = self.lock(&binding.graph_id)?;
        let epoch = graph.validate_binding(&binding)?;
        Ok(Some((binding, epoch, graph.graph().enabled)))
    }

    pub(crate) fn persist_binding(&self, binding: &ThreadBinding) -> io::Result<()> {
        uuid::Uuid::parse_str(&binding.thread_id)
            .map_err(|_| invalid("invalid thread identity"))?;
        let directory = self.directory.join("bindings");
        std::fs::create_dir_all(&directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))?;
        }
        let path = directory.join(format!("{}.json", binding.thread_id));
        if path.exists() {
            let saved: ThreadBinding =
                serde_json::from_reader(File::open(&path)?).map_err(io::Error::other)?;
            return if &saved == binding {
                Ok(())
            } else {
                Err(invalid("thread already has a different graph binding"))
            };
        }
        let mut temporary = tempfile::NamedTempFile::new_in(&directory)?;
        temporary.write_all(&serde_json::to_vec(binding)?)?;
        temporary.as_file().sync_all()?;
        temporary
            .persist_noclobber(&path)
            .map_err(|error| error.error)?;
        #[cfg(unix)]
        File::open(directory)?.sync_all()?;
        Ok(())
    }
}

impl GraphGuard {
    pub fn validate_binding(&self, binding: &ThreadBinding) -> io::Result<u64> {
        if self.path.file_stem().and_then(|name| name.to_str()) != Some(binding.graph_id.as_str()) {
            return Err(invalid("binding belongs to another graph"));
        }
        if let Some(id) = &binding.assignment_id {
            let assignment = self
                .graph
                .assignments
                .get(id)
                .ok_or_else(|| invalid("assignment binding is missing"))?;
            if assignment.child_thread_id.as_deref() != Some(binding.thread_id.as_str())
                || binding.parent_thread_id.as_deref() != Some(assignment.parent_thread_id.as_str())
                || self
                    .graph
                    .nodes
                    .get(&assignment.main_node_id)
                    .is_none_or(|node| {
                        node.owner.as_deref() != Some(binding.thread_id.as_str()) || node.deleted
                    })
            {
                return Err(invalid("assignment no longer authorizes this thread"));
            }
            Ok(assignment.execution_epoch)
        } else if self.graph.root_thread_id.as_deref() == Some(binding.thread_id.as_str())
            && binding.parent_thread_id.is_none()
        {
            Ok(0)
        } else {
            Err(invalid("invalid root graph binding"))
        }
    }

    pub fn begin_execution(
        &mut self,
        binding: &ThreadBinding,
        expected_epoch: u64,
        turn: &str,
    ) -> io::Result<u64> {
        if self.validate_binding(binding)? != expected_epoch {
            return Err(invalid("execution authorization is stale"));
        }
        let Some(id) = &binding.assignment_id else {
            return Ok(0);
        };
        if turn.is_empty() || turn.len() > 200 {
            return Err(invalid("invalid execution turn"));
        }
        let mut candidate = self.graph.clone();
        let assignment = candidate.assignments.get_mut(id).unwrap();
        if assignment.active_turn_id.as_deref() == Some(turn)
            && assignment.state == ExecutionState::Running
        {
            return Ok(expected_epoch);
        }
        if assignment.active_turn_id.is_some() && assignment.state == ExecutionState::Running {
            return Err(invalid("assignment already has an executing turn"));
        }
        if assignment.active_turn_id.is_some() || !assignment.state.is_active() {
            assignment.execution_epoch += 1;
        }
        assignment.active_turn_id = Some(turn.into());
        assignment.state = ExecutionState::Running;
        let epoch = assignment.execution_epoch;
        candidate.ownership_events.push(OwnershipEvent {
            assignment_id: id.clone(),
            execution_epoch: epoch,
            state: ExecutionState::Running,
            changes: Vec::new(),
            result_changes: Vec::new(),
        });
        candidate.revision += 1;
        self.commit(candidate)?;
        Ok(epoch)
    }

    pub fn finish_execution(
        &mut self,
        binding: &ThreadBinding,
        epoch: u64,
        turn: &str,
        state: ExecutionState,
    ) -> io::Result<()> {
        if self.validate_binding(binding)? != epoch {
            return Err(invalid("late execution result has a stale epoch"));
        }
        let Some(id) = &binding.assignment_id else {
            return Ok(());
        };
        let assignment = &self.graph.assignments[id];
        if assignment.active_turn_id.as_deref() != Some(turn) {
            return Err(invalid("late execution result belongs to another turn"));
        }
        self.set_execution_state(id, epoch, state)
    }

    pub fn set_spawn_input_state(&mut self, id: &str, state: SpawnInputState) -> io::Result<()> {
        let mut candidate = self.graph.clone();
        let assignment = candidate
            .assignments
            .get_mut(id)
            .ok_or_else(|| invalid("assignment not found"))?;
        if assignment.input_state == state {
            return Ok(());
        }
        if !matches!(
            (assignment.input_state, state),
            (SpawnInputState::NotSubmitted, SpawnInputState::Submitting)
                | (SpawnInputState::Submitting, SpawnInputState::Accepted)
        ) {
            return Err(invalid("invalid spawn input transition"));
        }
        assignment.input_state = state;
        candidate.revision += 1;
        self.commit(candidate)
    }

    pub fn abort_unaccepted_spawn(
        &mut self,
        parent: &str,
        operation: &str,
        child: &str,
    ) -> io::Result<()> {
        let Some(assignment) = self.graph.assignments.values().find(|assignment| {
            assignment.parent_thread_id == parent && assignment.operation_id == operation
        }) else {
            return Ok(());
        };
        if assignment
            .child_thread_id
            .as_deref()
            .is_some_and(|bound| bound != child)
        {
            return Err(invalid("spawn cleanup does not own this child"));
        }
        if assignment.state == ExecutionState::Cancelled {
            return Ok(());
        }
        let id = assignment.id.clone();
        let mut candidate = self.graph.clone();
        let mut changes = Vec::new();
        let mut result_changes = Vec::new();
        if assignment.input_state == SpawnInputState::NotSubmitted {
            if self
                .graph
                .events
                .iter()
                .any(|event| matches!(event,Event::Edit {thread_id,..} if thread_id==child))
                || self
                    .graph
                    .assignments
                    .values()
                    .any(|other| other.parent_thread_id == child)
            {
                return Err(invalid(
                    "spawn produced work; ownership cannot be automatically returned",
                ));
            }
            let parent_assignment = self
                .graph
                .assignments
                .values()
                .find(|other| other.child_thread_id.as_deref() == Some(parent))
                .map(|other| other.id.clone());
            for node in candidate
                .nodes
                .values_mut()
                .filter(|node| node.owner.as_deref() == Some(child))
            {
                let before = node.clone();
                node.owner = Some(parent.into());
                node.assignment_id = parent_assignment.clone();
                node.version += 1;
                changes.push(Change {
                    id: node.id.clone(),
                    before: Some(before),
                    after: Some(node.clone()),
                });
            }
            for result in candidate
                .results
                .values_mut()
                .filter(|result| result.owner_thread_id == child)
            {
                let before = result.clone();
                result.owner_thread_id = parent.into();
                result.version += 1;
                result_changes.push(ResultChange {
                    id: result.id.clone(),
                    before: Some(before),
                    after: Some(result.clone()),
                });
            }
            candidate.assignments.get_mut(&id).unwrap().child_thread_id = None;
        }
        candidate.assignments.get_mut(&id).unwrap().state = ExecutionState::Cancelled;
        candidate.ownership_events.push(OwnershipEvent {
            assignment_id: id,
            execution_epoch: assignment.execution_epoch,
            state: ExecutionState::Cancelled,
            changes,
            result_changes,
        });
        candidate.revision += 1;
        self.commit(candidate)
    }
}
