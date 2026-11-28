use super::*;
use codex_app_server_protocol::PreferencesParams;
use codex_app_server_protocol::PreferencesResponse;
use codex_preferences::Context;
use codex_preferences::Store;
use codex_preferences_extension::PreferencesHandle;

impl ThreadRequestProcessor {
    pub(crate) async fn preferences(
        &self,
        params: PreferencesParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let (store, context) = if let Some(id) = params.thread_id {
            let (_, thread) = self.load_thread(&id).await?;
            if params.request["op"] == "extract" {
                thread
                    .extract_user_preferences()
                    .await
                    .map_err(invalid_request)?;
                let handle = thread
                    .thread_extension_data()
                    .get::<PreferencesHandle>()
                    .ok_or_else(|| {
                        invalid_request("Preferences are unavailable for this session")
                    })?;
                let result = handle
                    .store
                    .request(
                        &handle.resolved_context().await,
                        serde_json::json!({"op":"list"}),
                    )
                    .await
                    .map_err(|error| internal_error(error.to_string()))?;
                return Ok(Some(PreferencesResponse { result }.into()));
            }
            let handle = thread
                .thread_extension_data()
                .get::<PreferencesHandle>()
                .ok_or_else(|| invalid_request("Preferences are unavailable for this session"))?;
            (handle.store.clone(), handle.resolved_context().await)
        } else {
            let store = Store::open(&self.config.codex_home)
                .await
                .map_err(|error| internal_error(error.to_string()))?;
            let cwd = params
                .cwd
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| self.config.cwd.to_path_buf());
            let context = Context {
                thread: None,
                project: codex_preferences::project_key(&cwd).await,
                read_only: false,
            };
            (store, context)
        };
        let result = store
            .request(&context, params.request)
            .await
            .map_err(|error| invalid_request(error.to_string()))?;
        Ok(Some(PreferencesResponse { result }.into()))
    }
}
