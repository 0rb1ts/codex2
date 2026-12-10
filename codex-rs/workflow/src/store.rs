use crate::edit;
use crate::model::*;
use crate::notifications::ChangeSummary;
use crate::notifications::shared_sender;
use serde_json::Value;
use serde_json::json;
use sqlx::Row;
use sqlx::Sqlite;
use sqlx::SqlitePool;
use sqlx::Transaction;
use std::path::Path;
use std::sync::Arc;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;
use tokio::sync::broadcast;

#[derive(Clone)]
pub struct Store {
    pub(crate) pool: SqlitePool,
    pub(crate) changes: Arc<broadcast::Sender<ChangeSummary>>,
}

struct Blueprint {
    id: String,
    project: String,
    revision: i64,
    published_revision: Option<i64>,
    updated_at: i64,
    definition: Definition,
}

impl Blueprint {
    fn value(&self) -> Result<Value, Error> {
        let mut value = serde_json::to_value(&self.definition)?;
        let object = value
            .as_object_mut()
            .ok_or_else(|| Error::storage("Invalid definition"))?;
        object.extend([
            ("id".into(), json!(self.id)),
            ("project".into(), json!(self.project)),
            ("revision".into(), json!(self.revision)),
            ("published_revision".into(), json!(self.published_revision)),
            ("updated_at".into(), json!(self.updated_at)),
            ("event_cursor".into(), json!(self.revision)),
        ]);
        Ok(value)
    }
}

impl Store {
    pub async fn open(home: &Path) -> Result<Self, Error> {
        let root = home.join("workflows");
        tokio::fs::create_dir_all(&root)
            .await
            .map_err(Error::storage)?;
        let canonical_root = tokio::fs::canonicalize(&root)
            .await
            .map_err(Error::storage)?;
        let changes = shared_sender(canonical_root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700))
                .await
                .map_err(Error::storage)?;
        }
        let sqlite = codex_state::SqliteConfig::from_sqlite_home_with_nfs_enforcement(
            codex_utils_absolute_path::AbsolutePathBuf::try_from(root.clone())
                .map_err(Error::storage)?,
            false,
        );
        let pool = sqlite
            .open_read_write_pool(&root.join("workflow.sqlite"))
            .await
            .map_err(Error::storage)?;
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&pool)
            .await?;
        if version > 4 {
            return Err(Error::new(
                "unsupported_schema",
                "Workflow database schema is newer than this crate",
            ));
        }
        if version >= 3 {
            crate::runtime::migrate(&pool).await?;
            return Ok(Self { pool, changes });
        }
        let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut *transaction)
            .await?;
        if version >= 3 {
            transaction.commit().await?;
            crate::runtime::migrate(&pool).await?;
            return Ok(Self { pool, changes });
        }
        if version > 4 {
            return Err(Error::new(
                "unsupported_schema",
                "Workflow database schema is newer than this crate",
            ));
        }
        if version == 0 {
            sqlx::raw_sql(
            "CREATE TABLE IF NOT EXISTS blueprints (
                id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL,
                revision INTEGER NOT NULL CHECK(revision>0), published_revision INTEGER,
                updated_at INTEGER NOT NULL, data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS blueprints_project ON blueprints(project,updated_at DESC,id);
            CREATE TABLE IF NOT EXISTS snapshots (
                blueprint_id TEXT NOT NULL REFERENCES blueprints(id), revision INTEGER NOT NULL,
                data TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(blueprint_id,revision));
            CREATE TABLE IF NOT EXISTS publications (
                blueprint_id TEXT NOT NULL REFERENCES blueprints(id), revision INTEGER NOT NULL,
                data TEXT NOT NULL, PRIMARY KEY(blueprint_id,revision));
            CREATE TABLE IF NOT EXISTS events (
                blueprint_id TEXT NOT NULL REFERENCES blueprints(id), cursor INTEGER NOT NULL,
                data TEXT NOT NULL, PRIMARY KEY(blueprint_id,cursor));
            CREATE TABLE IF NOT EXISTS designers (
                thread_id TEXT PRIMARY KEY, blueprint_id TEXT NOT NULL REFERENCES blueprints(id),
                created_at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS designers_blueprint ON designers(blueprint_id,created_at,thread_id);"
        ).execute(&mut *transaction).await?;
        }
        if version < 2 {
            sqlx::raw_sql(
                "CREATE TABLE undo_edits (
                blueprint_id TEXT NOT NULL, revision INTEGER NOT NULL, undone_by INTEGER,
                PRIMARY KEY(blueprint_id,revision),
                FOREIGN KEY(blueprint_id,revision) REFERENCES snapshots(blueprint_id,revision));
            INSERT INTO undo_edits(blueprint_id,revision)
                SELECT blueprint_id,revision FROM snapshots WHERE kind='applied';
            UPDATE undo_edits SET undone_by=(SELECT MIN(cursor) FROM events
                WHERE events.blueprint_id=undo_edits.blueprint_id
                AND json_extract(events.data,'$.kind')='undone'
                AND json_extract(events.data,'$.changes.undone_revision')=undo_edits.revision);
            PRAGMA user_version=2;",
            )
            .execute(&mut *transaction)
            .await?;
        }
        sqlx::raw_sql("ALTER TABLE designers ADD COLUMN role TEXT NOT NULL DEFAULT 'designer' CHECK(role IN ('designer','supervisor')); CREATE INDEX designers_role ON designers(blueprint_id,role,created_at,thread_id); PRAGMA user_version=3;")
            .execute(&mut *transaction).await?;
        transaction.commit().await?;
        crate::runtime::migrate(&pool).await?;
        Ok(Self { pool, changes })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ChangeSummary> {
        self.changes.subscribe()
    }

    fn notify(&self, blueprint: &Blueprint) {
        let _ = self.changes.send(ChangeSummary {
            id: blueprint.id.clone(),
            project: blueprint.project.clone(),
            revision: blueprint.revision,
        });
    }

    pub async fn handle(&self, request: Value) -> Result<Value, Error> {
        if serde_json::to_vec(&request)?.len() > MAX_REQUEST_BYTES {
            return Err(Error::invalid("Request exceeds 2 MiB"));
        }
        if request["action"]
            .as_str()
            .is_some_and(|action| action.starts_with("run_") || action == "worker_binding")
        {
            return self.runtime_request(request).await;
        }
        match serde_json::from_value::<Request>(request)? {
            Request::Sessions { after, limit } => self.sessions(after, limit).await,
            Request::List { project } => self.list(&project).await,
            Request::Create {
                project,
                title,
                goal,
            } => self.create(project, title, goal).await,
            Request::Read { id } => {
                short_id(&id)?;
                let mut transaction = self.pool.begin().await?;
                let blueprint = Self::load(&mut transaction, &id).await?;
                transaction.commit().await?;
                Ok(json!({"blueprint":blueprint.value()?}))
            }
            Request::Apply {
                id,
                base_revision,
                operations,
            } => {
                self.write(&id, base_revision, Some(operations), "applied")
                    .await
            }
            Request::Publish { id, base_revision } => {
                self.write(&id, base_revision, None, "published").await
            }
            Request::Undo { id, base_revision } => {
                self.write(&id, base_revision, None, "undone").await
            }
            Request::Events { id, after, limit } => self.events(&id, after, limit).await,
            Request::Bind {
                thread_id,
                id,
                role,
            } => self.bind(&thread_id, &id, role).await,
            Request::Binding { thread_id } => {
                text(&thread_id, "thread_id", 256, true)?;
                let binding =
                    sqlx::query("SELECT blueprint_id,role FROM designers WHERE thread_id=?")
                        .bind(thread_id)
                        .fetch_optional(&self.pool)
                        .await?;
                Ok(binding.map_or(Value::Null, |row| {
                    let mut value = json!({"id":row.get::<String,_>("blueprint_id")});
                    if row.get::<String, _>("role") == "supervisor" {
                        value["role"] = json!("supervisor");
                    }
                    value
                }))
            }
            Request::Bindings { thread_ids } => self.bindings(&thread_ids).await,
            Request::Designers { id, role } => {
                short_id(&id)?;
                let mut transaction = self.pool.begin().await?;
                Self::exists(&mut transaction, &id).await?;
                let threads: Vec<String> = sqlx::query_scalar("SELECT thread_id FROM designers WHERE blueprint_id=? AND role=? ORDER BY created_at,thread_id")
                    .bind(id).bind(role.as_str()).fetch_all(&mut *transaction).await?;
                transaction.commit().await?;
                Ok(json!({"threads":threads}))
            }
        }
    }

    async fn list(&self, project: &str) -> Result<Value, Error> {
        text(project, "project", 4096, true)?;
        let rows = sqlx::query("SELECT id,title,project,revision,published_revision,updated_at FROM blueprints WHERE project=? ORDER BY updated_at DESC,id LIMIT 1000")
            .bind(project).fetch_all(&self.pool).await?;
        let summaries: Vec<Value> = rows.iter().map(|row| json!({
            "id":row.get::<String,_>("id"),"title":row.get::<String,_>("title"),
            "project":row.get::<String,_>("project"),"revision":row.get::<i64,_>("revision"),
            "published_revision":row.get::<Option<i64>,_>("published_revision"),"updated_at":row.get::<i64,_>("updated_at")
        })).collect();
        Ok(json!({"blueprints":summaries}))
    }

    async fn bindings(&self, thread_ids: &[String]) -> Result<Value, Error> {
        if thread_ids.len() > 1000 {
            return Err(Error::invalid("thread_ids must contain at most 1000 IDs"));
        }
        for thread_id in thread_ids {
            text(thread_id, "thread_id", 256, true)?;
        }
        if thread_ids.is_empty() {
            return Ok(json!({"bindings":[]}));
        }
        let rows = sqlx::query(
            "SELECT designers.thread_id,designers.blueprint_id,designers.role,blueprints.project,blueprints.title
             FROM designers JOIN blueprints ON blueprints.id=designers.blueprint_id
             WHERE designers.thread_id IN (SELECT value FROM json_each(?))
             ORDER BY designers.thread_id",
        )
        .bind(serde_json::to_string(thread_ids)?)
        .fetch_all(&self.pool)
        .await?;
        let bindings: Vec<Value> = rows
            .iter()
            .map(|row| {
                let mut binding = json!({
                    "thread_id":row.get::<String,_>("thread_id"),
                    "blueprint_id":row.get::<String,_>("blueprint_id"),
                    "project":row.get::<String,_>("project"),
                    "title":row.get::<String,_>("title")
                });
                if row.get::<String, _>("role") == "supervisor" {
                    binding["role"] = json!("supervisor");
                }
                binding
            })
            .collect();
        Ok(json!({"bindings":bindings}))
    }

    async fn sessions(&self, after: Option<String>, limit: usize) -> Result<Value, Error> {
        if let Some(after) = &after {
            text(after, "after", 256, true)?;
        }
        if !(1..=100).contains(&limit) {
            return Err(Error::invalid("limit must be between 1 and 100"));
        }
        let rows = sqlx::query("SELECT d.thread_id,d.blueprint_id,b.project,b.title FROM designers d JOIN blueprints b ON b.id=d.blueprint_id
            WHERE d.role='designer' AND (? IS NULL OR d.thread_id<?)
            AND NOT EXISTS (SELECT 1 FROM designers earlier WHERE earlier.blueprint_id=d.blueprint_id AND earlier.role='designer' AND (earlier.created_at<d.created_at OR (earlier.created_at=d.created_at AND earlier.thread_id<d.thread_id)))
            ORDER BY d.thread_id DESC LIMIT ?")
            .bind(&after).bind(&after).bind((limit + 1) as i64).fetch_all(&self.pool).await?;
        let data: Vec<Value> = rows.iter().take(limit).map(|row| json!({"thread_id":row.get::<String,_>("thread_id"),"blueprint_id":row.get::<String,_>("blueprint_id"),"project":row.get::<String,_>("project"),"title":row.get::<String,_>("title")})).collect();
        let next_cursor = if rows.len() > limit {
            data.last().map(|row| row["thread_id"].clone())
        } else {
            None
        };
        Ok(json!({"sessions":data,"next_cursor":next_cursor}))
    }

    async fn create(&self, project: String, title: String, goal: String) -> Result<Value, Error> {
        text(&project, "project", 4096, true)?;
        let definition = Definition {
            title,
            goal,
            nodes: Vec::new(),
            workspaces: Vec::new(),
            edges: Vec::new(),
        };
        edit::validate(&definition)?;
        let blueprint = Blueprint {
            id: new_id("b"),
            project,
            revision: 1,
            published_revision: None,
            updated_at: now()?,
            definition,
        };
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM blueprints WHERE project=?")
            .bind(&blueprint.project)
            .fetch_one(&mut *transaction)
            .await?;
        if count >= 1000 {
            return Err(Error::new(
                "limit_exceeded",
                "A project can contain at most 1000 blueprints",
            ));
        }
        sqlx::query("INSERT INTO blueprints(id,project,title,revision,published_revision,updated_at,data) VALUES(?,?,?,?,?,?,?)")
            .bind(&blueprint.id).bind(&blueprint.project).bind(&blueprint.definition.title).bind(blueprint.revision)
            .bind(blueprint.published_revision).bind(blueprint.updated_at).bind(serde_json::to_string(&blueprint.definition)?)
            .execute(&mut *transaction).await?;
        Self::record(&mut transaction, &blueprint, "created", json!({})).await?;
        transaction.commit().await?;
        self.notify(&blueprint);
        Ok(json!({"blueprint":blueprint.value()?}))
    }

    async fn load(transaction: &mut Transaction<'_, Sqlite>, id: &str) -> Result<Blueprint, Error> {
        let row = sqlx::query(
            "SELECT project,revision,published_revision,updated_at,data FROM blueprints WHERE id=?",
        )
        .bind(id)
        .fetch_optional(&mut **transaction)
        .await?
        .ok_or_else(|| Error::new("not_found", "Blueprint does not exist"))?;
        Ok(Blueprint {
            id: id.into(),
            project: row.get("project"),
            revision: row.get("revision"),
            published_revision: row.get("published_revision"),
            updated_at: row.get("updated_at"),
            definition: serde_json::from_str(row.get::<&str, _>("data")).map_err(Error::storage)?,
        })
    }

    async fn exists(transaction: &mut Transaction<'_, Sqlite>, id: &str) -> Result<(), Error> {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM blueprints WHERE id=?)")
            .bind(id)
            .fetch_one(&mut **transaction)
            .await?;
        if !exists {
            return Err(Error::new("not_found", "Blueprint does not exist"));
        }
        Ok(())
    }

    async fn snapshot(
        transaction: &mut Transaction<'_, Sqlite>,
        id: &str,
        revision: i64,
    ) -> Result<Definition, Error> {
        let data: Option<String> =
            sqlx::query_scalar("SELECT data FROM snapshots WHERE blueprint_id=? AND revision=?")
                .bind(id)
                .bind(revision)
                .fetch_optional(&mut **transaction)
                .await?;
        let data = data.ok_or_else(|| {
            Error::new("invalid_revision", "The observed revision does not exist")
        })?;
        serde_json::from_str(&data).map_err(Error::storage)
    }

    async fn write(
        &self,
        id: &str,
        base_revision: i64,
        operations: Option<Vec<Operation>>,
        kind: &str,
    ) -> Result<Value, Error> {
        short_id(id)?;
        if base_revision < 1 {
            return Err(Error::new(
                "invalid_revision",
                "base_revision must be positive",
            ));
        }
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut blueprint = Self::load(&mut transaction, id).await?;
        let base = Self::snapshot(&mut transaction, id, base_revision).await?;
        let before = blueprint.definition.clone();
        let mut details = json!({});
        let mut undo_target = None;
        if let Some(operations) = operations {
            let proposed = edit::apply(&base, operations)?;
            blueprint.definition = edit::merge(&base, &before, &proposed, blueprint.revision)?;
        } else if kind == "undone" {
            let target = sqlx::query("SELECT revision,undone_by FROM undo_edits WHERE blueprint_id=? AND revision<=? AND (undone_by IS NULL OR undone_by>?) ORDER BY revision DESC LIMIT 1")
                .bind(id).bind(base_revision).bind(base_revision).fetch_optional(&mut *transaction).await?
                .ok_or_else(|| Error::new("nothing_to_undo", "There are no remaining observed edits to undo"))?;
            if target.get::<Option<i64>, _>("undone_by").is_some() {
                return Err(Error::new(
                    "no_change",
                    "The observed edit has already been undone",
                ));
            }
            let target_revision: i64 = target.get("revision");
            let target_definition = Self::snapshot(&mut transaction, id, target_revision).await?;
            let previous = Self::snapshot(&mut transaction, id, target_revision - 1).await?;
            blueprint.definition =
                edit::merge(&target_definition, &before, &previous, blueprint.revision)?;
            details["undone_revision"] = json!(target_revision);
            undo_target = Some(target_revision);
        } else {
            if base_revision != blueprint.revision {
                return Err(Error::conflict(
                    blueprint.revision,
                    vec![
                        json!({"path":"/revision","base":base_revision,"current":blueprint.revision,"proposed":"publish"}),
                    ],
                ));
            }
            edit::validate(&blueprint.definition)?;
        }
        if kind != "published" && blueprint.definition == before {
            return Err(Error::new(
                "no_change",
                "The edit does not change the blueprint",
            ));
        }
        blueprint.revision = blueprint
            .revision
            .checked_add(1)
            .ok_or_else(|| Error::storage("Revision overflow"))?;
        blueprint.updated_at = now()?.max(blueprint.updated_at);
        if kind == "published" {
            blueprint.published_revision = Some(blueprint.revision);
        }
        details["operations"] =
            edit::changes(&before, &blueprint.definition)?["operations"].clone();
        sqlx::query("UPDATE blueprints SET title=?,revision=?,published_revision=?,updated_at=?,data=? WHERE id=?")
            .bind(&blueprint.definition.title).bind(blueprint.revision).bind(blueprint.published_revision)
            .bind(blueprint.updated_at).bind(serde_json::to_string(&blueprint.definition)?).bind(id)
            .execute(&mut *transaction).await?;
        if kind == "published" {
            sqlx::query("INSERT INTO publications(blueprint_id,revision,data) VALUES(?,?,?)")
                .bind(id)
                .bind(blueprint.revision)
                .bind(serde_json::to_string(&blueprint.value()?)?)
                .execute(&mut *transaction)
                .await?;
        }
        Self::record(&mut transaction, &blueprint, kind, details).await?;
        if let Some(target) = undo_target {
            sqlx::query("UPDATE undo_edits SET undone_by=? WHERE blueprint_id=? AND revision=?")
                .bind(blueprint.revision)
                .bind(id)
                .bind(target)
                .execute(&mut *transaction)
                .await?;
        }
        transaction.commit().await?;
        self.notify(&blueprint);
        Ok(json!({"blueprint":blueprint.value()?}))
    }

    async fn record(
        transaction: &mut Transaction<'_, Sqlite>,
        blueprint: &Blueprint,
        kind: &str,
        changes: Value,
    ) -> Result<(), Error> {
        sqlx::query("INSERT INTO snapshots(blueprint_id,revision,data,kind) VALUES(?,?,?,?)")
            .bind(&blueprint.id)
            .bind(blueprint.revision)
            .bind(serde_json::to_string(&blueprint.definition)?)
            .bind(kind)
            .execute(&mut **transaction)
            .await?;
        if kind == "applied" {
            sqlx::query("INSERT INTO undo_edits(blueprint_id,revision) VALUES(?,?)")
                .bind(&blueprint.id)
                .bind(blueprint.revision)
                .execute(&mut **transaction)
                .await?;
        }
        let mut event = json!({"cursor":blueprint.revision,"id":blueprint.id,"revision":blueprint.revision,"kind":kind,"created_at":blueprint.updated_at,"changes":changes});
        let mut data = serde_json::to_string(&event)?;
        if data.len() > MAX_EVENT_BYTES {
            event["changes"] = json!({
                "reload_required":true,
                "operation_count":event["changes"]["operations"].as_array().map_or(0, Vec::len),
                "undone_revision":event["changes"].get("undone_revision").cloned().unwrap_or(Value::Null)
            });
            data = serde_json::to_string(&event)?;
        }
        sqlx::query("INSERT INTO events(blueprint_id,cursor,data) VALUES(?,?,?)")
            .bind(&blueprint.id)
            .bind(blueprint.revision)
            .bind(data)
            .execute(&mut **transaction)
            .await?;
        Ok(())
    }

    async fn events(&self, id: &str, after: i64, limit: usize) -> Result<Value, Error> {
        short_id(id)?;
        if after < 0 || limit == 0 || limit > 100 {
            return Err(Error::invalid(
                "after must be nonnegative and limit must be 1..100",
            ));
        }
        let mut transaction = self.pool.begin().await?;
        Self::exists(&mut transaction, id).await?;
        let rows = sqlx::query("SELECT cursor,data FROM events WHERE blueprint_id=? AND cursor>? ORDER BY cursor LIMIT ?")
            .bind(id).bind(after).bind((limit + 1) as i64).fetch_all(&mut *transaction).await?;
        let mut has_more = rows.len() > limit;
        let mut cursor = after;
        let mut events = Vec::new();
        let mut bytes = 0;
        for row in rows.iter().take(limit) {
            let data = row.get::<&str, _>("data");
            if bytes + data.len() > MAX_EVENT_PAGE_BYTES && !events.is_empty() {
                has_more = true;
                break;
            }
            bytes += data.len();
            cursor = row.get("cursor");
            events.push(serde_json::from_str::<Value>(data).map_err(Error::storage)?);
        }
        transaction.commit().await?;
        Ok(json!({"events":events,"next_cursor":cursor,"has_more":has_more}))
    }

    async fn bind(&self, thread_id: &str, id: &str, role: AgentRole) -> Result<Value, Error> {
        text(thread_id, "thread_id", 256, true)?;
        short_id(id)?;
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::exists(&mut transaction, id).await?;
        let existing = sqlx::query("SELECT blueprint_id,role FROM designers WHERE thread_id=?")
            .bind(thread_id)
            .fetch_optional(&mut *transaction)
            .await?;
        if let Some(existing) = existing {
            if existing.get::<String, _>("blueprint_id") != id
                || existing.get::<String, _>("role") != role.as_str()
            {
                let mut error = Error::new(
                    "binding_conflict",
                    "This design thread is already bound; create a new thread for another blueprint",
                );
                error.details = json!({"id":existing.get::<String,_>("blueprint_id"),"role":existing.get::<String,_>("role")});
                return Err(error);
            }
        } else {
            let count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM designers WHERE blueprint_id=?")
                    .bind(id)
                    .fetch_one(&mut *transaction)
                    .await?;
            if count >= 1000 {
                return Err(Error::new(
                    "limit_exceeded",
                    "A blueprint can have at most 1000 design threads",
                ));
            }
            sqlx::query(
                "INSERT INTO designers(thread_id,blueprint_id,created_at,role) VALUES(?,?,?,?)",
            )
            .bind(thread_id)
            .bind(id)
            .bind(now()?)
            .bind(role.as_str())
            .execute(&mut *transaction)
            .await?;
        }
        transaction.commit().await?;
        Ok(json!({"id":id}))
    }
}

fn now() -> Result<i64, Error> {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(Error::storage)?
        .as_millis();
    i64::try_from(milliseconds).map_err(Error::storage)
}
