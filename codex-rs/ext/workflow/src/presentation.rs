use super::Observation;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::BTreeMap;

pub(super) const CONTEXT_BYTES: usize = 6_000;
pub(super) const READ_BYTES: usize = 16_000;
const PAGE_SIZE: usize = 20;
const GUIDANCE: &str = "Omitted fields are unread. Read node_id/workspace_id or the next overview offset before editing them. Oversized fields remain protected; ask the user to shorten them in the editor.";

pub(super) struct View {
    pub output: Value,
    pub visible: BTreeMap<String, Value>,
    limit: usize,
}

impl View {
    fn new(output: Value, limit: usize) -> Self {
        Self {
            output,
            visible: BTreeMap::new(),
            limit,
        }
    }

    fn insert(&mut self, key: &str, value: &Value, path: &str) -> bool {
        if self.output.to_string().len() + value.to_string().len() + key.len() + 32
            > self.limit.saturating_sub(512)
        {
            return false;
        }
        self.output[key] = value.clone();
        self.visible.insert(path.into(), value.clone());
        true
    }

    fn push(&mut self, key: &str, value: Value, facts: BTreeMap<String, Value>) -> bool {
        if self.output.to_string().len() + value.to_string().len() + 32
            > self.limit.saturating_sub(512)
        {
            return false;
        }
        self.output[key]
            .as_array_mut()
            .expect("view collection is an array")
            .push(value);
        self.visible.extend(facts);
        true
    }
}

pub(super) fn revision(blueprint: &Value) -> Result<i64, String> {
    blueprint["revision"]
        .as_i64()
        .filter(|revision| *revision >= 1)
        .ok_or_else(|| {
            "The blueprint store returned no valid revision; read again before editing.".into()
        })
}

pub(super) fn semantic_fingerprint(blueprint: &Value) -> String {
    let mut projection = json!({
        "title":blueprint["title"],
        "goal":blueprint["goal"],
        "nodes":blueprint["nodes"],
        "workspaces":blueprint["workspaces"],
        "edges":blueprint["edges"]
    });
    if let Some(nodes) = projection["nodes"].as_array_mut() {
        for node in nodes {
            if let Some(node) = node.as_object_mut() {
                node.remove("position");
            }
        }
    }
    format!("{:x}", Sha256::digest(projection.to_string().as_bytes()))
}

fn items<'a>(blueprint: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    blueprint[key].as_array().into_iter().flatten()
}

fn find<'a>(blueprint: &'a Value, collection: &str, id: &str) -> Option<&'a Value> {
    items(blueprint, collection).find(|value| value["id"] == id)
}

pub(super) fn fact(blueprint: &Value, path: &str) -> Option<Value> {
    let parts: Vec<_> = path.trim_start_matches('/').split('/').collect();
    match parts.as_slice() {
        ["nodes" | "workspaces", id] => find(blueprint, parts[0], id).cloned(),
        ["nodes", id, field] => find(blueprint, "nodes", id)?.get(*field).cloned(),
        ["edges", from, to] => Some(json!(
            items(blueprint, "edges").any(|edge| edge["from"] == *from && edge["to"] == *to)
        )),
        [field] => blueprint.get(*field).cloned(),
        _ => None,
    }
}

fn node_facts(node: &Value) -> BTreeMap<String, Value> {
    let id = node["id"].as_str().unwrap_or_default();
    let mut facts = BTreeMap::from([(format!("/nodes/{id}"), node.clone())]);
    if let Some(fields) = node.as_object() {
        facts.extend(
            fields
                .iter()
                .map(|(field, value)| (format!("/nodes/{id}/{field}"), value.clone())),
        );
    }
    facts
}

fn workspace_facts(workspace: &Value) -> BTreeMap<String, Value> {
    let id = workspace["id"].as_str().unwrap_or_default();
    BTreeMap::from([(format!("/workspaces/{id}"), workspace.clone())])
}

fn edge_facts(edge: &Value, present: bool) -> BTreeMap<String, Value> {
    BTreeMap::from([(
        format!(
            "/edges/{}/{}",
            edge["from"].as_str().unwrap_or_default(),
            edge["to"].as_str().unwrap_or_default()
        ),
        json!(present),
    )])
}

pub(super) fn overview(blueprint: &Value, limit: usize) -> View {
    overview_page(blueprint, limit, 0)
}

fn overview_page(blueprint: &Value, limit: usize, offset: usize) -> View {
    let mut view = View::new(
        json!({
            "id":blueprint["id"],"nodes":[],"workspaces":[],"edges":[],
            "counts":{"nodes":items(blueprint,"nodes").count(),"workspaces":items(blueprint,"workspaces").count(),"edges":items(blueprint,"edges").count()},
            "offset":offset,"note":GUIDANCE
        }),
        limit,
    );
    let mut omitted = 0;
    for field in ["title", "goal"] {
        if !view.insert(field, &blueprint[field], &format!("/{field}")) {
            omitted += 1;
        }
    }
    let mut next_offset = None;
    for collection in ["nodes", "workspaces", "edges"] {
        let mut consumed = 0;
        for item in items(blueprint, collection).skip(offset).take(PAGE_SIZE) {
            let (item, facts) = match collection {
                "nodes" => {
                    let brief = json!({"id":item["id"],"kind":item["kind"],"title":item["title"],"parent":item["parent"],"workspace":item["workspace"]});
                    let facts = node_facts(&brief)
                        .into_iter()
                        .filter(|(path, _)| path.matches('/').count() == 3)
                        .collect();
                    (brief, facts)
                }
                "workspaces" => (item.clone(), workspace_facts(item)),
                _ => (item.clone(), edge_facts(item, true)),
            };
            if !view.push(collection, item, facts) {
                omitted += 1;
                break;
            }
            consumed += 1;
        }
        if items(blueprint, collection).count() > offset + consumed {
            let next = offset + consumed.max(1);
            next_offset = Some(next_offset.map_or(next, |previous: usize| previous.min(next)));
        }
    }
    view.output["next_offset"] = json!(next_offset);
    view.output["omitted_fields_or_items"] = json!(omitted);
    view
}

pub(super) fn read_view(
    blueprint: &Value,
    node_id: Option<&str>,
    workspace_id: Option<&str>,
    offset: usize,
    budget: usize,
) -> Result<View, String> {
    if node_id.is_some() && workspace_id.is_some() {
        return Err("Read one node_id or workspace_id at a time.".into());
    }
    if let Some(id) = workspace_id {
        let workspace = find(blueprint, "workspaces", id)
            .ok_or("Workspace not found; read the overview for current declarations.")?;
        let mut view = View::new(json!({"note":GUIDANCE}), budget);
        if view.insert("workspace", workspace, &format!("/workspaces/{id}")) {
            return Ok(view);
        }
        return Err("Workspace declaration exceeds the read limit; ask the user to shorten it in the editor.".into());
    }
    let Some(id) = node_id else {
        return Ok(overview_page(blueprint, budget, offset));
    };
    let node = find(blueprint, "nodes", id)
        .ok_or("Node not found; read the overview for current nodes.")?;
    let mut view = View::new(
        json!({"node":{},"edges":[],"workspaces":[],"omitted_node_fields":[],"note":GUIDANCE}),
        budget,
    );
    let mut complete = true;
    if let Some(fields) = node.as_object() {
        for (field, value) in fields {
            if view.output.to_string().len() + value.to_string().len() + 64
                > budget.saturating_sub(1024)
            {
                view.output["omitted_node_fields"]
                    .as_array_mut()
                    .expect("field list is an array")
                    .push(json!(field));
                complete = false;
                continue;
            }
            view.output["node"][field] = value.clone();
            view.visible
                .insert(format!("/nodes/{id}/{field}"), value.clone());
        }
    }
    if complete {
        view.visible.insert(format!("/nodes/{id}"), node.clone());
    }
    let mut omitted_edges = 0;
    for edge in items(blueprint, "edges").filter(|edge| edge["from"] == id || edge["to"] == id) {
        if !view.push("edges", edge.clone(), edge_facts(edge, true)) {
            omitted_edges += 1;
        }
    }
    if let Some(workspace_id) = node["workspace"].as_str()
        && let Some(workspace) = find(blueprint, "workspaces", workspace_id)
    {
        view.push("workspaces", workspace.clone(), workspace_facts(workspace));
    }
    view.output["omitted_edges"] = json!(omitted_edges);
    Ok(view)
}

pub(super) fn check_operations(observed: &Observation, operations: &[Value]) -> Result<(), String> {
    if operations.is_empty() || operations.len() > 1000 {
        return Err("Use an atomic batch of 1..1000 operations.".into());
    }
    let require = |path: &str| -> Result<(), String> {
        if observed.visible.get(path) == fact(&observed.blueprint, path).as_ref()
            && observed.visible.contains_key(path)
        {
            Ok(())
        } else {
            Err(format!(
                "Unread design field {path}. Use blueprint_read with node_id/workspace_id or the overview before replacing it."
            ))
        }
    };
    for operation in operations {
        let id = operation["id"].as_str().unwrap_or_default();
        match operation["op"].as_str() {
            Some("update_node") if find(&observed.blueprint, "nodes", id).is_some() => {
                for field in operation["fields"]
                    .as_object()
                    .into_iter()
                    .flat_map(|fields| fields.keys())
                {
                    require(&format!("/nodes/{id}/{field}"))?;
                }
            }
            Some("delete_node") if find(&observed.blueprint, "nodes", id).is_some() => {
                require(&format!("/nodes/{id}"))?
            }
            Some("put_workspace") => {
                if let Some(id) = operation["workspace"]["id"].as_str()
                    && find(&observed.blueprint, "workspaces", id).is_some()
                {
                    require(&format!("/workspaces/{id}"))?;
                }
            }
            Some("delete_workspace") if find(&observed.blueprint, "workspaces", id).is_some() => {
                require(&format!("/workspaces/{id}"))?
            }
            Some("delete_edge") => {
                let from = operation["from"].as_str().unwrap_or_default();
                let to = operation["to"].as_str().unwrap_or_default();
                if items(&observed.blueprint, "edges")
                    .any(|edge| edge["from"] == from && edge["to"] == to)
                {
                    require(&format!("/edges/{from}/{to}"))?;
                }
            }
            Some("update_blueprint") => {
                for field in operation["fields"]
                    .as_object()
                    .into_iter()
                    .flat_map(|fields| fields.keys())
                {
                    require(&format!("/{field}"))?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

pub(super) fn apply_view(previous: Option<&Value>, blueprint: &Value, budget: usize) -> View {
    let mut view = View::new(
        json!({"applied":true,"nodes":[],"workspaces":[],"edges":[],"deleted_nodes":[],"deleted_workspaces":[],"note":GUIDANCE}),
        budget,
    );
    let mut omitted = 0;
    for field in ["title", "goal"] {
        if previous.is_none_or(|previous| previous[field] != blueprint[field])
            && !view.insert(field, &blueprint[field], &format!("/{field}"))
        {
            omitted += 1;
        }
    }
    for collection in ["nodes", "workspaces"] {
        for item in items(blueprint, collection) {
            let id = item["id"].as_str().unwrap_or_default();
            if previous.and_then(|previous| find(previous, collection, id)) == Some(item) {
                continue;
            }
            let facts = if collection == "nodes" {
                node_facts(item)
            } else {
                workspace_facts(item)
            };
            if !view.push(collection, item.clone(), facts) {
                omitted += 1;
            }
        }
        if let Some(previous) = previous {
            for item in items(previous, collection) {
                if !items(blueprint, collection).any(|current| current["id"] == item["id"])
                    && !view.push(
                        &format!("deleted_{collection}"),
                        item["id"].clone(),
                        BTreeMap::new(),
                    )
                {
                    omitted += 1;
                }
            }
        }
    }
    for edge in items(blueprint, "edges") {
        if previous.is_some_and(|previous| items(previous, "edges").any(|old| old == edge)) {
            continue;
        }
        let output = json!({"from":edge["from"],"to":edge["to"],"present":true});
        if !view.push("edges", output, edge_facts(edge, true)) {
            omitted += 1;
        }
    }
    if let Some(previous) = previous {
        for edge in items(previous, "edges")
            .filter(|edge| !items(blueprint, "edges").any(|current| current == *edge))
        {
            let output = json!({"from":edge["from"],"to":edge["to"],"present":false});
            if !view.push("edges", output, edge_facts(edge, false)) {
                omitted += 1;
            }
        }
    }
    view.output["omitted_changes"] = json!(omitted);
    view
}

fn short(value: &Value, limit: usize) -> String {
    let text = value.to_string();
    if text.len() <= limit {
        return text;
    }
    let end = text
        .char_indices()
        .map(|(index, _)| index)
        .take_while(|index| *index <= limit)
        .last()
        .unwrap_or(0);
    format!("{}… [truncated; read current details]", &text[..end])
}

pub(super) fn store_error(error: &codex_workflow::Error) -> String {
    if error.code == "conflict" {
        let mut facts = Vec::new();
        for conflict in error.details["conflicts"]
            .as_array()
            .into_iter()
            .flatten()
            .take(3)
        {
            facts.push(format!(
                "{} is now {}",
                short(&conflict["path"], 100),
                short(&conflict["current"], 200)
            ));
        }
        return format!(
            "Shared design conflict: {}. No edits committed; your read baseline is preserved. Call blueprint_read for affected details and adjust the proposal.",
            facts.join("; ")
        );
    }
    format!(
        "{}: {}. No edits committed; read current design facts if needed.",
        short(&json!(error.code), 80),
        short(&json!(error.message), 400)
    )
}
