use crate::model::*;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::VecDeque;

pub(crate) fn apply(base: &Definition, operations: Vec<Operation>) -> Result<Definition, Error> {
    if operations.is_empty() || operations.len() > MAX_OPERATIONS {
        return Err(Error::invalid("An edit must contain 1..1000 operations"));
    }
    let mut proposed = base.clone();
    for operation in operations {
        match operation {
            Operation::AddNode { mut node } => {
                assign_id(&mut node, "n")?;
                if node.get("position").is_none() {
                    let mut index = proposed.nodes.len();
                    loop {
                        let position = Position {
                            x: (index % 8) as f64 * 240.0,
                            y: (index / 8) as f64 * 160.0,
                        };
                        if !proposed
                            .nodes
                            .iter()
                            .any(|existing| existing.position == position)
                        {
                            node["position"] = serde_json::to_value(position)?;
                            break;
                        }
                        index += 1;
                    }
                }
                let node: Node = serde_json::from_value(node)?;
                if proposed.nodes.iter().any(|existing| existing.id == node.id) {
                    return Err(Error::invalid(format!("Node {} already exists", node.id)));
                }
                proposed.nodes.push(node);
            }
            Operation::UpdateNode { id, fields } => {
                let node = proposed
                    .nodes
                    .iter_mut()
                    .find(|node| node.id == id)
                    .ok_or_else(|| Error::invalid(format!("Unknown node {id}")))?;
                patch(
                    node,
                    fields,
                    &[
                        "kind",
                        "title",
                        "goal",
                        "acceptance",
                        "workspace",
                        "parent",
                        "position",
                        "agent",
                    ],
                )?;
            }
            Operation::DeleteNode { id } => {
                if !proposed.nodes.iter().any(|node| node.id == id) {
                    return Err(Error::invalid(format!("Unknown node {id}")));
                }
                proposed.nodes.retain(|node| node.id != id);
            }
            Operation::AddEdge { from, to } => {
                let edge = Edge { from, to };
                if proposed.edges.contains(&edge) {
                    return Err(Error::invalid("Edge already exists"));
                }
                proposed.edges.push(edge);
            }
            Operation::DeleteEdge { from, to } => {
                let edge = Edge { from, to };
                if !proposed.edges.contains(&edge) {
                    return Err(Error::invalid("Unknown edge"));
                }
                proposed.edges.retain(|existing| existing != &edge);
            }
            Operation::PutWorkspace { mut workspace } => {
                assign_id(&mut workspace, "w")?;
                let workspace: Workspace = serde_json::from_value(workspace)?;
                if let Some(existing) = proposed
                    .workspaces
                    .iter_mut()
                    .find(|existing| existing.id == workspace.id)
                {
                    *existing = workspace;
                } else {
                    proposed.workspaces.push(workspace);
                }
            }
            Operation::DeleteWorkspace { id } => {
                if !proposed
                    .workspaces
                    .iter()
                    .any(|workspace| workspace.id == id)
                {
                    return Err(Error::invalid(format!("Unknown workspace {id}")));
                }
                proposed.workspaces.retain(|workspace| workspace.id != id);
            }
            Operation::UpdateBlueprint { fields } => {
                patch(&mut proposed, fields, &["title", "goal"])?;
            }
        }
        if proposed.nodes.len() > MAX_NODES
            || proposed.edges.len() > MAX_EDGES
            || proposed.workspaces.len() > MAX_WORKSPACES
        {
            return Err(Error::invalid("Blueprint item limit exceeded"));
        }
    }
    validate(&proposed)?;
    Ok(proposed)
}

fn assign_id(value: &mut Value, prefix: &str) -> Result<(), Error> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| Error::invalid("Expected an object"))?;
    object.entry("id").or_insert_with(|| json!(new_id(prefix)));
    Ok(())
}

fn patch<T: serde::Serialize + serde::de::DeserializeOwned>(
    target: &mut T,
    fields: BTreeMap<String, Value>,
    allowed: &[&str],
) -> Result<(), Error> {
    if fields.is_empty()
        || fields
            .keys()
            .any(|field| !allowed.contains(&field.as_str()))
    {
        return Err(Error::invalid("Empty update or unsupported field"));
    }
    let mut value = serde_json::to_value(&*target)?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| Error::invalid("Expected an object"))?;
    object.extend(fields);
    *target = serde_json::from_value(value)?;
    Ok(())
}

pub(crate) fn validate(definition: &Definition) -> Result<(), Error> {
    text(&definition.title, "title", 512, true)?;
    text(&definition.goal, "goal", 64_000, false)?;
    if definition.nodes.len() > MAX_NODES
        || definition.edges.len() > MAX_EDGES
        || definition.workspaces.len() > MAX_WORKSPACES
        || serde_json::to_vec(definition)?.len() > MAX_BLUEPRINT_BYTES
    {
        return Err(Error::invalid("Blueprint size limit exceeded"));
    }
    let mut workspaces = BTreeSet::new();
    for workspace in &definition.workspaces {
        short_id(&workspace.id)?;
        text(&workspace.title, "workspace.title", 512, true)?;
        if !workspaces.insert(workspace.id.as_str()) {
            return Err(structure("Duplicate workspace ID"));
        }
        if let Some(path) = &workspace.path {
            text(path, "workspace.path", 4096, true)?;
        }
        if workspace.kind == WorkspaceKind::Existing && workspace.path.is_none() {
            return Err(Error::invalid("An existing workspace requires a path"));
        }
    }
    let mut nodes = BTreeMap::new();
    for node in &definition.nodes {
        short_id(&node.id)?;
        text(&node.title, "node.title", 512, false)?;
        text(&node.goal, "node.goal", 64_000, false)?;
        text(&node.acceptance, "node.acceptance", 64_000, false)?;
        if !node.agent.is_object() || serde_json::to_vec(&node.agent)?.len() > 32_000 {
            return Err(Error::invalid(
                "node.agent must be an object of at most 32000 bytes",
            ));
        }
        if !node.position.x.is_finite()
            || !node.position.y.is_finite()
            || node.position.x.abs() > 1_000_000.0
            || node.position.y.abs() > 1_000_000.0
        {
            return Err(Error::invalid(
                "Node position is outside the supported range",
            ));
        }
        if nodes.insert(node.id.as_str(), node).is_some() {
            return Err(structure("Duplicate node ID"));
        }
        if node
            .workspace
            .as_ref()
            .is_some_and(|workspace| !workspaces.contains(workspace.as_str()))
        {
            return Err(structure(format!(
                "Node {} references a missing workspace; explicitly clear or replace the reference",
                node.id
            )));
        }
    }
    let mut parents = Vec::new();
    for node in &definition.nodes {
        if let Some(parent) = &node.parent {
            if !nodes
                .get(parent.as_str())
                .is_some_and(|parent| parent.kind == NodeKind::Group)
            {
                return Err(structure(format!(
                    "Node {} requires an existing group parent",
                    node.id
                )));
            }
            parents.push((parent.as_str(), node.id.as_str()));
        }
    }
    dag(&nodes, parents, "Group containment must be acyclic")?;
    let mut unique_edges = BTreeSet::new();
    for edge in &definition.edges {
        if !nodes.contains_key(edge.from.as_str()) || !nodes.contains_key(edge.to.as_str()) {
            return Err(structure(
                "Edge endpoint does not exist; delete affected edges explicitly",
            ));
        }
        if !unique_edges.insert(edge) {
            return Err(structure("Duplicate edge"));
        }
    }
    dag(
        &nodes,
        definition
            .edges
            .iter()
            .map(|edge| (edge.from.as_str(), edge.to.as_str()))
            .collect(),
        "Dependencies must form a DAG",
    )
}

fn structure(message: impl Into<String>) -> Error {
    Error::new("invalid_structure", message)
}

fn dag<'a>(
    nodes: &BTreeMap<&'a str, &'a Node>,
    edges: Vec<(&'a str, &'a str)>,
    message: &str,
) -> Result<(), Error> {
    let mut indegrees: BTreeMap<&str, usize> = nodes.keys().map(|id| (*id, 0)).collect();
    let mut outgoing: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (from, to) in edges {
        *indegrees.entry(to).or_default() += 1;
        outgoing.entry(from).or_default().push(to);
    }
    let mut ready: VecDeque<&str> = indegrees
        .iter()
        .filter(|(_, degree)| **degree == 0)
        .map(|(id, _)| *id)
        .collect();
    let mut visited = 0;
    while let Some(id) = ready.pop_front() {
        visited += 1;
        if let Some(children) = outgoing.get(id) {
            for child in children {
                if let Some(degree) = indegrees.get_mut(child) {
                    *degree -= 1;
                    if *degree == 0 {
                        ready.push_back(child);
                    }
                }
            }
        }
    }
    if visited != nodes.len() {
        return Err(structure(message));
    }
    Ok(())
}

fn indexed(definition: &Definition) -> Result<Value, Error> {
    let mut value = serde_json::to_value(definition)?;
    for collection in ["nodes", "workspaces", "edges"] {
        let entries = value[collection]
            .as_array()
            .ok_or_else(|| Error::invalid("Invalid collection"))?;
        let mut object = Map::new();
        for entry in entries {
            let key = if collection == "edges" {
                format!(
                    "{}~{}",
                    entry["from"].as_str().unwrap_or_default(),
                    entry["to"].as_str().unwrap_or_default()
                )
            } else {
                entry["id"].as_str().unwrap_or_default().to_string()
            };
            object.insert(key, entry.clone());
        }
        value[collection] = Value::Object(object);
    }
    Ok(value)
}

pub(crate) fn merge(
    base: &Definition,
    current: &Definition,
    proposed: &Definition,
    revision: i64,
) -> Result<Definition, Error> {
    let mut conflicts = Vec::new();
    let mut merged = merge_value(
        "",
        Some(&indexed(base)?),
        Some(&indexed(current)?),
        Some(&indexed(proposed)?),
        &mut conflicts,
    )
    .ok_or_else(|| Error::invalid("Invalid merge"))?;
    if !conflicts.is_empty() {
        return Err(Error::conflict(revision, conflicts));
    }
    for collection in ["nodes", "workspaces", "edges"] {
        let object = merged[collection]
            .as_object()
            .ok_or_else(|| Error::invalid("Invalid merge collection"))?;
        merged[collection] = Value::Array(object.values().cloned().collect());
    }
    let merged: Definition = serde_json::from_value(merged)?;
    if let Err(error) = validate(&merged) {
        if current != base {
            return Err(Error::conflict(
                revision,
                vec![
                    json!({"path":"/structure","base":counts(base),"current":counts(current),"proposed":counts(proposed),"reason":error.message}),
                ],
            ));
        }
        return Err(error);
    }
    Ok(merged)
}

fn counts(definition: &Definition) -> Value {
    json!({"nodes":definition.nodes.len(),"workspaces":definition.workspaces.len(),"edges":definition.edges.len()})
}

fn merge_value(
    path: &str,
    base: Option<&Value>,
    current: Option<&Value>,
    proposed: Option<&Value>,
    conflicts: &mut Vec<Value>,
) -> Option<Value> {
    if proposed == base {
        return current.cloned();
    }
    if current == base || current == proposed {
        return proposed.cloned();
    }
    if let (
        Some(Value::Object(base)),
        Some(Value::Object(current)),
        Some(Value::Object(proposed)),
    ) = (base, current, proposed)
    {
        let keys: BTreeSet<&String> = base
            .keys()
            .chain(current.keys())
            .chain(proposed.keys())
            .collect();
        let mut result = Map::new();
        for key in keys {
            let escaped = key.replace('~', "~0").replace('/', "~1");
            if let Some(value) = merge_value(
                &format!("{path}/{escaped}"),
                base.get(key),
                current.get(key),
                proposed.get(key),
                conflicts,
            ) {
                result.insert(key.clone(), value);
            }
        }
        return Some(Value::Object(result));
    }
    conflicts.push(json!({"path":path,"base":base,"current":current,"proposed":proposed}));
    current.cloned()
}

pub(crate) fn changes(before: &Definition, after: &Definition) -> Result<Value, Error> {
    let before_nodes: BTreeMap<&str, &Node> = before
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let after_nodes: BTreeSet<&str> = after.nodes.iter().map(|node| node.id.as_str()).collect();
    let before_workspaces: BTreeMap<&str, &Workspace> = before
        .workspaces
        .iter()
        .map(|workspace| (workspace.id.as_str(), workspace))
        .collect();
    let after_workspaces: BTreeSet<&str> = after
        .workspaces
        .iter()
        .map(|workspace| workspace.id.as_str())
        .collect();
    let before_edges: BTreeSet<&Edge> = before.edges.iter().collect();
    let after_edges: BTreeSet<&Edge> = after.edges.iter().collect();
    let mut operations = Vec::new();
    let mut fields = Map::new();
    if before.title != after.title {
        fields.insert("title".into(), json!(after.title));
    }
    if before.goal != after.goal {
        fields.insert("goal".into(), json!(after.goal));
    }
    if !fields.is_empty() {
        operations.push(json!({"op":"update_blueprint","fields":fields}));
    }
    for edge in &before.edges {
        if !after_edges.contains(edge) {
            operations.push(json!({"op":"delete_edge","from":edge.from,"to":edge.to}));
        }
    }
    for node in &before.nodes {
        if !after_nodes.contains(node.id.as_str()) {
            operations.push(json!({"op":"delete_node","id":node.id}));
        }
    }
    for workspace in &before.workspaces {
        if !after_workspaces.contains(workspace.id.as_str()) {
            operations.push(json!({"op":"delete_workspace","id":workspace.id}));
        }
    }
    for workspace in &after.workspaces {
        if before_workspaces.get(workspace.id.as_str()).copied() != Some(workspace) {
            operations.push(json!({"op":"put_workspace","workspace":workspace}));
        }
    }
    for node in &after.nodes {
        if let Some(previous) = before_nodes.get(node.id.as_str()) {
            let old = serde_json::to_value(previous)?;
            let new = serde_json::to_value(node)?;
            let fields: Map<String, Value> = new
                .as_object()
                .ok_or_else(|| Error::invalid("Invalid node"))?
                .iter()
                .filter(|(key, value)| old[*key] != **value)
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            if !fields.is_empty() {
                operations.push(json!({"op":"update_node","id":node.id,"fields":fields}));
            }
        } else {
            operations.push(json!({"op":"add_node","node":node}));
        }
    }
    for edge in &after.edges {
        if !before_edges.contains(edge) {
            operations.push(json!({"op":"add_edge","from":edge.from,"to":edge.to}));
        }
    }
    Ok(json!({"operations":operations}))
}
