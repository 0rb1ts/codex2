use codex_extension_api::*;
use codex_preferences::Context;
use codex_preferences::Store;
use codex_protocol::models::input_text;
use codex_protocol::protocol::SessionSource;
use serde_json::Value;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

#[cfg(test)]
mod tests;

pub struct PreferencesConfig {
    pub home: PathBuf,
    pub cwd: PathBuf,
    pub ephemeral: bool,
}

pub struct PreferencesSeed(pub Option<codex_preferences::Snapshot>);

#[derive(Clone)]
pub struct PreferencesHandle {
    pub store: Store,
    pub context: Context,
    pub tasks: Arc<tokio::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    pub closing: Arc<std::sync::atomic::AtomicBool>,
    pub idle_resume: Arc<std::sync::atomic::AtomicBool>,
    worked: Arc<std::sync::atomic::AtomicBool>,
    project: Arc<std::sync::Mutex<(PathBuf, Option<Option<String>>)>>,
}

impl PreferencesHandle {
    pub async fn resolved_context(&self) -> Context {
        let (cwd, cached) = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let project = if let Some(project) = cached {
            project
        } else {
            let project = codex_preferences::project_key(&cwd).await;
            let mut cache = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache.0 == cwd {
                cache.1 = Some(project.clone());
            }
            project
        };
        Context {
            project,
            ..self.context.clone()
        }
    }
}

struct PreferencesExtension<C> {
    config: Arc<dyn Fn(&C) -> PreferencesConfig + Send + Sync>,
}

pub fn install<C: Send + Sync + 'static>(
    registry: &mut ExtensionRegistryBuilder<C>,
    config: impl Fn(&C) -> PreferencesConfig + Send + Sync + 'static,
) {
    let extension = Arc::new(PreferencesExtension {
        config: Arc::new(config),
    });
    registry.thread_lifecycle_contributor(extension.clone());
    registry.config_contributor(extension.clone());
    registry.prompt_contributor(extension.clone());
    registry.turn_lifecycle_contributor(extension.clone());
    registry.tool_contributor(extension);
}

impl<C: Send + Sync + 'static> ThreadLifecycleContributor<C> for PreferencesExtension<C> {
    fn on_thread_start<'a>(&'a self, input: ThreadStartInput<'a, C>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            let config = (self.config)(input.config);
            if config.ephemeral || matches!(input.session_source, SessionSource::Internal(_)) {
                return;
            }
            let store = match Store::open(&config.home).await {
                Ok(store) => store,
                Err(error) => {
                    tracing::warn!(%error,"could not open user preferences");
                    return;
                }
            };
            let context = Context {
                thread: Some(input.thread_store.level_id().into()),
                project: codex_preferences::project_key(&config.cwd).await,
                read_only: input.session_source.is_non_root_agent(),
            };
            if let Some(seed) = input.thread_store.get::<PreferencesSeed>() {
                let snapshot = seed.0.clone().unwrap_or_default();
                let entries = snapshot
                    .entries
                    .into_iter()
                    .filter(|entry| entry.scope == codex_preferences::Scope::Session)
                    .collect();
                let _ = store
                    .inherit(
                        input.thread_store.level_id(),
                        entries,
                        snapshot.categories,
                        snapshot.disabled,
                    )
                    .await;
            } else if let Some(parent) = input.session_source.parent_thread_id() {
                let parent = Context {
                    thread: Some(parent.to_string()),
                    read_only: false,
                    project: context.project.clone(),
                };
                if let Ok(snapshot) = store.snapshot(&parent).await {
                    let inherited = store
                        .entries(&parent)
                        .await
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|entry| {
                            entry.scope == codex_preferences::Scope::Session
                                && entry.state == "active"
                                && !snapshot.disabled.contains(&entry.id)
                        })
                        .collect();
                    let _ = store
                        .inherit(
                            input.thread_store.level_id(),
                            inherited,
                            snapshot.categories,
                            snapshot.disabled,
                        )
                        .await;
                }
            }
            input.thread_store.insert(PreferencesHandle {
                store,
                project: Arc::new(std::sync::Mutex::new((
                    config.cwd,
                    Some(context.project.clone()),
                ))),
                context,
                tasks: Default::default(),
                closing: Default::default(),
                idle_resume: Default::default(),
                worked: Default::default(),
            });
        })
    }

    fn on_thread_idle<'a>(&'a self, input: ThreadIdleInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            if let Some(handle) = input.thread_store.get::<PreferencesHandle>() {
                if handle
                    .worked
                    .swap(false, std::sync::atomic::Ordering::AcqRel)
                {
                    let _ = handle.store.stopped(input.thread_store.level_id()).await;
                }
            }
        })
    }

    fn on_thread_stop<'a>(&'a self, input: ThreadStopInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            if let Some(handle) = input.thread_store.get::<PreferencesHandle>() {
                handle
                    .closing
                    .store(true, std::sync::atomic::Ordering::Release);
                let mut tasks = handle.tasks.lock().await;
                for task in tasks.drain(..) {
                    task.abort();
                    let _ = task.await;
                }
                let _ = handle
                    .store
                    .interrupt_extraction(input.thread_store.level_id())
                    .await;
                if handle
                    .worked
                    .swap(false, std::sync::atomic::Ordering::AcqRel)
                {
                    let _ = handle.store.stopped(input.thread_store.level_id()).await;
                }
            }
        })
    }
}

impl<C: Send + Sync + 'static> TurnLifecycleContributor for PreferencesExtension<C> {
    fn on_turn_start<'a>(&'a self, input: TurnStartInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            if let Some(handle) = input.thread_store.get::<PreferencesHandle>() {
                handle
                    .worked
                    .store(true, std::sync::atomic::Ordering::Release);
                let idle = handle
                    .store
                    .begin_work(input.thread_store.level_id())
                    .await
                    .unwrap_or(false);
                handle
                    .idle_resume
                    .store(idle, std::sync::atomic::Ordering::Release);
            }
        })
    }
}

impl<C: Send + Sync + 'static> ConfigContributor<C> for PreferencesExtension<C> {
    fn on_config_changed(
        &self,
        _session: &ExtensionData,
        thread: &ExtensionData,
        _previous: &C,
        new: &C,
    ) {
        if let Some(handle) = thread.get::<PreferencesHandle>() {
            let cwd = (self.config)(new).cwd;
            let mut cache = handle
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache.0 != cwd {
                *cache = (cwd, None);
            }
        }
    }
}

impl<C: Send + Sync + 'static> ContextContributor for PreferencesExtension<C> {
    fn contribute_world_state<'a>(
        &'a self,
        input: WorldStateContributionInput<'a>,
    ) -> ExtensionFuture<'a, Vec<WorldStateSectionContribution>> {
        Box::pin(async move {
            let Some(handle) = input.thread_store.get::<PreferencesHandle>() else {
                return vec![];
            };
            let snapshot = match handle
                .store
                .snapshot(&handle.resolved_context().await)
                .await
            {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    tracing::warn!(%error,"could not select user preferences");
                    return vec![];
                }
            };
            vec![snapshot_section(snapshot)]
        })
    }
}

fn snapshot_section(snapshot: codex_preferences::Snapshot) -> WorldStateSectionContribution {
    let value = serde_json::to_value(&snapshot).expect("preference snapshot serializes");
    let text = snapshot.render();
    WorldStateSectionContribution::new("user_preferences", move |previous| {
        if matches!(previous,PreviousWorldStateSection::Known(previous) if previous==&value) {
            return (None, None);
        }
        if matches!(previous, PreviousWorldStateSection::Absent)
            && snapshot.entries.is_empty()
            && snapshot.available_categories.is_empty()
        {
            return (Some(value.clone()), None);
        }
        (
            Some(value.clone()),
            Some(RenderedWorldStateFragment::new(
                "user",
                ("<user_preferences>", "</user_preferences>"),
                input_text(&text),
            )),
        )
    })
    .without_full_context()
    .with_retained_fragment_matcher(|role, text| {
        role == "user" && text.contains("<user_preferences>")
    })
}

impl<C: Send + Sync + 'static> ToolContributor for PreferencesExtension<C> {
    fn tools(
        &self,
        _session: &ExtensionData,
        thread: &ExtensionData,
    ) -> Vec<Arc<dyn for<'call> ToolExecutor<ToolCall<'call>>>> {
        thread
            .get::<PreferencesHandle>()
            .map(|handle| {
                vec![Arc::new(PreferencesTool(handle.as_ref().clone()))
                    as Arc<dyn for<'call> ToolExecutor<ToolCall<'call>>>]
            })
            .unwrap_or_default()
    }
}

struct PreferencesTool(PreferencesHandle);

impl<'call> ToolExecutor<ToolCall<'call>> for PreferencesTool {
    fn tool_name(&self) -> ToolName {
        ToolName::plain("preferences")
    }
    fn spec(&self) -> ToolSpec {
        ToolSpec::Function(ResponsesApiTool {
            name:"preferences".into(),
            description:"Read saved user preferences or load a relevant category when the task needs it. Do not routinely poll. action=list lists brief preferences; action=load adds categories to this session and restores them after compaction. Use remember/forget only when the human explicitly requests a preference change; remember defaults to session scope. Current user requests override saved defaults. Subagents may only read/load.".into(),
            strict:false,defer_loading:None,output_schema:None,
            parameters:codex_tools::parse_tool_input_schema_without_compaction(&json!({"type":"object","properties":{
                "action":{"type":"string","enum":["list","load","remember","forget"]},
                "categories":{"type":"array","items":{"type":"string","enum":codex_preferences::CATEGORIES}},
                "id":{"type":"string"},"text":{"type":"string"},"key":{"type":"string"},
                "category":{"type":"string","enum":codex_preferences::CATEGORIES},
                "scope":{"type":"string","enum":["session","project","global"]}
            },"required":["action"],"additionalProperties":false})).expect("preferences schema is valid"),
        })
    }
    fn handle<'a>(&'a self, call: ToolCall<'call>) -> codex_tools::ToolExecutorFuture<'a>
    where
        ToolCall<'call>: 'a,
    {
        Box::pin(async move {
            let mut args: Value = serde_json::from_str(call.function_arguments()?)
                .map_err(|error| FunctionCallError::RespondToModel(error.to_string()))?;
            if !args.is_object() {
                return Err(FunctionCallError::RespondToModel(
                    "Preferences arguments must be an object".into(),
                ));
            }
            args["op"] = match args["action"].as_str().unwrap_or("list") {
                "remember" => "upsert",
                "forget" => "delete",
                "load" => "load",
                "list" => "list",
                _ => {
                    return Err(FunctionCallError::RespondToModel(
                        "Use action=list, load, remember or forget".into(),
                    ));
                }
            }
            .into();
            if args["op"] == "upsert" && args.get("scope").is_none() {
                args["scope"] = "session".into();
            }
            let context = self.0.resolved_context().await;
            let result = self
                .0
                .store
                .request(&context, args.clone())
                .await
                .map_err(|error| FunctionCallError::RespondToModel(error.to_string()))?;
            let result = if args["op"] == "list" {
                let mut entries = Vec::new();
                let mut bytes = 0;
                let mut omitted = 0;
                for entry in result["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|entry| entry["state"] == "active" || entry["state"] == "candidate")
                {
                    if args["categories"].as_array().is_some_and(|categories| {
                        !categories.is_empty() && !categories.contains(&entry["category"])
                    }) {
                        continue;
                    }
                    let brief = json!({"id":entry["id"],"category":entry["category"],"text":entry["text"],"scope":entry["scope"],"condition":entry["condition"],"state":entry["state"]});
                    let size = brief.to_string().len();
                    if bytes + size > 6_000 {
                        omitted += 1;
                        continue;
                    }
                    bytes += size;
                    entries.push(brief);
                }
                json!({"entries":entries,"omitted":omitted,"categories":codex_preferences::CATEGORIES})
            } else if args["op"] == "load" {
                json!({"selected_categories":args["categories"],"applies":"The updated preference snapshot is supplied before the next model request."})
            } else {
                json!({"id":result["entry"]["id"],"state":result["entry"]["state"],"pending":true})
            };
            Ok(Box::new(JsonToolOutput::new(result)) as Box<dyn ToolOutput>)
        })
    }
}
