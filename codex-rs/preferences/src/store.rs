use crate::*;
use anyhow::Context as _;
use anyhow::bail;
use serde_json::Value;
use serde_json::json;
use sqlx::Row;
use sqlx::Sqlite;
use sqlx::SqlitePool;
use sqlx::Transaction;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Path;

#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
}

impl Store {
    pub async fn capture(&self, thread: &str, evidence: &[Evidence]) -> anyhow::Result<()> {
        if evidence.is_empty() {
            return Ok(());
        }
        let mut tx = self.transaction().await?;
        for item in evidence {
            let mut rest = item.text.as_str();
            let mut index = 0;
            while !rest.is_empty() {
                let end = rest.floor_char_boundary(rest.len().min(12_000));
                let mut chunk = item.clone();
                chunk.text = rest[..end].to_string();
                if item.text.len() > 12_000 {
                    chunk.id = format!("{}_{index}", item.id);
                }
                sqlx::query("INSERT OR IGNORE INTO evidence(thread,id,data) VALUES(?,?,?)")
                    .bind(thread)
                    .bind(&chunk.id)
                    .bind(serde_json::to_string(&chunk)?)
                    .execute(&mut *tx)
                    .await?;
                rest = &rest[end..];
                index += 1;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn claim_extraction(&self, thread: &str) -> anyhow::Result<Option<ExtractionJob>> {
        self.claim_extraction_until(thread, i64::MAX).await
    }

    pub async fn claim_extraction_until(
        &self,
        thread: &str,
        cutoff: i64,
    ) -> anyhow::Result<Option<ExtractionJob>> {
        let settings = self.settings().await?;
        if !settings.enabled {
            return Ok(None);
        }
        let mut tx = self.transaction().await?;
        let existing = sqlx::query("SELECT state,updated_at FROM jobs WHERE thread=?")
            .bind(thread)
            .fetch_optional(&mut *tx)
            .await?;
        if existing.is_some_and(|row| {
            row.get::<String, _>("state") == "running"
                && now() - row.get::<i64, _>("updated_at") < 120
        }) {
            return Ok(None);
        }
        let latest: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(seq),0) FROM evidence WHERE thread=? AND active=1",
        )
        .bind(thread)
        .fetch_one(&mut *tx)
        .await?;
        let cutoff = cutoff.min(latest);
        let (mut evidence, through) = loop {
            let rows=sqlx::query("SELECT seq,data FROM evidence WHERE thread=? AND active=1 AND processed=0 AND seq<=? ORDER BY seq LIMIT 100")
                .bind(thread).bind(cutoff).fetch_all(&mut *tx).await?;
            let mut evidence = Vec::new();
            let mut through = 0;
            let mut bytes = 0;
            for row in rows {
                let item: Evidence = serde_json::from_str(row.get::<&str, _>("data"))?;
                if bytes + item.text.len() > 24_000 && !evidence.is_empty() {
                    break;
                }
                through = row.get("seq");
                bytes += item.text.len();
                evidence.push(item);
            }
            if evidence.iter().any(|item| item.role == "user") {
                break (evidence, through);
            }
            if through == 0 {
                tx.commit().await?;
                return Ok(None);
            }
            sqlx::query("UPDATE evidence SET processed=1 WHERE thread=? AND active=1 AND seq<=?")
                .bind(thread)
                .bind(through)
                .execute(&mut *tx)
                .await?;
        };
        let first = evidence
            .first()
            .map(|item| item.id.clone())
            .unwrap_or_default();
        let previous: Option<String> = sqlx::query_scalar("SELECT data FROM evidence WHERE thread=? AND active=1 AND seq < (SELECT seq FROM evidence WHERE thread=? AND id=?) ORDER BY seq DESC LIMIT 1")
            .bind(thread).bind(thread).bind(first).fetch_optional(&mut *tx).await?;
        if let Some(previous) = previous {
            let item: Evidence = serde_json::from_str(&previous)?;
            if item.role == "assistant" {
                evidence.insert(0, item);
            }
        }
        let job = ExtractionJob {
            thread: thread.into(),
            generation: Self::session_in(&mut tx, thread).await?.generation,
            through,
            cutoff,
            evidence,
        };
        sqlx::query("INSERT INTO jobs(thread,data,state,error,updated_at) VALUES(?,?,'running',NULL,?) ON CONFLICT(thread) DO UPDATE SET data=excluded.data,state='running',error=NULL,updated_at=excluded.updated_at")
            .bind(thread).bind(serde_json::to_string(&job)?).bind(now()).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(Some(job))
    }

    pub async fn extraction_failed(&self, job: &ExtractionJob, error: &str) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE jobs SET state='failed',error=?,updated_at=? WHERE thread=? AND data=?",
        )
        .bind(error)
        .bind(now())
        .bind(&job.thread)
        .bind(serde_json::to_string(job)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn interrupt_extraction(&self, thread: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE jobs SET state='failed',error='Session stopped before extraction completed',updated_at=? WHERE thread=? AND state='running'")
            .bind(now()).bind(thread).execute(&self.pool).await?;
        Ok(())
    }

    pub async fn finish_extraction(
        &self,
        context: &Context,
        job: &ExtractionJob,
        output: Extraction,
    ) -> anyhow::Result<()> {
        if output.preferences.len() > 40 {
            bail!("Too many extracted preferences");
        }
        let mut tx = self.transaction().await?;
        let state = Self::session_in(&mut tx, &job.thread).await?;
        if state.generation != job.generation {
            bail!("Extraction belongs to a rewound conversation branch");
        }
        let owned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM jobs WHERE thread=? AND state='running' AND data=?)",
        )
        .bind(&job.thread)
        .bind(serde_json::to_string(job)?)
        .fetch_one(&mut *tx)
        .await?;
        if !owned {
            bail!("Extraction job was superseded");
        }
        let existing: Vec<String> = sqlx::query_scalar("SELECT data FROM preferences")
            .fetch_all(&mut *tx)
            .await?;
        let mut entries = existing
            .into_iter()
            .map(|value| serde_json::from_str::<Preference>(&value))
            .collect::<Result<Vec<_>, _>>()?;
        for candidate in output.preferences {
            if candidate.evidence.is_empty()
                || !candidate
                    .evidence
                    .iter()
                    .all(|id| job.evidence.iter().any(|item| &item.id == id))
                || !candidate.evidence.iter().any(|id| {
                    job.evidence
                        .iter()
                        .any(|item| &item.id == id && item.role == "user")
                })
            {
                bail!("Extracted preference has no valid user evidence");
            }
            let scope = if candidate.explicit_scope {
                candidate.scope
            } else {
                Scope::Session
            };
            let scope_id = if scope == Scope::Project {
                let projects = job
                    .evidence
                    .iter()
                    .filter(|item| item.role == "user" && candidate.evidence.contains(&item.id))
                    .filter_map(|item| item.project.clone())
                    .collect::<BTreeSet<_>>();
                if projects.len() != 1 {
                    bail!("Project preference has ambiguous project evidence");
                }
                projects.into_iter().next().expect("one project")
            } else {
                context.target(&scope)?
            };
            let suppressed: Vec<String> =
                sqlx::query_scalar("SELECT evidence FROM suppressed WHERE thread=? AND key=?")
                    .bind(&job.thread)
                    .bind(&candidate.key)
                    .fetch_all(&mut *tx)
                    .await?;
            if candidate.evidence.iter().any(|id| suppressed.contains(id)) {
                continue;
            }
            let previous = entries.iter().find(|entry| {
                entry.scope == scope
                    && entry.scope_id == scope_id
                    && entry.key == candidate.key
                    && entry.condition == candidate.condition
            });
            if previous.is_some_and(|entry| entry.origin == "manual" && entry.state != "retracted")
            {
                continue;
            }
            let previous =
                previous.filter(|entry| candidate.confirmed || entry.state == "candidate");
            let mut entry = Preference {
                id: previous.map(|entry| entry.id.clone()).unwrap_or_default(),
                key: candidate.key,
                text: candidate.text,
                category: candidate.category,
                scope,
                scope_id,
                state: if candidate.confirmed {
                    "active"
                } else {
                    "candidate"
                }
                .into(),
                origin: "inferred".into(),
                always: candidate.always,
                condition: candidate.condition,
                evidence: candidate.evidence,
                source_thread: Some(job.thread.clone()),
                revision: previous.map_or(1, |entry| entry.revision + 1),
                updated_at: now(),
            };
            validate(&entry)?;
            Self::write_entry(&mut tx, &mut entry).await?;
            entries.retain(|previous| previous.id != entry.id);
            entries.push(entry);
        }
        sqlx::query("UPDATE evidence SET processed=1 WHERE thread=? AND active=1 AND seq<=?")
            .bind(&job.thread)
            .bind(job.through)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE jobs SET state='completed',error=NULL,updated_at=? WHERE thread=?")
            .bind(now())
            .bind(&job.thread)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn rewind(&self, thread: &str, turns: &BTreeSet<String>) -> anyhow::Result<()> {
        let mut tx = self.transaction().await?;
        let mut state = Self::session_in(&mut tx, thread).await?;
        state.generation += 1;
        state.delivered = None;
        let rows = sqlx::query("SELECT seq,data FROM evidence WHERE thread=? AND active=1")
            .bind(thread)
            .fetch_all(&mut *tx)
            .await?;
        let mut removed = BTreeSet::new();
        for row in rows {
            let item: Evidence = serde_json::from_str(row.get::<&str, _>("data"))?;
            if turns.contains(&item.turn) {
                removed.insert(item.id);
                sqlx::query("UPDATE evidence SET active=0 WHERE seq=?")
                    .bind(row.get::<i64, _>("seq"))
                    .execute(&mut *tx)
                    .await?;
            }
        }
        let entries: Vec<String> = sqlx::query_scalar("SELECT data FROM preferences")
            .fetch_all(&mut *tx)
            .await?;
        for value in entries {
            let mut entry: Preference = serde_json::from_str(&value)?;
            if entry.origin == "inferred"
                && entry.source_thread.as_deref() == Some(thread)
                && entry.evidence.iter().any(|id| removed.contains(id))
            {
                let next_revision = entry.revision + 1;
                let history:Vec<String>=sqlx::query_scalar("SELECT data FROM preference_history WHERE id=? AND revision<? ORDER BY revision DESC")
                    .bind(&entry.id).bind(entry.revision).fetch_all(&mut *tx).await?;
                let mut restored = None;
                for value in history {
                    let previous: Preference = serde_json::from_str(&value)?;
                    if previous.origin == "manual" && previous.state == "retracted" {
                        restored = Some(previous);
                        break;
                    }
                    if previous.state == "retracted" {
                        continue;
                    }
                    let source = previous.source_thread.as_deref().unwrap_or_default();
                    let active: Vec<String> =
                        sqlx::query_scalar("SELECT id FROM evidence WHERE thread=? AND active=1")
                            .bind(source)
                            .fetch_all(&mut *tx)
                            .await?;
                    if previous.evidence.iter().all(|id| active.contains(id)) {
                        restored = Some(previous);
                        break;
                    }
                }
                if let Some(previous) = restored {
                    entry = previous;
                } else {
                    entry.state = "retracted".into();
                }
                entry.revision = next_revision;
                entry.updated_at = now();
                Self::write_entry(&mut tx, &mut entry).await?;
            }
        }
        Self::save_session(&mut tx, thread, &state).await?;
        sqlx::query("UPDATE jobs SET state='cancelled',updated_at=? WHERE thread=?")
            .bind(now())
            .bind(thread)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn open(home: &Path) -> anyhow::Result<Self> {
        let root = home.join("preferences");
        tokio::fs::create_dir_all(&root).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).await?;
        }
        let sqlite = codex_state::SqliteConfig::from_sqlite_home_with_nfs_enforcement(
            codex_utils_absolute_path::AbsolutePathBuf::try_from(root.clone())?,
            false,
        );
        let pool = sqlite
            .open_read_write_pool(&root.join("preferences.sqlite"))
            .await?;
        sqlx::raw_sql("CREATE TABLE IF NOT EXISTS preferences(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS sessions(thread TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS evidence(seq INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, processed INTEGER NOT NULL DEFAULT 0, UNIQUE(thread,id));
            CREATE INDEX IF NOT EXISTS evidence_pending ON evidence(thread,active,processed,seq);
            CREATE TABLE IF NOT EXISTS jobs(thread TEXT PRIMARY KEY, data TEXT NOT NULL, state TEXT NOT NULL, error TEXT, updated_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS suppressed(thread TEXT NOT NULL, evidence TEXT NOT NULL, key TEXT NOT NULL, UNIQUE(thread,evidence,key));
            CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS preference_history(id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(id,revision));")
            .execute(&pool).await?;
        Ok(Self { pool })
    }

    async fn transaction(&self) -> anyhow::Result<Transaction<'static, Sqlite>> {
        Ok(self.pool.begin_with("BEGIN IMMEDIATE").await?)
    }

    pub async fn settings(&self) -> anyhow::Result<Settings> {
        let value: Option<String> = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
            .fetch_optional(&self.pool)
            .await?;
        value
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map(|value| value.unwrap_or_default())
            .map_err(Into::into)
    }

    pub async fn session(&self, thread: &str) -> anyhow::Result<SessionState> {
        let value: Option<String> = sqlx::query_scalar("SELECT data FROM sessions WHERE thread=?")
            .bind(thread)
            .fetch_optional(&self.pool)
            .await?;
        Ok(value
            .map(|value| serde_json::from_str(&value))
            .transpose()?
            .unwrap_or_default())
    }

    pub async fn mark_imported(&self, thread: &str) -> anyhow::Result<()> {
        let mut tx = self.transaction().await?;
        let mut state = Self::session_in(&mut tx, thread).await?;
        state.imported = true;
        Self::save_session(&mut tx, thread, &state).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn session_in(
        tx: &mut Transaction<'_, Sqlite>,
        thread: &str,
    ) -> anyhow::Result<SessionState> {
        let value: Option<String> = sqlx::query_scalar("SELECT data FROM sessions WHERE thread=?")
            .bind(thread)
            .fetch_optional(&mut **tx)
            .await?;
        Ok(value
            .map(|value| serde_json::from_str(&value))
            .transpose()?
            .unwrap_or_default())
    }

    async fn save_session(
        tx: &mut Transaction<'_, Sqlite>,
        thread: &str,
        state: &SessionState,
    ) -> anyhow::Result<()> {
        sqlx::query("INSERT INTO sessions(thread,data) VALUES(?,?) ON CONFLICT(thread) DO UPDATE SET data=excluded.data")
            .bind(thread).bind(serde_json::to_string(state)?).execute(&mut **tx).await?;
        Ok(())
    }

    pub async fn entries(&self, context: &Context) -> anyhow::Result<Vec<Preference>> {
        let data: Vec<String> = sqlx::query_scalar("SELECT data FROM preferences ORDER BY id")
            .fetch_all(&self.pool)
            .await?;
        let mut entries = data
            .into_iter()
            .map(|value| serde_json::from_str::<Preference>(&value))
            .collect::<Result<Vec<_>, _>>()?;
        entries.retain(|entry| context.contains(entry));
        Ok(entries)
    }

    pub async fn snapshot(&self, context: &Context) -> anyhow::Result<Snapshot> {
        if !self.settings().await?.enabled {
            return Ok(Snapshot::default());
        }
        let state = match &context.thread {
            Some(thread) => self.session(thread).await?,
            None => SessionState::default(),
        };
        let entries = self.entries(context).await?;
        let mut chosen: BTreeMap<(String, String), Preference> = BTreeMap::new();
        let mut available_categories = BTreeSet::new();
        for entry in entries {
            if entry.state != "active" || state.disabled.contains(&entry.id) {
                continue;
            }
            let selected = entry.always
                || matches!(entry.category.as_str(), "communication" | "environment")
                || state.categories.contains(&entry.category);
            if !selected {
                available_categories.insert(entry.category.clone());
                continue;
            }
            let key = (entry.key.clone(), entry.condition.clone());
            if chosen.get(&key).is_none_or(|previous| {
                (entry.scope.rank(), entry.updated_at, entry.revision)
                    >= (
                        previous.scope.rank(),
                        previous.updated_at,
                        previous.revision,
                    )
            }) {
                chosen.insert(key, entry);
            }
        }
        let mut snapshot = Snapshot {
            categories: state.categories,
            disabled: state.disabled,
            available_categories,
            ..Default::default()
        };
        let mut entries = chosen.into_values().collect::<Vec<_>>();
        entries.sort_by_key(|entry| {
            (
                !entry.always,
                std::cmp::Reverse(entry.scope.rank()),
                entry.category.clone(),
                entry.id.clone(),
            )
        });
        for entry in entries {
            snapshot.entries.push(entry);
            if snapshot.render().len() > SNAPSHOT_BYTES - 512 {
                snapshot.entries.pop();
                snapshot.omitted += 1;
            }
        }
        Ok(snapshot)
    }

    pub async fn delivered(&self, thread: &str, snapshot: Snapshot) -> anyhow::Result<()> {
        let mut tx = self.transaction().await?;
        let mut state = Self::session_in(&mut tx, thread).await?;
        if state.delivered.as_ref() == Some(&snapshot) {
            return Ok(());
        }
        state.delivered = Some(snapshot);
        Self::save_session(&mut tx, thread, &state).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn stopped(&self, thread: &str) -> anyhow::Result<()> {
        let mut tx = self.transaction().await?;
        let mut state = Self::session_in(&mut tx, thread).await?;
        state.last_stopped = Some(now());
        Self::save_session(&mut tx, thread, &state).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn begin_work(&self, thread: &str) -> anyhow::Result<bool> {
        let settings = self.settings().await?;
        let mut tx = self.transaction().await?;
        let mut state = Self::session_in(&mut tx, thread).await?;
        let idle = state
            .last_stopped
            .is_some_and(|stopped| now() - stopped >= settings.idle_seconds);
        state.last_stopped = None;
        Self::save_session(&mut tx, thread, &state).await?;
        tx.commit().await?;
        Ok(idle && settings.enabled && settings.auto_extract)
    }

    pub async fn inherit(
        &self,
        thread: &str,
        entries: Vec<Preference>,
        categories: BTreeSet<String>,
        disabled: BTreeSet<String>,
    ) -> anyhow::Result<()> {
        let mut tx = self.transaction().await?;
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM sessions WHERE thread=?)")
                .bind(thread)
                .fetch_one(&mut *tx)
                .await?;
        if !exists {
            for mut entry in entries {
                entry.id.clear();
                entry.scope = Scope::Session;
                entry.scope_id = thread.into();
                entry.origin = "inherited".into();
                entry.revision = 1;
                Self::write_entry(&mut tx, &mut entry).await?;
            }
            let state = SessionState {
                imported: true,
                categories,
                disabled,
                ..Default::default()
            };
            Self::save_session(&mut tx, thread, &state).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn request(&self, context: &Context, args: Value) -> anyhow::Result<Value> {
        let op = args["op"].as_str().unwrap_or("list");
        if context.read_only
            && !matches!(
                op,
                "list" | "read" | "load" | "status" | "detail" | "current" | "next"
            )
        {
            bail!("Subagents may read and load preferences, but cannot edit shared preferences");
        }
        match op {
            "current" => {
                let thread = context
                    .thread
                    .as_deref()
                    .context("Select a session first")?;
                Ok(json!({"view":"current","snapshot":self.session(thread).await?.delivered}))
            }
            "next" => Ok(json!({"view":"next","snapshot":self.snapshot(context).await?})),
            "detail" => {
                let id = args["id"].as_str().context("id is required")?;
                let mut tx = self.transaction().await?;
                let entry = Self::entry_in(&mut tx, id).await?;
                if !context.contains(&entry) {
                    bail!("Preference is outside the selected scope");
                }
                let mut evidence = Vec::new();
                let mut bytes = 0;
                for id in &entry.evidence {
                    let item: Option<String> =
                        sqlx::query_scalar("SELECT data FROM evidence WHERE thread=? AND id=?")
                            .bind(entry.source_thread.as_deref().unwrap_or_default())
                            .bind(id)
                            .fetch_optional(&mut *tx)
                            .await?;
                    if let Some(item) = item {
                        if bytes + item.len() > 36_000 {
                            break;
                        }
                        bytes += item.len();
                        evidence.push(serde_json::from_str::<Evidence>(&item)?);
                    }
                }
                Ok(
                    json!({"entry":entry,"evidence":evidence,"omitted_evidence":entry.evidence.len().saturating_sub(evidence.len())}),
                )
            }
            "list" | "read" | "status" => {
                let entries = self.entries(context).await?;
                let desired = self.snapshot(context).await?;
                let session = match &context.thread {
                    Some(thread) => Some(self.session(thread).await?),
                    None => None,
                };
                let job = match &context.thread {
                    Some(thread) => sqlx::query("SELECT state,error,updated_at FROM jobs WHERE thread=?").bind(thread).fetch_optional(&self.pool).await?.map(|row| json!({"state":row.get::<String,_>("state"),"error":row.get::<Option<String>,_>("error"),"updated_at":row.get::<i64,_>("updated_at")})),
                    None => None,
                };
                Ok(
                    json!({"entries":entries,"snapshot":desired,"session":session,"categories":CATEGORIES,"settings":self.settings().await?,"project":context.project,"read_only":context.read_only,"extraction":job}),
                )
            }
            "settings" => {
                let settings: Settings = serde_json::from_value(args["settings"].clone())?;
                if !(60..=604_800).contains(&settings.idle_seconds) {
                    bail!("Idle interval must be between 60 seconds and 7 days");
                }
                sqlx::query("INSERT INTO settings(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").bind(serde_json::to_string(&settings)?).execute(&self.pool).await?;
                Ok(json!({"settings":settings}))
            }
            "load" | "override" => {
                let thread = context
                    .thread
                    .as_deref()
                    .context("Select a session first")?;
                let mut tx = self.transaction().await?;
                let mut state = Self::session_in(&mut tx, thread).await?;
                if op == "load" {
                    let categories: BTreeSet<String> = serde_json::from_value(
                        args.get("categories").cloned().unwrap_or(json!([])),
                    )?;
                    if categories
                        .iter()
                        .any(|category| !CATEGORIES.contains(&category.as_str()))
                    {
                        bail!("Unknown preference category");
                    }
                    state.categories.extend(categories);
                } else {
                    let id = args["id"].as_str().context("id is required")?;
                    if args["disabled"].as_bool().unwrap_or(true) {
                        state.disabled.insert(id.into());
                    } else {
                        state.disabled.remove(id);
                    }
                }
                Self::save_session(&mut tx, thread, &state).await?;
                tx.commit().await?;
                Ok(json!({"snapshot":self.snapshot(context).await?,"pending":true}))
            }
            "upsert" => {
                let mut tx = self.transaction().await?;
                let mut entry = if let Some(id) = args["id"].as_str() {
                    let entry = Self::entry_in(&mut tx, id).await?;
                    if !context.contains(&entry) {
                        bail!("Preference is outside the selected scope");
                    }
                    if args["expected_revision"]
                        .as_i64()
                        .is_some_and(|revision| revision != entry.revision)
                    {
                        bail!(
                            "This preference changed while you were editing. Refresh and review the new value before saving."
                        );
                    }
                    entry
                } else {
                    Preference {
                        id: String::new(),
                        key: String::new(),
                        text: String::new(),
                        category: "communication".into(),
                        scope: Scope::Session,
                        scope_id: String::new(),
                        state: "active".into(),
                        origin: "manual".into(),
                        always: false,
                        condition: String::new(),
                        evidence: vec![],
                        source_thread: None,
                        revision: 0,
                        updated_at: now(),
                    }
                };
                if let Some(scope) = args.get("scope") {
                    entry.scope = serde_json::from_value(scope.clone())?;
                }
                entry.scope_id = context.target(&entry.scope)?;
                if let Some(text) = args["text"].as_str() {
                    entry.text = text.trim().into();
                }
                if let Some(category) = args["category"].as_str() {
                    entry.category = category.into();
                }
                if let Some(key) = args["key"].as_str() {
                    entry.key = key.trim().into();
                }
                if let Some(condition) = args["condition"].as_str() {
                    entry.condition = condition.trim().into();
                }
                if let Some(always) = args["always"].as_bool() {
                    entry.always = always;
                }
                validate(&entry)?;
                entry.origin = "manual".into();
                entry.state = "active".into();
                entry.revision += 1;
                entry.updated_at = now();
                Self::write_entry(&mut tx, &mut entry).await?;
                tx.commit().await?;
                Ok(json!({"entry":entry,"pending":true}))
            }
            "delete" | "disable" | "enable" => {
                let id = args["id"].as_str().context("id is required")?;
                let mut tx = self.transaction().await?;
                let mut entry = Self::entry_in(&mut tx, id).await?;
                if !context.contains(&entry) {
                    bail!("Preference is outside the selected scope");
                }
                entry.state = match op {
                    "delete" => "retracted",
                    "disable" => "disabled",
                    _ => "active",
                }
                .into();
                entry.origin = "manual".into();
                entry.revision += 1;
                entry.updated_at = now();
                if op == "delete" {
                    for evidence in &entry.evidence {
                        sqlx::query(
                            "INSERT OR IGNORE INTO suppressed(thread,evidence,key) VALUES(?,?,?)",
                        )
                        .bind(entry.source_thread.as_deref().unwrap_or_default())
                        .bind(evidence)
                        .bind(&entry.key)
                        .execute(&mut *tx)
                        .await?;
                    }
                }
                Self::write_entry(&mut tx, &mut entry).await?;
                tx.commit().await?;
                Ok(json!({"entry":entry,"pending":true}))
            }
            _ => bail!("Unknown preference operation: {op}"),
        }
    }

    async fn entry_in(tx: &mut Transaction<'_, Sqlite>, id: &str) -> anyhow::Result<Preference> {
        let numeric = id
            .strip_prefix('p')
            .and_then(|id| id.parse::<i64>().ok())
            .context("Invalid preference id")?;
        let value: String = sqlx::query_scalar("SELECT data FROM preferences WHERE id=?")
            .bind(numeric)
            .fetch_optional(&mut **tx)
            .await?
            .context("Preference was not found")?;
        Ok(serde_json::from_str(&value)?)
    }

    async fn write_entry(
        tx: &mut Transaction<'_, Sqlite>,
        entry: &mut Preference,
    ) -> anyhow::Result<()> {
        let numeric = if entry.id.is_empty() {
            let id = sqlx::query("INSERT INTO preferences(data) VALUES('{}')")
                .execute(&mut **tx)
                .await?
                .last_insert_rowid();
            entry.id = format!("p{id}");
            id
        } else {
            entry.id[1..].parse()?
        };
        if entry.key.is_empty() {
            entry.key = entry.id.clone();
        }
        sqlx::query("INSERT OR IGNORE INTO preference_history(id,revision,data) VALUES(?,?,?)")
            .bind(&entry.id)
            .bind(entry.revision)
            .bind(serde_json::to_string(entry)?)
            .execute(&mut **tx)
            .await?;
        sqlx::query("UPDATE preferences SET data=? WHERE id=?")
            .bind(serde_json::to_string(entry)?)
            .bind(numeric)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }
}

fn validate(entry: &Preference) -> anyhow::Result<()> {
    if entry.text.is_empty() || entry.text.len() > 1_200 {
        bail!("Preference text must contain 1–1200 bytes");
    }
    if entry.key.len() > 100 || entry.condition.len() > 300 {
        bail!("Preference key or condition is too long");
    }
    if !CATEGORIES.contains(&entry.category.as_str()) {
        bail!("Unknown preference category");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_resume_survives_restart_and_is_consumed_before_long_running_work()
    -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path()).await?;
        store.stopped("thread").await?;
        sqlx::query(
            "UPDATE sessions SET data=json_set(data,'$.last_stopped',?) WHERE thread='thread'",
        )
        .bind(now() - 7_200)
        .execute(&store.pool)
        .await?;
        let restored = Store::open(root.path()).await?;
        assert!(restored.begin_work("thread").await?);
        assert!(restored.session("thread").await?.last_stopped.is_none());
        assert!(!restored.begin_work("thread").await?);
        Ok(())
    }
}
