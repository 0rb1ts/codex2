use crate::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::collections::BTreeSet;

fn result(action: ResultOperation) -> Operation {
    Operation::Result { action }
}

fn create(id: &str, source: &str) -> Operation {
    result(ResultOperation::Create {
        id: id.into(),
        node_id: "articles".into(),
        title: source.into(),
        key: WorkKey {
            task_scope: "articles".into(),
            canonical_source_id: source.into(),
            source_revision: "unknown".into(),
            processing_spec_revision: "summary-v1".into(),
        },
    })
}

fn setup() -> (tempfile::TempDir, GraphStore, String) {
    let home = tempfile::tempdir().unwrap();
    let store = GraphStore::new(home.path());
    let id = uuid::Uuid::now_v7().to_string();
    let mut guard = store.lock(&id).unwrap();
    guard.configure(true).unwrap();
    guard
        .apply(
            "root",
            Some("initial"),
            "setup",
            "root",
            None,
            vec![Operation::Add {
                id: "articles".into(),
                title: "Articles".into(),
                parent: None,
                position: 0,
            }],
        )
        .unwrap();
    (home, store, id)
}

#[test]
fn unversioned_result_edits_keep_publication_history_and_optional_guards() {
    let (_home, store, id) = setup();
    let mut graph = store.lock(&id).unwrap();
    let operations: Vec<Operation> = serde_json::from_value(json!([
        {"op":"result","action":{"op":"create","id":"summary","node_id":"articles","title":"Summary",
            "key":{"task_scope":"articles","canonical_source_id":"article:1","source_revision":"1","processing_spec_revision":"1"}}},
        {"op":"result","action":{"op":"section_put","id":"summary","section_id":"body","text":"Saved summary"}},
        {"op":"result","action":{"op":"update","id":"summary","fields":{"status":"done"}}},
        {"op":"result","action":{"op":"publish","id":"summary"}}
    ])).unwrap();
    let receipt = graph
        .apply(
            "root",
            Some("turn"),
            "save",
            "agent",
            None,
            operations.clone(),
        )
        .unwrap();
    assert_eq!(graph.graph().results["summary"].version, 4);
    assert_eq!(graph.graph().results["summary"].published_version, Some(4));
    let retry = graph
        .apply("root", Some("turn"), "save", "agent", None, operations)
        .unwrap();
    assert_eq!(receipt["transaction_id"], retry["transaction_id"]);
    assert_eq!(graph.graph().results["summary"].version, 4);
    let guarded = serde_json::from_value(json!([
        {"op":"result","action":{"op":"update","id":"summary","expected_version":0,"fields":{"title":"Stale"}}}
    ])).unwrap();
    assert!(
        graph
            .apply("root", Some("turn"), "stale", "agent", None, guarded)
            .is_err()
    );
    let operations = serde_json::from_value(json!([
        {"op":"result","action":{"op":"section_remove","id":"summary","section_id":"body"}},
        {"op":"result","action":{"op":"section_put","id":"summary","section_id":"body","text":"Revised summary"}},
        {"op":"result","action":{"op":"move","id":"summary","node_id":"articles"}},
        {"op":"result","action":{"op":"delete","id":"summary"}},
        {"op":"result","action":{"op":"restore","id":"summary"}}
    ])).unwrap();
    graph
        .apply("root", Some("turn"), "revise", "agent", None, operations)
        .unwrap();
    assert_eq!(graph.graph().results["summary"].version, 9);
    assert_eq!(graph.read_result("summary", Some(4)).unwrap()["version"], 4);
}

#[test]
fn ledger_prevents_duplicate_sources_and_requires_saved_body_for_completion() {
    let (_home, store, id) = setup();
    let mut guard = store.lock(&id).unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "manifest",
            "root",
            None,
            (0..60)
                .map(|index| create(&format!("r{index}"), &format!("article:{index}")))
                .collect(),
        )
        .unwrap();
    assert!(
        guard
            .apply(
                "root",
                Some("t2"),
                "duplicate",
                "root",
                None,
                vec![create("duplicate", "article:0")]
            )
            .is_err()
    );
    assert!(
        guard
            .apply(
                "root",
                Some("t2"),
                "empty",
                "root",
                None,
                vec![result(ResultOperation::Update {
                    id: "r0".into(),
                    expected_version: Some(1),
                    fields: BTreeMap::from([("status".into(), json!("done"))]),
                })]
            )
            .is_err()
    );
    let body = "Article summary. ".repeat(3000);
    let operations = vec![
        result(ResultOperation::SectionPut {
            id: "r0".into(),
            expected_version: Some(1),
            section_id: "summary".into(),
            text: body.clone(),
        }),
        result(ResultOperation::Update {
            id: "r0".into(),
            expected_version: Some(2),
            fields: BTreeMap::from([("status".into(), json!("done"))]),
        }),
    ];
    let receipt = guard
        .apply(
            "root",
            Some("t2"),
            "complete",
            "root",
            None,
            operations.clone(),
        )
        .unwrap();
    let retry = guard
        .apply("root", Some("t2"), "complete", "root", None, operations)
        .unwrap();
    assert_eq!(receipt["transaction_id"], retry["transaction_id"]);
    let page = guard.list_results(&json!({"status":"pending","limit":20}));
    assert_eq!(page["total"], 59);
    assert_eq!(page["results"].as_array().unwrap().len(), 20);
    assert_eq!(
        guard.read_section("r0", "summary", 0, 100).unwrap()["next_offset"],
        100
    );
    let path = _home.path().join("task-graphs").join(format!("{id}.json"));
    assert!(!std::fs::read_to_string(path).unwrap().contains(&body));
    drop(guard);
    let guard = store.lock(&id).unwrap();
    assert_eq!(guard.list_results(&json!({"status":"done"}))["total"], 1);
    assert_eq!(
        guard.read_section("r0", "summary", 100, 100).unwrap()["offset"],
        100
    );
}

#[test]
fn rewind_restores_body_pointer_without_exposing_future_versions() {
    let (_home, store, id) = setup();
    let mut guard = store.lock(&id).unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "result",
            "root",
            None,
            vec![
                create("r1", "article:1"),
                result(ResultOperation::SectionPut {
                    id: "r1".into(),
                    expected_version: Some(1),
                    section_id: "summary".into(),
                    text: "first".into(),
                }),
            ],
        )
        .unwrap();
    guard
        .apply(
            "root",
            Some("t2"),
            "revise",
            "root",
            None,
            vec![result(ResultOperation::SectionPut {
                id: "r1".into(),
                expected_version: Some(2),
                section_id: "summary".into(),
                text: "future".into(),
            })],
        )
        .unwrap();
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t2".into()]));
    assert!(preview.can_rollback);
    guard.finish_rewind("root", "t2", preview, false).unwrap();
    assert_eq!(
        guard.read_section("r1", "summary", 0, 100).unwrap()["text"],
        "first"
    );
    assert!(guard.graph().results["r1"].version > 3);
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(preview.can_rollback);
    guard.finish_rewind("root", "t1", preview, false).unwrap();
    assert!(guard.read_result("r1", None).is_err());
    assert_eq!(guard.list_results(&json!({}))["total"], 0);
}

#[test]
fn assignment_transfers_results_and_blocks_parent_result_rewind() {
    let (_home, store, id) = setup();
    let mut guard = store.lock(&id).unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "result",
            "root",
            None,
            vec![create("r1", "article:1")],
        )
        .unwrap();
    let assignment = guard
        .reserve_assignment(
            "root",
            "t1",
            "spawn",
            "articles",
            1,
            TaskContract {
                objective: "Complete articles".into(),
                acceptance: "Saved bodies".into(),
                inputs: Vec::new(),
            },
        )
        .unwrap();
    guard.activate_assignment(&assignment.id, "child").unwrap();
    assert_eq!(guard.graph().results["r1"].owner_thread_id, "child");
    let preview = guard.preview_rewind("root", &BTreeSet::from(["t1".into()]));
    assert!(!preview.can_rollback);
    assert!(
        preview
            .protected
            .iter()
            .any(|impact| impact.node_id == "result:r1")
    );
    assert!(
        guard
            .apply(
                "root",
                Some("t2"),
                "edit",
                "root",
                None,
                vec![result(ResultOperation::SectionPut {
                    id: "r1".into(),
                    expected_version: Some(2),
                    section_id: "summary".into(),
                    text: "overwrite".into()
                })]
            )
            .is_err()
    );
}

#[test]
fn publication_and_references_are_atomic_and_prior_bodies_remain_readable() {
    let (_home, store, id) = setup();
    let mut guard = store.lock(&id).unwrap();
    guard
        .apply(
            "root",
            Some("t1"),
            "publish",
            "root",
            None,
            vec![
                create("source", "article:1"),
                result(ResultOperation::SectionPut {
                    id: "source".into(),
                    expected_version: Some(1),
                    section_id: "summary".into(),
                    text: "published body".into(),
                }),
                result(ResultOperation::Update {
                    id: "source".into(),
                    expected_version: Some(2),
                    fields: BTreeMap::from([("status".into(), json!("done"))]),
                }),
                result(ResultOperation::Publish {
                    id: "source".into(),
                    expected_version: Some(3),
                }),
                create("report", "combined-report"),
                result(ResultOperation::Update {
                    id: "report".into(),
                    expected_version: Some(1),
                    fields: BTreeMap::from([(
                        "references".into(),
                        json!([{"id":"source","version":4}]),
                    )]),
                }),
            ],
        )
        .unwrap();
    assert_eq!(
        guard.read_result("report", None).unwrap()["needs_review"],
        false
    );
    guard
        .apply(
            "root",
            Some("t2"),
            "revise",
            "root",
            None,
            vec![result(ResultOperation::SectionPut {
                id: "source".into(),
                expected_version: Some(4),
                section_id: "summary".into(),
                text: "revised body".into(),
            })],
        )
        .unwrap();
    assert_eq!(
        guard.read_result("report", None).unwrap()["needs_review"],
        true
    );
    let prior = guard.read_result("source", Some(4)).unwrap();
    assert_eq!(prior["published_version"], 4);
    assert_eq!(
        guard
            .read_section_at("source", Some(4), "summary", 0, 100)
            .unwrap()["text"],
        "published body"
    );
    assert_eq!(
        guard.read_section("source", "summary", 0, 100).unwrap()["text"],
        "revised body"
    );
    assert_ne!(
        prior["sections"],
        guard.read_result("source", None).unwrap()["sections"]
    );
    assert!(
        guard
            .apply(
                "root",
                Some("t3"),
                "unobservable-publication",
                "root",
                None,
                vec![
                    result(ResultOperation::Publish {
                        id: "source".into(),
                        expected_version: Some(5)
                    }),
                    result(ResultOperation::SectionPut {
                        id: "source".into(),
                        expected_version: Some(6),
                        section_id: "summary".into(),
                        text: "lost publication".into()
                    }),
                ]
            )
            .is_err()
    );
    assert_eq!(guard.graph().results["source"].version, 5);
}
