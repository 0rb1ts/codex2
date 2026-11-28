use super::*;
use codex_preferences::Snapshot;
use std::collections::BTreeSet;

async fn fixture() -> (
    tempfile::TempDir,
    PreferencesExtension<PathBuf>,
    ExtensionData,
    ExtensionData,
) {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().to_path_buf();
    let extension = PreferencesExtension {
        config: Arc::new(move |cwd: &PathBuf| PreferencesConfig {
            home: root.clone(),
            cwd: cwd.clone(),
            ephemeral: false,
        }),
    };
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("thread");
    extension
        .on_thread_start(ThreadStartInput {
            config: &home.path().to_path_buf(),
            session_source: &SessionSource::Exec,
            persistent_thread_state_available: true,
            environments: &[],
            mcp_resource_client: None,
            extension_metrics: None,
            session_store: &session,
            thread_store: &thread,
        })
        .await;
    (home, extension, session, thread)
}

#[test]
fn snapshots_do_not_repeat_between_steps_and_are_restored_after_compaction() {
    let snapshot = Snapshot {
        available_categories: BTreeSet::from(["math".into()]),
        ..Default::default()
    };
    let section = snapshot_section(snapshot);
    let (baseline, fragment) = section.render_diff(PreviousWorldStateSection::Absent);
    assert!(fragment.is_some());
    let baseline = baseline.unwrap();
    assert!(
        section
            .render_diff(PreviousWorldStateSection::Known(&baseline))
            .1
            .is_none()
    );
    assert!(
        section
            .render_diff(PreviousWorldStateSection::Unknown)
            .1
            .is_some()
    );
    assert!(!section.include_in_full_context());
}

#[tokio::test]
async fn opening_or_resuming_an_idle_session_does_not_reset_idle_time() {
    let (_home, extension, session, thread) = fixture().await;
    extension
        .on_thread_idle(ThreadIdleInput {
            cause: ThreadIdleCause::Completed,
            session_store: &session,
            thread_store: &thread,
        })
        .await;
    let handle = thread.get::<PreferencesHandle>().unwrap();
    assert!(
        handle
            .store
            .session("thread")
            .await
            .unwrap()
            .last_stopped
            .is_none()
    );
    handle
        .worked
        .store(true, std::sync::atomic::Ordering::Release);
    extension
        .on_thread_idle(ThreadIdleInput {
            cause: ThreadIdleCause::Completed,
            session_store: &session,
            thread_store: &thread,
        })
        .await;
    assert!(
        handle
            .store
            .session("thread")
            .await
            .unwrap()
            .last_stopped
            .is_some()
    );
}

#[tokio::test]
async fn changing_working_directory_updates_preference_scope() {
    let (home, extension, session, thread) = fixture().await;
    let other = tempfile::tempdir().unwrap();
    let handle = thread.get::<PreferencesHandle>().unwrap();
    let before = handle.resolved_context().await.project;
    extension.on_config_changed(
        &session,
        &thread,
        &home.path().to_path_buf(),
        &other.path().to_path_buf(),
    );
    let after = handle.resolved_context().await.project;
    assert_ne!(before, after);
    assert_eq!(after, codex_preferences::project_key(other.path()).await);
}

#[tokio::test]
async fn shutdown_cancels_and_joins_preference_jobs() {
    let (_home, extension, session, thread) = fixture().await;
    let handle = thread.get::<PreferencesHandle>().unwrap();
    let task = tokio::spawn(std::future::pending());
    let abort = task.abort_handle();
    handle.tasks.lock().await.push(task);
    extension
        .on_thread_stop(ThreadStopInput {
            session_store: &session,
            thread_store: &thread,
        })
        .await;
    assert!(abort.is_finished());
    assert!(handle.tasks.lock().await.is_empty());
    assert!(handle.closing.load(std::sync::atomic::Ordering::Acquire));
}
