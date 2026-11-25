use crate::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::collections::BTreeSet;

async fn setup() -> (tempfile::TempDir, GraphRuntime) {
    let home = tempfile::tempdir().unwrap();
    let root = uuid::Uuid::now_v7().to_string();
    let runtime = GraphRuntime::root(home.path(), &root);
    let actor = root.clone();
    runtime
        .with_graph(move |graph| {
            graph.bind_root(&root)?;
            graph.configure(true)?;
            graph.apply(
                &actor,
                Some("root-turn"),
                "setup",
                "root",
                None,
                vec![
                    Operation::Add {
                        id: "phase".into(),
                        title: "Phase".into(),
                        parent: None,
                        position: 0,
                    },
                    Operation::Add {
                        id: "subtask".into(),
                        title: "Subtask".into(),
                        parent: Some("phase".into()),
                        position: 0,
                    },
                ],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    runtime.set_enabled(true);
    (home, runtime)
}

#[tokio::test]
async fn v2_task_names_resolve_exact_owned_nodes_and_keep_version_checks() {
    let (_home, root) = setup().await;
    assert!(root.node_for_task_name("Phase").await.is_err());
    assert!(root.node_for_task_name("pha").await.is_err());
    let node = root.node_for_task_name("phase").await.unwrap();
    assert_eq!(node.id, "phase");
    assert_eq!(node.expected_version, 1);
    let actor = root.binding.thread_id.clone();
    root.with_graph(move |graph| {
        graph.apply(
            &actor,
            Some("edit"),
            "edit",
            "root",
            None,
            vec![Operation::Update {
                id: "phase".into(),
                expected_version: Some(1),
                fields: BTreeMap::from([("summary".into(), json!("Changed contract"))]),
            }],
        )?;
        Ok(())
    })
    .await
    .unwrap();
    assert!(
        root.bind_child(
            "spawn".into(),
            "stale".into(),
            node,
            uuid::Uuid::now_v7().to_string()
        )
        .await
        .is_err()
    );
    let current = root.node_for_task_name("phase").await.unwrap();
    root.bind_child(
        "spawn".into(),
        "current".into(),
        current,
        uuid::Uuid::now_v7().to_string(),
    )
    .await
    .unwrap();
    assert!(root.node_for_task_name("phase").await.is_err());
}

#[tokio::test]
async fn native_binding_can_be_cold_restored_but_not_adopted_by_another_parent() {
    let (home, root) = setup().await;
    let child_id = uuid::Uuid::now_v7().to_string();
    let child = root
        .bind_child(
            "spawn-turn".into(),
            "spawn-call".into(),
            SpawnNode {
                id: "phase".into(),
                expected_version: 1,
            },
            child_id.clone(),
        )
        .await
        .unwrap();
    let restored = GraphRuntime::restore(home.path(), &child_id, Some(&root.binding.thread_id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(restored.binding, child.binding);
    assert!(
        GraphRuntime::restore(home.path(), &child_id, None)
            .await
            .is_err()
    );
    let actor = child_id.clone();
    child
        .with_graph(move |graph| {
            graph.apply(
                &actor,
                Some("work"),
                "edit",
                "child",
                None,
                vec![Operation::Update {
                    id: "subtask".into(),
                    expected_version: Some(2),
                    fields: BTreeMap::from([("summary".into(), json!("saved progress"))]),
                }],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let grandchild_id = uuid::Uuid::now_v7().to_string();
    let grandchild = restored
        .bind_child(
            "nested".into(),
            "nested-call".into(),
            SpawnNode {
                id: "subtask".into(),
                expected_version: 3,
            },
            grandchild_id,
        )
        .await
        .unwrap();
    assert_eq!(grandchild.binding.graph_id, root.binding.graph_id);
    root.with_graph(move |graph| {
        let preview = graph.preview_rewind(
            &graph.graph().root_thread_id.clone().unwrap(),
            &BTreeSet::from(["spawn-turn".into()]),
        );
        assert!(!preview.can_rollback);
        assert!(!preview.protected.is_empty());
        Ok(())
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn cancellation_before_submission_returns_ownership_but_uncertain_input_does_not() {
    let (_home, root) = setup().await;
    let child_id = uuid::Uuid::now_v7().to_string();
    let _child = root
        .bind_child(
            "spawn".into(),
            "first".into(),
            SpawnNode {
                id: "phase".into(),
                expected_version: 1,
            },
            child_id.clone(),
        )
        .await
        .unwrap();
    root.abort_spawn("first".into(), child_id).await.unwrap();
    let parent = root.binding.thread_id.clone();
    root.with_graph(move |graph| {
        assert_eq!(
            graph.graph().nodes["phase"].owner.as_deref(),
            Some(parent.as_str())
        );
        assert_eq!(graph.graph().nodes["phase"].version, 3);
        Ok(())
    })
    .await
    .unwrap();
    let child_id = uuid::Uuid::now_v7().to_string();
    let child = root
        .bind_child(
            "spawn".into(),
            "second".into(),
            SpawnNode {
                id: "phase".into(),
                expected_version: 3,
            },
            child_id.clone(),
        )
        .await
        .unwrap();
    child
        .spawn_input(SpawnInputState::Submitting)
        .await
        .unwrap();
    root.abort_spawn("second".into(), child_id.clone())
        .await
        .unwrap();
    root.with_graph(move |graph| {
        assert_eq!(
            graph.graph().nodes["phase"].owner.as_deref(),
            Some(child_id.as_str())
        );
        assert!(graph.graph().assignments.values().any(|assignment| {
            assignment.child_thread_id.as_deref() == Some(child_id.as_str())
                && assignment.state == ExecutionState::Cancelled
        }));
        Ok(())
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn followup_turns_increase_epochs_and_late_callbacks_cannot_complete_new_work() {
    let (home, root) = setup().await;
    let child_id = uuid::Uuid::now_v7().to_string();
    let child = root
        .bind_child(
            "spawn".into(),
            "call".into(),
            SpawnNode {
                id: "phase".into(),
                expected_version: 1,
            },
            child_id.clone(),
        )
        .await
        .unwrap();
    let stale = GraphRuntime::restore(home.path(), &child_id, Some(&root.binding.thread_id))
        .await
        .unwrap()
        .unwrap();
    child
        .spawn_input(SpawnInputState::Submitting)
        .await
        .unwrap();
    let first = child.begin_turn("first".into()).await.unwrap();
    child
        .finish_turn(first, "first".into(), ExecutionState::Completed)
        .await
        .unwrap();
    child.spawn_input(SpawnInputState::Accepted).await.unwrap();
    let second = child.begin_turn("second".into()).await.unwrap();
    assert!(second > first);
    assert!(
        stale
            .finish_turn(first, "first".into(), ExecutionState::Completed)
            .await
            .is_err()
    );
    let stale_copy = stale.clone();
    assert!(
        stale
            .with_graph(move |graph| stale_copy.validate(graph))
            .await
            .is_err()
    );
    child
        .finish_turn(second, "second".into(), ExecutionState::Suspended)
        .await
        .unwrap();
    child
        .with_graph(|graph| {
            assert!(
                graph
                    .graph()
                    .assignments
                    .values()
                    .any(|assignment| assignment.state == ExecutionState::Suspended)
            );
            Ok(())
        })
        .await
        .unwrap();
    child.stopped().await.unwrap();
    child
        .with_graph(|graph| {
            assert!(
                graph
                    .graph()
                    .assignments
                    .values()
                    .all(|assignment| !assignment.state.is_active())
            );
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn a_binding_index_is_only_a_locator_and_cannot_override_ownership() {
    let (home, root) = setup().await;
    let child_id = uuid::Uuid::now_v7().to_string();
    let child = root
        .bind_child(
            "spawn".into(),
            "call".into(),
            SpawnNode {
                id: "phase".into(),
                expected_version: 1,
            },
            child_id.clone(),
        )
        .await
        .unwrap();
    root.abort_spawn("call".into(), child_id.clone())
        .await
        .unwrap();
    let binding = child.binding.clone();
    assert!(
        child
            .with_graph(move |graph| graph.validate_binding(&binding).map(|_| ()))
            .await
            .is_err()
    );
    assert!(
        GraphRuntime::restore(home.path(), &child_id, Some(&root.binding.thread_id))
            .await
            .is_err()
    );
    let unbound = uuid::Uuid::now_v7().to_string();
    assert!(
        GraphRuntime::restore(home.path(), &unbound, Some(&root.binding.thread_id))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn stopping_a_disabled_root_does_not_create_or_require_graph_storage() {
    let home = tempfile::tempdir().unwrap();
    let runtime = GraphRuntime::root(home.path(), &uuid::Uuid::now_v7().to_string());
    runtime.stopped().await.unwrap();
    assert!(!home.path().join("task-graphs").exists());
}
