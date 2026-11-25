use crate::results::digest;
use crate::results::result_diff;
use crate::*;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs::File;
use std::fs::OpenOptions;
use std::io;
use std::io::Read;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use uuid::Uuid;

const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_NODES: usize = 4096;

pub(crate) fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

#[derive(Clone, Debug)]
pub struct GraphStore {
    pub(crate) directory: PathBuf,
}

pub struct GraphGuard {
    _lock: File,
    pub(crate) path: PathBuf,
    pub(crate) graph: Graph,
}

impl GraphStore {
    pub fn new(home: &Path) -> Self {
        Self {
            directory: home.join("task-graphs"),
        }
    }

    pub fn exists(&self, graph_id: &str) -> bool {
        Uuid::parse_str(graph_id).is_ok()
            && self.directory.join(format!("{graph_id}.json")).is_file()
    }

    pub fn lock(&self, graph_id: &str) -> io::Result<GraphGuard> {
        Uuid::parse_str(graph_id).map_err(|_| invalid("invalid graph identity"))?;
        std::fs::create_dir_all(&self.directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.directory, std::fs::Permissions::from_mode(0o700))?;
        }
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options.open(self.directory.join(format!("{graph_id}.lock")))?;
        lock.try_lock()
            .map_err(|_| io::Error::new(io::ErrorKind::WouldBlock, "task graph is busy; retry"))?;
        let path = self.directory.join(format!("{graph_id}.json"));
        let graph = match File::open(&path) {
            Ok(mut file) => {
                if file.metadata()?.len() > MAX_FILE_BYTES {
                    return Err(invalid("task graph journal exceeds its storage limit"));
                }
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)?;
                serde_json::from_slice(&bytes).map_err(io::Error::other)?
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Graph::default(),
            Err(error) => return Err(error),
        };
        Ok(GraphGuard {
            _lock: lock,
            path,
            graph,
        })
    }

    pub fn fork(&self, source: &str, destination: &str) -> io::Result<()> {
        if source == destination || !self.exists(source) || self.exists(destination) {
            return Ok(());
        }
        let source_graph = self.lock(source)?.graph.clone();
        let mut target = self.lock(destination)?;
        if target.graph.configured || !target.graph.events.is_empty() {
            return Err(invalid("destination task graph already exists"));
        }
        target.graph = Graph {
            enabled: source_graph.enabled,
            configured: true,
            nodes: source_graph
                .nodes
                .into_iter()
                .map(|(id, mut node)| {
                    node.owner = Some(destination.to_string());
                    node.assignment_id = None;
                    node.needs_review = true;
                    (id, node)
                })
                .collect(),
            root_thread_id: Some(destination.to_string()),
            results: source_graph
                .results
                .into_iter()
                .map(|(id, mut result)| {
                    result.owner_thread_id = destination.to_string();
                    result.published_version = None;
                    result.needs_review = true;
                    (id, result)
                })
                .collect(),
            forked_from: Some(source.to_string()),
            reconciliation_required: source_graph.reconciliation_required,
            ..Graph::default()
        };
        target.save()
    }
}

impl GraphGuard {
    pub fn graph(&self) -> &Graph {
        &self.graph
    }

    pub fn acknowledge_reconciliation(&mut self) -> io::Result<()> {
        if !self.graph.reconciliation_required {
            return Ok(());
        }
        let mut candidate = self.graph.clone();
        candidate.reconciliation_required = false;
        candidate.revision += 1;
        self.commit(candidate)
    }

    pub(crate) fn commit(&mut self, candidate: Graph) -> io::Result<()> {
        let bytes = serde_json::to_vec(&candidate).map_err(io::Error::other)?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(invalid(
                "task graph journal is full; archive this session before continuing",
            ));
        }
        let directory = self
            .path
            .parent()
            .ok_or_else(|| invalid("invalid storage path"))?;
        let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
        temporary.write_all(&bytes)?;
        temporary.as_file().sync_all()?;
        temporary.persist(&self.path).map_err(|error| error.error)?;
        #[cfg(unix)]
        File::open(directory)?.sync_all()?;
        self.graph = candidate;
        Ok(())
    }

    fn save(&mut self) -> io::Result<()> {
        self.commit(self.graph.clone())
    }

    pub fn configure(&mut self, enabled: bool) -> io::Result<()> {
        if !enabled
            && self
                .graph
                .assignments
                .values()
                .any(|assignment| assignment.state.is_active())
        {
            return Err(invalid(
                "active assignments must finish before disabling the graph",
            ));
        }
        let mut candidate = self.graph.clone();
        candidate.enabled = enabled;
        candidate.configured = true;
        candidate.revision += 1;
        self.commit(candidate)
    }

    pub fn set_focus(&mut self, thread: &str, node_id: Option<&str>) -> io::Result<()> {
        let mut candidate = self.graph.clone();
        if let Some(id) = node_id {
            live_node(&self.graph.nodes, id)?;
            candidate.focus.insert(thread.to_string(), id.to_string());
        } else {
            candidate.focus.remove(thread);
        }
        candidate.revision += 1;
        self.commit(candidate)
    }

    pub fn apply(
        &mut self,
        thread: &str,
        turn: Option<&str>,
        call_id: &str,
        author: &str,
        expected_revision: Option<u64>,
        operations: Vec<Operation>,
    ) -> io::Result<Value> {
        if !self.graph.enabled {
            return Err(invalid(
                "task graph is disabled for this session; set features.task_graph in config.toml and create a new session",
            ));
        }
        if call_id.is_empty() || call_id.len() > 200 {
            return Err(invalid("a bounded operation id is required"));
        }
        let arguments_hash = digest(&serde_json::to_vec(&(
            turn,
            expected_revision,
            &operations,
        ))?);
        for event in &self.graph.events {
            if let Event::Edit {
                id,
                thread_id,
                turn_id,
                call_id: saved_call,
                operations: saved,
                changes,
                result_changes,
                arguments_hash: saved_hash,
                ..
            } = event
                && thread_id == thread
                && saved_call == call_id
            {
                if turn_id.as_deref() != turn
                    || saved_hash.as_ref().map_or_else(
                        || {
                            serde_json::to_value(saved).ok()
                                != serde_json::to_value(&operations).ok()
                        },
                        |saved| saved != &arguments_hash,
                    )
                {
                    return Err(invalid(
                        "operation id was already used with different arguments",
                    ));
                }
                let active = !self.graph.events.iter().any(
                    |event| matches!(event, Event::Rewind {undone, ..} if undone.contains(id)),
                );
                let changed: Vec<_> = changes.iter().map(|change| json!({"id":change.id,"version":change.after.as_ref().map(|node|node.version)})).collect();
                let changed_results: Vec<_> = result_changes.iter().map(|change|json!({"id":change.id,"version":change.after.as_ref().map(|result|result.version)})).collect();
                return Ok(
                    json!({"transaction_id":id, "revision":self.graph.revision, "already_applied":true,"active":active,"changed":changed,"changed_results":changed_results}),
                );
            }
        }
        if expected_revision.is_some_and(|revision| revision != self.graph.revision) {
            return Err(invalid(
                "task graph changed; read the latest revision before editing structure",
            ));
        }
        if operations.is_empty() || operations.len() > 64 {
            return Err(invalid("apply requires 1 to 64 operations"));
        }
        let before = &self.graph.nodes;
        let mut candidate = self.graph.clone();
        self.authorize_thread(thread)?;
        for (index, operation) in operations.iter().enumerate() {
            let result = if let Operation::Result { action } = operation {
                self.apply_result(&mut candidate, thread, action)
            } else {
                self.authorize_operation(thread, &candidate.nodes, operation)
                    .and_then(|()| apply_operation(&mut candidate.nodes, operation, thread))
            };
            result.map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!("operations[{index}]: {error}; no graph edits were committed"),
                )
            })?;
        }
        validate(&candidate.nodes)?;
        self.validate_results(&candidate)?;
        let changes = diff(before, &candidate.nodes);
        let result_changes = result_diff(&self.graph.results, &candidate.results);
        let changed_results: Vec<_> = result_changes.iter().map(|change|json!({"id":change.id,"version":change.after.as_ref().map(|result|result.version)})).collect();
        let id = Uuid::now_v7().to_string();
        let changed: Vec<_> = changes
            .iter()
            .map(|change| {
                json!({
                    "id":change.id, "version":change.after.as_ref().map(|node| node.version)
                })
            })
            .collect();
        candidate
            .root_thread_id
            .get_or_insert_with(|| thread.to_string());
        let operations = operations
            .into_iter()
            .map(|mut operation| {
                if let Operation::Result {
                    action: ResultOperation::SectionPut { text, .. },
                } = &mut operation
                {
                    text.clear();
                }
                operation
            })
            .collect();
        candidate.events.push(Event::Edit {
            id: id.clone(),
            thread_id: thread.to_string(),
            turn_id: turn.map(str::to_string),
            call_id: call_id.to_string(),
            author: author.to_string(),
            operations,
            changes,
            result_changes,
            arguments_hash: Some(arguments_hash),
        });
        candidate.revision += 1;
        self.commit(candidate)?;
        Ok(
            json!({"transaction_id":id, "revision":self.graph.revision, "changed":changed,"active":true,"changed_results":changed_results}),
        )
    }

    pub fn overview(&self, thread: &str, limit: usize) -> Overview {
        let focus = self
            .graph
            .focus
            .get(thread)
            .filter(|id| self.graph.nodes.get(*id).is_some_and(|node| !node.deleted));
        let mut priority = BTreeSet::new();
        let mut ancestor = focus.cloned();
        while let Some(id) = ancestor {
            priority.insert(id.clone());
            ancestor = self
                .graph
                .nodes
                .get(&id)
                .and_then(|node| node.parent.clone());
        }
        let mut nodes: Vec<_> = self
            .graph
            .nodes
            .values()
            .filter(|node| !node.deleted)
            .collect();
        nodes.sort_by_key(|node| {
            (
                !priority.contains(&node.id),
                !matches!(
                    node.status,
                    Status::InProgress | Status::Blocked | Status::Failed
                ),
                node.parent.is_some(),
                node.position,
                node.id.clone(),
            )
        });
        let total_nodes = nodes.len();
        let nodes: Vec<_> = nodes
            .into_iter()
            .take(limit.clamp(1, 100))
            .map(|node| NodeSummary {
                id: node.id.clone(),
                parent: node.parent.clone(),
                title: node.title.clone(),
                status: node.status,
                version: node.version,
                needs_review: node.needs_review,
                child_count: self
                    .graph
                    .nodes
                    .values()
                    .filter(|child| !child.deleted && child.parent.as_ref() == Some(&node.id))
                    .count(),
            })
            .collect();
        Overview {
            revision: self.graph.revision,
            enabled: self.graph.enabled,
            reconciliation_required: self.graph.reconciliation_required,
            focus: focus.cloned(),
            total_nodes,
            omitted_nodes: total_nodes.saturating_sub(nodes.len()),
            nodes,
        }
    }

    pub fn read(&self, thread: &str, args: &Value) -> io::Result<Value> {
        if args.get("view").and_then(Value::as_str) == Some("ui") {
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .clamp(1, 100) as usize;
            let live: Vec<_> = self
                .graph
                .nodes
                .values()
                .filter(|node| !node.deleted)
                .collect();
            let nodes: Vec<_> = live.iter().skip(offset).take(limit).map(|node| {
                let assignment = node.assignment_id.as_ref().and_then(|id| self.graph.assignments.get(id));
                json!({"id":node.id,"parent":node.parent,"position":node.position,"title":node.title,
                    "status":node.status,"version":node.version,"owner":node.owner,"visibility":node.visibility,
                    "depends_on":node.depends_on,"related_to":node.related_to,
                    "needs_review":node.needs_review,"assignment":assignment.map(|assignment|json!({
                        "id":assignment.id,"main_node_id":assignment.main_node_id,
                        "child_thread_id":assignment.child_thread_id,"state":assignment.state}))})
            }).collect();
            return Ok(
                json!({"revision":self.graph.revision,"enabled":self.graph.enabled,
                "can_configure":false,
                "reconciliation_required":self.graph.reconciliation_required,"total_nodes":live.len(),
                "nodes":nodes,"next_offset":(offset.saturating_add(nodes.len()) < live.len()).then_some(offset.saturating_add(nodes.len()))}),
            );
        }
        if args.get("view").and_then(Value::as_str) == Some("macro") {
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(20)
                .clamp(1, 100) as usize;
            let macro_nodes: Vec<_> = self
                .graph
                .nodes
                .values()
                .filter(|node| !node.deleted && node.visibility == Visibility::Macro)
                .collect();
            let nodes: Vec<_>=macro_nodes.iter().take(limit).map(|node|json!({"id":node.id,"parent":node.parent,"title":node.title,"summary":node.summary,"status":node.status,"needs_review":node.needs_review})).collect();
            let assignment = self
                .graph
                .assignments
                .values()
                .find(|assignment| assignment.child_thread_id.as_deref() == Some(thread));
            let active: Vec<_>=self.graph.assignments.values().filter(|assignment|assignment.state.is_active()).take(20).map(|assignment|json!({"id":assignment.id,"main_node_id":assignment.main_node_id,"child_thread_id":assignment.child_thread_id,"state":assignment.state})).collect();
            return Ok(
                json!({"enabled":self.graph.enabled,"macro_revision":self.graph.macro_revision,"nodes":nodes,
                "omitted_nodes":macro_nodes.len().saturating_sub(nodes.len()),"active_assignments":active,
                "main_node_id":assignment.map(|assignment|&assignment.main_node_id),"reconciliation_required":self.graph.reconciliation_required}),
            );
        }
        if let Some(id) = args.get("id").and_then(Value::as_str) {
            let node = self
                .graph
                .nodes
                .get(id)
                .filter(|node| !node.deleted)
                .ok_or_else(|| invalid("node not found"))?;
            if let Some(field) = args.get("field").and_then(Value::as_str) {
                if ![
                    "title",
                    "summary",
                    "details",
                    "result",
                    "validation",
                    "next_step",
                ]
                .contains(&field)
                {
                    return Err(invalid("unknown text field"));
                }
                let value = serde_json::to_value(node)?;
                let text = value[field].as_str().unwrap_or("");
                let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                if offset > text.len() || !text.is_char_boundary(offset) {
                    return Err(invalid("invalid text cursor"));
                }
                let mut end = offset
                    .saturating_add(
                        args.get("max_bytes")
                            .and_then(Value::as_u64)
                            .unwrap_or(2000)
                            .clamp(4, 16_384) as usize,
                    )
                    .min(text.len());
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                return Ok(
                    json!({"id":node.id,"version":node.version,"field":field,"text":&text[offset..end],"offset":offset,"next_offset":(end<text.len()).then_some(end)}),
                );
            }
            return serde_json::to_value(node).map_err(io::Error::other);
        }
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, 100) as usize;
        if args.get("all").and_then(Value::as_bool) == Some(true) {
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            let nodes: Vec<_> = self.graph.nodes.values().filter(|node| !node.deleted).skip(offset).take(limit).map(|node| json!({
                "id":node.id,"title":node.title,"parent":node.parent,"status":node.status,"version":node.version,
                "position":node.position,"needs_review":node.needs_review
            })).collect();
            return Ok(
                json!({"revision":self.graph.revision,"nodes":nodes,"next_offset":
                (self.graph.nodes.values().filter(|node| !node.deleted).count() > offset + nodes.len()).then_some(offset + nodes.len())}),
            );
        }
        serde_json::to_value(self.overview(thread, limit)).map_err(io::Error::other)
    }

    pub fn search(&self, args: &Value) -> Value {
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase();
        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let mut matches = self
            .graph
            .nodes
            .values()
            .filter(|node| !node.deleted)
            .filter(|node| {
                format!(
                    "{} {} {} {} {}",
                    node.id, node.title, node.summary, node.details, node.result
                )
                .to_lowercase()
                .contains(&query)
            })
            .filter(|node| {
                args.get("status").is_none_or(|status| {
                    serde_json::to_value(node.status).ok().as_ref() == Some(status)
                })
            })
            .filter(|node| {
                args.get("parent")
                    .and_then(Value::as_str)
                    .is_none_or(|parent| node.parent.as_deref() == Some(parent))
            })
            .skip(offset);
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 100) as usize;
        let nodes: Vec<_> = matches.by_ref().take(limit).map(|node| json!({"id":node.id,"title":node.title,"status":node.status,"version":node.version,"parent":node.parent})).collect();
        json!({"revision":self.graph.revision,"nodes":nodes,"next_offset":matches.next().map(|_|offset+nodes.len())})
    }

    pub fn preview_rewind(&self, thread: &str, turns: &BTreeSet<String>) -> RewindPreview {
        let already_undone: BTreeSet<_> = self
            .graph
            .events
            .iter()
            .filter_map(|event| match event {
                Event::Rewind { undone, .. } => Some(undone.iter().cloned()),
                _ => None,
            })
            .flatten()
            .collect();
        let selected: Vec<_> = self.graph.events.iter().filter(|event| matches!(event,
            Event::Edit {id,thread_id,turn_id:Some(turn),..} if thread_id == thread && turns.contains(turn) && !already_undone.contains(id))).collect();
        let mut nodes = self.graph.nodes.clone();
        let mut preview = RewindPreview {
            revision: self.graph.revision,
            transaction_ids: Vec::new(),
            direct: Vec::new(),
            conflicts: Vec::new(),
            dependents: Vec::new(),
            protected: Vec::new(),
            can_rollback: true,
            changes: Vec::new(),
            thread_id: thread.to_string(),
            turns: turns.clone(),
            result_changes: Vec::new(),
        };
        for assignment in self.graph.assignments.values().filter(|assignment| {
            assignment.parent_thread_id == thread && turns.contains(&assignment.turn_id)
        }) {
            let Some(node) = self.graph.nodes.get(&assignment.main_node_id) else {
                continue;
            };
            let impact = Impact {
                node_id: node.id.clone(),
                title: node.title.clone(),
                parent: node.parent.clone(),
                status: node.status,
                reason:
                    "assignment was created in a turn being removed; its binding must be retained"
                        .into(),
                author: assignment.parent_thread_id.clone(),
                fields: vec!["assignment_id".into(), "owner".into()],
            };
            if assignment.state.is_active() {
                preview.protected.push(impact);
            } else if assignment.child_thread_id.is_some() {
                preview.conflicts.push(impact);
            }
        }
        for event in selected.iter().rev() {
            let Event::Edit {
                id,
                author,
                changes,
                ..
            } = event
            else {
                continue;
            };
            preview.transaction_ids.push(id.clone());
            for change in changes.iter().rev() {
                let fields = changed_fields(change.before.as_ref(), change.after.as_ref());
                let node = change.after.as_ref().or(change.before.as_ref()).unwrap();
                let mut impact = Impact {
                    node_id: change.id.clone(),
                    title: node.title.clone(),
                    parent: node.parent.clone(),
                    status: node.status,
                    reason: "changed in a turn being removed".into(),
                    author: author.clone(),
                    fields: fields.clone(),
                };
                preview.direct.push(impact.clone());
                let current = nodes.get(&change.id);
                if current.is_some_and(|node| node.owner.as_deref() != Some(thread)) {
                    impact.reason =
                        "ownership was transferred; parent cannot undo delegated work".into();
                    preview.conflicts.push(impact.clone());
                }
                if self.protected_nodes().contains(&change.id) {
                    impact.reason =
                        "active assignment protects this node, an ancestor, or a declared input"
                            .into();
                    preview.protected.push(impact.clone());
                }
                let conflict = match (&change.before, &change.after, current) {
                    (None, Some(after), Some(current)) => !same_content(after, current),
                    (Some(_), Some(after), Some(current)) => {
                        let expected = serde_json::to_value(after).unwrap();
                        let actual = serde_json::to_value(current).unwrap();
                        fields
                            .iter()
                            .any(|field| expected.get(field) != actual.get(field))
                    }
                    _ => true,
                };
                if conflict {
                    impact.reason =
                        "overlapping later modification; cannot silently overwrite".into();
                    impact.author = self.last_author(&change.id);
                    preview.conflicts.push(impact);
                    continue;
                }
                match (&change.before, current) {
                    (None, _) => {
                        nodes.remove(&change.id);
                    }
                    (Some(before), Some(current)) => {
                        let mut value = serde_json::to_value(current).unwrap();
                        let prior = serde_json::to_value(before).unwrap();
                        for field in fields {
                            value[&field] = prior[&field].clone();
                        }
                        value["version"] = json!(current.version + 1);
                        nodes.insert(change.id.clone(), serde_json::from_value(value).unwrap());
                    }
                    _ => {}
                }
            }
        }
        let direct_ids: BTreeSet<_> = preview
            .direct
            .iter()
            .map(|impact| impact.node_id.clone())
            .collect();
        for node in nodes.values().filter(|node| !node.deleted) {
            let missing_parent = node
                .parent
                .as_ref()
                .is_some_and(|parent| !nodes.get(parent).is_some_and(|node| !node.deleted));
            if missing_parent {
                preview.conflicts.push(Impact {
                    node_id: node.id.clone(),
                    title: node.title.clone(),
                    parent: node.parent.clone(),
                    status: node.status,
                    reason: "parent would be removed but this descendant has retained work".into(),
                    author: self.last_author(&node.id),
                    fields: vec!["parent".into()],
                });
            }
            if node
                .depends_on
                .iter()
                .any(|dependency| direct_ids.contains(dependency))
                && !direct_ids.contains(&node.id)
            {
                preview.dependents.push(Impact {
                    node_id: node.id.clone(),
                    title: node.title.clone(),
                    parent: node.parent.clone(),
                    status: node.status,
                    reason: "dependency changes; result needs review, not automatic deletion"
                        .into(),
                    author: self.last_author(&node.id),
                    fields: vec!["needs_review".into()],
                });
            }
        }
        self.preview_result_rewind(&nodes, thread, &mut preview);
        for impact in &preview.dependents {
            if self.protected_nodes().contains(&impact.node_id) {
                let mut impact = impact.clone();
                impact.reason = "rewind would modify an active dependent's review state".into();
                preview.protected.push(impact);
            }
        }
        preview.can_rollback = preview.conflicts.is_empty() && preview.protected.is_empty();
        if preview.can_rollback {
            for impact in &preview.dependents {
                if let Some(node) = nodes.get_mut(&impact.node_id) {
                    node.needs_review = true;
                    node.version += 1;
                }
            }
            preview.changes = diff(&self.graph.nodes, &nodes);
        }
        preview
    }

    fn last_author(&self, node_id: &str) -> String {
        self.graph
            .events
            .iter()
            .rev()
            .find_map(|event| match event {
                Event::Edit {
                    author, changes, ..
                } if changes.iter().any(|change| change.id == node_id) => Some(author.clone()),
                _ => None,
            })
            .unwrap_or_else(|| "inherited snapshot".into())
    }

    pub fn finish_rewind(
        &mut self,
        thread: &str,
        before_turn: &str,
        preview: RewindPreview,
        conversation_only: bool,
    ) -> io::Result<()> {
        if preview.thread_id != thread || !preview.turns.contains(before_turn) {
            return Err(invalid(
                "rewind preview does not match its conversation boundary",
            ));
        }
        if preview.revision != self.graph.revision {
            return Err(invalid("task graph changed; preview rewind again"));
        }
        let preview = self.preview_rewind(thread, &preview.turns);
        if !conversation_only && !preview.can_rollback {
            return Err(invalid(
                "related graph edits require user review; cancel or rewind conversation only",
            ));
        }
        let mut candidate = self.graph.clone();
        if !conversation_only {
            for change in &preview.changes {
                if let Some(node) = &change.after {
                    candidate.nodes.insert(change.id.clone(), node.clone());
                } else if let Some(node) = candidate.nodes.get_mut(&change.id) {
                    node.deleted = true;
                    node.version += 1;
                }
            }
            for change in &preview.result_changes {
                if let Some(result) = &change.after {
                    candidate.results.insert(change.id.clone(), result.clone());
                }
            }
            candidate.macro_nodes.clear();
            candidate.macro_revision += 1;
        }
        candidate.reconciliation_required = true;
        candidate.events.push(Event::Rewind {
            id: Uuid::now_v7().to_string(),
            thread_id: thread.to_string(),
            before_turn_id: before_turn.to_string(),
            undone: if conversation_only {
                Vec::new()
            } else {
                preview.transaction_ids
            },
            changes: if conversation_only {
                Vec::new()
            } else {
                preview.changes
            },
            conversation_only,
            result_changes: if conversation_only {
                Vec::new()
            } else {
                preview.result_changes
            },
        });
        candidate.revision += 1;
        self.commit(candidate)
    }
}

fn live_node<'a>(nodes: &'a BTreeMap<String, Node>, id: &str) -> io::Result<&'a Node> {
    nodes
        .get(id)
        .filter(|node| !node.deleted)
        .ok_or_else(|| invalid(format!("live node {id} not found")))
}

fn check_version(node: &Node, expected: Option<u64>) -> io::Result<()> {
    if expected.is_some_and(|expected| node.version != expected) {
        return Err(invalid(format!(
            "node {} changed; read it before retrying",
            node.id
        )));
    }
    Ok(())
}

fn apply_operation(
    nodes: &mut BTreeMap<String, Node>,
    operation: &Operation,
    thread: &str,
) -> io::Result<()> {
    match operation {
        Operation::Result { .. } => unreachable!(),
        Operation::Add {
            id,
            title,
            parent,
            position,
        } => {
            if id.is_empty()
                || id.len() > 64
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
                || nodes.contains_key(id)
            {
                return Err(invalid(
                    "node IDs must be unique ASCII letters, digits, underscores or hyphens (1-64 characters)",
                ));
            }
            nodes.insert(
                id.clone(),
                Node {
                    id: id.clone(),
                    title: title.clone(),
                    parent: parent.clone(),
                    position: *position,
                    status: Status::Pending,
                    summary: String::new(),
                    details: String::new(),
                    result: String::new(),
                    validation: String::new(),
                    next_step: String::new(),
                    owner: Some(thread.to_string()),
                    assignment_id: None,
                    visibility: Visibility::Macro,
                    depends_on: Vec::new(),
                    related_to: Vec::new(),
                    needs_review: false,
                    deleted: false,
                    version: 1,
                },
            );
        }
        Operation::Update {
            id,
            expected_version,
            fields,
        } => {
            let node = live_node(nodes, id)?;
            check_version(node, *expected_version)?;
            let mut value = serde_json::to_value(node)?;
            for (field, new_value) in fields {
                if ![
                    "title",
                    "status",
                    "summary",
                    "details",
                    "result",
                    "validation",
                    "next_step",
                    "visibility",
                    "depends_on",
                    "related_to",
                    "needs_review",
                ]
                .contains(&field.as_str())
                {
                    return Err(invalid(format!(
                        "field {field} is not editable; use structural operations"
                    )));
                }
                value[field] = new_value.clone();
            }
            value["version"] = json!(node.version + 1);
            nodes.insert(
                id.clone(),
                serde_json::from_value(value).map_err(invalid_json)?,
            );
        }
        Operation::Move {
            id,
            expected_version,
            parent,
            position,
        } => {
            check_version(live_node(nodes, id)?, *expected_version)?;
            let node = nodes.get_mut(id).unwrap();
            if let Some(parent) = parent {
                node.parent = parent.clone();
            }
            if let Some(position) = position {
                node.position = *position;
            }
            node.version += 1;
        }
        Operation::Delete {
            id,
            expected_version,
            subtree,
        } => {
            check_version(live_node(nodes, id)?, *expected_version)?;
            let mut removed = BTreeSet::from([id.clone()]);
            loop {
                let additional: Vec<_> = nodes
                    .values()
                    .filter(|node| {
                        !node.deleted
                            && !removed.contains(&node.id)
                            && node
                                .parent
                                .as_ref()
                                .is_some_and(|parent| removed.contains(parent))
                    })
                    .map(|node| node.id.clone())
                    .collect();
                if additional.is_empty() {
                    break;
                }
                if !subtree {
                    return Err(invalid(
                        "node has children; explicitly set subtree=true or move children first",
                    ));
                }
                removed.extend(additional);
            }
            for id in removed {
                let node = nodes.get_mut(&id).unwrap();
                node.deleted = true;
                node.version += 1;
            }
        }
        Operation::Restore {
            id,
            expected_version,
        } => {
            let node = nodes
                .get_mut(id)
                .ok_or_else(|| invalid("deleted node not found"))?;
            check_version(node, *expected_version)?;
            node.deleted = false;
            node.version += 1;
        }
    }
    Ok(())
}

fn invalid_json(error: serde_json::Error) -> io::Error {
    invalid(error.to_string())
}

fn validate(nodes: &BTreeMap<String, Node>) -> io::Result<()> {
    if nodes.len() > MAX_NODES {
        return Err(invalid(
            "task graph supports at most 4096 nodes including deleted nodes",
        ));
    }
    for node in nodes.values().filter(|node| !node.deleted) {
        if node.title.trim().is_empty()
            || node.title.chars().count() > 100
            || node.title.contains(['\n', '\r'])
        {
            return Err(invalid("node title must be one line, 1-100 characters"));
        }
        if node.summary.len() > 2048
            || node.next_step.len() > 2048
            || node.details.len() > 16384
            || node.result.len() > 8192
            || node.validation.len() > 8192
        {
            return Err(invalid("node text exceeds its field limit"));
        }
        if node.depends_on.len() > 64
            || node.related_to.len() > 64
            || node.owner.as_ref().is_some_and(|owner| owner.len() > 200)
        {
            return Err(invalid("node references exceed their limit"));
        }
        let mut visited = BTreeSet::from([node.id.clone()]);
        let mut parent = node.parent.as_deref();
        while let Some(id) = parent {
            if !visited.insert(id.to_string()) {
                return Err(invalid("parent hierarchy contains a cycle"));
            }
            if visited.len() > 32 {
                return Err(invalid("task hierarchy exceeds 32 levels"));
            }
            parent = live_node(nodes, id)?.parent.as_deref();
        }
        for target in node.depends_on.iter().chain(&node.related_to) {
            if target == &node.id || !nodes.contains_key(target) {
                return Err(invalid("invalid self or missing node reference"));
            }
        }
    }
    Ok(())
}

fn same_content(first: &Node, second: &Node) -> bool {
    let mut first = first.clone();
    first.version = 0;
    let mut second = second.clone();
    second.version = 0;
    first == second
}

fn changed_fields(before: Option<&Node>, after: Option<&Node>) -> Vec<String> {
    let before = serde_json::to_value(before).unwrap();
    let after = serde_json::to_value(after).unwrap();
    let keys: BTreeSet<_> = before
        .as_object()
        .into_iter()
        .chain(after.as_object())
        .flat_map(|map| map.keys())
        .collect();
    keys.into_iter()
        .filter(|key| key.as_str() != "version" && before.get(*key) != after.get(*key))
        .cloned()
        .collect()
}

fn diff(before: &BTreeMap<String, Node>, after: &BTreeMap<String, Node>) -> Vec<Change> {
    let keys: BTreeSet<_> = before.keys().chain(after.keys()).collect();
    keys.into_iter()
        .filter(|id| before.get(*id) != after.get(*id))
        .map(|id| Change {
            id: id.clone(),
            before: before.get(id).cloned(),
            after: after.get(id).cloned(),
        })
        .collect()
}
