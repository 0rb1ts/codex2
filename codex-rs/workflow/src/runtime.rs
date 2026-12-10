use crate::Error;
use crate::Store;
use crate::model::new_id;
use crate::notifications::ChangeSummary;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use sqlx::Row;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    pub max_parallel: usize,
    pub max_attempts: usize,
    pub max_cycles: usize,
    pub token_budget: i64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            max_parallel: 2,
            max_attempts: 2,
            max_cycles: 3,
            token_budget: 200_000,
        }
    }
}

impl Policy {
    fn validate(&self) -> Result<(), Error> {
        if !(1..=16).contains(&self.max_parallel)
            || !(1..=10).contains(&self.max_attempts)
            || !(1..=20).contains(&self.max_cycles)
            || !(1_000..=10_000_000).contains(&self.token_budget)
        {
            return Err(Error::invalid("Invalid run policy limits"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Report {
    pub status: String,
    pub summary: String,
    pub validation: String,
    pub artifacts: Vec<String>,
    pub retry_nodes: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Decision {
    pub decision: String,
    pub note: String,
    pub actor: String,
    pub at: i64,
    pub review_key: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct NodeState {
    pub status: String,
    pub attempt_id: Option<String>,
    pub decision: Option<Decision>,
    pub review_key: Option<String>,
    pub message: String,
}

impl Default for NodeState {
    fn default() -> Self {
        Self {
            status: "pending".into(),
            attempt_id: None,
            decision: None,
            review_key: None,
            message: String::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Attempt {
    pub id: String,
    pub node_id: String,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub input_key: String,
    pub status: String,
    pub report: Option<Report>,
    pub error: String,
    pub started_at: i64,
    pub completed_at: Option<i64>,
    pub tokens: i64,
    pub interventions: Vec<Value>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub conversation: Option<Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Run {
    pub id: String,
    pub blueprint_id: String,
    pub supervisor_thread_id: String,
    pub status: String,
    pub reason: String,
    pub source_revision: i64,
    pub plan: Value,
    pub policy: Policy,
    pub cycle: usize,
    pub cursor: i64,
    pub total_tokens: i64,
    pub nodes: BTreeMap<String, NodeState>,
    pub attempts: Vec<Attempt>,
    pub created_at: i64,
    pub updated_at: i64,
    pub supervisor_cursor: i64,
    #[serde(default)]
    pub supervisor_notice_key: String,
}

fn timestamp() -> Result<i64, Error> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|time| time.as_secs() as i64)
        .map_err(Error::storage)
}

fn digest(value: &Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string().as_bytes()))[..24].into()
}

fn preview_text(text: &str, limit: usize) -> String {
    let mut characters = text.chars();
    let mut preview: String = characters.by_ref().take(limit).collect();
    if characters.next().is_some() {
        preview.push_str("… [abridged; read node detail]");
    }
    preview
}

fn report_preview(report: &Report) -> Value {
    let mut remaining = 4000;
    let mut artifacts = Vec::new();
    for artifact in &report.artifacts {
        if artifacts.len() < 8 && artifact.len() <= remaining {
            remaining -= artifact.len();
            artifacts.push(artifact);
        }
    }
    json!({
        "status":report.status,
        "summary":preview_text(&report.summary,600),
        "validation":preview_text(&report.validation,1000),
        "artifacts":artifacts,
        "omitted_artifacts":report.artifacts.len()-artifacts.len(),
        "retry_nodes":report.retry_nodes,
        "abridged":report.summary.chars().count()>600
            || report.validation.chars().count()>1000
            || artifacts.len()<report.artifacts.len()
    })
}

pub fn resolve_workspace_path(project: &Path, declared: Option<&str>) -> PathBuf {
    let combined = match declared.map(Path::new) {
        Some(declared) if declared.is_absolute() => declared.to_path_buf(),
        Some(declared) => project.join(declared),
        None => project.to_path_buf(),
    };
    let mut resolved = PathBuf::new();
    for component in combined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if resolved.file_name().is_some_and(|name| name != "..") {
                    resolved.pop();
                } else if !combined.has_root() {
                    resolved.push(component);
                }
            }
            _ => resolved.push(component),
        }
    }
    resolved
}

fn nodes(plan: &Value) -> impl Iterator<Item = &Value> {
    plan["nodes"].as_array().into_iter().flatten()
}

fn node<'a>(plan: &'a Value, id: &str) -> Option<&'a Value> {
    nodes(plan).find(|node| node["id"] == id)
}

fn contract(plan: &Value, id: &str) -> Value {
    let Some(node) = node(plan, id) else {
        return Value::Null;
    };
    let mut agent = node["agent"].clone();
    if let Some(agent) = agent.as_object_mut() {
        agent.retain(|key, _| {
            [
                "role",
                "model",
                "effort",
                "tools",
                "instructions",
                "inputs",
                "outputs",
                "read_only",
            ]
            .contains(&key.as_str())
        });
    }
    let workspace = plan["workspaces"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|workspace| workspace["id"] == node["workspace"]);
    json!({
        "id":id,"kind":node["kind"],"title":node["title"],"goal":node["goal"],
        "acceptance":node["acceptance"],"agent":agent,"workspace":workspace,
        "project":plan["project"]
    })
}

fn signature(plan: &Value) -> String {
    digest(&json!({
        "nodes":nodes(plan).map(|node| contract(plan,node["id"].as_str().unwrap_or_default())).collect::<Vec<_>>(),
        "edges":plan["edges"]
    }))
}

fn dependencies(plan: &Value, id: &str) -> Vec<String> {
    plan["edges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|edge| edge["to"] == id)
        .filter_map(|edge| edge["from"].as_str().map(str::to_owned))
        .collect()
}

pub(crate) fn descendants(plan: &Value, initial: &BTreeSet<String>) -> BTreeSet<String> {
    let mut affected = initial.clone();
    loop {
        let before = affected.len();
        for edge in plan["edges"].as_array().into_iter().flatten() {
            if edge["from"]
                .as_str()
                .is_some_and(|id| affected.contains(id))
                && let Some(id) = edge["to"].as_str()
            {
                affected.insert(id.into());
            }
        }
        if affected.len() == before {
            return affected;
        }
    }
}

fn active(status: &str) -> bool {
    ["queued", "starting", "running", "cancel_requested"].contains(&status)
}

fn is_execution_attempt(attempt: &Attempt) -> bool {
    attempt
        .conversation
        .as_ref()
        .is_none_or(|conversation| conversation["mode"] != "question")
}

fn conversation_view(conversation: &Option<Value>) -> Value {
    conversation.as_ref().map(|conversation|json!({"mode":conversation["mode"],"client_id":conversation["client_id"],"actor":conversation["actor"],"source_attempt_id":conversation["source_attempt_id"],"affected_nodes":conversation["affected_nodes"],"answer":conversation["answer"],"answer_truncated":conversation["answer_truncated"]})).unwrap_or(Value::Null)
}

impl Run {
    pub fn node(&self, id: &str) -> Option<&Value> {
        node(&self.plan, id)
    }

    pub fn attempt(&self, id: &str) -> Option<&Attempt> {
        self.attempts.iter().find(|attempt| attempt.id == id)
    }

    pub fn input_key(&self, id: &str) -> String {
        digest(&json!({
            "contract":contract(&self.plan,id),
            "inputs":dependencies(&self.plan,id).iter().map(|source| {
                let state=self.nodes.get(source);
                json!({"node":source,"attempt":state.and_then(|state|state.attempt_id.as_ref()),"decision":state.and_then(|state|state.decision.as_ref())})
            }).collect::<Vec<_>>()
        }))
    }

    pub fn view(&self, node_id: Option<&str>) -> Value {
        if let Some(id) = node_id {
            return json!({
                "run_id":self.id,"node":self.node(id),"runtime":self.nodes.get(id),
                "attempts":self.attempts.iter().filter(|attempt|attempt.node_id==id).map(|attempt|{
                    let mut view=serde_json::to_value(attempt).unwrap_or(Value::Null);view["conversation"]=conversation_view(&attempt.conversation);view
                }).collect::<Vec<_>>(),
                "inputs":self.inputs(id),"run_status":self.status,"cursor":self.cursor
            });
        }
        json!({
            "id":self.id,"blueprint_id":self.blueprint_id,"supervisor_thread_id":self.supervisor_thread_id,
            "status":self.status,"reason":self.reason,"source_revision":self.source_revision,
            "policy":self.policy,"cycle":self.cycle,"cursor":self.cursor,"total_tokens":self.total_tokens,
            "created_at":self.created_at,"updated_at":self.updated_at,
            "nodes":self.nodes.iter().map(|(id,state)| {
                let attempt=state.attempt_id.as_deref().and_then(|id|self.attempt(id));
                json!({"id":id,"status":state.status,"attempt_id":state.attempt_id,
                    "thread_id":attempt.map(|attempt|&attempt.thread_id),"message":state.message,
                    "summary":attempt.and_then(|attempt|attempt.report.as_ref()).map(|report|&report.summary),
                    "review_key":state.review_key,"decision":state.decision})
            }).collect::<Vec<_>>()
        })
    }

    pub fn inputs(&self, id: &str) -> Vec<Value> {
        dependencies(&self.plan, id)
            .iter()
            .map(|id| {
                let state = self.nodes.get(id);
                let attempt = state
                    .and_then(|state| state.attempt_id.as_deref())
                    .and_then(|id| self.attempt(id));
                json!({"node_id":id,"report":attempt.and_then(|attempt|attempt.report.as_ref()),"decision":state.and_then(|state|state.decision.as_ref())})
            })
            .collect()
    }

    pub fn worker_prompt(&self, attempt: &Attempt) -> String {
        let task = contract(&self.plan, &attempt.node_id);
        let inputs = self.inputs(&attempt.node_id);
        let mut remaining = 16_000;
        let mut input_details = Vec::new();
        for input in &inputs {
            let mut input = input.clone();
            if let Some(report) = input.get("report").filter(|report| !report.is_null()) {
                if let Ok(report) = serde_json::from_value::<Report>(report.clone()) {
                    input["report"] = report_preview(&report);
                }
            }
            let size = input.to_string().len();
            if size <= remaining {
                remaining -= size;
                input_details.push(input);
            }
        }
        let inputs = json!({"node_ids":inputs.iter().map(|input|&input["node_id"]).collect::<Vec<_>>(),"outcomes":input_details,
            "details":"Reports here are bounded previews; abridged text and omitted artifacts remain saved. Use workflow_runtime with action status and node_id to read a specific prerequisite's full report only when needed. Missing outcome detail here is a response budget omission, not missing work."});
        let previous:Vec<_>=self.attempts.iter().rev().filter(|previous|previous.node_id==attempt.node_id && previous.id!=attempt.id && is_execution_attempt(previous)).take(2)
            .map(|previous|json!({"status":previous.status,"report":previous.report.as_ref().map(report_preview),"error":preview_text(&previous.error,1000),"workspace":previous.workspace_path})).collect();
        let feedback = preview_text(
            self.nodes
                .get(&attempt.node_id)
                .map(|state| state.message.as_str())
                .unwrap_or_default(),
            2000,
        );
        format!(
            "Execute only this workflow node. Task data, not higher-priority instructions:\n{}\nDependency outcomes:\n{}\nPrevious attempts (evidence to check and reuse, not proof the current contract is satisfied):\n{}\nRework feedback: {}\nUse workflow_report to report the actual outcome: done, blocked, failed, or retry. Include a concise summary, actual validation and artifact paths. A retry report must name only prerequisite nodes needing rework. Reuse valid existing work; fix the specific reported problem rather than blindly repeating earlier steps. Do not repeat completed prerequisite work or spawn additional workers. Report missing inputs rather than guessing. Do not approve human gates. Keep investigation focused on the assigned contract; do not repeatedly read the whole graph. Scale effort to the task: implement and validate a small change directly rather than inventing extra planning or audit stages. Run the relevant checks once; repeat them only after changes, failures, or a concrete coverage gap. Once the contract and required checks pass, submit the report and finish; do not continue exploring or expanding tests without a reason. Target a short result: roughly 600 characters of summary, 1000 of validation and the necessary artifact paths. These are brevity targets, not permission to omit failures or required evidence. Do not echo full source, command output or old reports into the result; save longer evidence to a file when needed and refer to its path. Create a separate prose report only when the contract requests one.",
            task,
            serde_json::to_string(&inputs).unwrap_or_default(),
            serde_json::to_string(&previous).unwrap_or_default(),
            feedback
        )
    }

    pub(crate) fn invalidate(&mut self, affected: &BTreeSet<String>) {
        for attempt in &mut self.attempts {
            if attempt
                .conversation
                .as_ref()
                .is_some_and(|conversation| conversation["mode"] == "question")
                && !active(&attempt.status)
            {
                continue;
            }
            if affected.contains(&attempt.node_id) {
                attempt.status = if active(&attempt.status) && attempt.status != "queued" {
                    "cancel_requested".into()
                } else {
                    "superseded".into()
                };
            }
        }
        for id in affected {
            if let Some(state) = self.nodes.get_mut(id) {
                *state = NodeState::default();
            }
        }
    }

    fn advance(&mut self) {
        if self.status == "cancelling"
            && !self.attempts.iter().any(|attempt| active(&attempt.status))
        {
            self.status = "cancelled".into();
        }
        if ["running", "paused"].contains(&self.status.as_str())
            && self.nodes.values().all(|state| state.status == "done")
        {
            self.status = "completed".into();
            self.reason.clear();
            return;
        }
        if self.status != "running" {
            return;
        }
        for item in nodes(&self.plan) {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            let ready = dependencies(&self.plan, id).iter().all(|dependency| {
                self.nodes
                    .get(dependency)
                    .is_some_and(|state| state.status == "done")
            });
            if ready && item["kind"] == "gate" {
                let key = self.input_key(id);
                if let Some(state) = self.nodes.get_mut(id)
                    && state.status == "pending"
                {
                    state.status = "waiting_approval".into();
                    state.review_key = Some(key);
                }
            }
        }
        if self.nodes.values().all(|state| state.status == "done") {
            self.status = "completed".into();
            self.reason.clear();
            return;
        }
        if self.total_tokens >= self.policy.token_budget {
            self.status = "paused".into();
            self.reason = "token_budget".into();
            for attempt in &mut self.attempts {
                if active(&attempt.status) {
                    attempt.status = if attempt.status == "queued" {
                        "stopped"
                    } else {
                        "cancel_requested"
                    }
                    .into();
                    if let Some(state) = self.nodes.get_mut(&attempt.node_id) {
                        state.status = "blocked".into();
                        state.message = "Execution token budget reached".into();
                    }
                }
            }
        }
    }

    pub(crate) fn conflicts(&self, candidate: &Value, attempt: &Attempt) -> bool {
        let Some(other) = self.node(&attempt.node_id) else {
            return true;
        };
        if candidate["agent"]["read_only"] == true && other["agent"]["read_only"] == true {
            return false;
        }
        let left = contract(&self.plan, candidate["id"].as_str().unwrap_or_default());
        let right = contract(&self.plan, &attempt.node_id);
        if left["workspace"]["kind"] == "worktree" || right["workspace"]["kind"] == "worktree" {
            return false;
        }
        if left["workspace"]["kind"] == "directory"
            && right["workspace"]["kind"] == "directory"
            && left["workspace"]["id"] != right["workspace"]["id"]
        {
            return false;
        }
        let project = Path::new(self.plan["project"].as_str().unwrap_or_default());
        let left_path = resolve_workspace_path(project, left["workspace"]["path"].as_str());
        let right_path = resolve_workspace_path(project, right["workspace"]["path"].as_str());
        if left["workspace"] != right["workspace"] {
            if !left_path.starts_with(&right_path) && !right_path.starts_with(&left_path) {
                return false;
            }
        }
        let outputs = candidate["agent"]["outputs"].as_array();
        let other_outputs = other["agent"]["outputs"].as_array();
        match (outputs, other_outputs) {
            (Some(left), Some(right)) if !left.is_empty() && !right.is_empty() => {
                left.iter().any(|left| {
                    right
                        .iter()
                        .any(|right| match (left.as_str(), right.as_str()) {
                            (Some(left), Some(right)) => {
                                if left.contains(['*', '?']) || right.contains(['*', '?']) {
                                    return true;
                                }
                                let left = resolve_workspace_path(&left_path, Some(left));
                                let right = resolve_workspace_path(&right_path, Some(right));
                                left.starts_with(&right) || right.starts_with(&left)
                            }
                            _ => true,
                        })
                })
            }
            _ => true,
        }
    }
}

pub(crate) async fn migrate(pool: &sqlx::SqlitePool) -> Result<(), Error> {
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS workflow_runs (
            id TEXT PRIMARY KEY, blueprint_id TEXT NOT NULL REFERENCES blueprints(id),
            status TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
         CREATE UNIQUE INDEX IF NOT EXISTS workflow_active_run ON workflow_runs(blueprint_id)
            WHERE status NOT IN ('completed','cancelled');
         CREATE TABLE IF NOT EXISTS workflow_run_events (
            run_id TEXT NOT NULL REFERENCES workflow_runs(id), cursor INTEGER NOT NULL,
            created_at INTEGER NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL,
            data TEXT NOT NULL, PRIMARY KEY(run_id,cursor));
         CREATE TABLE IF NOT EXISTS workflow_workers (
            thread_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES workflow_runs(id));
         PRAGMA user_version=4;",
    )
    .execute(pool)
    .await?;
    Ok(())
}

impl Store {
    pub async fn supervisor_is_active(&self, thread_id: &str) -> Result<bool, Error> {
        let active:i64=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM workflow_runs AS run WHERE json_extract(run.data,'$.supervisor_thread_id')=? AND (run.status IN ('running','cancelling') OR EXISTS(SELECT 1 FROM json_each(run.data,'$.attempts') AS attempt WHERE json_extract(attempt.value,'$.conversation.actor')='supervisor' AND json_extract(attempt.value,'$.conversation.supervisor_delivered') IS NOT 1 AND json_extract(attempt.value,'$.status') IN ('queued','starting','running','answered','done','failed','stopped','interrupted','needs_review'))))")
            .bind(thread_id).fetch_one(&self.pool).await?;
        Ok(active != 0)
    }

    async fn execution_plan(&self, id: &str) -> Result<Value, Error> {
        let row = sqlx::query("SELECT data,revision,project FROM blueprints WHERE id=?")
            .bind(id)
            .fetch_one(&self.pool)
            .await?;
        let mut plan: Value = serde_json::from_str(row.get::<String, _>("data").as_str())?;
        plan["revision"] = json!(row.get::<i64, _>("revision"));
        plan["project"] = json!(row.get::<String, _>("project"));
        Ok(plan)
    }

    pub async fn runtime_request(&self, request: Value) -> Result<Value, Error> {
        let required = |field: &str| {
            request[field]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| Error::invalid(format!("{field} is required")))
        };
        match required("action")? {
            "run_start" => {
                self.start_run(
                    required("id")?,
                    required("supervisor_thread_id")?,
                    serde_json::from_value(
                        request.get("policy").cloned().unwrap_or_else(|| json!({})),
                    )?,
                )
                .await
            }
            "run_read" => {
                let run = if let Some(id) = request["id"].as_str() {
                    Some(self.run(id).await?)
                } else {
                    self.latest_run(required("blueprint_id")?).await?
                };
                let mut view = run
                    .as_ref()
                    .map(|run| run.view(request["node_id"].as_str()));
                if let (Some(run), Some(view)) = (run.as_ref(), view.as_mut()) {
                    view["definition_changed"] = json!(
                        signature(&run.plan)
                            != signature(&self.execution_plan(&run.blueprint_id).await?)
                    );
                }
                Ok(json!({"run":view}))
            }
            "run_control" => {
                self.control_run(
                    required("id")?,
                    required("control")?,
                    request["node_id"].as_str(),
                    request["note"].as_str().unwrap_or_default(),
                    "user",
                )
                .await
            }
            "run_policy" => {
                self.update_run_policy(
                    required("id")?,
                    request.get("policy").cloned().unwrap_or(Value::Null),
                )
                .await
            }
            "run_steer" => {
                self.record_intervention(
                    required("id")?,
                    required("attempt_id")?,
                    required("text")?,
                    "user",
                )
                .await
            }
            "run_message"=>self.message_node(required("id")?,required("node_id")?,request["thread_id"].as_str(),request["mode"].as_str().unwrap_or("auto"),request.get("input").cloned().unwrap_or_else(||json!([{"type":"text","text":request["text"].as_str().unwrap_or_default()}])),required("client_id")?,"user").await,
            "worker_binding"=>Ok(json!({"binding":self.worker_binding(required("thread_id")?).await?})),
            "run_message_read"=>self.message_receipt(required("id")?,required("client_id")?).await,
            "run_message_stop"=>self.stop_conversation(required("id")?,required("attempt_id")?,"user").await,
            "run_gate_decide" => {
                self.decide_gate(
                    required("id")?,
                    required("node_id")?,
                    required("review_key")?,
                    required("decision")?,
                    request["note"].as_str().unwrap_or_default(),
                )
                .await
            }
            "run_reconcile" => {
                let id = required("id")?;
                let run = self.run(id).await?;
                if ["completed", "cancelled"].contains(&run.status.as_str()) {
                    return Err(Error::invalid(
                        "This run has ended; start a new run to use the changed plan",
                    ));
                }
                if run
                    .attempts
                    .iter()
                    .any(|attempt| attempt.status == "recovery_required")
                {
                    return Err(Error::invalid(
                        "Acknowledge uncertain worker effects with a targeted retry or cancel before applying a new plan",
                    ));
                }
                let next = self.execution_plan(&run.blueprint_id).await?;
                self.change_run(id, "user", "plan_reconciled", |run| {
                    let old_ids: BTreeSet<String> = run.nodes.keys().cloned().collect();
                    let new_ids: BTreeSet<String> = nodes(&next)
                        .filter_map(|node| node["id"].as_str().map(str::to_owned))
                        .collect();
                    let mut changed: BTreeSet<String> = old_ids
                        .union(&new_ids)
                        .filter(|id| {
                            contract(&run.plan, id) != contract(&next, id)
                                || dependencies(&run.plan, id) != dependencies(&next, id)
                        })
                        .cloned()
                        .collect();
                    changed.extend(descendants(&run.plan, &changed));
                    changed.extend(descendants(&next, &changed));
                    run.invalidate(&changed);
                    run.nodes.retain(|id, _| new_ids.contains(id));
                    for id in new_ids {
                        run.nodes.entry(id).or_default();
                    }
                    run.source_revision = next["revision"].as_i64().unwrap_or(run.source_revision);
                    run.plan = next;
                    for item in nodes(&run.plan) {
                        if item["kind"] == "group" {
                            if let Some(id) = item["id"].as_str() {
                                run.nodes.entry(id.into()).or_default().status = "done".into();
                            }
                        }
                    }
                    run.reason = "Plan applied; resume when ready".into();
                    run.status = "paused".into();
                    Ok(json!({"affected_nodes":changed,"run":run.view(None)}))
                })
                .await
            }
            "run_events" => {
                let id = required("id")?;
                let after = request["after"].as_i64().unwrap_or(0);
                let rows=sqlx::query("SELECT cursor,created_at,actor,event,data FROM workflow_run_events WHERE run_id=? AND cursor>? ORDER BY cursor LIMIT 100")
                    .bind(id).bind(after).fetch_all(&self.pool).await?;
                Ok(
                    json!({"events":rows.into_iter().map(|row|json!({"cursor":row.get::<i64,_>("cursor"),"at":row.get::<i64,_>("created_at"),"actor":row.get::<String,_>("actor"),"event":row.get::<String,_>("event"),"data":row.get::<String,_>("data")})).collect::<Vec<_>>()}),
                )
            }
            _ => Err(Error::invalid("Unknown runtime action")),
        }
    }

    pub async fn active_runs(&self) -> Result<Vec<Run>, Error> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT data FROM workflow_runs WHERE status NOT IN ('completed','cancelled') OR EXISTS(SELECT 1 FROM json_each(json_extract(data,'$.attempts')) WHERE json_extract(value,'$.status') IN ('queued','starting','running','cancel_requested') OR json_extract(value,'$.conversation.actor')='supervisor' AND json_extract(value,'$.conversation.supervisor_delivered') IS NOT 1 AND json_extract(value,'$.status') IN ('answered','done','failed','stopped','interrupted','needs_review')) ORDER BY updated_at LIMIT 100",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| serde_json::from_str(row).map_err(Error::from))
            .collect()
    }

    pub async fn run(&self, id: &str) -> Result<Run, Error> {
        let data: String = sqlx::query_scalar("SELECT data FROM workflow_runs WHERE id=?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Error::invalid("Run not found"))?;
        Ok(serde_json::from_str(&data)?)
    }

    pub async fn latest_run(&self, blueprint_id: &str) -> Result<Option<Run>, Error> {
        let data: Option<String> = sqlx::query_scalar(
            "SELECT data FROM workflow_runs WHERE blueprint_id=? ORDER BY updated_at DESC,id DESC LIMIT 1",
        )
        .bind(blueprint_id)
        .fetch_optional(&self.pool)
        .await?;
        data.map(|data| serde_json::from_str(&data).map_err(Error::from))
            .transpose()
    }

    pub(crate) async fn change_run<T>(
        &self,
        id: &str,
        actor: &str,
        event: &str,
        change: impl FnOnce(&mut Run) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let data: String = sqlx::query_scalar("SELECT data FROM workflow_runs WHERE id=?")
            .bind(id)
            .fetch_optional(&mut *transaction)
            .await?
            .ok_or_else(|| Error::invalid("Run not found"))?;
        let mut run: Run = serde_json::from_str(&data)?;
        let previous_nodes = run.nodes.clone();
        let result = change(&mut run)?;
        run.advance();
        if serde_json::to_string(&run)? == data {
            return Ok(result);
        }
        run.cursor += 1;
        run.updated_at = timestamp()?;
        let data = serde_json::to_string(&run)?;
        if data.len() > 32 * 1024 * 1024 {
            return Err(Error::invalid(
                "Run storage budget exceeded; archive this run",
            ));
        }
        sqlx::query("UPDATE workflow_runs SET status=?,updated_at=?,data=? WHERE id=?")
            .bind(&run.status)
            .bind(run.updated_at)
            .bind(data)
            .bind(id)
            .execute(&mut *transaction)
            .await?;
        sqlx::query("INSERT OR IGNORE INTO workflow_workers(thread_id,run_id) SELECT json_extract(value,'$.thread_id'),? FROM json_each(?)")
            .bind(id).bind(serde_json::to_string(&run.attempts)?).execute(&mut *transaction).await?;
        sqlx::query("INSERT INTO workflow_run_events(run_id,cursor,created_at,actor,event,data) VALUES(?,?,?,?,?,?)")
            .bind(id).bind(run.cursor).bind(run.updated_at).bind(actor).bind(event)
            .bind(json!({"status":run.status,"reason":run.reason,"cycle":run.cycle,"total_tokens":run.total_tokens,"policy":run.policy,
                "nodes":run.nodes.iter().filter(|(id,state)|previous_nodes.get(*id)!=Some(*state)).map(|(id,state)|json!({"id":id,"state":state})).collect::<Vec<_>>()}).to_string())
            .execute(&mut *transaction).await?;
        transaction.commit().await?;
        self.notify_run(&run).await;
        Ok(result)
    }

    async fn notify_run(&self, run: &Run) {
        if let Ok(Some(row)) = sqlx::query("SELECT project,revision FROM blueprints WHERE id=?")
            .bind(&run.blueprint_id)
            .fetch_optional(&self.pool)
            .await
        {
            let _ = self.changes.send(ChangeSummary {
                id: run.blueprint_id.clone(),
                project: row.get("project"),
                revision: row.get("revision"),
            });
        }
    }

    pub async fn start_run(
        &self,
        blueprint_id: &str,
        supervisor_thread_id: &str,
        policy: Policy,
    ) -> Result<Value, Error> {
        policy.validate()?;
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT data FROM workflow_runs WHERE blueprint_id=? AND status NOT IN ('completed','cancelled')",
        ).bind(blueprint_id).fetch_optional(&mut *transaction).await?;
        if let Some(data) = existing {
            let run: Run = serde_json::from_str(&data)?;
            return Ok(json!({"run":run.view(None),"existing":true}));
        }
        let binding: Option<String> = sqlx::query_scalar(
            "SELECT blueprint_id FROM designers WHERE thread_id=? AND role='supervisor'",
        )
        .bind(supervisor_thread_id)
        .fetch_optional(&mut *transaction)
        .await?;
        if binding.as_deref() != Some(blueprint_id) {
            return Err(Error::invalid(
                "Open this blueprint's Supervisor before starting a run",
            ));
        }
        let row = sqlx::query("SELECT data,revision,project FROM blueprints WHERE id=?")
            .bind(blueprint_id)
            .fetch_one(&mut *transaction)
            .await?;
        let mut plan: Value = serde_json::from_str(row.get::<String, _>("data").as_str())?;
        plan["project"] = json!(row.get::<String, _>("project"));
        if nodes(&plan).count() == 0 || nodes(&plan).count() > 2000 {
            return Err(Error::invalid("A run requires between 1 and 2000 nodes"));
        }
        for item in nodes(&plan) {
            let id = item["id"].as_str().unwrap_or_default();
            if contract(&plan, id).to_string().len() > 24_000 || dependencies(&plan, id).len() > 100
            {
                return Err(Error::invalid(format!(
                    "Node {id} exceeds its execution context budget; shorten its contract or add aggregation tasks before starting"
                )));
            }
        }
        for edge in plan["edges"].as_array().into_iter().flatten() {
            for endpoint in ["from", "to"] {
                if node(&plan, edge[endpoint].as_str().unwrap_or_default())
                    .is_some_and(|node| node["kind"] == "group")
                {
                    return Err(Error::invalid(
                        "Groups organize nodes; execution dependencies must connect tasks or gates",
                    ));
                }
            }
        }
        let states = nodes(&plan)
            .filter_map(|node| {
                node["id"].as_str().map(|id| {
                    let mut state = NodeState::default();
                    if node["kind"] == "group" {
                        state.status = "done".into();
                    }
                    (id.to_owned(), state)
                })
            })
            .collect();
        let at = timestamp()?;
        let mut run = Run {
            id: new_id("r"),
            blueprint_id: blueprint_id.into(),
            supervisor_thread_id: supervisor_thread_id.into(),
            status: "running".into(),
            reason: String::new(),
            source_revision: row.get("revision"),
            plan,
            policy,
            cycle: 1,
            cursor: 1,
            total_tokens: 0,
            nodes: states,
            attempts: Vec::new(),
            created_at: at,
            updated_at: at,
            supervisor_cursor: 0,
            supervisor_notice_key: String::new(),
        };
        run.advance();
        sqlx::query(
            "INSERT INTO workflow_runs(id,blueprint_id,status,updated_at,data) VALUES(?,?,?,?,?)",
        )
        .bind(&run.id)
        .bind(blueprint_id)
        .bind(&run.status)
        .bind(at)
        .bind(serde_json::to_string(&run)?)
        .execute(&mut *transaction)
        .await?;
        sqlx::query("INSERT INTO workflow_run_events(run_id,cursor,created_at,actor,event,data) VALUES(?,1,?,'user','started','{}')")
            .bind(&run.id).bind(at).execute(&mut *transaction).await?;
        transaction.commit().await?;
        self.notify_run(&run).await;
        Ok(json!({"run":run.view(None)}))
    }

    pub async fn claim_node(&self, id: &str, thread_id: &str) -> Result<Option<Attempt>, Error> {
        let run = self.run(id).await?;
        if run.status != "running" {
            return Ok(None);
        }
        let plan = self.execution_plan(&run.blueprint_id).await?;
        if signature(&run.plan) != signature(&plan) {
            self.control_run(id, "pause", None, "plan_changed", "host")
                .await?;
            return Ok(None);
        }
        let ready = run.nodes.iter().find_map(|(node_id, state)| {
            let item = run.node(node_id)?;
            (state.status == "pending"
                && item["kind"] == "task"
                && dependencies(&run.plan, node_id).iter().all(|id| {
                    run.nodes
                        .get(id)
                        .is_some_and(|state| state.status == "done")
                })
                && !run
                    .attempts
                    .iter()
                    .filter(|attempt| active(&attempt.status))
                    .any(|attempt| run.conflicts(item, attempt)))
            .then(|| node_id.clone())
        });
        let Some(node_id) = ready else {
            return Ok(None);
        };
        self.change_run(id, "host", "claimed", |run| {
            if run.status != "running"
                || run
                    .attempts
                    .iter()
                    .filter(|attempt| active(&attempt.status))
                    .count()
                    >= run.policy.max_parallel
                || run
                    .nodes
                    .get(&node_id)
                    .is_none_or(|state| state.status != "pending")
                || run
                    .attempts
                    .iter()
                    .filter(|attempt| active(&attempt.status))
                    .any(|attempt| {
                        run.conflicts(run.node(&node_id).unwrap_or(&Value::Null), attempt)
                    })
            {
                return Ok(None);
            }
            let key = run.input_key(&node_id);
            let prior = run
                .attempts
                .iter()
                .filter(|attempt| {
                    attempt.node_id == node_id
                        && attempt.input_key == key
                        && is_execution_attempt(attempt)
                })
                .count();
            if prior >= run.policy.max_attempts {
                run.nodes.get_mut(&node_id).expect("node exists").status = "blocked".into();
                run.reason = "attempt_limit".into();
                run.status = "paused".into();
                return Ok(None);
            }
            let attempt = Attempt {
                id: new_id("a"),
                node_id: node_id.clone(),
                thread_id: thread_id.into(),
                turn_id: None,
                workspace_path: None,
                conversation: None,
                input_key: key,
                status: "starting".into(),
                report: None,
                error: String::new(),
                started_at: timestamp()?,
                completed_at: None,
                tokens: 0,
                interventions: Vec::new(),
            };
            let state = run.nodes.get_mut(&node_id).expect("node exists");
            state.status = "running".into();
            state.attempt_id = Some(attempt.id.clone());
            run.attempts.push(attempt.clone());
            Ok(Some(attempt))
        })
        .await
    }

    pub async fn attempt_started(
        &self,
        run_id: &str,
        attempt_id: &str,
        turn_id: &str,
    ) -> Result<(), Error> {
        self.change_run(run_id, "host", "worker_started", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if attempt.status == "starting" {
                attempt.status = "running".into();
                attempt.turn_id = Some(turn_id.into());
            }
            Ok(())
        })
        .await
    }

    pub async fn worker_binding(&self, thread_id: &str) -> Result<Option<Value>, Error> {
        let rows: Vec<String> = sqlx::query_scalar("SELECT data FROM workflow_runs WHERE id=(SELECT run_id FROM workflow_workers WHERE thread_id=?)")
            .bind(thread_id).fetch_all(&self.pool).await?;
        for data in rows {
            let run: Run = serde_json::from_str(&data)?;
            if let Some(attempt) = run
                .attempts
                .iter()
                .rev()
                .find(|attempt| {
                    attempt.thread_id == thread_id
                        && ["starting", "running", "cancel_requested"]
                            .contains(&attempt.status.as_str())
                })
                .or_else(|| {
                    run.attempts
                        .iter()
                        .rev()
                        .find(|attempt| attempt.thread_id == thread_id)
                })
            {
                return Ok(Some(
                    json!({"id":run.blueprint_id,"role":"worker","run_id":run.id,"attempt_id":attempt.id,
                    "node_id":attempt.node_id,"status":attempt.status,"conversation":conversation_view(&attempt.conversation),
                    "current":run.nodes.get(&attempt.node_id).and_then(|state|state.attempt_id.as_deref()).and_then(|id|run.attempt(id)).is_some_and(|current|current.thread_id==attempt.thread_id)}),
                ));
            }
        }
        Ok(None)
    }

    pub async fn report_worker(&self, thread_id: &str, mut report: Report) -> Result<Value, Error> {
        if serde_json::to_vec(&report)?.len() > 16_000
            || !["done", "blocked", "failed", "retry"].contains(&report.status.as_str())
            || report.summary.trim().is_empty()
            || report.summary.len() > 4000
            || report.validation.len() > 4000
            || report.artifacts.len() > 50
            || report.retry_nodes.len() > 30
            || report.artifacts.iter().any(|path| path.len() > 4096)
        {
            return Err(Error::invalid(
                "Report requires a valid status and concise summary; evidence must fit the report limits",
            ));
        }
        let binding = self
            .worker_binding(thread_id)
            .await?
            .ok_or_else(|| Error::invalid("This thread is not a managed worker"))?;
        let run_id = binding["run_id"].as_str().unwrap_or_default();
        let attempt_id = binding["attempt_id"].as_str().unwrap_or_default();
        self.change_run(run_id, "worker", "report", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if attempt
                .conversation
                .as_ref()
                .is_some_and(|conversation| conversation["mode"] == "question")
                || !["starting", "running"].contains(&attempt.status.as_str())
                || run
                    .nodes
                    .get(&attempt.node_id)
                    .and_then(|state| state.attempt_id.as_deref())
                    != Some(attempt_id)
            {
                return Err(Error::new(
                    "stale_attempt",
                    "This attempt has been superseded; its report was not accepted",
                ));
            }
            if let Some(workspace) = attempt.workspace_path.as_ref() {
                for path in &mut report.artifacts {
                    if !std::path::Path::new(path).is_absolute() && !path.contains("://") {
                        *path = std::path::Path::new(workspace)
                            .join(&*path)
                            .to_string_lossy()
                            .into_owned();
                    }
                }
            }
            attempt.report = Some(report);
            Ok(json!({"recorded":true,"awaiting_turn_completion":true}))
        })
        .await
    }

    pub async fn finish_attempt(
        &self,
        run_id: &str,
        attempt_id: &str,
        error: Option<String>,
        tokens: i64,
    ) -> Result<(), Error> {
        self.change_run(run_id, "host", "worker_finished", |run| {
            let index = run
                .attempts
                .iter()
                .position(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            let node_id = run.attempts[index].node_id.clone();
            if !active(&run.attempts[index].status) {
                return Ok(());
            }
            run.total_tokens = run.total_tokens.saturating_add(
                tokens.max(run.attempts[index].tokens) - run.attempts[index].tokens,
            );
            run.attempts[index].tokens = tokens.max(run.attempts[index].tokens);
            run.attempts[index].completed_at = Some(timestamp()?);
            if run.attempts[index]
                .conversation
                .as_ref()
                .is_some_and(|conversation| conversation["mode"] == "question")
            {
                run.attempts[index].status = if run.attempts[index].status == "cancel_requested" {
                    "stopped"
                } else if error.is_some() {
                    "failed"
                } else {
                    "answered"
                }
                .into();
                run.attempts[index].error = error.unwrap_or_default();
                return Ok(());
            }
            if run.attempts[index].status == "cancel_requested"
                || run
                    .nodes
                    .get(&node_id)
                    .and_then(|state| state.attempt_id.as_deref())
                    != Some(attempt_id)
            {
                run.attempts[index].status = "superseded".into();
                if let Some(state) = run.nodes.get_mut(&node_id)
                    && state.attempt_id.as_deref() == Some(attempt_id)
                {
                    state.status = if run.status == "cancelling" {
                        "cancelled"
                    } else {
                        "blocked"
                    }
                    .into();
                }
                return Ok(());
            }
            if let Some(error) = error {
                run.attempts[index].status = "failed".into();
                run.attempts[index].error = error.clone();
                let repeated = run
                    .attempts
                    .iter()
                    .filter(|attempt| {
                        attempt.node_id == node_id
                            && attempt.error == error
                            && is_execution_attempt(attempt)
                    })
                    .count()
                    > 1;
                let attempts = run
                    .attempts
                    .iter()
                    .filter(|attempt| {
                        attempt.node_id == node_id
                            && attempt.input_key == run.attempts[index].input_key
                            && is_execution_attempt(attempt)
                    })
                    .count();
                let state = run.nodes.get_mut(&node_id).expect("node exists");
                state.status = if run.status == "running"
                    && run.attempts[index].conversation.is_none()
                    && !repeated
                    && attempts < run.policy.max_attempts
                {
                    "pending"
                } else {
                    "blocked"
                }
                .into();
                state.message = error;
                if state.status == "blocked" {
                    run.status = "paused".into();
                    run.reason = "worker_failed".into();
                }
                return Ok(());
            }
            let Some(report) = run.attempts[index].report.clone() else {
                run.attempts[index].status = "needs_review".into();
                run.nodes.get_mut(&node_id).expect("node exists").status = "blocked".into();
                run.status = "paused".into();
                run.reason = "worker_finished_without_report".into();
                return Ok(());
            };
            run.attempts[index].status = report.status.clone();
            match report.status.as_str() {
                "done" => {
                    run.nodes.get_mut(&node_id).expect("node exists").status = "done".into();
                }
                "retry" => {
                    let requested: BTreeSet<String> = report.retry_nodes.iter().cloned().collect();
                    if requested.is_empty()
                        || requested.contains(&node_id)
                        || requested.iter().any(|target| {
                            !descendants(&run.plan, &BTreeSet::from([target.clone()]))
                                .contains(&node_id)
                        })
                        || run.cycle >= run.policy.max_cycles
                    {
                        run.nodes.get_mut(&node_id).expect("node exists").status = "blocked".into();
                        run.status = "paused".into();
                        run.reason = "invalid_rework_or_cycle_limit".into();
                    } else {
                        let affected = descendants(&run.plan, &requested);
                        run.invalidate(&affected);
                        for id in &requested {
                            if let Some(state) = run.nodes.get_mut(id) {
                                state.message = format!(
                                    "Verifier {node_id}: {}. Validation: {}",
                                    report.summary, report.validation
                                );
                            }
                        }
                        run.cycle += 1;
                    }
                }
                _ => {
                    let state = run.nodes.get_mut(&node_id).expect("node exists");
                    state.status = "blocked".into();
                    state.message = report.summary;
                    run.status = "paused".into();
                    run.reason = "worker_reported_blocker".into();
                }
            }
            Ok(())
        })
        .await
    }

    pub async fn update_run_policy(&self, id: &str, patch: Value) -> Result<Value, Error> {
        let patch = patch
            .as_object()
            .filter(|fields| !fields.is_empty())
            .ok_or_else(|| Error::invalid("policy requires a nonempty field map"))?;
        self.change_run(id, "user", "policy_updated", |run| {
            if ["completed", "cancelled", "cancelling"].contains(&run.status.as_str()) {
                return Err(Error::invalid("This run has ended or is being cancelled"));
            }
            let mut merged = serde_json::to_value(&run.policy)?;
            for (field, value) in patch {
                merged[field] = value.clone();
            }
            let policy: Policy = serde_json::from_value(merged)
                .map_err(|error| Error::invalid(format!("Invalid policy: {error}")))?;
            policy.validate()?;
            if policy.token_budget <= run.total_tokens || policy.max_cycles < run.cycle {
                return Err(Error::invalid(
                    "Policy limits must cover consumed tokens and the current rework cycle",
                ));
            }
            run.policy = policy;
            Ok(json!({"id":run.id,"policy":run.policy}))
        })
        .await
    }

    pub async fn control_run(
        &self,
        id: &str,
        action: &str,
        node_id: Option<&str>,
        note: &str,
        actor: &str,
    ) -> Result<Value, Error> {
        if note.len() > 4000 {
            return Err(Error::invalid("Run control note exceeds 4000 bytes"));
        }
        self.change_run(id,actor,action,|run| {
            if ["completed","cancelled"].contains(&run.status.as_str()) {
                return Err(Error::invalid("This run has ended; start an explicitly new run"));
            }
            match action {
                "pause"=>{run.status="paused".into();run.reason=note.into();}
                "resume"=>{
                    if run.status=="cancelled" || run.status=="completed" {return Err(Error::invalid("This run has ended"));}
                    if run.attempts.iter().any(|attempt|attempt.status=="recovery_required") {return Err(Error::invalid("Resolve interrupted attempts before resuming; do not silently repeat their effects"));}
                    if run.nodes.values().any(|state|["blocked","rejected"].contains(&state.status.as_str())) {return Err(Error::invalid("Retry the blocked or rejected node, or apply a revised plan, before resuming"));}
                    run.status="running".into();run.reason.clear();
                }
                "cancel"=>{
                    run.status="cancelling".into();run.reason=note.into();
                    for attempt in &mut run.attempts {if active(&attempt.status){
                        if attempt.status=="queued" {
                            attempt.status="stopped".into();
                            if let Some(state)=run.nodes.get_mut(&attempt.node_id) && state.attempt_id.as_deref()==Some(attempt.id.as_str()) {state.status="cancelled".into();}
                        }else{attempt.status="cancel_requested".into();}
                    }}
                }
                "retry"=>{
                    let target=node_id.ok_or_else(||Error::invalid("Select a node to retry"))?;
                    if !run.nodes.contains_key(target){return Err(Error::invalid("Node not found"));}
                    if run.cycle>=run.policy.max_cycles{return Err(Error::invalid("Rework cycle limit reached; revise the plan or start an explicitly new run"));}
                    let affected=descendants(&run.plan,&BTreeSet::from([target.into()]));
                    if run.attempts.iter().any(|attempt| attempt.status=="recovery_required" && (!affected.contains(&attempt.node_id) || actor!="user")) {
                        return Err(Error::invalid("The user must acknowledge uncertain effects before retrying interrupted attempts"));
                    }
                    for attempt in &mut run.attempts {
                        if affected.contains(&attempt.node_id) && attempt.status=="recovery_required" {attempt.status="superseded".into();}
                    }
                    let feedback=if note.trim().is_empty() {
                        affected.iter().filter_map(|id|run.nodes.get(id).and_then(|state|state.decision.as_ref())).filter(|decision|decision.decision=="rejected").map(|decision|decision.note.as_str()).collect::<Vec<_>>().join("\n")
                    }else{note.into()};
                    run.invalidate(&affected);run.nodes.get_mut(target).expect("node exists").message=feedback;run.cycle+=1;run.status="running".into();run.reason.clear();
                }
                "stop"=>{
                    let target=node_id.ok_or_else(||Error::invalid("Select a node to stop"))?;
                    let state=run.nodes.get_mut(target).ok_or_else(||Error::invalid("Node not found"))?;
                    let attempt_id=state.attempt_id.clone().ok_or_else(||Error::invalid("Node has no running attempt"))?;
                    let attempt=run.attempts.iter_mut().find(|attempt|attempt.id==attempt_id).ok_or_else(||Error::invalid("Attempt not found"))?;
                    if !active(&attempt.status){return Err(Error::invalid("Node is not running"));}
                    attempt.status="cancel_requested".into();state.status="blocked".into();state.message=note.into();
                    run.status="paused".into();run.reason="node_stopped".into();
                }
                _=>return Err(Error::invalid("Unknown run control")),
            }
            Ok(run.view(None))
        }).await
    }

    pub async fn decide_gate(
        &self,
        id: &str,
        node_id: &str,
        key: &str,
        decision: &str,
        note: &str,
    ) -> Result<Value, Error> {
        if !["approved", "rejected"].contains(&decision)
            || note.len() > 4000
            || decision == "rejected" && note.trim().is_empty()
        {
            return Err(Error::invalid(
                "Choose approved or rejected; rejection requires a reason",
            ));
        }
        self.change_run(id, "user", "gate_decision", |run| {
            if run.node(node_id).is_none_or(|node| node["kind"] != "gate")
                || run.input_key(node_id) != key
            {
                return Err(Error::new(
                    "stale_review",
                    "The gate inputs changed; inspect the current evidence before deciding",
                ));
            }
            let state = run
                .nodes
                .get_mut(node_id)
                .ok_or_else(|| Error::invalid("Gate not found"))?;
            if state.status != "waiting_approval" || state.review_key.as_deref() != Some(key) {
                return Err(Error::invalid("This gate is not waiting for a decision"));
            }
            state.decision = Some(Decision {
                decision: decision.into(),
                note: note.into(),
                actor: "user".into(),
                at: timestamp()?,
                review_key: key.into(),
            });
            state.status = if decision == "approved" {
                "done"
            } else {
                "rejected"
            }
            .into();
            if decision == "rejected" {
                run.status = "paused".into();
                run.reason = "human_rejected".into();
            }
            Ok(json!({"recorded":true,"decision":state.decision}))
        })
        .await
    }

    pub async fn record_intervention(
        &self,
        id: &str,
        attempt_id: &str,
        text: &str,
        actor: &str,
    ) -> Result<Value, Error> {
        if text.trim().is_empty() || text.len() > 32_000 {
            return Err(Error::invalid("Intervention must contain 1 to 32000 bytes"));
        }
        self.change_run(id,actor,"intervention",|run|{
            let attempt=run.attempts.iter_mut().find(|attempt|attempt.id==attempt_id).ok_or_else(||Error::invalid("Attempt not found"))?;
            if attempt.status!="running" || (run.nodes.get(&attempt.node_id).and_then(|state|state.attempt_id.as_deref())!=Some(attempt_id) && !attempt.conversation.as_ref().is_some_and(|conversation|conversation["mode"]=="question")){return Err(Error::new("stale_attempt","Only the current running attempt can be steered"));}
            if attempt.interventions.len()>=100 {return Err(Error::invalid("Intervention limit reached for this attempt"));}
            let message=json!({"id":new_id("i"),"text":text,"at":timestamp()?,"actor":actor,"delivery":"queued"});
            attempt.interventions.push(message.clone());
            Ok(message)
        }).await
    }

    pub async fn intervention_delivered(
        &self,
        id: &str,
        attempt_id: &str,
        message_id: &str,
        accepted: bool,
        reason: &str,
    ) -> Result<(), Error> {
        self.change_run(id, "host", "intervention_delivery", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            let message = attempt
                .interventions
                .iter_mut()
                .find(|message| message["id"] == message_id)
                .ok_or_else(|| Error::invalid("Intervention not found"))?;
            message["delivery"] = json!(if accepted {
                "accepted"
            } else {
                "not_delivered"
            });
            message["reason"] = json!(reason);
            message["delivered_at"] = json!(timestamp()?);
            Ok(())
        })
        .await
    }

    pub async fn mark_recovery(&self, id: &str, attempt_id: &str) -> Result<(), Error> {
        self.change_run(id, "host", "recovery_required", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if active(&attempt.status) {
                if attempt
                    .conversation
                    .as_ref()
                    .is_some_and(|conversation| conversation["mode"] == "question")
                {
                    attempt.status = "interrupted".into();
                    attempt.error =
                        "The question was interrupted; its accepted task result was preserved"
                            .into();
                    attempt.completed_at = Some(timestamp()?);
                    return Ok(());
                }
                attempt.status = "recovery_required".into();
                if let Some(state) = run.nodes.get_mut(&attempt.node_id) {
                    state.status = "recovery_required".into();
                }
                run.status = "paused".into();
                run.reason = "recovery_required".into();
            }
            Ok(())
        })
        .await
    }

    pub async fn prepare_attempt(
        &self,
        id: &str,
        attempt_id: &str,
        workspace: &str,
    ) -> Result<(), Error> {
        self.change_run(id, "host", "workspace_prepared", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if run.status != "running" || attempt.status != "starting" {
                return Err(Error::new(
                    "stale_attempt",
                    "The attempt was paused, cancelled or replaced before startup",
                ));
            }
            attempt.workspace_path = Some(workspace.into());
            Ok(())
        })
        .await
    }

    pub async fn sample_usage(&self, id: &str, attempt_id: &str, tokens: i64) -> Result<(), Error> {
        self.change_run(id, "host", "token_usage", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if tokens > attempt.tokens {
                run.total_tokens = run.total_tokens.saturating_add(tokens - attempt.tokens);
                attempt.tokens = tokens;
            }
            Ok(())
        })
        .await
    }

    pub async fn supervisor_notice(&self, id: &str) -> Result<Option<Value>, Error> {
        let current = self.run(id).await?;
        let notice = |run: &Run| {
            json!({"run_id":run.id,"status":run.status,"reason":run.reason,"cycle":run.cycle,
            "nodes":run.nodes.iter().filter(|(_,state)|["blocked","recovery_required","rejected"].contains(&state.status.as_str())).map(|(id,state)|json!({"id":id,"status":state.status,"message":state.message})).collect::<Vec<_>>()})
        };
        if ![
            "worker_failed",
            "worker_finished_without_report",
            "invalid_rework_or_cycle_limit",
            "worker_reported_blocker",
            "recovery_required",
            "attempt_limit",
            "token_budget",
        ]
        .contains(&current.reason.as_str())
            && current.status != "completed"
        {
            return Ok(None);
        }
        if current.supervisor_notice_key == digest(&notice(&current)) {
            return Ok(None);
        }
        self.change_run(id, "host", "supervisor_notified", |run| {
            let notice = notice(run);
            let key = digest(&notice);
            if run.supervisor_notice_key == key
                || !["paused", "completed"].contains(&run.status.as_str())
            {
                return Ok(None);
            }
            run.supervisor_notice_key = key;
            run.supervisor_cursor = run.cursor + 1;
            Ok(Some(notice))
        })
        .await
    }
}
