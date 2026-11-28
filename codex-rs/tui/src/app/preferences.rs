use super::*;
use crate::bottom_pane::SelectionItem;
use crate::bottom_pane::SelectionViewParams;
use codex_app_server_protocol::PreferencesParams;
use codex_app_server_protocol::PreferencesResponse;
use codex_app_server_protocol::RequestId;
use serde_json::Value;
use serde_json::json;

fn parse_command(command: &str) -> Result<Value, String> {
    let command = command.trim();
    if command.is_empty() || command == "list" {
        return Ok(json!({"op":"list"}));
    }
    if command.starts_with('{') {
        return serde_json::from_str(command).map_err(|error| error.to_string());
    }
    let (action, rest) = command.split_once(' ').unwrap_or((command, ""));
    let rest = rest.trim();
    match action {
        "current"|"next"=>Ok(json!({"op":action})),
        "source"=>Ok(json!({"op":"detail","id":rest})),
        "extract"=>Ok(json!({"op":"extract"})),
        "refresh"=>Ok(json!({"op":"list"})),
        "load"=>Ok(json!({"op":"load","categories":rest.split([',',' ']).filter(|part|!part.is_empty()).collect::<Vec<_>>()})),
        "delete"|"disable"|"enable" if !rest.is_empty()=>Ok(json!({"op":action,"id":rest})),
        "mute"|"unmute" if !rest.is_empty()=>Ok(json!({"op":"override","id":rest,"disabled":action=="mute"})),
        "add"=>{
            let mut parts=rest.splitn(3,' ');
            let scope=parts.next().unwrap_or("session");
            let category=parts.next().unwrap_or("communication");
            let text=parts.next().unwrap_or_default();
            if text.is_empty(){return Err("Usage: /prefs add <session|project|global> <category> <text>".into());}
            Ok(json!({"op":"upsert","scope":scope,"category":category,"text":text}))
        }
        "edit"=>{
            let (id,text)=rest.split_once(' ').ok_or("Usage: /prefs edit <id> <text>")?;
            Ok(json!({"op":"upsert","id":id,"text":text}))
        }
        "promote"=>{
            let (id,scope)=rest.split_once(' ').ok_or("Usage: /prefs promote <id> <project|global>")?;
            Ok(json!({"op":"upsert","id":id,"scope":scope}))
        }
        _=>Err("Usage: /prefs [list | add <scope> <category> <text> | edit <id> <text> | delete/enable/disable <id> | mute/unmute <id> | load <categories> | promote <id> <scope>]. Advanced edits accept a JSON request.".into()),
    }
}

impl App {
    pub(super) fn preferences_command(&mut self, app_server: &AppServerSession, command: &str) {
        let request = match parse_command(command) {
            Ok(request) => request,
            Err(error) => {
                self.chat_widget.add_error_message(error);
                return;
            }
        };
        let thread_id = self.current_displayed_thread_id();
        let params = PreferencesParams {
            thread_id: thread_id.map(|id| id.to_string()),
            cwd: Some(self.config.cwd.to_string_lossy().into_owned()),
            request: request.clone(),
        };
        let handle = app_server.request_handle();
        let backend_id = app_server.backend_id();
        let sender = self.app_event_tx.clone();
        tokio::spawn(async move {
            let result = async {
                let result = handle
                    .request_typed::<PreferencesResponse>(ClientRequest::Preferences {
                        request_id: RequestId::String(Uuid::new_v4().to_string()),
                        params: params.clone(),
                    })
                    .await
                    .map_err(|error| error.to_string())?;
                if matches!(
                    request["op"].as_str(),
                    Some("list" | "detail" | "current" | "next")
                ) {
                    return Ok(result.result);
                }
                let response = handle
                    .request_typed::<PreferencesResponse>(ClientRequest::Preferences {
                        request_id: RequestId::String(Uuid::new_v4().to_string()),
                        params: PreferencesParams {
                            request: json!({"op":"list"}),
                            ..params
                        },
                    })
                    .await
                    .map_err(|error| error.to_string())?;
                Ok(response.result)
            }
            .await;
            sender.send(AppEvent::PreferencesLoaded {
                backend_id,
                thread_id,
                result,
            });
        });
    }

    pub(super) fn show_preferences_result(&mut self, result: Result<Value, String>) {
        let value = match result {
            Ok(value) => value,
            Err(error) => {
                self.chat_widget
                    .add_error_message(format!("Preferences: {error}"));
                return;
            }
        };
        if value.get("view").is_some() {
            let mut text = if value["view"] == "current" {
                "Preferences loaded into model context:"
            } else {
                "Preferences selected for the next request:"
            }
            .to_string();
            for entry in value
                .pointer("/snapshot/entries")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                text.push_str(&format!(
                    "\n- {}: {} (revision {})",
                    entry["id"].as_str().unwrap_or_default(),
                    entry["text"].as_str().unwrap_or_default(),
                    entry["revision"]
                ));
            }
            self.chat_widget.add_info_message(text, None);
            return;
        }
        if value.get("entry").is_some() {
            let mut text = value["entry"]["text"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            for item in value["evidence"].as_array().into_iter().flatten() {
                text.push_str(&format!(
                    "\n\n{}: {}",
                    item["role"].as_str().unwrap_or_default(),
                    item["text"].as_str().unwrap_or_default()
                ));
            }
            self.chat_widget.add_info_message(text, None);
            return;
        }
        let loaded = value
            .pointer("/session/delivered/entries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let pending = value
            .pointer("/snapshot/entries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut items = vec![
            SelectionItem {
                name: "Currently loaded preferences".into(),
                description: Some(
                    "Inspect the exact text and revisions already in this session's context".into(),
                ),
                dismiss_on_select: true,
                actions: vec![Box::new(|sender| {
                    sender.send(AppEvent::PreferencesCommand("current".into()))
                })],
                ..Default::default()
            },
            SelectionItem {
                name: "Next request selection".into(),
                description: Some(
                    "Inspect saved changes waiting for the next model request".into(),
                ),
                dismiss_on_select: true,
                actions: vec![Box::new(|sender| {
                    sender.send(AppEvent::PreferencesCommand("next".into()))
                })],
                ..Default::default()
            },
        ];
        for entry in value["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry["state"] != "retracted")
        {
            let id = entry["id"].as_str().unwrap_or_default();
            let actual = loaded.iter().any(|loaded| {
                loaded["id"] == entry["id"] && loaded["revision"] == entry["revision"]
            });
            let next = pending.iter().any(|loaded| loaded["id"] == entry["id"]);
            let status = if actual {
                "Loaded"
            } else if next {
                "Pending next request"
            } else {
                "Not selected"
            };
            let text = entry["text"].as_str().unwrap_or_default();
            let description = format!(
                "{} · {} · {} · {} · {status}",
                entry["scope"].as_str().unwrap_or_default(),
                entry["category"].as_str().unwrap_or_default(),
                entry["state"].as_str().unwrap_or_default(),
                entry["origin"].as_str().unwrap_or_default()
            );
            let entry = entry.clone();
            items.push(SelectionItem {
                name: format!("{id}: {text}"),
                description: Some(description),
                search_value: Some(text.into()),
                dismiss_on_select: true,
                actions: vec![Box::new(move |sender| {
                    sender.send(AppEvent::EditPreference(entry.clone()))
                })],
                ..Default::default()
            });
        }
        if items.len() == 2 {
            items.push(SelectionItem {
                name: "No saved preferences".into(),
                description: Some("Add one with /prefs add global communication <text>".into()),
                ..Default::default()
            });
        }
        self.chat_widget.show_selection_view(SelectionViewParams {
            title: Some("User preferences".into()),
            subtitle: Some(
                "Select an entry to edit. /prefs add, delete, disable, mute, load, promote".into(),
            ),
            items,
            is_searchable: true,
            ..SelectionViewParams::picker()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preference_commands_preserve_text_and_explicit_scope() {
        assert_eq!(
            parse_command("add global math Use standard LaTeX").unwrap(),
            json!({"op":"upsert","scope":"global","category":"math","text":"Use standard LaTeX"})
        );
        assert_eq!(
            parse_command("edit p1 中文 偏好").unwrap()["text"],
            "中文 偏好"
        );
        assert!(parse_command("add global").is_err());
    }
}
