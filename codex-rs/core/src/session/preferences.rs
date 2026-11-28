use super::session::Session;
use super::turn_context::TurnContext;
use crate::ModelClient;
use crate::Prompt;
use codex_features::Feature;
use codex_login::auth::AgentIdentityAuthPolicy;
use codex_preferences::EXTRACTION_INSTRUCTIONS;
use codex_preferences::Evidence;
use codex_preferences::Extraction;
use codex_preferences_extension::PreferencesHandle;
use codex_protocol::models::BaseInstructions;
use codex_protocol::models::ContentItem;
use codex_protocol::models::ContentItemProvenance;
use codex_protocol::models::ResponseItem;
use codex_rollout_trace::InferenceTraceContext;
use futures::StreamExt;
use std::time::Duration;

fn evidence(items: &[ResponseItem], turn: &str) -> Vec<Evidence> {
    items
        .iter()
        .filter_map(|item| {
            let ResponseItem::Message {
                role,
                content,
                internal_chat_message_metadata_passthrough: metadata,
                ..
            } = item
            else {
                return None;
            };
            if role != "user" && role != "assistant" {
                return None;
            }
            if role == "user"
                && codex_history::UserInputOrigin::from_message(item)
                    != codex_history::UserInputOrigin::User
            {
                return None;
            }
            let text = content
                .iter()
                .enumerate()
                .filter_map(|(index, part)| {
                    if role == "user"
                        && !metadata
                            .as_ref()
                            .and_then(|metadata| metadata.content_item_metadata.as_ref())
                            .and_then(|metadata| metadata.get(index))
                            .is_some_and(|metadata| {
                                metadata.provenance == ContentItemProvenance::User
                            })
                    {
                        return None;
                    }
                    match part {
                        ContentItem::InputText { text } | ContentItem::OutputText { text, .. } => {
                            Some(text.as_str())
                        }
                        _ => None,
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            if text.trim().is_empty() {
                return None;
            }
            let text = codex_secrets::redact_secrets(text);
            let mut evidence = Evidence::new(item.turn_id().unwrap_or(turn), role, text);
            if let Some(id) = item.id() {
                evidence.id = Evidence::new(id.as_str(), role, evidence.text.clone()).id;
            }
            Some(evidence)
        })
        .collect()
}

impl Session {
    pub(super) async fn capture_preference_evidence(
        &self,
        items: &[ResponseItem],
        turn: &str,
    ) -> Option<bool> {
        let Some(handle) = self
            .services
            .thread_extension_data
            .get::<PreferencesHandle>()
        else {
            return None;
        };
        if handle.context.read_only {
            return None;
        }
        if items.iter().any(|item| match item {
            ResponseItem::FunctionCall { .. } | ResponseItem::Reasoning { .. } => true,
            ResponseItem::Message { role, .. } => role == "assistant",
            _ => false,
        }) {
            handle
                .idle_resume
                .store(false, std::sync::atomic::Ordering::Release);
        }
        if !handle
            .store
            .settings()
            .await
            .is_ok_and(|settings| settings.enabled)
        {
            return None;
        }
        let mut evidence = evidence(items, turn);
        let context = handle.resolved_context().await;
        for item in &mut evidence {
            item.project = context.project.clone();
        }
        let has_user = evidence.iter().any(|item| item.role == "user");
        if let Err(error) = handle
            .store
            .capture(&self.thread_id.to_string(), &evidence)
            .await
        {
            tracing::warn!(%error,"could not persist preference evidence");
            return None;
        }
        Some(has_user)
    }

    pub(crate) async fn start_preference_extraction(
        &self,
        turn: &TurnContext,
        idle_only: bool,
        manual: bool,
    ) {
        let Some(handle) = self
            .services
            .thread_extension_data
            .get::<PreferencesHandle>()
        else {
            return;
        };
        if handle.context.read_only {
            return;
        }
        if handle.closing.load(std::sync::atomic::Ordering::Acquire) {
            return;
        }
        if !manual
            && !handle
                .store
                .settings()
                .await
                .is_ok_and(|settings| settings.auto_extract)
        {
            return;
        }
        let thread = self.thread_id.to_string();
        if idle_only {
            if !handle
                .idle_resume
                .swap(false, std::sync::atomic::Ordering::AcqRel)
            {
                return;
            }
        }
        let job = match handle.store.claim_extraction(&thread).await {
            Ok(Some(job)) => job,
            Ok(None) => return,
            Err(error) => {
                tracing::warn!(%error,"could not schedule preference extraction");
                return;
            }
        };
        let config = &turn.config;
        let client = ModelClient::new(
            self.services.model_client.auth_manager(),
            AgentIdentityAuthPolicy::JwtOnly,
            self.thread_id,
            config.model_provider.clone(),
            turn.session_source.clone(),
            self.originator().await,
            config.model_verbosity,
            config.features.enabled(Feature::ContentItemKinds),
            config.features.enabled(Feature::ReasoningEffortOverride),
            config.features.enabled(Feature::EnableRequestCompression),
            false,
            None,
            false,
            false,
            None,
            config.http_client_factory(),
            config.workspace_routing_context(),
            vec![],
        );
        let telemetry = turn.session_telemetry.clone();
        let model = turn.capture_current_model_info();
        let summary = turn.reasoning_summary();
        let effort = model
            .supported_reasoning_levels
            .iter()
            .find(|preset| preset.effort == codex_protocol::openai_models::ReasoningEffort::Low)
            .map(|preset| preset.effort.clone())
            .or_else(|| model.default_reasoning_level.clone());
        let metadata = crate::responses_metadata::CodexResponsesMetadata::new(
            self.installation_id.clone(),
            self.session_id().to_string(),
            thread,
            self.current_window_id().await,
        );
        let handle = handle.as_ref().clone();
        let context = handle.resolved_context().await;
        let tasks = handle.tasks.clone();
        let mut tasks = tasks.lock().await;
        if handle.closing.load(std::sync::atomic::Ordering::Acquire) {
            let _ = handle.store.interrupt_extraction(&job.thread).await;
            return;
        }
        let task = tokio::spawn(async move {
            let cutoff = job.cutoff;
            let mut job = job;
            loop {
                let result = tokio::time::timeout(Duration::from_secs(90), async {
                let mut existing=Vec::new();
                let mut bytes=0;
                for entry in handle.store.entries(&context).await?.into_iter().filter(|entry|entry.state=="active" || entry.state=="candidate") {
                    let brief=serde_json::json!({"key":entry.key,"text":entry.text,"scope":entry.scope,"category":entry.category,"condition":entry.condition,"origin":entry.origin});
                    let size=brief.to_string().len();
                    if bytes+size>6_000 {continue;}
                    bytes+=size; existing.push(brief);
                }
                let prompt = Prompt {
                    input: vec![ResponseItem::Message {
                        id: None,
                        role: "user".into(),
                        content: vec![ContentItem::InputText {
                            text: codex_secrets::redact_secrets(serde_json::to_string(
                                &serde_json::json!({"evidence":job.evidence.iter().map(|item|serde_json::json!({"id":item.id,"role":item.role,"text":item.text,"project":item.project})).collect::<Vec<_>>(),"existing":existing}),
                            )?),
                        }],
                        encrypted_content: None,
                        status: None,
                        phase: None,
                        internal_chat_message_metadata_passthrough: None,
                    }],
                    base_instructions: BaseInstructions {
                        text: EXTRACTION_INSTRUCTIONS.into(),
                        provenance: None,
                    },
                    output_schema: Some(serde_json::to_value(schemars::schema_for!(Extraction))?),
                    ..Default::default()
                };
                let mut session = client.new_session();
                let mut stream = session
                    .stream(
                        &prompt,
                        &model,
                        &telemetry,
                        effort.clone(),
                        summary,
                        None,
                        &metadata,
                        &InferenceTraceContext::disabled(),
                    )
                    .await?;
                let mut text = String::new();
                let mut final_text = String::new();
                let mut completed = false;
                while let Some(event) = stream.next().await.transpose()? {
                    match event {
                        crate::client_common::ResponseEvent::OutputTextDelta(delta) => {
                            text.push_str(&delta)
                        }
                        crate::client_common::ResponseEvent::OutputItemDone(
                            ResponseItem::Message { content, .. },
                        ) => {
                            for part in content {
                                if let ContentItem::OutputText { text, .. } = part {
                                    final_text.push_str(&text);
                                }
                            }
                        }
                        crate::client_common::ResponseEvent::Completed { .. } => completed = true,
                        _ => {}
                    }
                    anyhow::ensure!(
                        text.len() <= 64_000 && final_text.len() <= 64_000,
                        "Preference extraction output exceeded its budget"
                    );
                }
                anyhow::ensure!(
                    completed,
                    "Preference extraction stream ended before completion"
                );
                if text.is_empty() {
                    text = final_text;
                }
                let output: Extraction = serde_json::from_str(&text)?;
                handle.store.finish_extraction(&context, &job, output).await
            })
            .await;
                let error = match result {
                    Ok(Ok(())) => None,
                    Ok(Err(error)) => Some(error.to_string()),
                    Err(_) => Some("Preference extraction timed out".into()),
                };
                if let Some(error) = error {
                    tracing::warn!(%error,"preference extraction did not complete");
                    let _ = handle.store.extraction_failed(&job, &error).await;
                    break;
                }
                if handle.closing.load(std::sync::atomic::Ordering::Acquire) {
                    break;
                }
                match handle
                    .store
                    .claim_extraction_until(&job.thread, cutoff)
                    .await
                {
                    Ok(Some(next)) => job = next,
                    Ok(None) => break,
                    Err(error) => {
                        tracing::warn!(%error,"could not continue preference extraction");
                        break;
                    }
                }
            }
        });
        tasks.retain(|task| !task.is_finished());
        tasks.push(task);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_protocol::models::ContentItemMetadata;
    use codex_protocol::models::InternalChatMessageMetadataPassthrough;

    #[test]
    fn only_real_user_parts_and_public_assistant_text_are_evidence() {
        let message = |role: &str, source: ContentItemMetadata| ResponseItem::Message {
            id: None,
            role: role.into(),
            content: vec![ContentItem::InputText {
                text: "Use Chinese".into(),
            }],
            encrypted_content: None,
            status: None,
            phase: None,
            internal_chat_message_metadata_passthrough: Some(
                InternalChatMessageMetadataPassthrough {
                    content_item_metadata: Some(vec![source]),
                    ..Default::default()
                },
            ),
        };
        let items = [
            message("user", ContentItemMetadata::harness()),
            message("user", ContentItemMetadata::user()),
            message("assistant", ContentItemMetadata::harness()),
        ];
        let captured = evidence(&items, "turn");
        assert_eq!(captured.len(), 2);
        assert_eq!(captured[0].role, "user");
        assert_eq!(captured[1].role, "assistant");
    }
}
