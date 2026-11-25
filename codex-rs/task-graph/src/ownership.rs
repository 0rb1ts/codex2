use crate::store::invalid;
use crate::*;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::io;

impl GraphGuard {
    pub fn bind_root(&mut self, thread: &str) -> io::Result<()> {
        if thread.is_empty() || thread.len() > 200 {
            return Err(invalid("invalid host thread identity"));
        }
        if let Some(root) = &self.graph.root_thread_id {
            return if root == thread {
                Ok(())
            } else {
                Err(invalid("graph belongs to another root"))
            };
        }
        if !self.graph.nodes.is_empty() {
            return Err(invalid(
                "legacy graph requires explicit ownership migration",
            ));
        }
        let mut candidate = self.graph.clone();
        candidate.root_thread_id = Some(thread.to_string());
        candidate.revision += 1;
        self.commit(candidate)
    }

    pub(crate) fn authorize_thread(&self, thread: &str) -> io::Result<()> {
        if thread.is_empty() || thread.len() > 200 {
            return Err(invalid("invalid host thread identity"));
        }
        if self
            .graph
            .root_thread_id
            .as_deref()
            .is_none_or(|root| root == thread)
            || self.graph.assignments.values().any(|assignment| {
                assignment.child_thread_id.as_deref() == Some(thread)
                    && assignment.state.is_active()
            })
        {
            return Ok(());
        }
        Err(invalid(
            "thread has no active write authority in this task graph",
        ))
    }

    pub(crate) fn authorize_operation(
        &self,
        thread: &str,
        nodes: &BTreeMap<String, Node>,
        operation: &Operation,
    ) -> io::Result<()> {
        let (id, structural) = match operation {
            Operation::Result { .. } => return Ok(()),
            Operation::Add { parent, .. } => {
                if let Some(parent) = parent {
                    self.require_owner(thread, nodes, parent)?;
                } else if self
                    .graph
                    .root_thread_id
                    .as_deref()
                    .is_some_and(|root| root != thread)
                {
                    return Err(invalid(
                        "subagents must create nodes inside their assigned branch",
                    ));
                }
                return Ok(());
            }
            Operation::Update { id, .. } => (id, false),
            Operation::Move { id, parent, .. } => {
                let parent = match parent {
                    Some(parent) => parent,
                    None => {
                        &nodes
                            .get(id)
                            .ok_or_else(|| invalid("node not found"))?
                            .parent
                    }
                };
                if let Some(parent) = parent {
                    self.require_owner(thread, nodes, parent)?;
                } else if self.graph.root_thread_id.as_deref() != Some(thread) {
                    return Err(invalid(
                        "subagents cannot move nodes out of their assigned branch",
                    ));
                }
                (id, true)
            }
            Operation::Delete { id, .. } | Operation::Restore { id, .. } => (id, true),
        };
        self.require_owner(thread, nodes, id)?;
        if self.graph.assignments.values().any(|assignment| {
            assignment.state.is_active()
                && assignment.contract.inputs.iter().any(|input| input == id)
        }) {
            return Err(invalid("node is a declared input of an active assignment"));
        }
        if structural {
            let branch = descendants(nodes, id);
            for affected in &branch {
                self.require_owner(thread, nodes, affected)?;
            }
            let protected = self.protected_nodes_excluding(Some(thread));
            if branch.iter().any(|node| protected.contains(node)) {
                return Err(invalid(
                    "structural edit would affect an active assignment or its inputs",
                ));
            }
            if self.graph.assignments.values().any(|assignment| {
                (assignment.state.is_active() || assignment.child_thread_id.is_some())
                    && branch.contains(&assignment.main_node_id)
            }) {
                return Err(invalid(
                    "assigned main nodes are lifecycle anchors; use an explicit transfer",
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn require_owner(
        &self,
        thread: &str,
        nodes: &BTreeMap<String, Node>,
        id: &str,
    ) -> io::Result<()> {
        let node = nodes.get(id).ok_or_else(|| invalid("node not found"))?;
        if node.owner.as_deref() != Some(thread) {
            return Err(invalid(format!("node {id} is read-only for this thread")));
        }
        if self.graph.assignments.values().any(|assignment| {
            assignment.state == ExecutionState::Starting
                && assignment.transferred_nodes.iter().any(|node| node == id)
        }) {
            return Err(invalid("node is reserved for a pending subagent spawn"));
        }
        Ok(())
    }

    pub fn reserve_assignment(
        &mut self,
        parent: &str,
        turn: &str,
        operation_id: &str,
        main_node: &str,
        expected_version: u64,
        contract: TaskContract,
    ) -> io::Result<Assignment> {
        self.authorize_thread(parent)?;
        if !self.graph.enabled
            || operation_id.is_empty()
            || operation_id.len() > 200
            || turn.is_empty()
        {
            return Err(invalid(
                "enabled graph, turn and bounded operation identity are required",
            ));
        }
        if let Some(saved) = self.graph.assignments.values().find(|assignment| {
            assignment.parent_thread_id == parent && assignment.operation_id == operation_id
        }) {
            if saved.turn_id != turn
                || saved.main_node_id != main_node
                || saved.contract != contract
                || saved.expected_node_version != expected_version
            {
                return Err(invalid(
                    "spawn identity was reused with different arguments",
                ));
            }
            return Ok(saved.clone());
        }
        self.require_owner(parent, &self.graph.nodes, main_node)?;
        let node = &self.graph.nodes[main_node];
        if node.deleted || node.version != expected_version {
            return Err(invalid("main node changed; read its current version"));
        }
        if contract.objective.trim().is_empty()
            || contract.objective.len() > 8192
            || contract.acceptance.len() > 8192
            || contract.inputs.len() > 64
        {
            return Err(invalid(
                "task contract exceeds its bounds or lacks an objective",
            ));
        }
        for input in &contract.inputs {
            if !self
                .graph
                .nodes
                .get(input)
                .is_some_and(|node| !node.deleted)
            {
                return Err(invalid("declared task input is missing"));
            }
        }
        let transferred = descendants(&self.graph.nodes, main_node);
        for id in &transferred {
            self.require_owner(parent, &self.graph.nodes, id)?;
        }
        if self.graph.assignments.values().any(|assignment| {
            assignment.state.is_active() && transferred.contains(&assignment.main_node_id)
        }) {
            return Err(invalid("branch already has an active assignment"));
        }
        let assignment = Assignment {
            id: uuid::Uuid::now_v7().to_string(),
            parent_thread_id: parent.to_string(),
            child_thread_id: None,
            main_node_id: main_node.to_string(),
            turn_id: turn.to_string(),
            operation_id: operation_id.to_string(),
            expected_node_version: expected_version,
            execution_epoch: 1,
            state: ExecutionState::Starting,
            contract,
            transferred_nodes: transferred.into_iter().collect(),
            input_state: SpawnInputState::NotSubmitted,
            active_turn_id: None,
        };
        let mut candidate = self.graph.clone();
        candidate
            .root_thread_id
            .get_or_insert_with(|| parent.to_string());
        candidate
            .assignments
            .insert(assignment.id.clone(), assignment.clone());
        candidate.ownership_events.push(OwnershipEvent {
            assignment_id: assignment.id.clone(),
            execution_epoch: 1,
            state: ExecutionState::Starting,
            changes: Vec::new(),
            result_changes: Vec::new(),
        });
        candidate.revision += 1;
        self.commit(candidate)?;
        Ok(assignment)
    }

    pub fn activate_assignment(&mut self, id: &str, child: &str) -> io::Result<Assignment> {
        let assignment = self
            .graph
            .assignments
            .get(id)
            .ok_or_else(|| invalid("assignment not found"))?;
        if assignment.child_thread_id.as_deref() == Some(child) {
            return Ok(assignment.clone());
        }
        if assignment.state != ExecutionState::Starting
            || assignment.child_thread_id.is_some()
            || child.is_empty()
            || child.len() > 200
            || self.graph.root_thread_id.as_deref() == Some(child)
            || self
                .graph
                .assignments
                .values()
                .any(|assignment| assignment.child_thread_id.as_deref() == Some(child))
        {
            return Err(invalid("invalid or already bound child identity"));
        }
        let mut candidate = self.graph.clone();
        let mut changes = Vec::new();
        for node_id in &assignment.transferred_nodes {
            let node = candidate
                .nodes
                .get_mut(node_id)
                .ok_or_else(|| invalid("reserved node disappeared"))?;
            if node.owner.as_deref() != Some(&assignment.parent_thread_id) {
                return Err(invalid("reserved node ownership changed"));
            }
            let before = node.clone();
            node.owner = Some(child.to_string());
            node.assignment_id = Some(id.to_string());
            node.version += 1;
            changes.push(Change {
                id: node_id.clone(),
                before: Some(before),
                after: Some(node.clone()),
            });
        }
        let assignment = candidate.assignments.get_mut(id).unwrap();
        assignment.child_thread_id = Some(child.to_string());
        assignment.state = ExecutionState::Running;
        let result = assignment.clone();
        candidate
            .focus
            .insert(child.to_string(), result.main_node_id.clone());
        let mut result_changes = Vec::new();
        for output in candidate
            .results
            .values_mut()
            .filter(|output| result.transferred_nodes.contains(&output.node_id))
        {
            if output.owner_thread_id != result.parent_thread_id {
                return Err(invalid("reserved result ownership changed"));
            }
            let before = output.clone();
            output.owner_thread_id = child.to_string();
            output.version += 1;
            result_changes.push(ResultChange {
                id: output.id.clone(),
                before: Some(before),
                after: Some(output.clone()),
            });
        }
        candidate.ownership_events.push(OwnershipEvent {
            assignment_id: id.to_string(),
            execution_epoch: result.execution_epoch,
            state: result.state,
            changes,
            result_changes,
        });
        candidate.revision += 1;
        self.commit(candidate)?;
        Ok(result)
    }

    pub fn set_execution_state(
        &mut self,
        id: &str,
        epoch: u64,
        state: ExecutionState,
    ) -> io::Result<()> {
        let mut candidate = self.graph.clone();
        let assignment = candidate
            .assignments
            .get_mut(id)
            .ok_or_else(|| invalid("assignment not found"))?;
        if assignment.execution_epoch == epoch && assignment.state == state {
            return Ok(());
        }
        if assignment.execution_epoch != epoch
            || !assignment.state.is_active()
            || state == ExecutionState::Starting
            || (assignment.child_thread_id.is_none() && state.is_active())
        {
            return Err(invalid(
                "stale execution epoch or invalid execution transition",
            ));
        }
        assignment.state = state;
        candidate.ownership_events.push(OwnershipEvent {
            assignment_id: id.to_string(),
            execution_epoch: epoch,
            state,
            changes: Vec::new(),
            result_changes: Vec::new(),
        });
        candidate.revision += 1;
        self.commit(candidate)
    }

    pub(crate) fn protected_nodes(&self) -> BTreeSet<String> {
        self.protected_nodes_excluding(None)
    }

    fn protected_nodes_excluding(&self, owner: Option<&str>) -> BTreeSet<String> {
        let mut protected = BTreeSet::new();
        for assignment in self.graph.assignments.values().filter(|assignment| {
            assignment.state.is_active()
                && (owner.is_none() || assignment.child_thread_id.as_deref() != owner)
        }) {
            protected.extend(descendants(&self.graph.nodes, &assignment.main_node_id));
            protected.extend(assignment.contract.inputs.iter().cloned());
            let mut parent = self
                .graph
                .nodes
                .get(&assignment.main_node_id)
                .and_then(|node| node.parent.as_ref());
            while let Some(id) = parent {
                if !protected.insert(id.clone()) {
                    break;
                }
                parent = self
                    .graph
                    .nodes
                    .get(id)
                    .and_then(|node| node.parent.as_ref());
            }
        }
        protected
    }

    pub fn publish_macro(&mut self, thread: &str, expected_revision: u64) -> io::Result<u64> {
        self.authorize_thread(thread)?;
        if expected_revision != self.graph.revision {
            return Err(invalid("graph changed before macro publication"));
        }
        let nodes: Vec<_> = self
            .graph
            .nodes
            .values()
            .filter(|node| !node.deleted && node.visibility == Visibility::Macro)
            .map(|node| MacroNode {
                id: node.id.clone(),
                parent: node.parent.clone(),
                title: node.title.clone(),
                summary: node.summary.clone(),
                status: node.status,
                needs_review: node.needs_review,
            })
            .collect();
        if nodes == self.graph.macro_nodes {
            return Ok(self.graph.macro_revision);
        }
        let mut candidate = self.graph.clone();
        candidate.macro_nodes = nodes;
        candidate.macro_revision += 1;
        candidate.revision += 1;
        self.commit(candidate)?;
        Ok(self.graph.macro_revision)
    }
}

fn descendants(nodes: &BTreeMap<String, Node>, root: &str) -> BTreeSet<String> {
    let mut ids = BTreeSet::from([root.to_string()]);
    loop {
        let additional: Vec<_> = nodes
            .values()
            .filter(|node| {
                !ids.contains(&node.id)
                    && node
                        .parent
                        .as_ref()
                        .is_some_and(|parent| ids.contains(parent))
            })
            .map(|node| node.id.clone())
            .collect();
        if additional.is_empty() {
            return ids;
        }
        ids.extend(additional);
    }
}
