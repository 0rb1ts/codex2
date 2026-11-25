use crate::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::collections::BTreeSet;

fn add(id: &str, parent: Option<&str>) -> Operation {
    Operation::Add {
        id: id.into(),
        title: id.into(),
        parent: parent.map(str::to_string),
        position: 0,
    }
}

fn edit(id: &str, version: u64, field: &str, value: serde_json::Value) -> Operation {
    Operation::Update {
        id: id.into(),
        expected_version: Some(version),
        fields: BTreeMap::from([(field.into(), value)]),
    }
}

fn contract() -> TaskContract {
    TaskContract {
        objective: "Summarize articles".into(),
        acceptance: "Saved summaries".into(),
        inputs: Vec::new(),
    }
}

#[test]
fn owned_structure_edits_preserve_other_agents_input_leases() {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut graph = store.lock(&id).unwrap();
    graph.configure(true).unwrap();
    graph.bind_root("root").unwrap();
    graph
        .apply(
            "root",
            Some("turn"),
            "create",
            "root",
            None,
            vec![add("main", None)],
        )
        .unwrap();
    let assignment = graph
        .reserve_assignment("root", "turn", "spawn", "main", 1, contract())
        .unwrap();
    graph.activate_assignment(&assignment.id, "child").unwrap();
    graph
        .apply(
            "child",
            Some("work"),
            "create",
            "child",
            None,
            vec![
                add("group", Some("main")),
                add("input", Some("group")),
                add("worker", Some("main")),
            ],
        )
        .unwrap();
    let mut input_contract = contract();
    input_contract.inputs = vec!["input".into()];
    let nested = graph
        .reserve_assignment("child", "work", "nested", "worker", 1, input_contract)
        .unwrap();
    graph.activate_assignment(&nested.id, "grandchild").unwrap();
    let operations = serde_json::from_value(json!([
        {"op":"move","id":"group","parent":"main"}
    ]))
    .unwrap();
    let error = graph
        .apply(
            "child",
            Some("work"),
            "move-input-ancestor",
            "child",
            None,
            operations,
        )
        .unwrap_err();
    assert!(error.to_string().contains("active assignment"));
    let operations = serde_json::from_value(json!([
        {"op":"delete","id":"group","subtree":true}
    ]))
    .unwrap();
    assert!(
        graph
            .apply(
                "child",
                Some("work"),
                "delete-input",
                "child",
                None,
                operations
            )
            .is_err()
    );
    assert!(!graph.graph().nodes["input"].deleted);
    assert_eq!(graph.graph().nodes["group"].version, 1);
}

#[test]
fn ui_pages_include_assignment_metadata_without_node_bodies() {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut guard = store.lock(&id).unwrap();
    guard.configure(true).unwrap();
    guard.bind_root("root").unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "create",
            "root",
            None,
            vec![add("a", None), add("b", Some("a"))],
        )
        .unwrap();
    let assignment = guard
        .reserve_assignment("root", "t1", "spawn", "b", 1, contract())
        .unwrap();
    guard.activate_assignment(&assignment.id, "child").unwrap();
    let first = guard.read("root", &json!({"view":"ui","limit":1})).unwrap();
    assert_eq!(first["enabled"], true);
    assert_eq!(first["total_nodes"], 2);
    assert_eq!(first["can_configure"], false);
    assert_eq!(first["nodes"][0]["id"], "a");
    assert_eq!(first["next_offset"], 1);
    let second = guard
        .read("root", &json!({"view":"ui","offset":1,"limit":1}))
        .unwrap();
    assert_eq!(second["revision"], first["revision"]);
    assert_eq!(second["nodes"][0]["parent"], "a");
    assert_eq!(second["nodes"][0]["owner"], "child");
    assert_eq!(second["nodes"][0]["assignment"]["child_thread_id"], "child");
    assert_eq!(second["nodes"][0]["assignment"]["state"], "running");
    assert!(second["nodes"][0].get("details").is_none());
    assert!(second["nodes"][0]["assignment"].get("contract").is_none());
    assert!(second["next_offset"].is_null());
    assert_eq!(
        guard.read("child", &json!({"view":"ui"})).unwrap()["can_configure"],
        false
    );
}

#[test]
fn delegated_ownership_and_active_rewind_protection_survive_reload() {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut guard = store.lock(&id).unwrap();
    guard.configure(true).unwrap();
    guard.bind_root("root").unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "create",
            "root",
            None,
            vec![add("root-node", None), add("child-node", Some("root-node"))],
        )
        .unwrap();
    let assignment = guard
        .reserve_assignment("root", "t1", "spawn", "child-node", 1, contract())
        .unwrap();
    assert!(
        guard
            .apply(
                "root",
                Some("t1"),
                "reserved",
                "root",
                None,
                vec![edit("child-node", 1, "summary", json!("racing edit"))]
            )
            .is_err()
    );
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(!preview.can_rollback);
    assert!(!preview.protected.is_empty());
    guard.activate_assignment(&assignment.id, "child").unwrap();
    drop(guard);
    let mut guard = store.lock(&id).unwrap();
    assert!(
        guard
            .apply(
                "root",
                Some("t2"),
                "forge",
                "root",
                None,
                vec![edit("child-node", 2, "owner", json!("root"))]
            )
            .is_err()
    );
    assert!(
        guard
            .apply(
                "root",
                Some("t2"),
                "ancestor",
                "root",
                None,
                vec![Operation::Delete {
                    id: "root-node".into(),
                    expected_version: Some(1),
                    subtree: true
                }]
            )
            .is_err()
    );
    guard
        .apply(
            "child",
            Some("child-turn"),
            "child-edit",
            "child",
            None,
            vec![
                edit("child-node", 2, "status", json!("in_progress")),
                add("grandchild", Some("child-node")),
            ],
        )
        .unwrap();
    assert!(
        guard
            .apply(
                "outsider",
                Some("other"),
                "outside",
                "outsider",
                None,
                vec![add("intruder", None)]
            )
            .is_err()
    );
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(!preview.can_rollback);
    guard.finish_rewind("root", "t1", preview, true).unwrap();
    assert_eq!(
        guard.graph().assignments[&assignment.id].state,
        ExecutionState::Running
    );
    guard
        .set_execution_state(&assignment.id, 1, ExecutionState::Completed)
        .unwrap();
    assert_eq!(
        guard.graph().nodes["child-node"].owner.as_deref(),
        Some("child")
    );
    assert!(
        guard
            .apply(
                "root",
                Some("t3"),
                "steal",
                "root",
                None,
                vec![edit("child-node", 3, "summary", json!("steal"))]
            )
            .is_err()
    );
}

#[test]
fn nested_assignment_and_stale_preview_cannot_bypass_protection() {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut guard = store.lock(&id).unwrap();
    guard.configure(true).unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "create",
            "root",
            None,
            vec![add("a", None), add("b", Some("a")), add("c", Some("b"))],
        )
        .unwrap();
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    let first = guard
        .reserve_assignment("root", "t1", "spawn-a", "b", 1, contract())
        .unwrap();
    guard.activate_assignment(&first.id, "child").unwrap();
    let second = guard
        .reserve_assignment("child", "ct1", "spawn-b", "c", 2, contract())
        .unwrap();
    guard.activate_assignment(&second.id, "grandchild").unwrap();
    assert!(guard.finish_rewind("root", "t1", preview, false).is_err());
    assert!(
        guard
            .apply(
                "child",
                Some("ct2"),
                "overwrite",
                "child",
                None,
                vec![edit("c", 3, "summary", json!("not allowed"))]
            )
            .is_err()
    );
    guard
        .set_execution_state(&first.id, 1, ExecutionState::Completed)
        .unwrap();
    guard
        .set_execution_state(&second.id, 1, ExecutionState::Waiting)
        .unwrap();
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(!preview.protected.is_empty());
    assert!(!preview.can_rollback);
    assert!(guard.configure(false).is_err());
    assert!(
        guard
            .set_execution_state(&second.id, 2, ExecutionState::Cancelled)
            .is_err()
    );
}

#[test]
fn micro_edits_do_not_republish_macro_and_retries_report_rewound_operations() {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut guard = store.lock(&id).unwrap();
    guard.configure(true).unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "create",
            "root",
            None,
            vec![add("a", None)],
        )
        .unwrap();
    let revision = guard.graph().revision;
    assert_eq!(guard.publish_macro("root", revision).unwrap(), 1);
    guard
        .apply(
            "root",
            Some("t2"),
            "details",
            "root",
            None,
            vec![edit("a", 1, "details", json!("micro details"))],
        )
        .unwrap();
    assert_eq!(guard.graph().macro_revision, 1);
    assert_eq!(
        guard.publish_macro("root", guard.graph().revision).unwrap(),
        1
    );
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t2".into()]));
    guard.finish_rewind("root", "t2", preview, false).unwrap();
    let retry = guard
        .apply(
            "root",
            Some("t2"),
            "details",
            "root",
            None,
            vec![edit("a", 1, "details", json!("micro details"))],
        )
        .unwrap();
    assert_eq!(retry["active"], false);
}

#[test]
fn spawn_only_turn_is_protected_even_without_node_edits() {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut guard = store.lock(&id).unwrap();
    guard.configure(true).unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "create",
            "root",
            None,
            vec![add("a", None)],
        )
        .unwrap();
    let assignment = guard
        .reserve_assignment("root", "t2", "spawn", "a", 1, contract())
        .unwrap();
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t2".into()]));
    assert!(preview.transaction_ids.is_empty());
    assert!(!preview.protected.is_empty());
    assert!(!preview.can_rollback);
    guard.activate_assignment(&assignment.id, "child").unwrap();
    guard
        .set_execution_state(&assignment.id, 1, ExecutionState::Completed)
        .unwrap();
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t2".into()]));
    assert!(preview.protected.is_empty());
    assert!(!preview.conflicts.is_empty());
}

#[test]
fn rewind_cannot_indirectly_update_an_active_dependents_review_flag() {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut guard = store.lock(&id).unwrap();
    guard.configure(true).unwrap();
    guard
        .apply(
            "root",
            Some("t0"),
            "setup",
            "root",
            None,
            vec![
                add("input", None),
                add("work", None),
                edit("work", 1, "depends_on", json!(["input"])),
            ],
        )
        .unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "edit",
            "root",
            None,
            vec![edit("input", 1, "summary", json!("changed"))],
        )
        .unwrap();
    let assignment = guard
        .reserve_assignment("root", "t2", "spawn", "work", 2, contract())
        .unwrap();
    guard.activate_assignment(&assignment.id, "child").unwrap();
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(!preview.can_rollback);
    assert!(
        preview
            .protected
            .iter()
            .any(|impact| impact.node_id == "work")
    );
    assert!(!guard.graph().nodes["work"].needs_review);
}
