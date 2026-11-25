use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Pending,
    InProgress,
    Blocked,
    Done,
    Failed,
    Cancelled,
    Skipped,
    Deprecated,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub parent: Option<String>,
    pub position: i64,
    pub title: String,
    pub status: Status,
    pub summary: String,
    pub details: String,
    pub result: String,
    pub validation: String,
    pub next_step: String,
    pub owner: Option<String>,
    #[serde(default)]
    pub assignment_id: Option<String>,
    #[serde(default)]
    pub visibility: Visibility,
    pub depends_on: Vec<String>,
    pub related_to: Vec<String>,
    pub needs_review: bool,
    pub deleted: bool,
    pub version: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ApplyArguments {
    #[schemars(length(min = 1, max = 64))]
    pub operations: Vec<Operation>,
}

#[derive(Clone, Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Result {
        action: ResultOperation,
    },
    Add {
        id: String,
        title: String,
        parent: Option<String>,
        #[serde(default)]
        position: i64,
    },
    Update {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
        #[schemars(
            description = "Editable fields: title, status, summary, details, result, validation, next_step, visibility, depends_on, related_to, needs_review."
        )]
        fields: BTreeMap<String, Value>,
    },
    Move {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            with = "serde_with::rust::double_option"
        )]
        #[schemars(
            with = "Option<String>",
            description = "Omit to keep the current parent; use null to move to the root."
        )]
        parent: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(description = "Optional sort position. Omit to keep the current position.")]
        position: Option<i64>,
    },
    Delete {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
        #[serde(default)]
        subtree: bool,
    },
    Restore {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
    },
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Visibility {
    #[default]
    Macro,
    Micro,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionState {
    Starting,
    Running,
    Waiting,
    Suspended,
    Completed,
    Failed,
    Cancelled,
}

impl ExecutionState {
    pub fn is_active(self) -> bool {
        matches!(
            self,
            Self::Starting | Self::Running | Self::Waiting | Self::Suspended
        )
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TaskContract {
    pub objective: String,
    pub acceptance: String,
    pub inputs: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Assignment {
    pub id: String,
    pub parent_thread_id: String,
    pub child_thread_id: Option<String>,
    pub main_node_id: String,
    pub turn_id: String,
    pub operation_id: String,
    pub expected_node_version: u64,
    pub execution_epoch: u64,
    pub state: ExecutionState,
    pub contract: TaskContract,
    pub transferred_nodes: Vec<String>,
    #[serde(default)]
    pub input_state: SpawnInputState,
    #[serde(default)]
    pub active_turn_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SpawnInputState {
    #[default]
    NotSubmitted,
    Submitting,
    Accepted,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnNode {
    pub id: String,
    pub expected_version: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadBinding {
    pub graph_id: String,
    pub thread_id: String,
    pub parent_thread_id: Option<String>,
    pub assignment_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OwnershipEvent {
    pub assignment_id: String,
    pub execution_epoch: u64,
    pub state: ExecutionState,
    pub changes: Vec<Change>,
    #[serde(default)]
    pub result_changes: Vec<ResultChange>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Change {
    pub id: String,
    pub before: Option<Node>,
    pub after: Option<Node>,
}

#[derive(
    Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize, schemars::JsonSchema,
)]
#[serde(deny_unknown_fields)]
pub struct WorkKey {
    pub task_scope: String,
    pub canonical_source_id: String,
    pub source_revision: String,
    pub processing_spec_revision: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct BodyRef {
    pub sha256: String,
    pub bytes: usize,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ResultRef {
    pub id: String,
    pub version: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct WorkResult {
    pub id: String,
    pub node_id: String,
    pub owner_thread_id: String,
    pub key: WorkKey,
    pub title: String,
    pub summary: String,
    pub status: Status,
    pub validation: String,
    pub needs_review: bool,
    pub sections: BTreeMap<String, BodyRef>,
    pub references: Vec<ResultRef>,
    pub published_version: Option<u64>,
    pub deleted: bool,
    pub version: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResultOperation {
    Create {
        id: String,
        node_id: String,
        key: WorkKey,
        title: String,
    },
    Update {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
        #[schemars(
            description = "Editable fields: title, summary, status, validation, needs_review, references."
        )]
        fields: BTreeMap<String, Value>,
    },
    SectionPut {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
        section_id: String,
        text: String,
    },
    SectionRemove {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
        section_id: String,
    },
    Move {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
        node_id: String,
    },
    Delete {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
    },
    Restore {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
    },
    Publish {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(skip)]
        expected_version: Option<u64>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ResultChange {
    pub id: String,
    pub before: Option<WorkResult>,
    pub after: Option<WorkResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    Edit {
        id: String,
        thread_id: String,
        turn_id: Option<String>,
        call_id: String,
        author: String,
        operations: Vec<Operation>,
        changes: Vec<Change>,
        #[serde(default)]
        result_changes: Vec<ResultChange>,
        #[serde(default)]
        arguments_hash: Option<String>,
    },
    Rewind {
        id: String,
        thread_id: String,
        before_turn_id: String,
        undone: Vec<String>,
        changes: Vec<Change>,
        #[serde(default)]
        result_changes: Vec<ResultChange>,
        conversation_only: bool,
    },
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Graph {
    pub revision: u64,
    pub enabled: bool,
    pub configured: bool,
    pub nodes: BTreeMap<String, Node>,
    pub events: Vec<Event>,
    pub focus: BTreeMap<String, String>,
    pub forked_from: Option<String>,
    pub reconciliation_required: bool,
    #[serde(default)]
    pub root_thread_id: Option<String>,
    #[serde(default)]
    pub assignments: BTreeMap<String, Assignment>,
    #[serde(default)]
    pub ownership_events: Vec<OwnershipEvent>,
    #[serde(default)]
    pub macro_revision: u64,
    #[serde(default)]
    pub macro_nodes: Vec<MacroNode>,
    #[serde(default)]
    pub results: BTreeMap<String, WorkResult>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct MacroNode {
    pub id: String,
    pub parent: Option<String>,
    pub title: String,
    pub summary: String,
    pub status: Status,
    pub needs_review: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Impact {
    pub node_id: String,
    pub title: String,
    pub parent: Option<String>,
    pub status: Status,
    pub reason: String,
    pub author: String,
    pub fields: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RewindPreview {
    pub revision: u64,
    pub transaction_ids: Vec<String>,
    pub direct: Vec<Impact>,
    pub conflicts: Vec<Impact>,
    pub dependents: Vec<Impact>,
    pub protected: Vec<Impact>,
    pub can_rollback: bool,
    #[serde(skip)]
    pub changes: Vec<Change>,
    #[serde(skip)]
    pub(crate) thread_id: String,
    #[serde(skip)]
    pub(crate) turns: std::collections::BTreeSet<String>,
    #[serde(skip)]
    pub(crate) result_changes: Vec<ResultChange>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Overview {
    pub revision: u64,
    pub enabled: bool,
    pub reconciliation_required: bool,
    pub focus: Option<String>,
    pub total_nodes: usize,
    pub omitted_nodes: usize,
    pub nodes: Vec<NodeSummary>,
}

#[derive(Clone, Debug, Serialize)]
pub struct NodeSummary {
    pub id: String,
    pub parent: Option<String>,
    pub title: String,
    pub status: Status,
    pub version: u64,
    pub needs_review: bool,
    pub child_count: usize,
}
