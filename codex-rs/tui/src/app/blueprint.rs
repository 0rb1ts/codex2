use super::*;
use crate::backend_id::BackendId;
use crate::bottom_pane::SelectionItem;
use crate::bottom_pane::SelectionViewParams;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::WorkflowParams;
use codex_app_server_protocol::WorkflowResponse;
use serde_json::Value;
use serde_json::json;

const LOADING_VIEW_ID: &str = "blueprint-loading";

#[derive(Clone, Debug)]
pub(crate) struct BlueprintContext {
    pub(crate) backend_id: BackendId,
    pub(crate) thread_id: Option<ThreadId>,
    pub(crate) project: String,
}

#[derive(Clone, Debug)]
pub(crate) struct BlueprintInput {
    pub(crate) title: String,
    pub(crate) text: String,
    request: Value,
    pointer: &'static str,
}

#[derive(Clone, Debug)]
pub(crate) struct BlueprintRecovery {
    context: BlueprintContext,
    request: Value,
    input: Option<BlueprintInput>,
}

impl BlueprintInput {
    fn request(&self) -> Value {
        let mut request = self.request.clone();
        *request
            .pointer_mut(self.pointer)
            .expect("input field exists") = json!(self.text);
        request
    }
}

#[derive(Clone, Debug)]
pub(crate) enum BlueprintAction {
    Request(Value),
    Prompt(BlueprintInput),
    Submit(BlueprintInput),
    Node {
        blueprint: Arc<Value>,
        id: String,
    },
    NewNode(Arc<Value>),
    Dependencies {
        blueprint: Arc<Value>,
        from: Option<String>,
    },
    Confirm {
        label: String,
        request: Value,
    },
    Details(String),
}

fn request_action(request: Value) -> BlueprintAction {
    BlueprintAction::Request(request)
}

fn item(
    context: &BlueprintContext,
    name: impl Into<String>,
    action: BlueprintAction,
) -> SelectionItem {
    let context = context.clone();
    SelectionItem {
        name: name.into(),
        dismiss_on_select: true,
        actions: vec![Box::new(move |sender| {
            sender.send(AppEvent::BlueprintAction {
                context: context.clone(),
                action: action.clone(),
            });
        })],
        ..Default::default()
    }
}

fn menu(title: impl Into<String>, items: Vec<SelectionItem>) -> SelectionViewParams {
    SelectionViewParams {
        title: Some(title.into()),
        items,
        is_searchable: true,
        ..SelectionViewParams::picker()
    }
}

fn apply(blueprint: &Value, operation: Value) -> Value {
    json!({"action":"apply", "id":blueprint["id"],
        "base_revision":blueprint["revision"], "operations":[operation]})
}

fn input(
    title: impl Into<String>,
    text: &str,
    request: Value,
    pointer: &'static str,
) -> BlueprintAction {
    BlueprintAction::Prompt(BlueprintInput {
        title: title.into(),
        text: text.into(),
        request,
        pointer,
    })
}

fn parse_command(command: &str, context: &BlueprintContext) -> Result<BlueprintAction, String> {
    let command = command.trim();
    let (action, rest) = command.split_once(' ').unwrap_or((command, ""));
    let rest = rest.trim();
    match (action, rest) {
        ("" | "list" | "refresh", "") => Ok(request_action(json!({"action":"list", "project":context.project}))),
        ("new" | "create", _) => Ok(input("Create blueprint", rest,
            json!({"action":"create", "project":context.project, "title":""}), "/title")),
        ("open" | "read", id) if !id.is_empty() => Ok(request_action(json!({"action":"read", "id":id}))),
        ("binding", "") => context.thread_id.map(|thread_id| request_action(json!({"action":"binding", "thread_id":thread_id.to_string()})))
            .ok_or_else(|| "Select a session to inspect its blueprint binding.".into()),
        _ => Err("Usage: /blueprint [list | new [title] | open <id> | binding | recover]. Select a blueprint to edit fields, nodes and dependencies, undo, publish or bind a design agent. /workflow is an alias.".into()),
    }
}

impl App {
    pub(super) fn blueprint_context_matches(
        &self,
        app_server: &AppServerSession,
        context: &BlueprintContext,
    ) -> bool {
        context.backend_id == app_server.backend_id()
            && context.thread_id == self.current_displayed_thread_id()
            && context.project == self.config.cwd.to_string_lossy()
    }

    pub(super) fn blueprint_command(&mut self, app_server: &AppServerSession, command: &str) {
        if command.trim() == "recover" {
            if let Some(recovery) = self.blueprint_recovery.clone()
                && self.blueprint_context_matches(app_server, &recovery.context)
            {
                self.chat_widget.show_selection_view(failure_params(
                    &recovery.context,
                    recovery.request,
                    recovery.input,
                ));
            } else {
                self.chat_widget.add_error_message("No failed blueprint request is retained for this backend, project and session.".into());
            }
            return;
        }
        let context = BlueprintContext {
            backend_id: app_server.backend_id(),
            thread_id: self.current_displayed_thread_id(),
            project: self.config.cwd.to_string_lossy().into_owned(),
        };
        match parse_command(command, &context) {
            Ok(action) => self.blueprint_action(app_server, context, action),
            Err(error) => self.chat_widget.add_error_message(error),
        }
    }

    pub(super) fn blueprint_action(
        &mut self,
        app_server: &AppServerSession,
        context: BlueprintContext,
        action: BlueprintAction,
    ) {
        match action {
            BlueprintAction::Request(request) => {
                self.request_blueprint(app_server, context, request, None)
            }
            BlueprintAction::Submit(input) => {
                self.request_blueprint(app_server, context, input.request(), Some(input))
            }
            BlueprintAction::Prompt(input) => {
                self.chat_widget.show_blueprint_prompt(context, input)
            }
            BlueprintAction::Details(text) => self.chat_widget.add_info_message(text, None),
            BlueprintAction::Node { blueprint, id } => {
                self.chat_widget
                    .show_selection_view(node_params(&context, blueprint, &id));
            }
            BlueprintAction::NewNode(blueprint) => {
                let items = ["task", "gate", "group"]
                    .into_iter()
                    .map(|kind| {
                        item(
                            &context,
                            format!("Add {kind}"),
                            input(
                                format!("New {kind} title"),
                                "",
                                apply(
                                    &blueprint,
                                    json!({"op":"add_node", "node":{"kind":kind,"title":""}}),
                                ),
                                "/operations/0/node/title",
                            ),
                        )
                    })
                    .collect();
                self.chat_widget
                    .show_selection_view(menu("Node kind", items));
            }
            BlueprintAction::Dependencies { blueprint, from } => {
                self.chat_widget
                    .show_selection_view(dependency_params(&context, blueprint, from));
            }
            BlueprintAction::Confirm { label, request } => {
                self.chat_widget.show_selection_view(menu(
                    label,
                    vec![
                        SelectionItem {
                            name: "Cancel".into(),
                            dismiss_on_select: true,
                            ..Default::default()
                        },
                        item(&context, "Confirm", request_action(request)),
                    ],
                ));
            }
        }
    }

    fn request_blueprint(
        &mut self,
        app_server: &AppServerSession,
        context: BlueprintContext,
        request: Value,
        input: Option<BlueprintInput>,
    ) {
        if self.pending_blueprint_request.is_some() {
            self.chat_widget.add_error_message(
                "A blueprint request is still pending. Wait for its receipt.".into(),
            );
            if let Some(input) = input {
                self.chat_widget.show_blueprint_prompt(context, input);
            }
            return;
        }
        if request["action"] == "bind"
            && (context.thread_id.is_none()
                || self.chat_widget.thread_id() != context.thread_id
                || request["thread_id"].as_str()
                    != context.thread_id.map(|id| id.to_string()).as_deref()
                || !self.chat_widget.can_bind_blueprint()
                || context
                    .thread_id
                    .is_some_and(|id| self.thread_unavailable(id)))
        {
            self.chat_widget.add_error_message(
                "Select an idle, writable session before binding a blueprint design agent.".into(),
            );
            return;
        }
        let request_id = Uuid::new_v4();
        self.pending_blueprint_request = Some(request_id);
        self.chat_widget.show_selection_view(SelectionViewParams {
            view_id: Some(LOADING_VIEW_ID),
            subtitle: Some(format!(
                "{} · awaiting backend receipt",
                request["action"].as_str().unwrap_or("Blueprint")
            )),
            ..menu(
                "Blueprint",
                vec![SelectionItem {
                    name: "Close (request continues)".into(),
                    dismiss_on_select: true,
                    ..Default::default()
                }],
            )
        });
        let handle = app_server.request_handle();
        let sender = self.app_event_tx.clone();
        tokio::spawn(async move {
            let result = handle
                .request_typed::<WorkflowResponse>(ClientRequest::Workflow {
                    request_id: RequestId::String(request_id.to_string()),
                    params: WorkflowParams {
                        request: request.clone(),
                    },
                })
                .await
                .map(|response| response.result)
                .map_err(|error| error.to_string());
            sender.send(AppEvent::BlueprintLoaded {
                context,
                request_id,
                request,
                input,
                result,
            });
        });
    }

    pub(super) fn finish_blueprint_request(
        &mut self,
        context: BlueprintContext,
        request: Value,
        input: Option<BlueprintInput>,
        result: Result<Value, String>,
    ) {
        let params = match result {
            Err(error) => {
                self.retain_blueprint_failure(context.clone(), request.clone(), input.clone());
                self.chat_widget.add_error_message(format!(
                    "Blueprint: {error}\nRequest retained. Use /blueprint recover to reopen it."
                ));
                failure_params(&context, request, input)
            }
            Ok(value) if value["blueprint"].is_object() => {
                let blueprint = value["blueprint"].clone();
                if request["action"] != "read" {
                    self.chat_widget.add_info_message(
                        format!(
                            "Blueprint {}: {} confirmed (revision {}).",
                            blueprint["title"].as_str().unwrap_or_default(),
                            request["action"].as_str().unwrap_or_default(),
                            blueprint["revision"]
                        ),
                        None,
                    );
                }
                blueprint_params(&context, blueprint)
            }
            Ok(value) if value["blueprints"].is_array() => list_params(&context, &value),
            Ok(value) => {
                let text = match request["action"].as_str() {
                    Some("bind") => format!(
                        "Design agent binding confirmed: session {} → blueprint {}.",
                        request["thread_id"].as_str().unwrap_or_default(),
                        request["id"].as_str().unwrap_or_default()
                    ),
                    Some("binding") if value.is_null() => {
                        "This session has no blueprint binding.".into()
                    }
                    _ => serde_json::to_string_pretty(&value).unwrap_or_default(),
                };
                self.chat_widget.add_info_message(text.clone(), None);
                menu(
                    "Blueprint result",
                    vec![item(
                        &context,
                        "View result",
                        BlueprintAction::Details(text),
                    )],
                )
            }
        };
        self.chat_widget
            .replace_selection_view_if_present(LOADING_VIEW_ID, params);
    }

    pub(super) fn retain_blueprint_failure(
        &mut self,
        context: BlueprintContext,
        request: Value,
        input: Option<BlueprintInput>,
    ) {
        if input.is_some() || self.blueprint_recovery.is_none() {
            self.blueprint_recovery = Some(BlueprintRecovery {
                context,
                request,
                input,
            });
        }
    }
}

fn list_params(context: &BlueprintContext, value: &Value) -> SelectionViewParams {
    let mut items = Vec::new();
    for blueprint in value["blueprints"].as_array().into_iter().flatten() {
        let mut entry = item(
            context,
            blueprint["title"].as_str().unwrap_or("Untitled"),
            request_action(json!({"action":"read", "id":blueprint["id"]})),
        );
        entry.description = Some(format!(
            "{} · revision {} · published {}",
            blueprint["id"].as_str().unwrap_or_default(),
            blueprint["revision"],
            blueprint["published_revision"]
        ));
        items.push(entry);
    }
    let empty = items.is_empty();
    items.push(item(
        context,
        "Create blueprint",
        input(
            "Create blueprint",
            "",
            json!({"action":"create", "project":context.project,"title":""}),
            "/title",
        ),
    ));
    items.push(item(
        context,
        "Refresh",
        request_action(json!({"action":"list", "project":context.project})),
    ));
    SelectionViewParams {
        subtitle: Some(format!(
            "{}{}",
            context.project,
            if empty { " · No blueprints yet" } else { "" }
        )),
        ..menu("Project blueprints", items)
    }
}

fn field_items(
    context: &BlueprintContext,
    blueprint: &Value,
    node: Option<&Value>,
) -> Vec<SelectionItem> {
    let mut items = Vec::new();
    for field in if node.is_some() {
        &["title", "goal", "acceptance"][..]
    } else {
        &["title", "goal"][..]
    } {
        let current = node.unwrap_or(blueprint)[field]
            .as_str()
            .unwrap_or_default();
        let operation = match node {
            Some(node) => json!({"op":"update_node", "id":node["id"], "fields":{*field:""}}),
            None => json!({"op":"update_blueprint", "fields":{*field:""}}),
        };
        let pointer = match *field {
            "title" => "/operations/0/fields/title",
            "goal" => "/operations/0/fields/goal",
            _ => "/operations/0/fields/acceptance",
        };
        items.push(item(
            context,
            format!("Edit {field}"),
            input(
                format!("Edit {field}"),
                current,
                apply(blueprint, operation.clone()),
                pointer,
            ),
        ));
        if *field != "title" && !current.is_empty() {
            items.push(item(
                context,
                format!("Clear {field}"),
                BlueprintAction::Confirm {
                    label: format!("Clear {field}?"),
                    request: apply(blueprint, operation),
                },
            ));
        }
    }
    items
}

fn blueprint_params(context: &BlueprintContext, blueprint: Value) -> SelectionViewParams {
    let blueprint = Arc::new(blueprint);
    let mut items = vec![item(
        context,
        "Details: nodes, workspaces and dependencies",
        BlueprintAction::Details(blueprint_details(&blueprint)),
    )];
    items.extend(field_items(context, &blueprint, None));
    for node in blueprint["nodes"].as_array().into_iter().flatten() {
        let mut entry = item(
            context,
            format!(
                "{}: {}",
                node["kind"].as_str().unwrap_or("task"),
                node["title"].as_str().unwrap_or_default()
            ),
            BlueprintAction::Node {
                blueprint: blueprint.clone(),
                id: node["id"].as_str().unwrap_or_default().into(),
            },
        );
        entry.description = Some(format!(
            "{} · workspace {} · parent {}",
            node["id"].as_str().unwrap_or_default(),
            node["workspace"],
            node["parent"]
        ));
        items.push(entry);
    }
    items.push(item(
        context,
        "Add node",
        BlueprintAction::NewNode(blueprint.clone()),
    ));
    items.push(item(
        context,
        "Dependencies",
        BlueprintAction::Dependencies {
            blueprint: blueprint.clone(),
            from: None,
        },
    ));
    for action in ["undo", "publish"] {
        items.push(item(context, if action == "undo" { "Undo last design revision" } else { "Publish design" }, BlueprintAction::Confirm {
            label: if action == "undo" { "Undo design changes?" } else { "Publish this revision?" }.into(),
            request: json!({"action":action, "id":blueprint["id"], "base_revision":blueprint["revision"]}),
        }));
    }
    if let Some(thread_id) = context.thread_id {
        items.push(item(context, "Bind current idle session as design agent", BlueprintAction::Confirm {
            label: "Bind this session to the blueprint?".into(),
            request: json!({"action":"bind", "thread_id":thread_id.to_string(), "id":blueprint["id"]}),
        }));
    }
    items.push(item(
        context,
        "Design agents",
        request_action(json!({"action":"designers", "id":blueprint["id"]})),
    ));
    let after = blueprint["event_cursor"]
        .as_i64()
        .unwrap_or(0)
        .saturating_sub(50)
        .max(0);
    items.push(item(
        context,
        "Recent design changes (up to 50)",
        request_action(json!({"action":"events", "id":blueprint["id"], "after":after, "limit":50})),
    ));
    items.push(item(
        context,
        "Refresh blueprint",
        request_action(json!({"action":"read", "id":blueprint["id"]})),
    ));
    items.push(item(
        context,
        "Project blueprints",
        request_action(json!({"action":"list", "project":context.project})),
    ));
    SelectionViewParams {
        subtitle: Some(format!(
            "{} · revision {} · published {} · design only",
            blueprint["id"].as_str().unwrap_or_default(),
            blueprint["revision"],
            blueprint["published_revision"]
        )),
        ..menu(blueprint["title"].as_str().unwrap_or("Blueprint"), items)
    }
}

fn node_params(context: &BlueprintContext, blueprint: Arc<Value>, id: &str) -> SelectionViewParams {
    let Some(node) = blueprint["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|node| node["id"] == id)
    else {
        return menu("Node no longer available; refresh the blueprint", vec![]);
    };
    let mut items = vec![item(
        context,
        "Node details",
        BlueprintAction::Details(format!(
            "Node {}\n{}",
            id,
            serde_json::to_string_pretty(node).unwrap_or_default()
        )),
    )];
    items.extend(field_items(context, &blueprint, Some(node)));
    items.push(item(
        context,
        "Delete node",
        BlueprintAction::Confirm {
            label: format!(
                "Delete {} and its dependencies?",
                node["title"].as_str().unwrap_or(id)
            ),
            request: apply(&blueprint, json!({"op":"delete_node","id":id})),
        },
    ));
    SelectionViewParams {
        subtitle: Some(format!(
            "{id} · {} · revision {}",
            node["kind"].as_str().unwrap_or_default(),
            blueprint["revision"]
        )),
        ..menu(node["title"].as_str().unwrap_or("Node"), items)
    }
}

fn dependency_params(
    context: &BlueprintContext,
    blueprint: Arc<Value>,
    from: Option<String>,
) -> SelectionViewParams {
    let mut items = Vec::new();
    if from.is_none() {
        for edge in blueprint["edges"].as_array().into_iter().flatten() {
            let label = format!(
                "{} → {}",
                node_label(&blueprint, &edge["from"]),
                node_label(&blueprint, &edge["to"])
            );
            items.push(item(
                context,
                format!("Remove {label}"),
                BlueprintAction::Confirm {
                    label: format!("Remove dependency {label}?"),
                    request: apply(
                        &blueprint,
                        json!({"op":"delete_edge", "from":edge["from"], "to":edge["to"]}),
                    ),
                },
            ));
        }
    }
    for node in blueprint["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|node| node["kind"] != "group")
    {
        let id = node["id"].as_str().unwrap_or_default();
        let action = match &from {
            Some(from) => {
                if from == id
                    || blueprint["edges"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|edge| edge["from"] == *from && edge["to"] == id)
                {
                    continue;
                }
                request_action(apply(
                    &blueprint,
                    json!({"op":"add_edge", "from":from, "to":id}),
                ))
            }
            None => BlueprintAction::Dependencies {
                blueprint: blueprint.clone(),
                from: Some(id.into()),
            },
        };
        items.push(item(
            context,
            format!(
                "{} {}",
                if from.is_some() {
                    "Then"
                } else {
                    "Add dependency from"
                },
                node_label(&blueprint, &node["id"])
            ),
            action,
        ));
    }
    SelectionViewParams {
        subtitle: Some(from.map_or_else(|| "Choose an edge to remove or an upstream node to add a dependency. Groups cannot have dependencies.".into(), |from| format!("After {} completes, run…", node_label(&blueprint, &json!(from))))),
        ..menu("Dependencies", items)
    }
}

fn node_label(blueprint: &Value, id: &Value) -> String {
    let title = blueprint["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|node| node["id"] == *id)
        .and_then(|node| node["title"].as_str())
        .unwrap_or_default();
    format!("{} ({title})", id.as_str().unwrap_or_default())
}

fn blueprint_details(blueprint: &Value) -> String {
    let mut text = format!(
        "{}\n{}\nRevision: {} · Published: {}\n\nNodes:",
        blueprint["title"].as_str().unwrap_or_default(),
        blueprint["goal"].as_str().unwrap_or_default(),
        blueprint["revision"],
        blueprint["published_revision"]
    );
    for node in blueprint["nodes"].as_array().into_iter().flatten() {
        text.push_str(&format!(
            "\n- {} [{}] {}\n  Goal: {}\n  Acceptance: {}\n  Workspace: {} · Parent: {}",
            node["id"].as_str().unwrap_or_default(),
            node["kind"].as_str().unwrap_or_default(),
            node["title"].as_str().unwrap_or_default(),
            node["goal"].as_str().unwrap_or_default(),
            node["acceptance"].as_str().unwrap_or_default(),
            node["workspace"],
            node["parent"]
        ));
    }
    text.push_str("\n\nWorkspaces:");
    for workspace in blueprint["workspaces"].as_array().into_iter().flatten() {
        text.push_str(&format!(
            "\n- {}: {} · {} · {}",
            workspace["id"].as_str().unwrap_or_default(),
            workspace["title"].as_str().unwrap_or_default(),
            workspace["kind"].as_str().unwrap_or_default(),
            workspace["path"]
        ));
    }
    text.push_str("\n\nDependencies (upstream → downstream):");
    for edge in blueprint["edges"].as_array().into_iter().flatten() {
        text.push_str(&format!(
            "\n- {} → {}",
            node_label(blueprint, &edge["from"]),
            node_label(blueprint, &edge["to"])
        ));
    }
    text
}

fn failure_params(
    context: &BlueprintContext,
    request: Value,
    input: Option<BlueprintInput>,
) -> SelectionViewParams {
    let mut items = Vec::new();
    if let Some(input) = input {
        items.push(item(
            context,
            "Edit preserved input (original baseline)",
            BlueprintAction::Prompt(input),
        ));
    }
    let can_retry = matches!(
        request["action"].as_str(),
        Some("read" | "list" | "events" | "binding" | "designers")
    );
    if can_retry {
        items.push(item(context, "Retry", request_action(request.clone())));
    }
    items.push(item(
        context,
        "View retained request",
        BlueprintAction::Details(serde_json::to_string_pretty(&request).unwrap_or_default()),
    ));
    if let Some(id) = request["id"].as_str() {
        items.push(item(
            context,
            "Read current blueprint (does not resubmit edits)",
            request_action(json!({"action":"read", "id":id})),
        ));
    }
    SelectionViewParams {
        subtitle: Some("Input and its observed baseline are preserved. No automatic retry or overwrite. A transport failure may have committed; inspect before resubmitting.".into()),
        ..menu("Blueprint request failed", items)
    }
}

#[cfg(test)]
#[path = "blueprint_tests.rs"]
mod tests;
