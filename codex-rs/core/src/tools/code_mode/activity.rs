use std::future::Future;
use std::sync::Arc;
use std::time::Instant;

use codex_async_utils::OrCancelExt;
use codex_protocol::dynamic_tools::DynamicToolCallOutputContentItem;
use codex_protocol::items::DynamicToolCallItem;
use codex_protocol::items::DynamicToolCallStatus;
use codex_protocol::items::TurnItem;

use crate::function_tool::FunctionCallError;
use crate::tools::context::ToolInvocation;
use crate::tools::context::ToolOutput;
use crate::tools::context::ToolPayload;

pub(super) async fn record_activity<Execute, Execution>(
    invocation: ToolInvocation,
    execute: Execute,
) -> Result<Box<dyn ToolOutput>, FunctionCallError>
where
    Execute: FnOnce(ToolInvocation) -> Execution,
    Execution: Future<Output = Result<Box<dyn ToolOutput>, FunctionCallError>> + Send,
{
    let session = Arc::clone(&invocation.session);
    let turn = Arc::clone(&invocation.turn);
    let cancellation_token = invocation.cancellation_token.clone();
    let arguments = match &invocation.payload {
        ToolPayload::Custom { input } => serde_json::json!({ "code": input }),
        ToolPayload::Function { arguments } => serde_json::from_str(arguments)
            .unwrap_or_else(|_| serde_json::Value::String(arguments.clone())),
        _ => serde_json::Value::Null,
    };
    let mut item = DynamicToolCallItem {
        id: invocation.call_id.clone(),
        executed_internally: true,
        namespace: Some("code_mode".to_string()),
        tool: invocation.tool_name.name.clone(),
        arguments,
        status: DynamicToolCallStatus::InProgress,
        content_items: None,
        success: None,
        error: None,
        duration: None,
    };
    let started_at = Instant::now();
    session
        .emit_turn_item_started(&turn, &TurnItem::DynamicToolCall(item.clone()))
        .await;
    let result = execute(invocation)
        .or_cancel(&cancellation_token)
        .await
        .unwrap_or_else(|_| {
            Err(FunctionCallError::RespondToModel(
                "Code Mode tool call interrupted".to_string(),
            ))
        });
    let success = result
        .as_ref()
        .is_ok_and(|output| output.success_for_logging());
    item.status = if success {
        DynamicToolCallStatus::Completed
    } else {
        DynamicToolCallStatus::Failed
    };
    item.success = Some(success);
    item.duration = Some(started_at.elapsed());
    match &result {
        Ok(output) => {
            item.content_items = Some(vec![DynamicToolCallOutputContentItem::InputText {
                text: output.log_output(),
            }]);
        }
        Err(error) => {
            let message = error.to_string();
            item.content_items = Some(vec![DynamicToolCallOutputContentItem::InputText {
                text: message.clone(),
            }]);
            item.error = Some(message);
        }
    }
    session
        .emit_turn_item_completed(&turn, TurnItem::DynamicToolCall(item))
        .await;
    result
}
