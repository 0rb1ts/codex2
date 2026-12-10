use super::*;
use serde_json::Value;
use serde_json::json;

async fn create(store: &Store) -> Value {
    store
        .handle(json!({"action":"create","project":"/project","title":"Plan"}))
        .await
        .unwrap()["blueprint"]
        .clone()
}

#[tokio::test]
async fn smoke() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = create(&store).await;
    let read = store
        .handle(json!({"action":"read","id":blueprint["id"]}))
        .await
        .unwrap();
    assert_eq!(read["blueprint"], blueprint);
}

#[tokio::test]
async fn session_index_keeps_roles_inside_one_project_session_and_survives_reopen() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let first = create(&store).await;
    let second = store
        .handle(json!({"action":"create","project":"/other","title":"Other"}))
        .await
        .unwrap()["blueprint"]
        .clone();
    for (thread, blueprint, role) in [
        ("a_root", &first, "designer"),
        ("b_monitor", &first, "supervisor"),
        ("c_extra", &first, "designer"),
        ("d_root", &second, "designer"),
    ] {
        store
            .handle(json!({"action":"bind","id":blueprint["id"],"thread_id":thread,"role":role}))
            .await
            .unwrap();
    }
    let roles = store
        .handle(json!({"action":"designers","id":first["id"],"role":"supervisor"}))
        .await
        .unwrap();
    assert_eq!(roles, json!({"threads":["b_monitor"]}));
    assert_eq!(
        store
            .handle(
                json!({"action":"bind","id":first["id"],"thread_id":"b_monitor","role":"designer"})
            )
            .await
            .unwrap_err()
            .code,
        "binding_conflict"
    );
    let reopened = Store::open(home.path()).await.unwrap();
    assert_eq!(
        reopened
            .handle(json!({"action":"binding","thread_id":"b_monitor"}))
            .await
            .unwrap(),
        json!({"id":first["id"],"role":"supervisor"})
    );
    let page = reopened
        .handle(json!({"action":"sessions","limit":1}))
        .await
        .unwrap();
    assert_eq!(page["sessions"][0]["thread_id"], "d_root");
    assert_eq!(page["sessions"][0]["project"], "/other");
    let next = reopened
        .handle(json!({"action":"sessions","limit":1,"after":page["next_cursor"]}))
        .await
        .unwrap();
    assert_eq!(next["sessions"][0]["thread_id"], "a_root");
    assert_eq!(next["sessions"][0]["project"], "/project");
    assert!(next["next_cursor"].is_null());
    let bindings = reopened
        .handle(json!({"action":"bindings","thread_ids":["a_root","b_monitor"]}))
        .await
        .unwrap();
    assert!(bindings["bindings"][0].get("role").is_none());
    assert_eq!(bindings["bindings"][1]["role"], "supervisor");
}

#[tokio::test]
async fn version_two_migration_preserves_existing_designers_and_graph_history() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    store
        .handle(json!({"action":"bind","id":blueprint["id"],"thread_id":"existing"}))
        .await
        .unwrap();
    sqlx::raw_sql(
        "DROP INDEX designers_role; ALTER TABLE designers DROP COLUMN role; PRAGMA user_version=2;",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    let migrated = Store::open(home.path()).await.unwrap();
    assert_eq!(read(&migrated, &blueprint).await, blueprint);
    assert_eq!(
        migrated
            .handle(json!({"action":"binding","thread_id":"existing"}))
            .await
            .unwrap(),
        json!({"id":blueprint["id"]})
    );
    assert!(
        migrated
            .handle(json!({"action":"designers","id":blueprint["id"],"role":"supervisor"}))
            .await
            .unwrap()["threads"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

async fn apply(store: &Store, blueprint: &Value, operations: Value) -> Result<Value, Error> {
    store.handle(json!({"action":"apply","id":blueprint["id"],"base_revision":blueprint["revision"],"operations":operations})).await.map(|result| result["blueprint"].clone())
}

async fn read(store: &Store, blueprint: &Value) -> Value {
    store
        .handle(json!({"action":"read","id":blueprint["id"]}))
        .await
        .unwrap()["blueprint"]
        .clone()
}

fn node(blueprint: &Value, id: &str) -> Value {
    blueprint["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["id"] == id)
        .unwrap()
        .clone()
}

async fn with_nodes(store: &Store) -> Value {
    let blueprint = create(store).await;
    apply(
        store,
        &blueprint,
        json!([
            {"op":"add_node","node":{"id":"a","kind":"task","title":"A"}},
            {"op":"add_node","node":{"id":"b","kind":"gate","title":"B"}},
            {"op":"add_node","node":{"id":"g","kind":"group","title":"Group"}}
        ]),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn concurrent_connections_merge_independent_fields_and_nodes() {
    let home = tempfile::tempdir().unwrap();
    let first = Store::open(home.path()).await.unwrap();
    let second = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&first).await;
    let (left, right) = tokio::join!(
        apply(
            &first,
            &blueprint,
            json!([{"op":"update_node","id":"a","fields":{"goal":"Do A"}}])
        ),
        apply(
            &second,
            &blueprint,
            json!([{"op":"update_node","id":"a","fields":{"title":"New A"}},{"op":"update_node","id":"b","fields":{"goal":"Check B"}}])
        )
    );
    left.unwrap();
    right.unwrap();
    let merged = read(&first, &blueprint).await;
    assert_eq!(merged["revision"], 4);
    assert_eq!(node(&merged, "a")["title"], "New A");
    assert_eq!(node(&merged, "a")["goal"], "Do A");
    assert_eq!(node(&merged, "b")["goal"], "Check B");
}

#[tokio::test]
async fn omitted_positions_place_new_nodes_without_stacking_or_rearranging_existing_nodes() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    assert_ne!(
        node(&blueprint, "a")["position"],
        node(&blueprint, "b")["position"]
    );
    let edited = apply(&store, &blueprint, json!([
        {"op":"delete_node","id":"a"},
        {"op":"add_node","node":{"id":"new","kind":"task","title":"New"}},
        {"op":"add_node","node":{"id":"placed","kind":"task","title":"Placed","position":{"x":12,"y":34}}}
    ])).await.unwrap();
    assert_eq!(
        node(&edited, "b")["position"],
        node(&blueprint, "b")["position"]
    );
    assert_eq!(
        node(&edited, "g")["position"],
        node(&blueprint, "g")["position"]
    );
    assert_ne!(
        node(&edited, "new")["position"],
        node(&edited, "g")["position"]
    );
    assert_eq!(
        node(&edited, "placed")["position"],
        json!({"x":12.0,"y":34.0})
    );
}

#[tokio::test]
async fn conflict_is_explicit_and_entire_batch_is_atomic() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    let winner = apply(
        &store,
        &blueprint,
        json!([{"op":"update_node","id":"a","fields":{"goal":"Winner"}}]),
    )
    .await
    .unwrap();
    let error = apply(
        &store,
        &blueprint,
        json!([
            {"op":"update_node","id":"b","fields":{"title":"Must not commit"}},
            {"op":"update_node","id":"a","fields":{"goal":"Loser"}}
        ]),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(error.details["current_revision"], winner["revision"]);
    assert_eq!(error.details["conflicts"][0]["path"], "/nodes/a/goal");
    assert_eq!(error.details["conflicts"][0]["current"], "Winner");
    assert_eq!(error.details["conflicts"][0]["proposed"], "Loser");
    assert_eq!(read(&store, &blueprint).await, winner);
    let events = store
        .handle(json!({"action":"events","id":blueprint["id"],"after":0}))
        .await
        .unwrap();
    assert_eq!(events["events"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn concurrent_same_field_has_exactly_one_winner() {
    let home = tempfile::tempdir().unwrap();
    let first = Store::open(home.path()).await.unwrap();
    let second = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&first).await;
    let (left, right) = tokio::join!(
        apply(
            &first,
            &blueprint,
            json!([{"op":"update_node","id":"a","fields":{"goal":"Left"}}])
        ),
        apply(
            &second,
            &blueprint,
            json!([{"op":"update_node","id":"a","fields":{"goal":"Right"}}])
        )
    );
    assert_ne!(left.is_ok(), right.is_ok());
    let error = match (left, right) {
        (Err(error), _) | (_, Err(error)) => error,
        _ => panic!("Expected one conflict"),
    };
    assert_eq!(error.code, "conflict");
    assert_eq!(read(&first, &blueprint).await["revision"], 3);
}

#[tokio::test]
async fn rejects_cycles_and_preserves_state() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    for operations in [
        json!([{"op":"add_edge","from":"a","to":"a"}]),
        json!([{"op":"add_edge","from":"a","to":"b"},{"op":"add_edge","from":"b","to":"a"}]),
        json!([{"op":"add_edge","from":"a","to":"missing"}]),
        json!([{"op":"update_node","id":"a","fields":{"parent":"b"}}]),
        json!([{"op":"update_node","id":"g","fields":{"parent":"g"}}]),
        json!([{"op":"update_node","id":"a","fields":{"workspace":"missing"}}]),
    ] {
        assert_eq!(
            apply(&store, &blueprint, operations)
                .await
                .unwrap_err()
                .code,
            "invalid_structure"
        );
        assert_eq!(read(&store, &blueprint).await, blueprint);
    }
    let valid = apply(
        &store,
        &blueprint,
        json!([
            {"op":"add_node","node":{"id":"g2","kind":"group","title":"Nested","parent":"g"}},
            {"op":"update_node","id":"a","fields":{"parent":"g2"}},
            {"op":"add_edge","from":"a","to":"b"}
        ]),
    )
    .await
    .unwrap();
    assert_eq!(
        apply(
            &store,
            &valid,
            json!([{"op":"update_node","id":"g","fields":{"parent":"g2"}}])
        )
        .await
        .unwrap_err()
        .code,
        "invalid_structure"
    );
}

#[tokio::test]
async fn concurrent_edges_cannot_create_a_cycle() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    let first = apply(
        &store,
        &blueprint,
        json!([{"op":"add_edge","from":"a","to":"b"}]),
    )
    .await
    .unwrap();
    let error = apply(
        &store,
        &blueprint,
        json!([{"op":"add_edge","from":"b","to":"a"}]),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(read(&store, &blueprint).await, first);
}

#[tokio::test]
async fn deletion_requires_explicit_reference_handling() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    let linked = apply(
        &store,
        &blueprint,
        json!([
            {"op":"put_workspace","workspace":{"id":"source","title":"Source","kind":"worktree"}},
            {"op":"update_node","id":"a","fields":{"parent":"g","workspace":"source"}},
            {"op":"add_edge","from":"a","to":"b"}
        ]),
    )
    .await
    .unwrap();
    for operation in [
        json!({"op":"delete_node","id":"a"}),
        json!({"op":"delete_node","id":"g"}),
        json!({"op":"delete_workspace","id":"source"}),
    ] {
        assert_eq!(
            apply(&store, &linked, json!([operation]))
                .await
                .unwrap_err()
                .code,
            "invalid_structure"
        );
    }
    let removed = apply(
        &store,
        &linked,
        json!([
            {"op":"delete_node","id":"g"},
            {"op":"delete_workspace","id":"source"},
            {"op":"update_node","id":"a","fields":{"parent":null,"workspace":null}},
            {"op":"delete_edge","from":"a","to":"b"},
            {"op":"delete_node","id":"b"}
        ]),
    )
    .await
    .unwrap();
    assert_eq!(removed["nodes"].as_array().unwrap().len(), 1);
    assert!(removed["workspaces"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn stale_deletion_cannot_remove_unobserved_changes_or_children() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    let changed = apply(
        &store,
        &blueprint,
        json!([
            {"op":"update_node","id":"a","fields":{"goal":"New goal"}},
            {"op":"add_node","node":{"id":"child","kind":"task","title":"Child","parent":"g"}},
            {"op":"add_edge","from":"b","to":"a"}
        ]),
    )
    .await
    .unwrap();
    for id in ["a", "b", "g"] {
        assert_eq!(
            apply(&store, &blueprint, json!([{"op":"delete_node","id":id}]))
                .await
                .unwrap_err()
                .code,
            "conflict"
        );
        assert_eq!(read(&store, &blueprint).await, changed);
    }
}

#[tokio::test]
async fn publish_is_immutable_and_undo_appends_history() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let initial = create(&store).await;
    let edited = apply(
        &store,
        &initial,
        json!([{"op":"update_blueprint","fields":{"title":"Published"}}]),
    )
    .await
    .unwrap();
    let published = store
        .handle(json!({"action":"publish","id":edited["id"],"base_revision":edited["revision"]}))
        .await
        .unwrap()["blueprint"]
        .clone();
    assert_eq!(published["published_revision"], 3);
    let draft = apply(
        &store,
        &published,
        json!([{"op":"update_blueprint","fields":{"goal":"Later"}}]),
    )
    .await
    .unwrap();
    let undone = store
        .handle(json!({"action":"undo","id":edited["id"],"base_revision":edited["revision"]}))
        .await
        .unwrap()["blueprint"]
        .clone();
    assert_eq!(undone["title"], "Plan");
    assert_eq!(undone["goal"], "Later");
    assert_eq!(undone["revision"], 5);
    assert_eq!(undone["published_revision"], 3);
    let pool = &store.pool;
    let stored: String =
        sqlx::query_scalar("SELECT data FROM publications WHERE blueprint_id=? AND revision=3")
            .bind(edited["id"].as_str().unwrap())
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(), published);
    let snapshots: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM snapshots WHERE blueprint_id=?")
        .bind(edited["id"].as_str().unwrap())
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(snapshots, 5);
    let error = store
        .handle(json!({"action":"publish","id":edited["id"],"base_revision":draft["revision"]}))
        .await
        .unwrap_err();
    assert_eq!(error.code, "conflict");
}

#[tokio::test]
async fn undo_conflicts_with_later_overlapping_edit() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    let first = apply(
        &store,
        &blueprint,
        json!([{"op":"update_node","id":"a","fields":{"goal":"First"}}]),
    )
    .await
    .unwrap();
    let second = apply(
        &store,
        &first,
        json!([{"op":"update_node","id":"a","fields":{"goal":"Second"}}]),
    )
    .await
    .unwrap();
    let error = store
        .handle(json!({"action":"undo","id":first["id"],"base_revision":first["revision"]}))
        .await
        .unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(read(&store, &first).await, second);
}

#[tokio::test]
async fn persisted_reopen_keeps_graph_history_and_bindings() {
    let home = tempfile::tempdir().unwrap();
    let blueprint;
    {
        let store = Store::open(home.path()).await.unwrap();
        let initial = with_nodes(&store).await;
        blueprint=apply(&store,&initial,json!([
            {"op":"put_workspace","workspace":{"id":"docs","title":"Docs","kind":"directory"}},
            {"op":"update_node","id":"a","fields":{"workspace":"docs","agent":{"model":"example"}}},
            {"op":"add_edge","from":"a","to":"b"}
        ])).await.unwrap();
        store
            .handle(json!({"action":"bind","thread_id":"design-1","id":blueprint["id"]}))
            .await
            .unwrap();
        store.pool.close().await;
    }
    let reopened = Store::open(home.path()).await.unwrap();
    assert_eq!(read(&reopened, &blueprint).await, blueprint);
    assert_eq!(
        reopened
            .handle(json!({"action":"binding","thread_id":"design-1"}))
            .await
            .unwrap(),
        json!({"id":blueprint["id"]})
    );
    let events = reopened
        .handle(json!({"action":"events","id":blueprint["id"],"after":0}))
        .await
        .unwrap();
    assert_eq!(events["events"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn bindings_are_idempotent_and_cannot_be_reassigned() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let first = create(&store).await;
    let other = create(&store).await;
    assert_eq!(
        store
            .handle(json!({"action":"binding","thread_id":"t1"}))
            .await
            .unwrap(),
        Value::Null
    );
    for thread_id in ["t1", "t1", "t2"] {
        assert_eq!(
            store
                .handle(json!({"action":"bind","thread_id":thread_id,"id":first["id"]}))
                .await
                .unwrap(),
            json!({"id":first["id"]})
        );
    }
    assert_eq!(
        store
            .handle(json!({"action":"bind","thread_id":"t1","id":other["id"]}))
            .await
            .unwrap_err()
            .code,
        "binding_conflict"
    );
    let threads = store
        .handle(json!({"action":"designers","id":first["id"]}))
        .await
        .unwrap()["threads"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(threads.len(), 2);
    assert!(threads.contains(&json!("t1")));
    assert!(threads.contains(&json!("t2")));
    assert_eq!(read(&store, &first).await, first);
    assert_eq!(
        store
            .handle(json!({"action":"bind","thread_id":"t3","id":"missing"}))
            .await
            .unwrap_err()
            .code,
        "not_found"
    );
}

#[tokio::test]
async fn batch_bindings_query_current_summaries_across_projects_without_notifications() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let first = create(&store).await;
    let second = store
        .handle(json!({"action":"create","project":"/other","title":"Other plan"}))
        .await
        .unwrap()["blueprint"]
        .clone();
    for (thread_id, blueprint) in [
        ("z-ordinary-session", &first),
        ("a-ordinary-session", &second),
        ("off-page", &first),
    ] {
        store
            .handle(json!({"action":"bind","thread_id":thread_id,"id":blueprint["id"]}))
            .await
            .unwrap();
    }
    let first = apply(
        &store,
        &first,
        json!([{"op":"update_blueprint","fields":{"title":"Renamed plan","goal":"Private body"}}]),
    )
    .await
    .unwrap();
    let reader = Store::open(home.path()).await.unwrap();
    let mut receiver = store.subscribe();
    let expected = json!({"bindings":[
        {"thread_id":"a-ordinary-session","blueprint_id":second["id"],"project":"/other","title":"Other plan"},
        {"thread_id":"z-ordinary-session","blueprint_id":first["id"],"project":"/project","title":"Renamed plan"}
    ]});
    for thread_ids in [
        json!([
            "z-ordinary-session",
            "blueprint-design-unknown",
            "a-ordinary-session",
            first["id"],
            "z-ordinary-session"
        ]),
        json!(["a-ordinary-session", "z-ordinary-session"]),
    ] {
        assert_eq!(
            reader
                .handle(json!({"action":"bindings","thread_ids":thread_ids}))
                .await
                .unwrap(),
            expected
        );
    }
    assert_eq!(read(&store, &first).await, first);
    assert_eq!(read(&store, &second).await, second);
    assert_eq!(
        receiver.try_recv().unwrap_err(),
        tokio::sync::broadcast::error::TryRecvError::Empty
    );
}

#[tokio::test]
async fn batch_bindings_empty_and_unknown_ids_return_no_bindings() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = create(&store).await;
    store
        .handle(json!({"action":"bind","thread_id":"known","id":blueprint["id"]}))
        .await
        .unwrap();
    for thread_ids in [json!([]), json!(["unknown", "blueprint-design-unknown"])] {
        assert_eq!(
            store
                .handle(json!({"action":"bindings","thread_ids":thread_ids}))
                .await
                .unwrap(),
            json!({"bindings":[]})
        );
    }
    let other_home = tempfile::tempdir().unwrap();
    let other_store = Store::open(other_home.path()).await.unwrap();
    assert_eq!(
        other_store
            .handle(json!({"action":"bindings","thread_ids":["known"]}))
            .await
            .unwrap(),
        json!({"bindings":[]})
    );
}

#[tokio::test]
async fn batch_bindings_reject_invalid_ids_and_request_shapes() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    for thread_ids in [
        json!([""]),
        json!(["valid", " \t\n"]),
        json!(["contains\0nul"]),
        json!(["x".repeat(257)]),
        json!(["é".repeat(129)]),
        json!([null]),
        json!([42]),
        json!([{}]),
        json!("not-an-array"),
        Value::Null,
    ] {
        assert_eq!(
            store
                .handle(json!({"action":"bindings","thread_ids":thread_ids}))
                .await
                .unwrap_err()
                .code,
            "invalid_request"
        );
    }
    for request in [
        json!({"action":"bindings"}),
        json!({"action":"bindings","thread_ids":[],"project":"/project"}),
    ] {
        assert_eq!(
            store.handle(request).await.unwrap_err().code,
            "invalid_request"
        );
    }
    for thread_id in ["x".repeat(256), "é".repeat(128), "' OR 1=1 --".into()] {
        assert_eq!(
            store
                .handle(json!({"action":"bindings","thread_ids":[thread_id]}))
                .await
                .unwrap(),
            json!({"bindings":[]})
        );
    }
}

#[tokio::test]
async fn batch_bindings_limit_is_explicit_and_pages_do_not_drop_records() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let first = create(&store).await;
    let second = create(&store).await;
    sqlx::query(
        "WITH RECURSIVE threads(number) AS (
            VALUES(0) UNION ALL SELECT number+1 FROM threads WHERE number<999
         ) INSERT INTO designers(thread_id,blueprint_id,created_at)
         SELECT printf('thread-%04d',number),?,0 FROM threads",
    )
    .bind(first["id"].as_str().unwrap())
    .execute(&store.pool)
    .await
    .unwrap();
    store
        .handle(json!({"action":"bind","thread_id":"thread-1000","id":second["id"]}))
        .await
        .unwrap();
    let thread_ids: Vec<String> = (0..1001)
        .map(|index| format!("thread-{index:04}"))
        .collect();
    for oversized in [thread_ids.clone(), vec!["thread-0000".into(); 1001]] {
        let error = store
            .handle(json!({"action":"bindings","thread_ids":oversized}))
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_request");
        assert!(error.message.contains("1000"));
    }
    let page = store
        .handle(json!({"action":"bindings","thread_ids":thread_ids[..1000]}))
        .await
        .unwrap();
    let bindings = page["bindings"].as_array().unwrap();
    assert_eq!(bindings.len(), 1000);
    for (binding, thread_id) in bindings.iter().zip(&thread_ids) {
        assert_eq!(
            *binding,
            json!({"thread_id":thread_id,"blueprint_id":first["id"],"project":"/project","title":"Plan"})
        );
    }
    assert_eq!(
        store
            .handle(json!({"action":"bindings","thread_ids":thread_ids[1000..]}))
            .await
            .unwrap(),
        json!({"bindings":[{"thread_id":"thread-1000","blueprint_id":second["id"],"project":"/project","title":"Plan"}]})
    );
}

#[tokio::test]
async fn events_are_paged_without_gaps_and_lists_exclude_bodies() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let initial = create(&store).await;
    let blueprint = apply(&store,&initial,json!([{"op":"add_node","node":{"kind":"task","title":"Generated ID","goal":"Private body"}}])).await.unwrap();
    assert!(
        blueprint["nodes"][0]["id"]
            .as_str()
            .unwrap()
            .starts_with("n_")
    );
    let first = store
        .handle(json!({"action":"events","id":blueprint["id"],"after":0,"limit":1}))
        .await
        .unwrap();
    assert_eq!(first["events"][0]["kind"], "created");
    assert_eq!(first["next_cursor"], 1);
    assert_eq!(first["has_more"], true);
    let second = store
        .handle(
            json!({"action":"events","id":blueprint["id"],"after":first["next_cursor"],"limit":1}),
        )
        .await
        .unwrap();
    assert_eq!(second["events"][0]["cursor"], 2);
    assert_eq!(
        second["events"][0]["changes"]["operations"][0]["op"],
        "add_node"
    );
    assert_eq!(second["has_more"], false);
    let empty = store
        .handle(json!({"action":"events","id":blueprint["id"],"after":second["next_cursor"]}))
        .await
        .unwrap();
    assert_eq!(empty["next_cursor"], 2);
    assert_eq!(empty["events"], json!([]));
    let list = store
        .handle(json!({"action":"list","project":"/project"}))
        .await
        .unwrap();
    let summary = &list["blueprints"][0];
    assert_eq!(summary.as_object().unwrap().len(), 6);
    assert!(summary.get("nodes").is_none());
    assert!(summary.get("goal").is_none());
    assert_eq!(
        store
            .handle(json!({"action":"list","project":"other"}))
            .await
            .unwrap(),
        json!({"blueprints":[]})
    );
}

#[tokio::test]
async fn rejects_bad_parameters_and_oversized_inputs() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = with_nodes(&store).await;
    for request in [
        json!({"action":"create","project":"/project","title":" "}),
        json!({"action":"read","id":"../escape"}),
        json!({"action":"read","id":blueprint["id"],"unknown":true}),
        json!({"action":"events","id":blueprint["id"],"after":-1}),
        json!({"action":"events","id":blueprint["id"],"after":0,"limit":0}),
        json!({"action":"events","id":blueprint["id"],"after":0,"limit":101}),
        json!({"action":"apply","id":blueprint["id"],"base_revision":1.5,"operations":[]}),
    ] {
        assert_eq!(
            store.handle(request).await.unwrap_err().code,
            "invalid_request"
        );
    }
    for operations in [
        json!([]),
        json!([{"op":"update_node","id":"a","fields":{"id":"hijack"}}]),
        json!([{"op":"update_node","id":"a","fields":{"agent":[]}}]),
        json!([{"op":"update_blueprint","fields":{"project":"other"}}]),
        json!([{"op":"add_node","node":{"id":"a","kind":"task","title":"Duplicate"}}]),
        json!([{"op":"add_node","node":{"id":"invalid.id","kind":"task","title":"Invalid"}}]),
        json!([{"op":"put_workspace","workspace":{"kind":"existing","title":"Missing path"}}]),
        json!([{"op":"update_node","id":"a","fields":{"goal":"x".repeat(64_001)}}]),
        json!([{"op":"update_node","id":"a","fields":{"position":{"x":1e8,"y":0}}}]),
        json!(vec![
            json!({"op":"update_blueprint","fields":{"goal":"x"}});
            1_001
        ]),
    ] {
        assert_eq!(
            apply(&store, &blueprint, operations)
                .await
                .unwrap_err()
                .code,
            "invalid_request"
        );
    }
    let oversized = json!({"action":"create","project":"/project","title":"Large","goal":"x".repeat(2*1024*1024)});
    assert_eq!(
        store.handle(oversized).await.unwrap_err().code,
        "invalid_request"
    );
    assert_eq!(store.handle(json!({"action":"apply","id":blueprint["id"],"base_revision":100,"operations":[{"op":"update_blueprint","fields":{"title":"Future"}}]})).await.unwrap_err().code,"invalid_revision");
    assert_eq!(read(&store, &blueprint).await, blueprint);
}

#[tokio::test]
async fn nested_fields_and_workspace_fields_merge_independently() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let initial = with_nodes(&store).await;
    let blueprint = apply(&store,&initial,json!([
        {"op":"update_node","id":"a","fields":{"agent":{"model":"base","effort":"low"}}},
        {"op":"put_workspace","workspace":{"id":"w","title":"Workspace","kind":"shared","path":"/original"}}
    ])).await.unwrap();
    apply(&store,&blueprint,json!([
        {"op":"update_node","id":"a","fields":{"agent":{"model":"new","effort":"low"},"position":{"x":50,"y":0}}},
        {"op":"put_workspace","workspace":{"id":"w","title":"New workspace","kind":"shared","path":"/original"}}
    ])).await.unwrap();
    let merged=apply(&store,&blueprint,json!([
        {"op":"update_node","id":"a","fields":{"agent":{"model":"base","effort":"high"},"position":{"x":0,"y":20}}},
        {"op":"put_workspace","workspace":{"id":"w","title":"Workspace","kind":"shared","path":"/new"}}
    ])).await.unwrap();
    assert_eq!(
        node(&merged, "a")["agent"],
        json!({"model":"new","effort":"high"})
    );
    assert_eq!(node(&merged, "a")["position"], json!({"x":50.0,"y":20.0}));
    assert_eq!(merged["workspaces"][0]["title"], "New workspace");
    assert_eq!(merged["workspaces"][0]["path"], "/new");
}

#[test]
fn collection_limits_are_enforced_before_graph_processing() {
    use crate::model::*;
    let empty = Definition {
        title: "Plan".into(),
        goal: String::new(),
        nodes: Vec::new(),
        workspaces: Vec::new(),
        edges: Vec::new(),
    };
    let mut definition = empty.clone();
    let node: Node = serde_json::from_value(json!({"id":"a","kind":"task","title":"A"})).unwrap();
    definition.nodes = vec![node; MAX_NODES + 1];
    assert_eq!(
        crate::edit::validate(&definition).unwrap_err().code,
        "invalid_request"
    );
    let mut definition = empty.clone();
    definition.edges = vec![
        Edge {
            from: "a".into(),
            to: "b".into()
        };
        MAX_EDGES + 1
    ];
    assert_eq!(
        crate::edit::validate(&definition).unwrap_err().code,
        "invalid_request"
    );
    let mut definition = empty;
    let workspace: Workspace =
        serde_json::from_value(json!({"id":"w","kind":"directory","title":"W"})).unwrap();
    definition.workspaces = vec![workspace; MAX_WORKSPACES + 1];
    assert_eq!(
        crate::edit::validate(&definition).unwrap_err().code,
        "invalid_request"
    );
}

#[tokio::test]
async fn event_delta_replays_the_actual_merged_state() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let base = with_nodes(&store).await;
    let current = apply(
        &store,
        &base,
        json!([
            {"op":"update_node","id":"a","fields":{"goal":"Concurrent goal"}},
            {"op":"put_workspace","workspace":{"id":"w","title":"Files","kind":"directory"}}
        ]),
    )
    .await
    .unwrap();
    let merged = apply(
        &store,
        &base,
        json!([
            {"op":"update_node","id":"a","fields":{"title":"Local title"}},
            {"op":"add_node","node":{"kind":"task","title":"New"}},
            {"op":"add_edge","from":"a","to":"b"}
        ]),
    )
    .await
    .unwrap();
    let page = store
        .handle(json!({"action":"events","id":base["id"],"after":current["event_cursor"]}))
        .await
        .unwrap();
    let operations: Vec<crate::model::Operation> =
        serde_json::from_value(page["events"][0]["changes"]["operations"].clone()).unwrap();
    let current_definition:crate::model::Definition=serde_json::from_value(json!({"title":current["title"],"goal":current["goal"],"nodes":current["nodes"],"workspaces":current["workspaces"],"edges":current["edges"]})).unwrap();
    let replay =
        serde_json::to_value(crate::edit::apply(&current_definition, operations).unwrap()).unwrap();
    for field in ["title", "goal", "nodes", "workspaces", "edges"] {
        assert_eq!(replay[field], merged[field]);
    }
}

#[tokio::test]
async fn drafts_and_workspace_paths_have_no_filesystem_side_effects() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = create(&store).await;
    let workspace_path = home.path().join("must-not-create");
    let draft=apply(&store,&blueprint,json!([
        {"op":"put_workspace","workspace":{"kind":"existing","title":"External","path":workspace_path}},
        {"op":"add_node","node":{"kind":"task","title":""}}
    ])).await.unwrap();
    assert!(!workspace_path.exists());
    let published = store
        .handle(json!({"action":"publish","id":draft["id"],"base_revision":draft["revision"]}))
        .await
        .unwrap();
    assert_eq!(published["blueprint"]["revision"], 3);
    assert!(!workspace_path.exists());
}

#[tokio::test]
async fn undo_stack_skips_publications_and_previously_undone_edits() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let initial = create(&store).await;
    let first = apply(
        &store,
        &initial,
        json!([{"op":"update_blueprint","fields":{"title":"First"}}]),
    )
    .await
    .unwrap();
    let second = apply(
        &store,
        &first,
        json!([{"op":"update_blueprint","fields":{"title":"Second"}}]),
    )
    .await
    .unwrap();
    let published = store
        .handle(json!({"action":"publish","id":second["id"],"base_revision":second["revision"]}))
        .await
        .unwrap()["blueprint"]
        .clone();
    let undo_request =
        json!({"action":"undo","id":published["id"],"base_revision":published["revision"]});
    let undone = store.handle(undo_request.clone()).await.unwrap()["blueprint"].clone();
    assert_eq!(undone["title"], "First");
    assert_eq!(undone["revision"], 5);
    assert_eq!(undone["published_revision"], 4);
    assert_eq!(
        store.handle(undo_request).await.unwrap_err().code,
        "no_change"
    );
    assert_eq!(read(&store, &undone).await, undone);
    store.pool.close().await;
    let reopened = Store::open(home.path()).await.unwrap();
    let next = reopened
        .handle(json!({"action":"undo","id":undone["id"],"base_revision":undone["revision"]}))
        .await
        .unwrap()["blueprint"]
        .clone();
    assert_eq!(next["title"], "Plan");
    assert_eq!(next["revision"], 6);
    assert_eq!(next["published_revision"], 4);
    assert_eq!(
        reopened
            .handle(json!({"action":"undo","id":next["id"],"base_revision":next["revision"]}))
            .await
            .unwrap_err()
            .code,
        "nothing_to_undo"
    );
    let events = reopened
        .handle(json!({"action":"events","id":next["id"],"after":4}))
        .await
        .unwrap();
    assert_eq!(events["events"][0]["changes"]["undone_revision"], 3);
    assert_eq!(events["events"][1]["changes"]["undone_revision"], 2);
}

#[tokio::test]
async fn events_bound_large_bodies_and_page_bytes_without_cursor_gaps() {
    use crate::model::MAX_EVENT_PAGE_BYTES;
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let mut blueprint = create(&store).await;
    let large = "x".repeat(64_000);
    blueprint = apply(
        &store,
        &blueprint,
        json!([{"op":"update_blueprint","fields":{"goal":large}}]),
    )
    .await
    .unwrap();
    let oversized = store
        .handle(json!({"action":"events","id":blueprint["id"],"after":1}))
        .await
        .unwrap();
    assert_eq!(oversized["events"][0]["changes"]["reload_required"], true);
    assert!(serde_json::to_vec(&oversized).unwrap().len() < 1_000);
    let after = blueprint["revision"].as_i64().unwrap();
    for index in 0..15 {
        blueprint=apply(&store,&blueprint,json!([{"op":"update_blueprint","fields":{"goal":format!("{index}:{}","y".repeat(20_000))}}])).await.unwrap();
    }
    let first = store
        .handle(json!({"action":"events","id":blueprint["id"],"after":after,"limit":100}))
        .await
        .unwrap();
    assert_eq!(first["has_more"], true);
    let payload_bytes: usize = first["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| serde_json::to_vec(event).unwrap().len())
        .sum();
    assert!(payload_bytes <= MAX_EVENT_PAGE_BYTES);
    let second=store.handle(json!({"action":"events","id":blueprint["id"],"after":first["next_cursor"],"limit":100})).await.unwrap();
    assert_eq!(second["has_more"], false);
    let cursors: Vec<i64> = first["events"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["events"].as_array().unwrap())
        .map(|event| event["cursor"].as_i64().unwrap())
        .collect();
    assert_eq!(cursors, ((after + 1)..=(after + 15)).collect::<Vec<_>>());
}

#[test]
fn large_group_chains_validate_without_recursion() {
    use crate::model::*;
    let mut definition = Definition {
        title: "Large".into(),
        goal: String::new(),
        nodes: Vec::new(),
        workspaces: Vec::new(),
        edges: Vec::new(),
    };
    for index in 0..MAX_NODES {
        definition.nodes.push(Node {
            id: format!("n{index}"),
            kind: NodeKind::Group,
            title: String::new(),
            goal: String::new(),
            acceptance: String::new(),
            workspace: None,
            parent: if index == 0 {
                None
            } else {
                Some(format!("n{}", index - 1))
            },
            position: Position::default(),
            agent: json!({}),
        });
        if index > 0 {
            definition.edges.push(Edge {
                from: format!("n{}", index - 1),
                to: format!("n{index}"),
            });
        }
    }
    crate::edit::validate(&definition).unwrap();
    definition.nodes[0].parent = Some(format!("n{}", MAX_NODES - 1));
    assert_eq!(
        crate::edit::validate(&definition).unwrap_err().code,
        "invalid_structure"
    );
}

#[tokio::test]
async fn stores_in_the_same_home_share_committed_summaries() {
    let home = tempfile::tempdir().unwrap();
    let first = Store::open(home.path()).await.unwrap();
    let second = Store::open(&home.path().join(".")).await.unwrap();
    let mut receiver = second.subscribe();
    let created = create(&first).await;
    let summary = receiver.try_recv().unwrap();
    assert_eq!(
        serde_json::to_value(&summary).unwrap(),
        json!({
            "id":created["id"],"project":created["project"],"revision":1
        })
    );
    assert_eq!(read(&second, &created).await, created);
    let edited = apply(
        &first,
        &created,
        json!([
            {"op":"update_blueprint","fields":{"goal":"Private definition"}}
        ]),
    )
    .await
    .unwrap();
    assert_eq!(receiver.try_recv().unwrap().revision, 2);
    let published = second
        .handle(json!({
            "action":"publish","id":edited["id"],"base_revision":edited["revision"]
        }))
        .await
        .unwrap()["blueprint"]
        .clone();
    assert_eq!(receiver.try_recv().unwrap().revision, 3);
    let undone = first
        .handle(json!({
            "action":"undo","id":published["id"],"base_revision":published["revision"]
        }))
        .await
        .unwrap()["blueprint"]
        .clone();
    let summary = receiver.try_recv().unwrap();
    assert_eq!(summary.revision, 4);
    assert_eq!(read(&second, &undone).await, undone);
    assert_eq!(
        receiver.try_recv().unwrap_err(),
        tokio::sync::broadcast::error::TryRecvError::Empty
    );
}

#[tokio::test]
async fn summary_subscriptions_are_isolated_by_home() {
    let first_home = tempfile::tempdir().unwrap();
    let second_home = tempfile::tempdir().unwrap();
    let first = Store::open(first_home.path()).await.unwrap();
    let second = Store::open(second_home.path()).await.unwrap();
    let mut first_receiver = first.subscribe();
    let mut second_receiver = second.subscribe();
    let created = create(&first).await;
    assert_eq!(
        first_receiver.try_recv().unwrap().id,
        created["id"].as_str().unwrap()
    );
    assert_eq!(
        second_receiver.try_recv().unwrap_err(),
        tokio::sync::broadcast::error::TryRecvError::Empty
    );
    let other = create(&second).await;
    assert_eq!(
        second_receiver.try_recv().unwrap().id,
        other["id"].as_str().unwrap()
    );
    assert_eq!(
        first_receiver.try_recv().unwrap_err(),
        tokio::sync::broadcast::error::TryRecvError::Empty
    );
}

#[tokio::test]
async fn failed_edits_and_binding_do_not_emit_summaries() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let base = with_nodes(&store).await;
    let current = apply(
        &store,
        &base,
        json!([
            {"op":"update_node","id":"a","fields":{"goal":"Remote goal"}}
        ]),
    )
    .await
    .unwrap();
    let mut receiver = store.subscribe();
    assert_eq!(
        apply(
            &store,
            &base,
            json!([
                {"op":"update_node","id":"b","fields":{"title":"Atomic failure"}},
                {"op":"update_node","id":"a","fields":{"goal":"Conflict"}}
            ])
        )
        .await
        .unwrap_err()
        .code,
        "conflict"
    );
    assert_eq!(
        apply(
            &store,
            &current,
            json!([
                {"op":"add_edge","from":"a","to":"a"}
            ])
        )
        .await
        .unwrap_err()
        .code,
        "invalid_structure"
    );
    assert_eq!(
        apply(
            &store,
            &current,
            json!([
                {"op":"update_node","id":"a","fields":{"goal":"Remote goal"}}
            ])
        )
        .await
        .unwrap_err()
        .code,
        "no_change"
    );
    store
        .handle(json!({"action":"bind","thread_id":"quiet-design","id":current["id"]}))
        .await
        .unwrap();
    assert_eq!(read(&store, &current).await, current);
    assert_eq!(
        receiver.try_recv().unwrap_err(),
        tokio::sync::broadcast::error::TryRecvError::Empty
    );
}

#[tokio::test]
async fn summary_broadcast_is_bounded_and_never_includes_definition_bodies() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let base = create(&store).await;
    let mut receiver = store.subscribe();
    let current = apply(&store, &base, json!([
        {"op":"add_node","node":{"kind":"task","title":"Secret title","goal":"Secret node body"}},
        {"op":"update_blueprint","fields":{"goal":"Secret blueprint body"}}
    ])).await.unwrap();
    let serialized = serde_json::to_value(receiver.try_recv().unwrap()).unwrap();
    assert_eq!(serialized.as_object().unwrap().len(), 3);
    assert_eq!(
        serialized,
        json!({"id":current["id"],"project":"/project","revision":2})
    );
    let mut current = current;
    for _ in 0..33 {
        current = store
            .handle(json!({
                "action":"publish","id":current["id"],"base_revision":current["revision"]
            }))
            .await
            .unwrap()["blueprint"]
            .clone();
    }
    assert_eq!(
        receiver.try_recv().unwrap_err(),
        tokio::sync::broadcast::error::TryRecvError::Lagged(1)
    );
    assert_eq!(receiver.try_recv().unwrap().revision, 4);
    for _ in 0..31 {
        receiver.try_recv().unwrap();
    }
    assert_eq!(
        receiver.try_recv().unwrap_err(),
        tokio::sync::broadcast::error::TryRecvError::Empty
    );
}
