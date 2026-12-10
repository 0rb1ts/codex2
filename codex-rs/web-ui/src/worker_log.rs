use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::Read;
use std::io::Seek;
use std::path::Path;

const MAX_LOG_BYTES: u64 = 8 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES: usize = 4096;
const MAX_CANDIDATES: usize = 512;

#[derive(Serialize)]
pub(crate) struct WorkerLog {
    pub path: String,
    pub log: String,
    pub truncated: bool,
}

pub(crate) fn read_worker_log(
    directory: &Path,
    thread_id: &str,
) -> Result<Option<WorkerLog>, String> {
    if thread_id.is_empty()
        || thread_id.len() > 128
        || !thread_id
            .bytes()
            .all(|character| character.is_ascii_alphanumeric() || b"-_".contains(&character))
    {
        return Err("Invalid worker thread ID".to_string());
    }
    let entries = std::fs::read_dir(directory).map_err(|error| error.to_string())?;
    let mut candidates = Vec::new();
    for entry in entries.take(MAX_DIRECTORY_ENTRIES).flatten() {
        if candidates.len() >= MAX_CANDIDATES {
            break;
        }
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|extension| extension == "jsonl")
            && entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            candidates.push(path);
        }
    }
    candidates.sort_unstable();
    for path in candidates {
        let Ok(mut file) = File::open(&path) else {
            continue;
        };
        let mut prefix = Vec::new();
        if Read::by_ref(&mut file)
            .take(4096)
            .read_to_end(&mut prefix)
            .is_err()
        {
            continue;
        }
        let first_line = prefix
            .split(|byte| *byte == b'\n')
            .next()
            .unwrap_or_default();
        let Ok(header) = serde_json::from_slice::<Value>(first_line) else {
            continue;
        };
        if header["type"] != "thread.started" || header["thread_id"] != thread_id {
            continue;
        }
        let mut content = Vec::new();
        file.rewind().map_err(|error| error.to_string())?;
        file.take(MAX_LOG_BYTES + 1)
            .read_to_end(&mut content)
            .map_err(|error| error.to_string())?;
        let truncated = content.len() > MAX_LOG_BYTES as usize;
        content.truncate(MAX_LOG_BYTES as usize);
        return Ok(Some(WorkerLog {
            path: path.to_string_lossy().into_owned(),
            log: String::from_utf8_lossy(&content).into_owned(),
            truncated,
        }));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::read_worker_log;

    #[test]
    fn reads_only_jsonl_logs_with_an_exact_worker_header() {
        let directory = std::env::temp_dir().join(format!(
            "codex2-worker-log-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir(&directory).expect("create test directory");
        std::fs::write(
            directory.join("unrelated.jsonl"),
            "{\"type\":\"thread.started\",\"thread_id\":\"other-worker\"}\nsecret",
        )
        .expect("write unrelated log");
        let content = "{\"type\":\"thread.started\",\"thread_id\":\"test-worker\"}\n{\"type\":\"turn.completed\"}\n";
        std::fs::write(directory.join("worker.jsonl"), content).expect("write worker log");
        let result = read_worker_log(&directory, "test-worker")
            .expect("read worker log")
            .expect("matching log");
        assert_eq!(result.log, content);
        assert!(!result.truncated);
        assert!(result.path.ends_with("worker.jsonl"));
        assert!(
            read_worker_log(&directory, "missing-worker")
                .expect("read missing worker")
                .is_none()
        );
        assert!(read_worker_log(&directory, "../worker").is_err());
        std::fs::remove_dir_all(directory).expect("remove test directory");
    }
}
