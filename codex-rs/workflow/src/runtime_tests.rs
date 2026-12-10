use crate::Store;
use crate::runtime::Policy;
use crate::runtime::Report;
use serde_json::Value;
use serde_json::json;

#[tokio::test]
async fn output_paths_are_relative_to_their_own_workspace_when_checking_conflicts() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([
            {"op":"put_workspace","workspace":{"id":"root","kind":"existing","title":"Root","path":"."}},
            {"op":"put_workspace","workspace":{"id":"child","kind":"existing","title":"Child","path":"shards/1"}},
            {"op":"add_node","node":{"id":"first","kind":"task","title":"First","workspace":"root","agent":{"outputs":["shards/1/result.txt"]}}},
            {"op":"add_node","node":{"id":"second","kind":"task","title":"Second","workspace":"child","agent":{"outputs":["result.txt"]}}}
        ]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let first = store
        .claim_node(&run_id, "first-worker")
        .await
        .unwrap()
        .unwrap();
    assert!(
        store
            .claim_node(&run_id, "conflicting-worker")
            .await
            .unwrap()
            .is_none()
    );
    finish(&store, &run_id, &first, "done", vec![]).await;
    assert!(
        store
            .claim_node(&run_id, "next-worker")
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn relative_workspaces_allow_siblings_but_serialize_parent_writes() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([
            {"op":"put_workspace","workspace":{"id":"first","kind":"existing","title":"First","path":"shards/1"}},
            {"op":"put_workspace","workspace":{"id":"second","kind":"existing","title":"Second","path":"shards/11"}},
            {"op":"put_workspace","workspace":{"id":"root","kind":"existing","title":"Root","path":"./shards/.."}},
            {"op":"add_node","node":{"id":"first","kind":"task","title":"First","workspace":"first"}},
            {"op":"add_node","node":{"id":"second","kind":"task","title":"Second","workspace":"second"}},
            {"op":"add_node","node":{"id":"parent","kind":"task","title":"Parent","workspace":"root"}}
        ]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let first = store
        .claim_node(&run_id, "first-worker")
        .await
        .unwrap()
        .unwrap();
    let second = store
        .claim_node(&run_id, "second-worker")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first.node_id, "first");
    assert_eq!(second.node_id, "second");
    finish(&store, &run_id, &second, "done", vec![]).await;
    assert!(
        store
            .claim_node(&run_id, "blocked-parent")
            .await
            .unwrap()
            .is_none()
    );
    finish(&store, &run_id, &first, "done", vec![]).await;
    assert_eq!(
        store
            .claim_node(&run_id, "parent-worker")
            .await
            .unwrap()
            .unwrap()
            .node_id,
        "parent"
    );
}

#[tokio::test]
async fn worker_dependency_previews_preserve_full_saved_evidence_for_on_demand_reads() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([
            {"op":"add_node","node":{"id":"produce","kind":"task","title":"Produce"}},
            {"op":"add_node","node":{"id":"consume","kind":"task","title":"Consume","acceptance":"Preserve the exact required checks"}},
            {"op":"add_edge","from":"produce","to":"consume"}
        ]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let producer = store
        .claim_node(&run_id, "producer")
        .await
        .unwrap()
        .unwrap();
    let report = Report {
        status: "done".into(),
        summary: "阶段".repeat(500),
        validation: "Validation evidence ".repeat(100),
        artifacts: (0..12)
            .map(|index| format!("/project/evidence-{index}.json"))
            .collect(),
        ..Default::default()
    };
    store
        .report_worker("producer", report.clone())
        .await
        .unwrap();
    store
        .finish_attempt(&run_id, &producer.id, None, 10)
        .await
        .unwrap();
    let consumer = store
        .claim_node(&run_id, "consumer")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(consumer.node_id, "consume");
    let run = store.run(&run_id).await.unwrap();
    let prompt = run.worker_prompt(&consumer);
    assert!(prompt.len() < 9000);
    assert!(prompt.contains("abridged"));
    assert!(prompt.contains("Preserve the exact required checks"));
    assert!(prompt.contains("/project/evidence-0.json"));
    assert!(!prompt.contains("/project/evidence-11.json"));
    assert_eq!(
        run.inputs("consume")[0]["report"]["summary"],
        report.summary
    );
    assert_eq!(
        run.inputs("consume")[0]["report"]["validation"],
        report.validation
    );
    assert_eq!(
        run.view(Some("produce"))["attempts"][0]["report"]["artifacts"]
            .as_array()
            .unwrap()
            .len(),
        12
    );
}

#[tokio::test]
async fn policy_changes_preserve_paused_progress_and_survive_reopening() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([
            {"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}},
            {"op":"add_node","node":{"id":"gate","kind":"gate","title":"Review"}},
            {"op":"add_edge","from":"task","to":"gate"}
        ]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let attempt = store.claim_node(&run_id, "worker").await.unwrap().unwrap();
    finish(&store, &run_id, &attempt, "done", vec![]).await;
    store
        .control_run(&run_id, "pause", None, "review", "user")
        .await
        .unwrap();
    let before = store.run(&run_id).await.unwrap();
    store.handle(json!({"action":"run_policy","id":run_id,"policy":{"token_budget":500_000,"max_cycles":5}})).await.unwrap();
    let after = Store::open(home.path())
        .await
        .unwrap()
        .run(&run_id)
        .await
        .unwrap();
    assert_eq!(after.nodes, before.nodes);
    assert_eq!(after.status, "paused");
    assert_eq!(after.reason, before.reason);
    assert_eq!(after.total_tokens, before.total_tokens);
    assert_eq!(after.attempts[0].id, before.attempts[0].id);
    assert_eq!(after.input_key("task"), before.input_key("task"));
    assert_eq!(after.input_key("gate"), before.input_key("gate"));
    assert_eq!(after.policy.token_budget, 500_000);
    assert_eq!(after.policy.max_cycles, 5);
    assert_eq!(after.policy.max_parallel, before.policy.max_parallel);
    assert_eq!(after.policy.max_attempts, before.policy.max_attempts);
    let events = store
        .handle(json!({"action":"run_events","id":run_id,"after":before.cursor}))
        .await
        .unwrap();
    assert!(events.to_string().contains("policy_updated"));
    assert!(events.to_string().contains("500000"));
}

#[tokio::test]
async fn invalid_policy_changes_are_atomic_and_finished_runs_cannot_change() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let (run_id, _) = completed_conversation(&store).await;
    let before = serde_json::to_value(store.run(&run_id).await.unwrap()).unwrap();
    assert!(
        store
            .handle(json!({"action":"run_policy","id":run_id,"policy":{"token_budget":500_000}}))
            .await
            .is_err()
    );
    assert_eq!(
        serde_json::to_value(store.run(&run_id).await.unwrap()).unwrap(),
        before
    );
    let active_home = tempfile::tempdir().unwrap();
    let store = Store::open(active_home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{ "op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let active_id = start(&store, &blueprint).await;
    let active_attempt = store
        .claim_node(&active_id, "active-worker")
        .await
        .unwrap()
        .unwrap();
    store
        .sample_usage(&active_id, &active_attempt.id, 2000)
        .await
        .unwrap();
    let before = serde_json::to_value(store.run(&active_id).await.unwrap()).unwrap();
    for patch in [
        json!({}),
        json!({"token_budget":999}),
        json!({"token_budget":1500}),
        json!({"max_parallel":17}),
        json!({"max_cycles":0}),
        json!({"unknown":true}),
        json!({"token_budget":"500000"}),
    ] {
        assert!(
            store
                .handle(json!({"action":"run_policy","id":active_id,"policy":patch}))
                .await
                .is_err()
        );
        assert_eq!(
            serde_json::to_value(store.run(&active_id).await.unwrap()).unwrap(),
            before
        );
    }
}

#[tokio::test]
async fn supervisor_answers_are_bounded_and_recoverable_without_exposing_message_payloads() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let (run_id, _) = completed_conversation(&store).await;
    let response = store
        .message_node(
            &run_id,
            "task",
            None,
            "question",
            json!([{"type":"text","text":"private original question"}]),
            "supervisor-question",
            "supervisor",
        )
        .await
        .unwrap();
    let attempt = store
        .claim_conversation(&run_id, response["attempt_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    store
        .conversation_settings(
            &run_id,
            &attempt.id,
            json!({"private_saved_permissions":true}),
            100,
        )
        .await
        .unwrap();
    store
        .attempt_started(&run_id, &attempt.id, "answer-turn")
        .await
        .unwrap();
    store
        .conversation_answer(&run_id, &attempt.id, &"解答".repeat(3000))
        .await
        .unwrap();
    store
        .finish_attempt(&run_id, &attempt.id, None, 20)
        .await
        .unwrap();
    let answer = store.node_message_result(&run_id, "task").await.unwrap();
    assert!(answer["answer"].as_str().unwrap().len() <= 8000);
    assert_eq!(answer["answer_truncated"], true);
    assert_eq!(answer["status"], "answered");
    let response = store
        .handle(json!({"action":"worker_binding","thread_id":"saved-worker"}))
        .await
        .unwrap();
    let binding = &response["binding"];
    assert_eq!(binding["node_id"], "task");
    assert_eq!(binding["attempt_id"], attempt.id);
    assert!(binding["conversation"].get("input").is_none());
    assert!(binding["conversation"].get("restore_settings").is_none());
    let view = store.run(&run_id).await.unwrap().view(Some("task"));
    assert!(!view.to_string().contains("private original question"));
    assert!(!view.to_string().contains("private_saved_permissions"));
    assert!(store.supervisor_is_active("supervisor").await.unwrap());
    store
        .supervisor_answer_delivered(&run_id, &attempt.id)
        .await
        .unwrap();
    assert!(!store.supervisor_is_active("supervisor").await.unwrap());
    assert!(store.active_runs().await.unwrap().is_empty());
}

#[tokio::test]
async fn worker_binding_request_returns_null_for_an_unmanaged_thread() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let response = store
        .handle(json!({"action":"worker_binding","thread_id":"unmanaged"}))
        .await
        .unwrap();
    assert_eq!(response, json!({"binding":null}));
    assert!(
        store
            .handle(json!({"action":"worker_binding"}))
            .await
            .unwrap_err()
            .message
            .contains("thread_id")
    );
}

async fn completed_conversation(store: &Store) -> (String, crate::runtime::Attempt) {
    let blueprint = plan(
        store,
        json!([
            {"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}},
            {"op":"add_node","node":{"id":"gate","kind":"gate","title":"Review"}},
            {"op":"add_edge","from":"task","to":"gate"}
        ]),
    )
    .await;
    let run_id = start(store, &blueprint).await;
    let attempt = store
        .claim_node(&run_id, "saved-worker")
        .await
        .unwrap()
        .unwrap();
    store
        .prepare_attempt(&run_id, &attempt.id, "/project/retained-worktree")
        .await
        .unwrap();
    finish(store, &run_id, &attempt, "done", vec![]).await;
    let run = store.run(&run_id).await.unwrap();
    store
        .decide_gate(
            &run_id,
            "gate",
            run.nodes["gate"].review_key.as_deref().unwrap(),
            "approved",
            "Verified",
        )
        .await
        .unwrap();
    (run_id, attempt)
}

#[tokio::test]
async fn read_only_questions_do_not_consume_execution_retry_limits() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Repair"}}]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let original = store.claim_node(&run_id, "worker").await.unwrap().unwrap();
    store
        .finish_attempt(&run_id, &original.id, None, 10)
        .await
        .unwrap();
    let receipt = store
        .message_node(
            &run_id,
            "task",
            Some("worker"),
            "question",
            json!([{"type":"text","text":"What remains incomplete?"}]),
            "inspect-before-retry",
            "supervisor",
        )
        .await
        .unwrap();
    let question = store
        .claim_conversation(&run_id, receipt["attempt_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    store
        .finish_attempt(&run_id, &question.id, None, 25)
        .await
        .unwrap();
    store
        .control_run(
            &run_id,
            "retry",
            Some("task"),
            "Complete validation",
            "supervisor",
        )
        .await
        .unwrap();
    let retry = store
        .claim_node(&run_id, "retry-worker")
        .await
        .unwrap()
        .expect("a read-only question must leave the second execution attempt available");
    let prompt = store.run(&run_id).await.unwrap().worker_prompt(&retry);
    assert!(!prompt.contains("\"status\":\"answered\""));
    store
        .finish_attempt(&run_id, &retry.id, None, 100)
        .await
        .unwrap();
    assert_eq!(store.run(&run_id).await.unwrap().total_tokens, 135);
    store
        .control_run(&run_id, "retry", Some("task"), "Try again", "supervisor")
        .await
        .unwrap();
    assert!(
        store
            .claim_node(&run_id, "third-worker")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(store.run(&run_id).await.unwrap().reason, "attempt_limit");
}

#[tokio::test]
async fn node_questions_keep_results_and_human_decisions_and_are_idempotent() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let (run_id, original) = completed_conversation(&store).await;
    let before = store.run(&run_id).await.unwrap();
    let input = json!([{"type":"text","text":"Why did you choose this approach?"}]);
    let first = store
        .message_node(
            &run_id,
            "task",
            Some("saved-worker"),
            "question",
            input.clone(),
            "question-1",
            "user",
        )
        .await
        .unwrap();
    assert_eq!(
        first,
        store
            .message_node(
                &run_id,
                "task",
                Some("saved-worker"),
                "question",
                input,
                "question-1",
                "user"
            )
            .await
            .unwrap()
    );
    let queued = store.run(&run_id).await.unwrap();
    assert_eq!(queued.nodes, before.nodes);
    assert_eq!(queued.status, "completed");
    assert_eq!(store.active_runs().await.unwrap().len(), 1);
    let question = store
        .claim_conversation(&run_id, first["attempt_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(question.thread_id, original.thread_id);
    assert_eq!(
        question.workspace_path.as_deref(),
        Some("/project/retained-worktree")
    );
    assert!(
        store
            .report_worker(
                "saved-worker",
                Report {
                    status: "done".into(),
                    summary: "Question must not replace the accepted result".into(),
                    ..Default::default()
                }
            )
            .await
            .is_err()
    );
    store
        .attempt_started(&run_id, &question.id, "question-turn")
        .await
        .unwrap();
    store
        .finish_attempt(&run_id, &question.id, None, 25)
        .await
        .unwrap();
    assert_eq!(store.run(&run_id).await.unwrap().nodes, before.nodes);
    assert_eq!(
        store.message_receipt(&run_id, "question-1").await.unwrap()["delivery"],
        "accepted"
    );
    assert!(store.active_runs().await.unwrap().is_empty());
}

#[tokio::test]
async fn node_continuation_reuses_history_and_workspace_and_invalidates_downstream_approval() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let (run_id, original) = completed_conversation(&store).await;
    let receipt = store
        .message_node(
            &run_id,
            "task",
            None,
            "continue",
            json!([{"type":"text","text":"Also cover the edge case"}]),
            "work-1",
            "supervisor",
        )
        .await
        .unwrap();
    let run = store.run(&run_id).await.unwrap();
    assert_eq!(run.nodes["gate"].status, "pending");
    assert!(run.nodes["gate"].decision.is_none());
    assert_eq!(run.status, "running");
    let next = store
        .claim_conversation(&run_id, receipt["attempt_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(next.thread_id, original.thread_id);
    assert_eq!(
        next.workspace_path.as_deref(),
        Some("/project/retained-worktree")
    );
    assert_ne!(next.id, original.id);
    finish(&store, &run_id, &next, "done", vec![]).await;
    assert_eq!(
        store.run(&run_id).await.unwrap().nodes["gate"].status,
        "waiting_approval"
    );
}

#[tokio::test]
async fn queued_question_does_not_capture_an_active_workers_report() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let original = store.claim_node(&run_id, "worker").await.unwrap().unwrap();
    store
        .attempt_started(&run_id, &original.id, "work-turn")
        .await
        .unwrap();
    let queued = store
        .message_node(
            &run_id,
            "task",
            None,
            "question",
            json!([{"type":"text","text":"Explain your result when finished"}]),
            "queued-question",
            "supervisor",
        )
        .await
        .unwrap();
    assert!(
        store
            .claim_conversation(&run_id, queued["attempt_id"].as_str().unwrap())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        store.worker_binding("worker").await.unwrap().unwrap()["attempt_id"],
        original.id
    );
    finish(&store, &run_id, &original, "done", vec![]).await;
    assert!(
        store
            .claim_conversation(&run_id, queued["attempt_id"].as_str().unwrap())
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn interrupted_question_never_marks_an_accepted_task_as_uncertain() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let (run_id, _) = completed_conversation(&store).await;
    let before = store.run(&run_id).await.unwrap().nodes;
    let response = store
        .message_node(
            &run_id,
            "task",
            None,
            "question",
            json!([{"type":"text","text":"Explain"}]),
            "question",
            "user",
        )
        .await
        .unwrap();
    let question = store
        .claim_conversation(&run_id, response["attempt_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    store.mark_recovery(&run_id, &question.id).await.unwrap();
    let run = store.run(&run_id).await.unwrap();
    assert_eq!(run.nodes, before);
    assert_eq!(run.status, "completed");
    assert_eq!(run.attempt(&question.id).unwrap().status, "interrupted");
}

#[tokio::test]
async fn queued_node_messages_can_be_cancelled_without_waiting_for_a_nonexistent_worker() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let (run_id, _) = completed_conversation(&store).await;
    let question = store
        .message_node(
            &run_id,
            "task",
            None,
            "question",
            json!([{"type":"text","text":"Explain"}]),
            "question",
            "user",
        )
        .await
        .unwrap();
    store
        .stop_conversation(&run_id, question["attempt_id"].as_str().unwrap(), "user")
        .await
        .unwrap();
    assert_eq!(
        store.message_receipt(&run_id, "question").await.unwrap()["delivery"],
        "not_delivered"
    );
    let next = store
        .message_node(
            &run_id,
            "task",
            None,
            "continue",
            json!([{"type":"text","text":"Add coverage"}]),
            "work",
            "user",
        )
        .await
        .unwrap();
    store
        .control_run(&run_id, "cancel", None, "", "user")
        .await
        .unwrap();
    assert_eq!(store.run(&run_id).await.unwrap().status, "cancelled");
    assert!(
        store
            .claim_conversation(&run_id, next["attempt_id"].as_str().unwrap())
            .await
            .unwrap()
            .is_none()
    );
}

async fn plan(store: &Store, operations: Value) -> Value {
    let created = store
        .handle(json!({"action":"create","project":"/project","title":"Execution"}))
        .await
        .unwrap();
    let id = &created["blueprint"]["id"];
    store
        .handle(json!({"action":"bind","id":id,"thread_id":"supervisor","role":"supervisor"}))
        .await
        .unwrap();
    store
        .handle(json!({"action":"apply","id":id,"base_revision":1,"operations":operations}))
        .await
        .unwrap()["blueprint"]
        .clone()
}

async fn start(store: &Store, blueprint: &Value) -> String {
    store
        .start_run(
            blueprint["id"].as_str().unwrap(),
            "supervisor",
            Policy::default(),
        )
        .await
        .unwrap()["run"]["id"]
        .as_str()
        .unwrap()
        .into()
}

async fn finish(
    store: &Store,
    run_id: &str,
    attempt: &crate::runtime::Attempt,
    status: &str,
    retry_nodes: Vec<String>,
) {
    store
        .report_worker(
            &attempt.thread_id,
            Report {
                status: status.into(),
                summary: format!("Actual {status}"),
                validation: "Validated".into(),
                retry_nodes,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .finish_attempt(run_id, &attempt.id, None, 100)
        .await
        .unwrap();
}

#[tokio::test]
async fn runtime_claim_is_atomic_and_reports_wait_for_completion_and_human_review() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([
            {"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}},
            {"op":"add_node","node":{"id":"review","kind":"gate","title":"Human review"}},
            {"op":"add_edge","from":"task","to":"review"}
        ]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    assert!(store.supervisor_is_active("supervisor").await.unwrap());
    assert_eq!(start(&store, &blueprint).await, run_id);
    let (first, second) = tokio::join!(
        store.claim_node(&run_id, "worker1"),
        store.claim_node(&run_id, "worker2")
    );
    let attempts: Vec<_> = [first.unwrap(), second.unwrap()]
        .into_iter()
        .flatten()
        .collect();
    assert_eq!(attempts.len(), 1);
    let attempt = &attempts[0];
    store
        .report_worker(
            &attempt.thread_id,
            Report {
                status: "done".into(),
                summary: "Finished".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        store.run(&run_id).await.unwrap().nodes["review"].status,
        "pending"
    );
    store
        .finish_attempt(&run_id, &attempt.id, None, 100)
        .await
        .unwrap();
    store
        .finish_attempt(&run_id, &attempt.id, None, 100)
        .await
        .unwrap();
    let run = store.run(&run_id).await.unwrap();
    assert_eq!(run.total_tokens, 100);
    assert_eq!(run.nodes["review"].status, "waiting_approval");
    assert!(
        store
            .decide_gate(&run_id, "review", "outdated", "approved", "")
            .await
            .is_err()
    );
    store
        .decide_gate(
            &run_id,
            "review",
            run.nodes["review"].review_key.as_deref().unwrap(),
            "approved",
            "",
        )
        .await
        .unwrap();
    assert_eq!(store.run(&run_id).await.unwrap().status, "completed");
    assert!(!store.supervisor_is_active("supervisor").await.unwrap());
}

#[tokio::test]
async fn runtime_replacement_fences_late_reports_and_waits_for_stop_acknowledgement() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let first = store.claim_node(&run_id, "old").await.unwrap().unwrap();
    store
        .control_run(&run_id, "retry", Some("task"), "Rework", "user")
        .await
        .unwrap();
    assert!(
        store
            .claim_node(&run_id, "premature")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        store
            .report_worker(
                "old",
                Report {
                    status: "done".into(),
                    summary: "Too late".into(),
                    ..Default::default()
                }
            )
            .await
            .unwrap_err()
            .code,
        "stale_attempt"
    );
    store
        .finish_attempt(&run_id, &first.id, None, 10)
        .await
        .unwrap();
    let second = store.claim_node(&run_id, "new").await.unwrap().unwrap();
    assert_ne!(first.id, second.id);
    finish(&store, &run_id, &second, "done", vec![]).await;
    assert_eq!(store.run(&run_id).await.unwrap().status, "completed");
}

#[tokio::test]
async fn runtime_rework_reuses_unaffected_results_and_is_bounded() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint=plan(&store,json!([
        {"op":"add_node","node":{"id":"a","kind":"task","title":"Source","agent":{"read_only":true}}},
        {"op":"add_node","node":{"id":"b","kind":"task","title":"Verifier","agent":{"read_only":true}}},
        {"op":"add_node","node":{"id":"independent","kind":"task","title":"Independent","agent":{"read_only":true}}},
        {"op":"add_edge","from":"a","to":"b"}
    ])).await;
    let run_id = start(&store, &blueprint).await;
    let source = store.claim_node(&run_id, "a1").await.unwrap().unwrap();
    finish(&store, &run_id, &source, "done", vec![]).await;
    let verifier = store.claim_node(&run_id, "b1").await.unwrap().unwrap();
    let independent = store.claim_node(&run_id, "i1").await.unwrap().unwrap();
    finish(&store, &run_id, &independent, "done", vec![]).await;
    finish(&store, &run_id, &verifier, "retry", vec!["a".into()]).await;
    let run = store.run(&run_id).await.unwrap();
    assert_eq!(run.nodes["independent"].status, "done");
    assert_eq!(run.nodes["a"].status, "pending");
    assert_eq!(run.cycle, 2);
    let reworked = store.claim_node(&run_id, "a2").await.unwrap().unwrap();
    let prompt = store.run(&run_id).await.unwrap().worker_prompt(&reworked);
    assert!(prompt.contains("Verifier b: Actual retry"));
    assert!(prompt.contains("Previous attempts"));
    store
        .control_run(&run_id, "retry", Some("a"), "", "supervisor")
        .await
        .unwrap();
    assert!(
        store
            .control_run(&run_id, "retry", Some("a"), "", "supervisor")
            .await
            .is_err()
    );
}

#[tokio::test]
async fn runtime_plan_changes_pause_dispatch_and_explicit_reconcile_invalidates_affected_nodes() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let moved=store.handle(json!({"action":"apply","id":blueprint["id"],"base_revision":blueprint["revision"],"operations":[{"op":"update_node","id":"task","fields":{"position":{"x":123,"y":456}}}]})).await.unwrap()["blueprint"].clone();
    let attempt = store.claim_node(&run_id, "worker").await.unwrap().unwrap();
    store.handle(json!({"action":"apply","id":blueprint["id"],"base_revision":moved["revision"],"operations":[{"op":"update_node","id":"task","fields":{"goal":"A different contract"}}]})).await.unwrap();
    assert!(
        store
            .claim_node(&run_id, "blocked")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(store.run(&run_id).await.unwrap().reason, "plan_changed");
    store
        .runtime_request(json!({"action":"run_reconcile","id":run_id}))
        .await
        .unwrap();
    assert_eq!(
        store
            .run(&run_id)
            .await
            .unwrap()
            .attempt(&attempt.id)
            .unwrap()
            .status,
        "cancel_requested"
    );
    assert!(
        store
            .report_worker(
                "worker",
                Report {
                    status: "done".into(),
                    summary: "Old contract".into(),
                    ..Default::default()
                }
            )
            .await
            .is_err()
    );
}

#[tokio::test]
async fn runtime_recovery_and_intervention_receipts_survive_reopen_without_automatic_reexecution() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let attempt = store.claim_node(&run_id, "worker").await.unwrap().unwrap();
    store
        .attempt_started(&run_id, &attempt.id, "turn1")
        .await
        .unwrap();
    let message = store
        .record_intervention(&run_id, &attempt.id, "Use the new source", "user")
        .await
        .unwrap();
    assert_eq!(message["delivery"], "queued");
    store
        .intervention_delivered(
            &run_id,
            &attempt.id,
            message["id"].as_str().unwrap(),
            true,
            "",
        )
        .await
        .unwrap();
    store.mark_recovery(&run_id, &attempt.id).await.unwrap();
    let reopened = Store::open(home.path()).await.unwrap();
    assert!(
        reopened
            .claim_node(&run_id, "again")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        reopened
            .control_run(&run_id, "resume", None, "", "user")
            .await
            .is_err()
    );
    let run = reopened.run(&run_id).await.unwrap();
    assert_eq!(
        run.attempt(&attempt.id).unwrap().interventions[0]["delivery"],
        "accepted"
    );
    let notice = reopened.supervisor_notice(&run_id).await.unwrap();
    assert!(notice.is_some());
    let cursor = reopened.run(&run_id).await.unwrap().cursor;
    assert!(reopened.supervisor_notice(&run_id).await.unwrap().is_none());
    assert_eq!(reopened.run(&run_id).await.unwrap().cursor, cursor);
    reopened
        .control_run(&run_id, "retry", Some("task"), "Effects checked", "user")
        .await
        .unwrap();
    assert!(
        reopened
            .claim_node(&run_id, "again")
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn runtime_repeated_worker_failure_stops_automatic_retry() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    for thread_id in ["one", "two"] {
        let attempt = store.claim_node(&run_id, thread_id).await.unwrap().unwrap();
        store
            .finish_attempt(&run_id, &attempt.id, Some("same error".into()), 10)
            .await
            .unwrap();
    }
    assert_eq!(store.run(&run_id).await.unwrap().status, "paused");
    assert!(store.claim_node(&run_id, "three").await.unwrap().is_none());
}

#[tokio::test]
async fn runtime_live_usage_stops_budget_consumption_and_does_not_count_completion_twice() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let response = store
        .start_run(
            blueprint["id"].as_str().unwrap(),
            "supervisor",
            Policy {
                token_budget: 1000,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let run_id = response["run"]["id"].as_str().unwrap();
    let attempt = store.claim_node(run_id, "worker").await.unwrap().unwrap();
    store.sample_usage(run_id, &attempt.id, 1200).await.unwrap();
    let run = store.run(run_id).await.unwrap();
    assert_eq!(run.reason, "token_budget");
    assert_eq!(run.status, "paused");
    assert_eq!(run.attempt(&attempt.id).unwrap().status, "cancel_requested");
    assert!(store.claim_node(run_id, "new").await.unwrap().is_none());
    store
        .finish_attempt(run_id, &attempt.id, None, 1210)
        .await
        .unwrap();
    assert_eq!(store.run(run_id).await.unwrap().total_tokens, 1210);
}

#[tokio::test]
async fn runtime_cancel_requires_worker_stop_receipt_and_updates_node_state() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([{"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}}]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let attempt = store.claim_node(&run_id, "worker").await.unwrap().unwrap();
    store
        .control_run(&run_id, "cancel", None, "User stopped", "user")
        .await
        .unwrap();
    assert_eq!(store.run(&run_id).await.unwrap().status, "cancelling");
    store
        .finish_attempt(&run_id, &attempt.id, None, 10)
        .await
        .unwrap();
    let run = store.run(&run_id).await.unwrap();
    assert_eq!(run.status, "cancelled");
    assert_eq!(run.nodes["task"].status, "cancelled");
}

#[tokio::test]
async fn runtime_rejected_gate_feedback_is_preserved_in_rework_prompt_and_audit_history() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([
            {"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}},
            {"op":"add_node","node":{"id":"gate","kind":"gate","title":"Human review"}},
            {"op":"add_edge","from":"task","to":"gate"}
        ]),
    )
    .await;
    let run_id = start(&store, &blueprint).await;
    let attempt = store.claim_node(&run_id, "worker").await.unwrap().unwrap();
    finish(&store, &run_id, &attempt, "done", vec![]).await;
    let run = store.run(&run_id).await.unwrap();
    store
        .decide_gate(
            &run_id,
            "gate",
            run.nodes["gate"].review_key.as_deref().unwrap(),
            "rejected",
            "The edge case is missing",
        )
        .await
        .unwrap();
    assert!(
        store
            .control_run(&run_id, "resume", None, "", "user")
            .await
            .is_err()
    );
    store
        .control_run(&run_id, "retry", Some("task"), "", "user")
        .await
        .unwrap();
    let next = store.claim_node(&run_id, "worker2").await.unwrap().unwrap();
    assert!(
        store
            .run(&run_id)
            .await
            .unwrap()
            .worker_prompt(&next)
            .contains("The edge case is missing")
    );
    let events = store
        .runtime_request(json!({"action":"run_events","id":run_id}))
        .await
        .unwrap();
    assert!(events.to_string().contains("The edge case is missing"));
}

#[tokio::test]
async fn runtime_completed_work_is_accepted_at_budget_boundary_and_gate_remains_reviewable() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path()).await.unwrap();
    let blueprint = plan(
        &store,
        json!([
            {"op":"add_node","node":{"id":"task","kind":"task","title":"Task"}},
            {"op":"add_node","node":{"id":"gate","kind":"gate","title":"Review"}},
            {"op":"add_edge","from":"task","to":"gate"}
        ]),
    )
    .await;
    let response = store
        .start_run(
            blueprint["id"].as_str().unwrap(),
            "supervisor",
            Policy {
                token_budget: 1000,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let run_id = response["run"]["id"].as_str().unwrap();
    let attempt = store.claim_node(run_id, "worker").await.unwrap().unwrap();
    store
        .report_worker(
            "worker",
            Report {
                status: "done".into(),
                summary: "Completed result".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .finish_attempt(run_id, &attempt.id, None, 1200)
        .await
        .unwrap();
    let run = store.run(run_id).await.unwrap();
    assert_eq!(run.nodes["task"].status, "done");
    assert_eq!(run.nodes["gate"].status, "waiting_approval");
    store
        .decide_gate(
            run_id,
            "gate",
            run.nodes["gate"].review_key.as_deref().unwrap(),
            "approved",
            "",
        )
        .await
        .unwrap();
    assert_eq!(store.run(run_id).await.unwrap().status, "completed");
}
