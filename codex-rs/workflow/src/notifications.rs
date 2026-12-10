use crate::Error;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::sync::Weak;
use tokio::sync::broadcast;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChangeSummary {
    pub id: String,
    pub project: String,
    pub revision: i64,
}

type Sender = broadcast::Sender<ChangeSummary>;
type Registry = Mutex<BTreeMap<PathBuf, Weak<Sender>>>;

pub(crate) fn shared_sender(root: PathBuf) -> Result<Arc<Sender>, Error> {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    let mut registry = REGISTRY
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .map_err(Error::storage)?;
    if let Some(sender) = registry.get(&root).and_then(Weak::upgrade) {
        return Ok(sender);
    }
    registry.retain(|_, sender| sender.strong_count() > 0);
    let (sender, _) = broadcast::channel(32);
    let sender = Arc::new(sender);
    registry.insert(root, Arc::downgrade(&sender));
    Ok(sender)
}
