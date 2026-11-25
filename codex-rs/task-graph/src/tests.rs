use super::*;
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

fn update(id: &str, version: u64, field: &str, value: serde_json::Value) -> Operation {
    Operation::Update {
        id: id.into(),
        expected_version: Some(version),
        fields: BTreeMap::from([(field.into(), value)]),
    }
}

fn setup() -> (tempfile::TempDir, GraphStore, String) {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    store.lock(&id).unwrap().configure(true).unwrap();
    (home, store, id)
}

#[test]
fn graph_probe_batch_allows_moves_without_positions() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply(
            "root",
            Some("turn"),
            "setup",
            "agent",
            None,
            vec![add("graph_test", None)],
        )
        .unwrap();
    let operations: Vec<Operation> = serde_json::from_value(json!([
        {"op":"add","id":"graph_probe","parent":"graph_test","title":"Probe"},
        {"op":"update","id":"graph_probe","fields":{"status":"in_progress","summary":"Testing"}},
        {"op":"update","id":"graph_probe","fields":{"status":"done","summary":"Verified"}},
        {"op":"add","id":"graph_temp","parent":"graph_test","title":"Temporary node"},
        {"op":"move","id":"graph_temp","parent":null},
        {"op":"delete","id":"graph_temp"},
        {"op":"restore","id":"graph_temp"},
        {"op":"move","id":"graph_temp","parent":"graph_test"},
        {"op":"update","id":"graph_temp","fields":{"status":"done","summary":"Verified"}}
    ]))
    .unwrap();
    let receipt = graph
        .apply(
            "root",
            Some("turn"),
            "probe",
            "agent",
            None,
            operations.clone(),
        )
        .unwrap();
    assert_eq!(graph.graph().nodes["graph_probe"].status, Status::Done);
    let node = &graph.graph().nodes["graph_temp"];
    assert_eq!(node.parent.as_deref(), Some("graph_test"));
    assert_eq!(node.status, Status::Done);
    assert_eq!(node.position, 0);
    assert_eq!(node.version, 6);
    assert!(!node.deleted);
    let retry = graph
        .apply("root", Some("turn"), "probe", "agent", None, operations)
        .unwrap();
    assert_eq!(receipt["transaction_id"], retry["transaction_id"]);
    assert_eq!(graph.graph().nodes["graph_temp"].version, 6);
}

#[test]
fn omitted_move_position_preserves_existing_order() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply(
            "root",
            Some("turn"),
            "setup",
            "agent",
            None,
            vec![add("phase", None)],
        )
        .unwrap();
    let operations = serde_json::from_value(json!([
        {"op":"add","id":"leaf","title":"Leaf","parent":"phase","position":7},
        {"op":"move","id":"leaf","parent":null},
        {"op":"move","id":"leaf","parent":"phase"}
    ]))
    .unwrap();
    graph
        .apply("root", Some("turn"), "move", "agent", None, operations)
        .unwrap();
    assert_eq!(graph.graph().nodes["leaf"].position, 7);
    let operations = serde_json::from_value(json!([
        {"op":"move","id":"leaf","parent":null,"position":2},
        {"op":"move","id":"leaf","parent":"phase"}
    ]))
    .unwrap();
    graph
        .apply("root", Some("turn"), "reorder", "agent", None, operations)
        .unwrap();
    assert_eq!(graph.graph().nodes["leaf"].position, 2);
}

#[test]
fn move_defaults_keep_the_parent_unless_explicitly_changed() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply(
            "root",
            Some("turn"),
            "setup",
            "agent",
            None,
            vec![add("phase", None)],
        )
        .unwrap();
    let operations = serde_json::from_value(json!([
        {"op":"add","id":"leaf","title":"Leaf","parent":"phase","position":7},
        {"op":"move","id":"leaf","position":2}
    ]))
    .unwrap();
    graph
        .apply("root", Some("turn"), "reorder", "agent", None, operations)
        .unwrap();
    assert_eq!(graph.graph().nodes["leaf"].parent.as_deref(), Some("phase"));
    assert_eq!(graph.graph().nodes["leaf"].position, 2);
    let operations = serde_json::from_value(json!([
        {"op":"move","id":"leaf","parent":null},
        {"op":"move","id":"leaf","position":3}
    ]))
    .unwrap();
    graph
        .apply("root", Some("turn"), "root", "agent", None, operations)
        .unwrap();
    assert_eq!(graph.graph().nodes["leaf"].parent, None);
    assert_eq!(graph.graph().nodes["leaf"].position, 3);
}

#[test]
fn unversioned_edits_are_sequential_atomic_and_idempotent() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply(
            "root",
            Some("turn"),
            "create",
            "agent",
            None,
            vec![add("phase", None)],
        )
        .unwrap();
    let operations: Vec<Operation> = serde_json::from_value(json!([
        {"op":"update","id":"phase","fields":{"status":"in_progress"}},
        {"op":"move","id":"phase","parent":null,"position":2}
    ]))
    .unwrap();
    let receipt = graph
        .apply(
            "root",
            Some("turn"),
            "edit",
            "agent",
            None,
            operations.clone(),
        )
        .unwrap();
    assert_eq!(graph.graph().nodes["phase"].version, 3);
    assert_eq!(graph.graph().nodes["phase"].position, 2);
    let retry = graph
        .apply("root", Some("turn"), "edit", "agent", None, operations)
        .unwrap();
    assert_eq!(receipt["transaction_id"], retry["transaction_id"]);
    assert_eq!(graph.graph().nodes["phase"].version, 3);
    let before = graph.graph().nodes["phase"].clone();
    let revision = graph.graph().revision;
    let invalid = serde_json::from_value(json!([
        {"op":"update","id":"phase","fields":{"status":"done"}},
        {"op":"move","id":"phase","parent":"missing","position":0}
    ]))
    .unwrap();
    let error = graph
        .apply("root", Some("turn"), "invalid", "agent", None, invalid)
        .unwrap_err();
    assert!(error.to_string().contains("operations[1]"));
    assert!(error.to_string().contains("no graph edits were committed"));
    assert_eq!(graph.graph().nodes["phase"], before);
    assert_eq!(graph.graph().revision, revision);
    let guarded = serde_json::from_value(json!([
        {"op":"update","id":"phase","fields":{"status":"done"}},
        {"op":"move","id":"phase","expected_version":3,"parent":null,"position":0}
    ]))
    .unwrap();
    assert!(
        graph
            .apply("root", Some("turn"), "stale", "agent", None, guarded)
            .is_err()
    );
    assert_eq!(graph.graph().nodes["phase"], before);
    let restore = serde_json::from_value(json!([
        {"op":"delete","id":"phase"},
        {"op":"restore","id":"phase"}
    ]))
    .unwrap();
    graph
        .apply("root", Some("turn"), "restore", "agent", None, restore)
        .unwrap();
    assert_eq!(graph.graph().nodes["phase"].version, 5);
    assert!(!graph.graph().nodes["phase"].deleted);
}

#[test]
fn legacy_versioned_operations_keep_their_serialized_identity() {
    let original = json!([
        {"op":"update","id":"phase","expected_version":1,"fields":{"status":"done"}},
        {"op":"move","id":"phase","expected_version":2,"parent":null,"position":1},
        {"op":"result","action":{"op":"publish","id":"summary","expected_version":3}}
    ]);
    let operations: Vec<Operation> = serde_json::from_value(original.clone()).unwrap();
    assert_eq!(serde_json::to_value(operations).unwrap(), original);
}

#[test]
fn edits_are_atomic_versioned_private_and_idempotent() {
    let (home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    let result = graph
        .apply(
            "root",
            Some("turn-1"),
            "call-1",
            "agent",
            None,
            vec![add("a", None)],
        )
        .unwrap();
    let retry = graph
        .apply(
            "root",
            Some("turn-1"),
            "call-1",
            "agent",
            None,
            vec![add("a", None)],
        )
        .unwrap();
    assert_eq!(result["transaction_id"], retry["transaction_id"]);
    assert!(
        graph
            .apply(
                "root",
                Some("turn-1"),
                "call-1",
                "agent",
                None,
                vec![add("b", None)]
            )
            .is_err()
    );
    assert!(
        graph
            .apply(
                "root",
                Some("turn-2"),
                "bad",
                "agent",
                None,
                vec![add("b", None), add("bad", Some("missing"))]
            )
            .is_err()
    );
    assert!(!graph.graph().nodes.contains_key("b"));
    assert!(
        graph
            .apply(
                "root",
                Some("turn-2"),
                "stale",
                "agent",
                None,
                vec![update("a", 0, "status", json!("done"))]
            )
            .is_err()
    );
    assert!(store.lock(&id).is_err());
    drop(graph);
    assert_eq!(store.lock(&id).unwrap().graph().nodes.len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(home.path().join("task-graphs").join(format!("{id}.json")))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}

#[test]
fn hierarchy_cycles_and_implicit_subtree_deletion_are_rejected() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply(
            "root",
            Some("t1"),
            "c1",
            "agent",
            None,
            vec![add("a", None), add("b", Some("a"))],
        )
        .unwrap();
    assert!(
        graph
            .apply(
                "root",
                Some("t2"),
                "c2",
                "agent",
                None,
                vec![Operation::Move {
                    id: "a".into(),
                    expected_version: Some(1),
                    parent: Some(Some("b".into())),
                    position: Some(0)
                }]
            )
            .is_err()
    );
    assert!(
        graph
            .apply(
                "root",
                Some("t2"),
                "c3",
                "agent",
                None,
                vec![Operation::Delete {
                    id: "a".into(),
                    expected_version: Some(1),
                    subtree: false
                }]
            )
            .is_err()
    );
    graph
        .apply(
            "root",
            Some("t2"),
            "c4",
            "agent",
            None,
            vec![Operation::Delete {
                id: "a".into(),
                expected_version: Some(1),
                subtree: true,
            }],
        )
        .unwrap();
    assert!(graph.graph().nodes.values().all(|node| node.deleted));
    graph
        .apply(
            "root",
            Some("t3"),
            "c5",
            "agent",
            None,
            vec![
                Operation::Restore {
                    id: "a".into(),
                    expected_version: Some(2),
                },
                Operation::Restore {
                    id: "b".into(),
                    expected_version: Some(2),
                },
            ],
        )
        .unwrap();
    assert!(graph.graph().nodes.values().all(|node| !node.deleted));
}

#[test]
fn rewind_preserves_independent_human_fields_and_hides_undone_memory() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply(
            "root",
            Some("t1"),
            "c1",
            "agent",
            None,
            vec![add("a", None)],
        )
        .unwrap();
    graph
        .apply(
            "root",
            Some("t2"),
            "c2",
            "agent",
            None,
            vec![update("a", 1, "status", json!("done"))],
        )
        .unwrap();
    graph
        .apply(
            "root",
            None,
            "human-1",
            "user",
            None,
            vec![update("a", 2, "title", json!("User title"))],
        )
        .unwrap();
    let preview = graph.preview_rewind("root", &BTreeSet::from(["t2".into()]));
    assert!(preview.can_rollback);
    graph.finish_rewind("root", "t2", preview, false).unwrap();
    assert_eq!(graph.graph().nodes["a"].title, "User title");
    assert_eq!(graph.graph().nodes["a"].status, Status::Pending);
    assert!(
        graph
            .preview_rewind("root", &BTreeSet::from(["t2".into()]))
            .direct
            .is_empty()
    );
    assert_eq!(graph.graph().events.len(), 4);
}

#[test]
fn rewind_detects_shared_children_and_overlapping_updates_without_mutating() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply("root", Some("t1"), "c1", "root", None, vec![add("a", None)])
        .unwrap();
    graph
        .apply(
            "root",
            Some("child-t1"),
            "c2",
            "child",
            None,
            vec![
                add("b", Some("a")),
                update("a", 1, "summary", json!("Child observation")),
            ],
        )
        .unwrap();
    let preview = graph.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(!preview.can_rollback);
    assert!(!preview.conflicts.is_empty());
    assert!(graph.finish_rewind("root", "t1", preview, false).is_err());
    assert_eq!(graph.graph().nodes.len(), 2);
    let preview = graph.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    graph.finish_rewind("root", "t1", preview, true).unwrap();
    assert_eq!(graph.graph().nodes.len(), 2);
    assert!(graph.graph().reconciliation_required);
}

#[test]
fn rewind_rejects_orphaned_later_children_and_marks_dependency_results() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply("root", Some("t1"), "c1", "root", None, vec![add("a", None)])
        .unwrap();
    graph
        .apply(
            "root",
            Some("c-t1"),
            "c2",
            "child",
            None,
            vec![add("b", Some("a"))],
        )
        .unwrap();
    let preview = graph.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(preview.conflicts.iter().any(|impact| impact.node_id == "b"));
    graph
        .apply(
            "root",
            Some("c-t2"),
            "c3",
            "child",
            None,
            vec![
                Operation::Move {
                    id: "b".into(),
                    expected_version: Some(1),
                    parent: Some(None),
                    position: Some(0),
                },
                update("b", 2, "depends_on", json!(["a"])),
            ],
        )
        .unwrap();
    let preview = graph.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(preview.can_rollback);
    assert_eq!(preview.dependents.len(), 1);
    graph.finish_rewind("root", "t1", preview, false).unwrap();
    assert!(graph.graph().nodes["a"].deleted);
    assert!(graph.graph().nodes["b"].needs_review);
}

#[test]
fn views_are_bounded_and_independent_forks_copy_only_current_projection() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    graph
        .apply(
            "root",
            Some("t1"),
            "c1",
            "root",
            None,
            (0..60)
                .map(|index| add(&format!("n{index}"), None))
                .collect(),
        )
        .unwrap();
    graph.set_focus("root", Some("n59")).unwrap();
    let overview = graph.overview("root", 10);
    assert_eq!(overview.nodes.len(), 10);
    assert_eq!(overview.omitted_nodes, 50);
    assert_eq!(overview.nodes[0].id, "n59");
    drop(graph);
    let fork_id = uuid::Uuid::now_v7().to_string();
    store.fork(&id, &fork_id).unwrap();
    let fork = store.lock(&fork_id).unwrap();
    assert_eq!(fork.graph().nodes.len(), 60);
    assert!(fork.graph().events.is_empty());
    assert!(
        fork.preview_rewind("root", &BTreeSet::from(["t1".into()]))
            .direct
            .is_empty()
    );
}
