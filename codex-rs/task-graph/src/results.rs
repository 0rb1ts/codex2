use crate::store::invalid;
use crate::*;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs::File;
use std::io;
use std::io::Read;
use std::io::Write;

pub(crate) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn check_id(id: &str) -> io::Result<()> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    {
        return Err(invalid(
            "IDs require 1-64 ASCII letters, digits, underscores or hyphens",
        ));
    }
    Ok(())
}

impl GraphGuard {
    fn save_body(&self, text: &str) -> io::Result<BodyRef> {
        if text.len() > 256 * 1024 {
            return Err(invalid(
                "section exceeds 256 KiB; split it into smaller sections",
            ));
        }
        let reference = BodyRef {
            sha256: digest(text.as_bytes()),
            bytes: text.len(),
        };
        let directory = self.path.parent().unwrap().join("bodies");
        std::fs::create_dir_all(&directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))?;
        }
        let path = directory.join(&reference.sha256);
        if !path.exists() {
            let mut temporary = tempfile::NamedTempFile::new_in(&directory)?;
            temporary.write_all(text.as_bytes())?;
            temporary.as_file().sync_all()?;
            temporary.persist(&path).map_err(|error| error.error)?;
            #[cfg(unix)]
            File::open(directory)?.sync_all()?;
        }
        self.load_body(&reference)?;
        Ok(reference)
    }

    fn load_body(&self, reference: &BodyRef) -> io::Result<String> {
        if reference.sha256.len() != 64
            || !reference
                .sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
            || reference.bytes > 256 * 1024
        {
            return Err(invalid("invalid immutable body reference"));
        }
        let file = File::open(
            self.path
                .parent()
                .unwrap()
                .join("bodies")
                .join(&reference.sha256),
        )?;
        let mut bytes = Vec::new();
        file.take(256 * 1024 + 1).read_to_end(&mut bytes)?;
        if bytes.len() != reference.bytes || digest(&bytes) != reference.sha256 {
            return Err(invalid(
                "result body is missing or corrupt; do not repeat work without checking artifacts",
            ));
        }
        String::from_utf8(bytes).map_err(io::Error::other)
    }

    pub(crate) fn apply_result(
        &self,
        candidate: &mut Graph,
        thread: &str,
        action: &ResultOperation,
    ) -> io::Result<()> {
        if let ResultOperation::Create {
            id,
            node_id,
            key,
            title,
        } = action
        {
            check_id(id)?;
            if candidate.results.contains_key(id) {
                return Err(invalid("result ID already exists"));
            }
            self.require_owner(thread, &candidate.nodes, node_id)?;
            if candidate.nodes[node_id].deleted {
                return Err(invalid("cannot attach a result to a deleted node"));
            }
            candidate.results.insert(
                id.clone(),
                WorkResult {
                    id: id.clone(),
                    node_id: node_id.clone(),
                    owner_thread_id: thread.to_string(),
                    key: key.clone(),
                    title: title.clone(),
                    summary: String::new(),
                    status: Status::Pending,
                    validation: String::new(),
                    needs_review: false,
                    sections: BTreeMap::new(),
                    references: Vec::new(),
                    published_version: None,
                    deleted: false,
                    version: 1,
                },
            );
            return Ok(());
        }
        let (id, expected_version) = match action {
            ResultOperation::Update {
                id,
                expected_version,
                ..
            }
            | ResultOperation::SectionPut {
                id,
                expected_version,
                ..
            }
            | ResultOperation::SectionRemove {
                id,
                expected_version,
                ..
            }
            | ResultOperation::Move {
                id,
                expected_version,
                ..
            }
            | ResultOperation::Delete {
                id,
                expected_version,
            }
            | ResultOperation::Restore {
                id,
                expected_version,
            }
            | ResultOperation::Publish {
                id,
                expected_version,
            } => (id, *expected_version),
            ResultOperation::Create { .. } => unreachable!(),
        };
        let result = candidate
            .results
            .get(id)
            .ok_or_else(|| invalid("result not found"))?;
        self.require_owner(thread, &candidate.nodes, &result.node_id)?;
        if result.owner_thread_id != thread
            || expected_version.is_some_and(|expected| result.version != expected)
        {
            return Err(invalid(
                "result is read-only or its version changed; read it before retrying",
            ));
        }
        if result.deleted && !matches!(action, ResultOperation::Restore { .. }) {
            return Err(invalid("result is deleted; restore it explicitly"));
        }
        let mut result = result.clone();
        match action {
            ResultOperation::Update { fields, .. } => {
                let mut value = serde_json::to_value(&result)?;
                for (field, content) in fields {
                    if ![
                        "title",
                        "summary",
                        "status",
                        "validation",
                        "needs_review",
                        "references",
                    ]
                    .contains(&field.as_str())
                    {
                        return Err(invalid(format!("result field {field} is not editable")));
                    }
                    value[field] = content.clone();
                }
                result = serde_json::from_value(value).map_err(io::Error::other)?;
            }
            ResultOperation::SectionPut {
                section_id, text, ..
            } => {
                check_id(section_id)?;
                result
                    .sections
                    .insert(section_id.clone(), self.save_body(text)?);
            }
            ResultOperation::SectionRemove { section_id, .. } => {
                if result.sections.remove(section_id).is_none() {
                    return Err(invalid("section not found"));
                }
            }
            ResultOperation::Move { node_id, .. } => {
                self.require_owner(thread, &candidate.nodes, node_id)?;
                if candidate.nodes[node_id].deleted {
                    return Err(invalid("destination node is deleted"));
                }
                result.node_id = node_id.clone();
            }
            ResultOperation::Delete { .. } => result.deleted = true,
            ResultOperation::Restore { .. } => result.deleted = false,
            ResultOperation::Publish { .. } => {
                if result.status != Status::Done {
                    return Err(invalid("only completed results can be published"));
                }
                result.published_version = Some(result.version + 1);
            }
            ResultOperation::Create { .. } => unreachable!(),
        }
        result.version += 1;
        candidate.results.insert(id.clone(), result);
        Ok(())
    }

    pub(crate) fn validate_results(&self, candidate: &Graph) -> io::Result<()> {
        if candidate.results.len() > 100_000 {
            return Err(invalid("result ledger exceeds 100,000 entries"));
        }
        let mut keys = BTreeSet::new();
        for result in candidate.results.values().filter(|result| !result.deleted) {
            if !candidate.nodes.get(&result.node_id).is_some_and(|node| {
                !node.deleted && node.owner.as_deref() == Some(&result.owner_thread_id)
            }) {
                return Err(invalid(
                    "live result must belong to a live node with the same owner",
                ));
            }
            let key = &result.key;
            if [
                &key.task_scope,
                &key.canonical_source_id,
                &key.source_revision,
                &key.processing_spec_revision,
            ]
            .into_iter()
            .any(|part| part.is_empty() || part.len() > 2048)
                || !keys.insert(key)
            {
                return Err(invalid(
                    "work keys must be complete and unique; query existing work before registering it again",
                ));
            }
            if result.title.trim().is_empty()
                || result.title.chars().count() > 200
                || result.title.contains(['\n', '\r'])
                || result.summary.len() > 4096
                || result.validation.len() > 4096
                || result.sections.len() > 128
                || result.references.len() > 64
            {
                return Err(invalid("result metadata exceeds its bounds"));
            }
            if result.status == Status::Done && !result.sections.values().any(|body| body.bytes > 0)
            {
                return Err(invalid(
                    "completed work requires a saved nonempty body, not just a completion claim",
                ));
            }
            if self.graph.results.get(&result.id) != Some(result) {
                for body in result.sections.values() {
                    self.load_body(body)?;
                }
            }
            if result.published_version.is_some_and(|version| {
                version != result.version && self.published_result(&result.id, version).is_none()
            }) {
                return Err(invalid(
                    "publish must be the final change to a result in its transaction",
                ));
            }
            for reference in &result.references {
                if self.graph.results.get(&result.id) == Some(result) {
                    continue;
                }
                let current = candidate
                    .results
                    .get(&reference.id)
                    .filter(|source| !source.deleted);
                let published_now = current.is_some_and(|source| {
                    source.version == reference.version
                        && source.published_version == Some(reference.version)
                });
                if reference.id == result.id
                    || current.is_none()
                    || (!published_now
                        && self
                            .published_result(&reference.id, reference.version)
                            .is_none())
                {
                    return Err(invalid(
                        "result references must pin an existing published version",
                    ));
                }
            }
        }
        Ok(())
    }

    fn published_result(&self, id: &str, version: u64) -> Option<&WorkResult> {
        let undone: BTreeSet<_> = self
            .graph
            .events
            .iter()
            .filter_map(|event| match event {
                Event::Rewind { undone, .. } => Some(undone.iter()),
                _ => None,
            })
            .flatten()
            .collect();
        self.graph
            .events
            .iter()
            .rev()
            .find_map(|event| match event {
                Event::Edit {
                    id: event_id,
                    result_changes,
                    ..
                } if !undone.contains(event_id) => result_changes
                    .iter()
                    .filter_map(|change| change.after.as_ref())
                    .find(|result| {
                        result.id == id
                            && result.version == version
                            && result.published_version == Some(version)
                            && !result.deleted
                    }),
                _ => None,
            })
    }

    fn visible_result(&self, id: &str, version: Option<u64>) -> io::Result<&WorkResult> {
        let current = self.graph.results.get(id).filter(|result| {
            !result.deleted
                && self
                    .graph
                    .nodes
                    .get(&result.node_id)
                    .is_some_and(|node| !node.deleted)
        });
        if let Some(version) = version {
            current
                .filter(|result| result.version == version)
                .or_else(|| current.and_then(|_| self.published_result(id, version)))
        } else {
            current
        }
        .ok_or_else(|| invalid("visible result version not found"))
    }

    pub fn read_result(&self, id: &str, version: Option<u64>) -> io::Result<Value> {
        let result = self.visible_result(id, version)?;
        let mut value = serde_json::to_value(result)?;
        value["needs_review"] =
            json!(
                result.needs_review
                    || result.references.iter().any(|reference| {
                        self.graph.results.get(&reference.id).is_none_or(|source| {
                            source.deleted || source.version != reference.version
                        }) || self
                            .published_result(&reference.id, reference.version)
                            .is_none()
                    })
            );
        Ok(value)
    }

    pub fn read_section(
        &self,
        id: &str,
        section: &str,
        offset: usize,
        max_bytes: usize,
    ) -> io::Result<Value> {
        self.read_section_at(id, None, section, offset, max_bytes)
    }

    pub fn read_section_at(
        &self,
        id: &str,
        version: Option<u64>,
        section: &str,
        offset: usize,
        max_bytes: usize,
    ) -> io::Result<Value> {
        let result = self.visible_result(id, version)?;
        let body = self.load_body(
            result
                .sections
                .get(section)
                .ok_or_else(|| invalid("section not found"))?,
        )?;
        if offset > body.len() || !body.is_char_boundary(offset) {
            return Err(invalid("invalid section cursor"));
        }
        let mut end = offset
            .saturating_add(max_bytes.clamp(4, 16_384))
            .min(body.len());
        while !body.is_char_boundary(end) {
            end -= 1;
        }
        Ok(
            json!({"result_id":id,"version":result.version,"section_id":section,"text":&body[offset..end],
            "offset":offset,"next_offset":(end < body.len()).then_some(end),"total_bytes":body.len()}),
        )
    }

    pub fn list_results(&self, args: &Value) -> Value {
        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 100) as usize;
        let matches: Vec<_> = self
            .graph
            .results
            .values()
            .filter(|result| {
                !result.deleted
                    && self
                        .graph
                        .nodes
                        .get(&result.node_id)
                        .is_some_and(|node| !node.deleted)
            })
            .filter(|result| {
                args.get("node_id")
                    .and_then(Value::as_str)
                    .is_none_or(|node| node == result.node_id)
            })
            .filter(|result| {
                args.get("source_id")
                    .and_then(Value::as_str)
                    .is_none_or(|source| source == result.key.canonical_source_id)
            })
            .filter(|result| {
                args.get("status").is_none_or(|status| {
                    serde_json::to_value(result.status).ok().as_ref() == Some(status)
                })
            })
            .collect();
        let results: Vec<_> = matches.iter().skip(offset).take(limit).map(|result| json!({
            "id":result.id,"node_id":result.node_id,"title":result.title,"key":result.key,"version":result.version,
            "status":result.status,"published_version":result.published_version,"needs_review":self.read_result(&result.id,None).ok().map(|value|value["needs_review"].clone())
        })).collect();
        json!({"revision":self.graph.revision,"total":matches.len(),"results":results,
            "next_offset":(offset.saturating_add(results.len()) < matches.len()).then_some(offset.saturating_add(results.len()))})
    }

    pub(crate) fn preview_result_rewind(
        &self,
        nodes: &BTreeMap<String, Node>,
        thread: &str,
        preview: &mut RewindPreview,
    ) {
        let mut results = self.graph.results.clone();
        for transaction_id in &preview.transaction_ids {
            let Some(Event::Edit {
                result_changes,
                author,
                ..
            }) = self
                .graph
                .events
                .iter()
                .find(|event| matches!(event, Event::Edit { id, .. } if id == transaction_id))
            else {
                continue;
            };
            for change in result_changes.iter().rev() {
                let Some(current) = results.get(&change.id) else {
                    continue;
                };
                let mut before = serde_json::to_value(&change.before).unwrap();
                let mut after = serde_json::to_value(&change.after).unwrap();
                let mut actual = serde_json::to_value(current).unwrap();
                for value in [&mut before, &mut after, &mut actual] {
                    if let Some(object) = value.as_object_mut() {
                        object.remove("version");
                    }
                }
                let fields: Vec<_> = after
                    .as_object()
                    .into_iter()
                    .flat_map(|object| object.keys())
                    .filter(|field| before.get(*field) != after.get(*field))
                    .cloned()
                    .collect();
                let mut impact = Impact {
                    node_id: format!("result:{}", change.id),
                    title: current.title.clone(),
                    parent: Some(current.node_id.clone()),
                    status: current.status,
                    reason: "result changed in a turn being removed".into(),
                    author: author.clone(),
                    fields: fields.clone(),
                };
                preview.direct.push(impact.clone());
                if self.protected_nodes().contains(&current.node_id) {
                    impact.reason =
                        "result belongs to an active assignment or its protected inputs".into();
                    preview.protected.push(impact.clone());
                }
                if current.owner_thread_id != thread
                    || fields
                        .iter()
                        .any(|field| after.get(field) != actual.get(field))
                {
                    impact.reason = "result ownership changed or a later edit overlaps".into();
                    preview.conflicts.push(impact);
                    continue;
                }
                let mut restored = current.clone();
                if change.before.is_none() {
                    restored.deleted = true;
                } else {
                    let mut value = serde_json::to_value(current).unwrap();
                    for field in fields {
                        value[&field] = before[&field].clone();
                    }
                    restored = serde_json::from_value(value).unwrap();
                }
                restored.version = current.version + 1;
                results.insert(change.id.clone(), restored);
            }
        }
        for result in results.values().filter(|result| !result.deleted) {
            if !nodes.get(&result.node_id).is_some_and(|node| !node.deleted) {
                preview.conflicts.push(Impact {
                    node_id: format!("result:{}", result.id),
                    title: result.title.clone(),
                    parent: Some(result.node_id.clone()),
                    status: result.status,
                    reason: "node would be removed but later result work is retained".into(),
                    author: result.owner_thread_id.clone(),
                    fields: vec!["node_id".into()],
                });
            }
        }
        preview.result_changes = result_diff(&self.graph.results, &results);
    }
}

pub(crate) fn result_diff(
    before: &BTreeMap<String, WorkResult>,
    after: &BTreeMap<String, WorkResult>,
) -> Vec<ResultChange> {
    let ids: BTreeSet<_> = before.keys().chain(after.keys()).collect();
    ids.into_iter()
        .filter(|id| before.get(*id) != after.get(*id))
        .map(|id| ResultChange {
            id: id.clone(),
            before: before.get(id).cloned(),
            after: after.get(id).cloned(),
        })
        .collect()
}
