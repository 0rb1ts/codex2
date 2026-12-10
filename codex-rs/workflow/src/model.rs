use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeMap;

pub(crate) const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const MAX_BLUEPRINT_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_NODES: usize = 10_000;
pub(crate) const MAX_EDGES: usize = 50_000;
pub(crate) const MAX_WORKSPACES: usize = 1_000;
pub(crate) const MAX_OPERATIONS: usize = 1_000;
pub(crate) const MAX_EVENT_BYTES: usize = 32 * 1024;
pub(crate) const MAX_EVENT_PAGE_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct Error {
    pub code: String,
    pub message: String,
    pub details: Value,
}

impl Error {
    pub(crate) fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: Value::Null,
        }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    pub(crate) fn storage(error: impl std::fmt::Display) -> Self {
        Self::new("storage", error.to_string())
    }

    pub(crate) fn conflict(revision: i64, conflicts: Vec<Value>) -> Self {
        Self {
            code: "conflict".into(),
            message: "The observed fields have changed".into(),
            details: json!({"current_revision":revision,"conflicts":conflicts}),
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for Error {}

impl From<sqlx::Error> for Error {
    fn from(error: sqlx::Error) -> Self {
        Self::storage(error)
    }
}

impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::invalid(error.to_string())
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    Sessions {
        #[serde(default)]
        after: Option<String>,
        #[serde(default = "default_limit")]
        limit: usize,
    },
    List {
        project: String,
    },
    Create {
        project: String,
        title: String,
        #[serde(default)]
        goal: String,
    },
    Read {
        id: String,
    },
    Apply {
        id: String,
        base_revision: i64,
        operations: Vec<Operation>,
    },
    Publish {
        id: String,
        base_revision: i64,
    },
    Undo {
        id: String,
        base_revision: i64,
    },
    Events {
        id: String,
        after: i64,
        #[serde(default = "default_limit")]
        limit: usize,
    },
    Bind {
        thread_id: String,
        id: String,
        #[serde(default)]
        role: AgentRole,
    },
    Binding {
        thread_id: String,
    },
    Bindings {
        thread_ids: Vec<String>,
    },
    Designers {
        id: String,
        #[serde(default)]
        role: AgentRole,
    },
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRole {
    #[default]
    Designer,
    Supervisor,
}

impl AgentRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Designer => "designer",
            Self::Supervisor => "supervisor",
        }
    }
}

fn default_limit() -> usize {
    100
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Operation {
    AddNode {
        node: Value,
    },
    UpdateNode {
        id: String,
        fields: BTreeMap<String, Value>,
    },
    DeleteNode {
        id: String,
    },
    AddEdge {
        from: String,
        to: String,
    },
    DeleteEdge {
        from: String,
        to: String,
    },
    PutWorkspace {
        workspace: Value,
    },
    DeleteWorkspace {
        id: String,
    },
    UpdateBlueprint {
        fields: BTreeMap<String, Value>,
    },
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Definition {
    pub title: String,
    pub goal: String,
    pub nodes: Vec<Node>,
    pub workspaces: Vec<Workspace>,
    pub edges: Vec<Edge>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Node {
    pub id: String,
    pub kind: NodeKind,
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub acceptance: String,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub position: Position,
    #[serde(default = "empty_object")]
    pub agent: Value,
}

fn empty_object() -> Value {
    json!({})
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum NodeKind {
    Task,
    Gate,
    Group,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Position {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Workspace {
    pub id: String,
    pub title: String,
    pub kind: WorkspaceKind,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkspaceKind {
    ReadOnly,
    Worktree,
    Directory,
    Shared,
    Existing,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Edge {
    pub from: String,
    pub to: String,
}

pub(crate) fn text(value: &str, field: &str, max: usize, required: bool) -> Result<(), Error> {
    if value.len() > max || value.contains('\0') || (required && value.trim().is_empty()) {
        return Err(Error::invalid(format!(
            "Invalid {field}: maximum {max} bytes"
        )));
    }
    Ok(())
}

pub(crate) fn short_id(value: &str) -> Result<(), Error> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(Error::invalid(
            "IDs must contain 1..64 ASCII letters, digits, underscores or hyphens",
        ));
    }
    Ok(())
}

pub(crate) fn new_id(prefix: &str) -> String {
    let identity = uuid::Uuid::now_v7().simple().to_string();
    format!("{prefix}_{}", &identity[16..])
}
