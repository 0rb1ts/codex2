use super::*;
use codex_app_server_protocol::ThreadTaskGraphParams;
use codex_app_server_protocol::ThreadTaskGraphResponse;
use codex_task_graph_extension::GraphHandle;

impl ThreadRequestProcessor {
    pub(crate) async fn task_graph(
        &self,
        params: ThreadTaskGraphParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let (thread_id, thread) = self.load_thread(&params.thread_id).await?;
        let handle = thread
            .thread_extension_data()
            .get::<GraphHandle>()
            .ok_or_else(|| invalid_request("task graph is unavailable for this thread"))?;
        if params.request.get("op").and_then(serde_json::Value::as_str) == Some("preview_rewind") {
            let before = params
                .request
                .get("before_turn_id")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| invalid_request("before_turn_id is required"))?;
            let mut turns = std::collections::BTreeSet::new();
            let mut cursor = None;
            loop {
                let page = self
                    .thread_store
                    .list_turns(codex_thread_store::ListTurnsParams {
                        thread_id,
                        include_archived: false,
                        cursor: cursor.clone(),
                        page_size: 100,
                        sort_direction: codex_thread_store::SortDirection::Desc,
                        items_view: codex_thread_store::StoredTurnItemsView::NotLoaded,
                    })
                    .await
                    .map_err(|error| internal_error(error.to_string()))?;
                let mut found = false;
                for turn in page.turns {
                    found = turn.turn_id == before;
                    turns.insert(turn.turn_id);
                    if found {
                        break;
                    }
                }
                if found {
                    break;
                }
                let Some(next) = page.next_cursor else {
                    return Err(invalid_request("persisted rewind boundary was not found"));
                };
                if cursor.as_ref() == Some(&next) {
                    return Err(internal_error("turn cursor did not advance"));
                }
                cursor = Some(next);
            }
            let handle = handle.as_ref().clone();
            let preview = tokio::task::spawn_blocking(move || {
                let guard = handle.store.lock(&handle.graph_id)?;
                Ok::<_, std::io::Error>(
                    serde_json::json!({"preview":guard.preview_rewind(&handle.thread_id,&turns),
                    "persisted_turn_count":turns.len(),"persisted_only":true,"commit_supported":false}),
                )
            })
            .await
            .map_err(|error| internal_error(error.to_string()))?
            .map_err(|error| invalid_request(error.to_string()))?;
            return Ok(Some(ThreadTaskGraphResponse { result: preview }.into()));
        }
        let operation_id = params
            .request
            .get("operation_id")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
        let result = handle
            .request(params.request, None, operation_id)
            .await
            .map_err(invalid_request)?;
        Ok(Some(ThreadTaskGraphResponse { result }.into()))
    }
}
