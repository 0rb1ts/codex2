use codex_task_graph::ExecutionState;
use codex_task_graph::GraphGuard;
use codex_task_graph::Node;
use serde_json::Value;
use serde_json::json;

fn agent_name(graph: &GraphGuard, thread: &str) -> String {
    if graph.graph().root_thread_id.as_deref() == Some(thread) {
        return "root".into();
    }
    graph
        .graph()
        .assignments
        .values()
        .find(|assignment| assignment.child_thread_id.as_deref() == Some(thread))
        .map(|assignment| format!("agent:{}", assignment.main_node_id))
        .unwrap_or_else(|| "other".into())
}

fn node_view(graph: &GraphGuard, thread: &str, node: &Node, value: &mut Value) {
    let writable = node.owner.as_deref() == Some(thread)
        && !graph.graph().assignments.values().any(|assignment| {
            (assignment.state == ExecutionState::Starting
                && assignment.transferred_nodes.contains(&node.id))
                || (assignment.state.is_active() && assignment.contract.inputs.contains(&node.id))
        });
    let Some(object) = value.as_object_mut() else {
        return;
    };
    for field in ["version", "assignment_id", "assignment", "deleted"] {
        object.remove(field);
    }
    for field in [
        "summary",
        "details",
        "result",
        "validation",
        "next_step",
        "depends_on",
        "related_to",
    ] {
        if object.get(field).is_some_and(|value| {
            value.as_str() == Some("") || value.as_array().is_some_and(Vec::is_empty)
        }) {
            object.remove(field);
        }
    }
    object.insert(
        "owner".into(),
        node.owner
            .as_deref()
            .map(|owner| json!(agent_name(graph, owner)))
            .unwrap_or(Value::Null),
    );
    object.insert(
        "access".into(),
        json!(if writable { "write" } else { "read_only" }),
    );
}

pub(super) fn model_view(graph: &GraphGuard, thread: &str, kind: &str, mut value: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        for field in [
            "revision",
            "macro_revision",
            "transaction_id",
            "assignment_id",
            "execution_epoch",
            "thread_id",
        ] {
            object.remove(field);
        }
    }
    match kind {
        "apply" => {
            for field in ["changed", "changed_results"] {
                if let Some(items) = value.get_mut(field).and_then(Value::as_array_mut) {
                    *items = items
                        .iter()
                        .filter_map(|item| item.get("id").cloned())
                        .collect();
                }
            }
        }
        "read" | "search" | "focus" => {
            if let Some(nodes) = value.get_mut("nodes").and_then(Value::as_array_mut) {
                for item in nodes {
                    if let Some(node) = item
                        .get("id")
                        .and_then(Value::as_str)
                        .and_then(|id| graph.graph().nodes.get(id))
                    {
                        node_view(graph, thread, node, item);
                    }
                }
            }
            if let Some(node) = value
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| graph.graph().nodes.get(id))
            {
                node_view(graph, thread, node, &mut value);
            }
            if let Some(assignments) = value
                .get_mut("active_assignments")
                .and_then(Value::as_array_mut)
            {
                for assignment in assignments {
                    if let Some(object) = assignment.as_object_mut() {
                        if let Some(child) = object
                            .remove("child_thread_id")
                            .and_then(|value| value.as_str().map(str::to_owned))
                        {
                            object.insert("agent".into(), json!(agent_name(graph, &child)));
                        }
                        object.remove("id");
                    }
                }
            }
            value["viewer"] = json!(agent_name(graph, thread));
        }
        "assignment" => value["agent"] = json!(agent_name(graph, thread)),
        "result" => {
            if let Some(owner) = value
                .as_object_mut()
                .and_then(|object| object.remove("owner_thread_id"))
                .and_then(|value| value.as_str().map(str::to_owned))
            {
                value["owner"] = json!(agent_name(graph, &owner));
            }
        }
        _ => {}
    }
    value
}
