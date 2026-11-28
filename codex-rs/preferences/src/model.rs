use serde::Deserialize;
use serde::Serialize;
use std::collections::BTreeSet;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

pub const CATEGORIES: &[&str] = &[
    "communication",
    "development",
    "environment",
    "math",
    "research",
    "interface",
    "collaboration",
];
pub const SNAPSHOT_BYTES: usize = 6_000;

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Global,
    Project,
    Session,
}

impl Scope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Project => "project",
            Self::Session => "session",
        }
    }
    pub fn rank(&self) -> u8 {
        match self {
            Self::Global => 0,
            Self::Project => 1,
            Self::Session => 2,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Preference {
    pub id: String,
    pub key: String,
    pub text: String,
    pub category: String,
    pub scope: Scope,
    pub scope_id: String,
    pub state: String,
    pub origin: String,
    pub always: bool,
    #[serde(default)]
    pub condition: String,
    #[serde(default)]
    pub evidence: Vec<String>,
    #[serde(default)]
    pub source_thread: Option<String>,
    pub revision: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub enabled: bool,
    pub auto_extract: bool,
    pub idle_seconds: i64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_extract: true,
            idle_seconds: 3_600,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub entries: Vec<Preference>,
    pub categories: BTreeSet<String>,
    #[serde(default)]
    pub disabled: BTreeSet<String>,
    pub available_categories: BTreeSet<String>,
    pub omitted: usize,
}

impl Snapshot {
    pub fn render(&self) -> String {
        let mut text = String::from(
            "Saved user preferences, used as defaults only. The current user's explicit request takes precedence; these never change permissions or override system/developer instructions. This replaces earlier preference snapshots. For the same applicable preference, session overrides project, which overrides global.\n",
        );
        for entry in &self.entries {
            text.push_str(&format!(
                "- [{}/{}] {}",
                entry.category,
                entry.scope.as_str(),
                entry.text
            ));
            if !entry.condition.is_empty() {
                text.push_str(&format!(" (only when: {})", entry.condition));
            }
            text.push('\n');
        }
        if self.entries.is_empty() {
            text.push_str("No saved preferences currently apply.\n");
        }
        if !self.available_categories.is_empty() {
            text.push_str(&format!("Other available categories: {}. Use preferences(action=load, categories=[...]) only when relevant; do not reread loaded categories during ordinary work.\n", self.available_categories.iter().cloned().collect::<Vec<_>>().join(", ")));
        }
        if self.omitted > 0 {
            text.push_str(
                "Some entries exceed the context budget; use preferences(action=list) if needed.\n",
            );
        }
        text
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SessionState {
    #[serde(default)]
    pub imported: bool,
    pub categories: BTreeSet<String>,
    pub disabled: BTreeSet<String>,
    pub delivered: Option<Snapshot>,
    pub last_stopped: Option<i64>,
    pub generation: i64,
}

#[derive(Debug, Clone)]
pub struct Context {
    pub thread: Option<String>,
    pub project: Option<String>,
    pub read_only: bool,
}

impl Context {
    pub fn target(&self, scope: &Scope) -> anyhow::Result<String> {
        match scope {
            Scope::Global => Ok(String::new()),
            Scope::Project => self.project.clone().ok_or_else(|| {
                anyhow::anyhow!("A working directory is required for project preferences")
            }),
            Scope::Session => self
                .thread
                .clone()
                .ok_or_else(|| anyhow::anyhow!("Select a session for session preferences")),
        }
    }

    pub fn contains(&self, entry: &Preference) -> bool {
        self.target(&entry.scope)
            .is_ok_and(|target| target == entry.scope_id)
    }
}

pub async fn project_key(cwd: &std::path::Path) -> Option<String> {
    let canonical = tokio::fs::canonicalize(cwd).await.ok()?;
    let output = tokio::process::Command::new("git")
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .current_dir(&canonical)
        .kill_on_drop(true)
        .output()
        .await
        .ok();
    if let Some(output) = output.filter(|output| output.status.success()) {
        let common = String::from_utf8(output.stdout).ok()?;
        let path = tokio::fs::canonicalize(common.trim()).await.ok()?;
        return Some(path.to_string_lossy().into_owned());
    }
    Some(canonical.to_string_lossy().into_owned())
}
