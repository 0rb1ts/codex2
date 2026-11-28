use crate::*;
use serde_json::json;
use std::collections::BTreeSet;

fn context() -> Context {
    Context {
        thread: Some("test".into()),
        project: Some("project".into()),
        read_only: false,
    }
}

#[tokio::test]
async fn persistence_scope_precedence_and_category_selection() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    for (scope, text) in [
        ("global", "global"),
        ("project", "project"),
        ("session", "session"),
    ] {
        store
            .request(
                &context(),
                json!({"op":"upsert","scope":scope,"key":"language","text":text}),
            )
            .await?;
    }
    store
        .request(
            &context(),
            json!({"op":"upsert","scope":"global","text":"Use LaTeX","category":"math"}),
        )
        .await?;
    let initial = store.snapshot(&context()).await?;
    assert_eq!(initial.entries.len(), 1);
    assert_eq!(initial.entries[0].text, "session");
    assert!(initial.available_categories.contains("math"));
    store
        .request(&context(), json!({"op":"load","categories":["math"]}))
        .await?;
    let restored = Store::open(root.path()).await?.snapshot(&context()).await?;
    assert_eq!(restored.entries.len(), 2);
    Ok(())
}

#[tokio::test]
async fn same_second_manual_entries_do_not_replace_each_other() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    store
        .request(&context(), json!({"op":"upsert","text":"First"}))
        .await?;
    store
        .request(&context(), json!({"op":"upsert","text":"Second"}))
        .await?;
    assert_eq!(store.snapshot(&context()).await?.entries.len(), 2);
    Ok(())
}

async fn captured(store: &Store) -> anyhow::Result<ExtractionJob> {
    store
        .capture(
            "test",
            &[
                Evidence::new("turn1", "assistant", "以后使用中文，可以吗？".into()),
                Evidence::new("turn1", "user", "可以的".into()),
            ],
        )
        .await?;
    Ok(store.claim_extraction("test").await?.expect("job"))
}

fn extraction(job: &ExtractionJob) -> Extraction {
    Extraction {
        preferences: vec![Candidate {
            key: "language".into(),
            text: "Use Chinese".into(),
            category: "communication".into(),
            scope: Scope::Global,
            explicit_scope: false,
            confirmed: true,
            always: true,
            condition: String::new(),
            evidence: job.evidence.iter().map(|item| item.id.clone()).collect(),
        }],
    }
}

#[tokio::test]
async fn extraction_keeps_question_and_deduplicates_evidence() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let job = captured(&store).await?;
    store.capture("test", &job.evidence).await?;
    store
        .finish_extraction(&context(), &job, extraction(&job))
        .await?;
    let entries = store.entries(&context()).await?;
    assert_eq!(entries[0].scope, Scope::Session);
    assert_eq!(entries[0].evidence.len(), 2);
    assert!(store.claim_extraction("test").await?.is_none());
    Ok(())
}

#[tokio::test]
async fn invalid_evidence_does_not_advance_processing() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let job = captured(&store).await?;
    let mut output = extraction(&job);
    output.preferences[0].evidence = vec!["invented".into()];
    assert!(
        store
            .finish_extraction(&context(), &job, output)
            .await
            .is_err()
    );
    store.extraction_failed(&job, "bad evidence").await?;
    let retry = store.claim_extraction("test").await?.expect("retry");
    assert_eq!(retry.through, job.through);
    Ok(())
}

#[tokio::test]
async fn rewind_rejects_late_extraction_and_preserves_manual_preferences() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    store
        .request(
            &context(),
            json!({"op":"upsert","scope":"global","text":"Manual"}),
        )
        .await?;
    let job = captured(&store).await?;
    store
        .rewind("test", &BTreeSet::from(["turn1".into()]))
        .await?;
    assert!(
        store
            .finish_extraction(&context(), &job, extraction(&job))
            .await
            .is_err()
    );
    assert_eq!(store.snapshot(&context()).await?.entries[0].text, "Manual");
    Ok(())
}

#[tokio::test]
async fn extraction_does_not_overwrite_manual_edits() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    store
        .request(
            &context(),
            json!({"op":"upsert","key":"language","text":"English"}),
        )
        .await?;
    let job = captured(&store).await?;
    store
        .finish_extraction(&context(), &job, extraction(&job))
        .await?;
    assert_eq!(store.snapshot(&context()).await?.entries[0].text, "English");
    Ok(())
}

#[tokio::test]
async fn overrides_do_not_disable_preferences_in_other_sessions() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let entry = store
        .request(
            &context(),
            json!({"op":"upsert","scope":"global","text":"Chinese"}),
        )
        .await?;
    store
        .request(
            &context(),
            json!({"op":"override","id":entry["entry"]["id"],"disabled":true}),
        )
        .await?;
    assert!(store.snapshot(&context()).await?.entries.is_empty());
    let other = Context {
        thread: Some("other".into()),
        ..context()
    };
    assert_eq!(store.snapshot(&other).await?.entries.len(), 1);
    Ok(())
}

#[tokio::test]
async fn snapshot_is_bounded_and_subagents_cannot_write() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    for _index in 0..20 {
        store
            .request(&context(), json!({"op":"upsert","text":"中".repeat(350)}))
            .await?;
    }
    let snapshot = store.snapshot(&context()).await?;
    assert!(snapshot.render().len() <= SNAPSHOT_BYTES);
    assert!(snapshot.omitted > 0);
    assert!(
        store
            .request(
                &Context {
                    read_only: true,
                    ..context()
                },
                json!({"op":"upsert","text":"No"})
            )
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn long_evidence_is_processed_in_order_without_skipping_old_messages() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    store
        .capture(
            "test",
            &[Evidence::new("long", "user", "中".repeat(20_000))],
        )
        .await?;
    let mut total = 0;
    let mut last = 0;
    while let Some(job) = store.claim_extraction("test").await? {
        assert!(job.through > last);
        assert!(
            job.evidence
                .iter()
                .map(|item| item.text.len())
                .sum::<usize>()
                <= 36_000
        );
        total += job
            .evidence
            .iter()
            .filter(|item| item.role == "user")
            .map(|item| item.text.len())
            .sum::<usize>();
        last = job.through;
        store
            .finish_extraction(
                &context(),
                &job,
                Extraction {
                    preferences: vec![],
                },
            )
            .await?;
    }
    assert_eq!(total, 60_000);
    Ok(())
}

#[tokio::test]
async fn rewind_restores_previous_inferred_value() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let first = captured(&store).await?;
    store
        .finish_extraction(&context(), &first, extraction(&first))
        .await?;
    store
        .capture("test", &[Evidence::new("turn2", "user", "改用英文".into())])
        .await?;
    let second = store.claim_extraction("test").await?.unwrap();
    let mut output = extraction(&second);
    output.preferences[0].text = "Use English".into();
    store.finish_extraction(&context(), &second, output).await?;
    assert_eq!(
        store.snapshot(&context()).await?.entries[0].text,
        "Use English"
    );
    store
        .rewind("test", &BTreeSet::from(["turn2".into()]))
        .await?;
    assert_eq!(
        store.snapshot(&context()).await?.entries[0].text,
        "Use Chinese"
    );
    Ok(())
}

#[tokio::test]
async fn inherited_session_snapshot_is_independent_of_parent_updates() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let saved = store
        .request(&context(), json!({"op":"upsert","text":"Original"}))
        .await?;
    let snapshot = store.snapshot(&context()).await?;
    store
        .inherit(
            "child",
            snapshot.entries,
            snapshot.categories,
            snapshot.disabled,
        )
        .await?;
    store
        .request(
            &context(),
            json!({"op":"upsert","id":saved["entry"]["id"],"text":"Changed"}),
        )
        .await?;
    let child = Context {
        thread: Some("child".into()),
        ..context()
    };
    assert_eq!(store.snapshot(&child).await?.entries[0].text, "Original");
    Ok(())
}

#[tokio::test]
async fn extraction_does_not_follow_new_inputs_past_its_trigger_boundary() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let first = captured(&store).await?;
    store
        .capture(
            "test",
            &[Evidence::new("new", "user", "New preference".into())],
        )
        .await?;
    store
        .finish_extraction(
            &context(),
            &first,
            Extraction {
                preferences: vec![],
            },
        )
        .await?;
    assert!(
        store
            .claim_extraction_until("test", first.cutoff)
            .await?
            .is_none()
    );
    assert!(store.claim_extraction("test").await?.is_some());
    Ok(())
}

#[tokio::test]
async fn assistant_only_batches_do_not_block_later_user_preferences() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    store
        .capture(
            "test",
            &[
                Evidence::new("long", "assistant", "a".repeat(60_000)),
                Evidence::new("reply", "user", "Yes, always do that".into()),
            ],
        )
        .await?;
    let job = store.claim_extraction("test").await?.expect("user batch");
    assert!(job.evidence.iter().any(|item| item.role == "user"));
    Ok(())
}

#[tokio::test]
async fn project_scope_comes_from_cited_input_not_the_later_working_directory() -> anyhow::Result<()>
{
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let mut item = Evidence::new("turn", "user", "This project uses pnpm".into());
    item.project = Some("original-project".into());
    store.capture("test", &[item]).await?;
    let job = store.claim_extraction("test").await?.unwrap();
    let mut output = extraction(&job);
    output.preferences[0].scope = Scope::Project;
    output.preferences[0].explicit_scope = true;
    store.finish_extraction(&context(), &job, output).await?;
    assert!(store.entries(&context()).await?.is_empty());
    assert_eq!(
        store
            .entries(&Context {
                project: Some("original-project".into()),
                ..context()
            })
            .await?
            .len(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn stale_manual_editor_is_rejected_without_losing_newer_content() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let first = store
        .request(&context(), json!({"op":"upsert","text":"Original"}))
        .await?;
    let id = &first["entry"]["id"];
    store
        .request(&context(), json!({"op":"upsert","id":id,"text":"Newer"}))
        .await?;
    assert!(
        store
            .request(
                &context(),
                json!({"op":"upsert","id":id,"text":"Stale","expected_revision":1})
            )
            .await
            .is_err()
    );
    assert_eq!(store.snapshot(&context()).await?.entries[0].text, "Newer");
    Ok(())
}

#[tokio::test]
async fn unselected_or_conditional_overrides_do_not_remove_unconditional_defaults()
-> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    store
        .request(
            &context(),
            json!({"op":"upsert","scope":"global","key":"detail","text":"Be concise"}),
        )
        .await?;
    store.request(&context(),json!({"op":"upsert","scope":"session","category":"math","key":"detail","text":"Explain every symbol","condition":"When deriving a formula"})).await?;
    assert_eq!(
        store.snapshot(&context()).await?.entries[0].text,
        "Be concise"
    );
    store
        .request(&context(), json!({"op":"load","categories":["math"]}))
        .await?;
    assert_eq!(store.snapshot(&context()).await?.entries.len(), 2);
    Ok(())
}
#[tokio::test]
async fn deleted_preferences_stay_deleted_for_old_evidence_but_accept_new_user_requests()
-> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let first = captured(&store).await?;
    store
        .finish_extraction(&context(), &first, extraction(&first))
        .await?;
    let id = store.entries(&context()).await?[0].id.clone();
    store
        .request(&context(), json!({"op":"delete","id":id}))
        .await?;
    store.capture("test", &first.evidence).await?;
    assert!(store.claim_extraction("test").await?.is_none());
    store
        .capture(
            "test",
            &[Evidence::new("new", "user", "以后还是使用中文".into())],
        )
        .await?;
    let next = store.claim_extraction("test").await?.unwrap();
    store
        .finish_extraction(&context(), &next, extraction(&next))
        .await?;
    assert_eq!(store.snapshot(&context()).await?.entries.len(), 1);
    store
        .rewind("test", &BTreeSet::from(["new".into()]))
        .await?;
    assert!(store.snapshot(&context()).await?.entries.is_empty());
    Ok(())
}
#[tokio::test]
async fn uncertain_extraction_does_not_replace_an_active_default() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path()).await?;
    let first = captured(&store).await?;
    store
        .finish_extraction(&context(), &first, extraction(&first))
        .await?;
    store
        .capture(
            "test",
            &[Evidence::new(
                "uncertain",
                "user",
                "Maybe use English for that".into(),
            )],
        )
        .await?;
    let next = store.claim_extraction("test").await?.unwrap();
    let mut output = extraction(&next);
    output.preferences[0].text = "Use English".into();
    output.preferences[0].confirmed = false;
    store.finish_extraction(&context(), &next, output).await?;
    assert_eq!(
        store.snapshot(&context()).await?.entries[0].text,
        "Use Chinese"
    );
    assert!(
        store
            .entries(&context())
            .await?
            .iter()
            .any(|entry| entry.state == "candidate")
    );
    Ok(())
}
#[test]
fn extraction_schema_is_strict_at_every_object_boundary() {
    let schema = serde_json::to_value(schemars::schema_for!(Extraction)).unwrap();
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(
        schema["definitions"]["Candidate"]["additionalProperties"],
        false
    );
    assert_eq!(
        schema["definitions"]["Candidate"]["required"]
            .as_array()
            .unwrap()
            .len(),
        9
    );
}
