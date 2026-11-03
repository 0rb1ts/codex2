use serde::Deserialize;
use serde::Serialize;
use std::io::BufRead;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;
use std::path::Path;

const MAX_USAGE_SCAN_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsage {
    total: UsageBreakdown,
    last: UsageBreakdown,
    model_context_window: Option<i64>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageBreakdown {
    total_tokens: i64,
    input_tokens: i64,
    output_tokens: i64,
    cached_input_tokens: Option<i64>,
    reasoning_output_tokens: Option<i64>,
}

fn breakdown(value: &serde_json::Value) -> Option<UsageBreakdown> {
    Some(UsageBreakdown {
        total_tokens: value.get("total_tokens")?.as_i64()?,
        input_tokens: value.get("input_tokens")?.as_i64()?,
        output_tokens: value.get("output_tokens")?.as_i64()?,
        cached_input_tokens: value
            .get("cached_input_tokens")
            .and_then(|value| value.as_i64()),
        reasoning_output_tokens: value
            .get("reasoning_output_tokens")
            .and_then(|value| value.as_i64()),
    })
}

fn token_count(value: &serde_json::Value) -> Option<TokenUsage> {
    let info = value.get("payload")?.get("info")?;
    Some(TokenUsage {
        total: breakdown(info.get("total_token_usage")?)?,
        last: breakdown(info.get("last_token_usage")?)?,
        model_context_window: info
            .get("model_context_window")
            .and_then(|value| value.as_i64()),
    })
}

fn record_usage(value: &serde_json::Value) -> Option<TokenUsage> {
    Some(TokenUsage {
        total: breakdown(value.get("thread_token_usage")?)?,
        last: breakdown(value.get("usage")?)?,
        model_context_window: None,
    })
}

pub(crate) fn read_saved_usage(
    codex_home: &Path,
    path: &Path,
    thread_id: &str,
) -> Result<Option<TokenUsage>, String> {
    let home = codex_home
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let path = path.canonicalize().map_err(|error| error.to_string())?;
    if path
        .extension()
        .is_none_or(|extension| extension != "jsonl")
        || !(path.starts_with(home.join("sessions"))
            || path.starts_with(home.join("archived_sessions")))
    {
        return Err("Usage is available only for local Session rollout files".into());
    }
    let mut file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    if !file
        .metadata()
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("Invalid Session rollout".into());
    }
    let mut header = String::new();
    std::io::BufReader::new((&mut file).take(64 * 1024))
        .read_line(&mut header)
        .map_err(|error| error.to_string())?;
    let header: serde_json::Value =
        serde_json::from_str(&header).map_err(|error| error.to_string())?;
    if header["type"] != "session_meta" || header["payload"]["id"].as_str() != Some(thread_id) {
        return Err("Session rollout identity does not match".into());
    }
    let length = file.metadata().map_err(|error| error.to_string())?.len();
    let start = length.saturating_sub(MAX_USAGE_SCAN_BYTES);
    file.seek(SeekFrom::Start(start))
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    file.take(MAX_USAGE_SCAN_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    let lines = if start > 0 {
        bytes
            .splitn(2, |byte| *byte == b'\n')
            .nth(1)
            .unwrap_or_default()
    } else {
        bytes.as_slice()
    };
    let mut latest_record: Option<TokenUsage> = None;
    for line in lines.rsplit(|byte| *byte == b'\n') {
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(line) else {
            continue;
        };
        match (value["type"].as_str(), value["payload"]["type"].as_str()) {
            (Some("event_msg"), Some("thread_rolled_back")) => break,
            (Some("event_msg"), Some("token_count")) => {
                if let Some(saved) = token_count(&value) {
                    return Ok(Some(match latest_record {
                        Some(mut record) => {
                            record.model_context_window = saved.model_context_window;
                            record
                        }
                        None => saved,
                    }));
                }
            }
            (Some("token_usage_record"), _) if latest_record.is_none() => {
                latest_record = record_usage(&value["payload"]);
            }
            (Some("compacted"), _) if latest_record.is_none() => {
                latest_record = record_usage(&value["payload"]["latest_token_usage_record"]);
            }
            _ => {}
        }
    }
    Ok(latest_record)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_usage_validates_identity_and_ignores_partial_tail() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home =
            std::env::temp_dir().join(format!("codex-web-usage-{}-{nonce}", std::process::id()));
        std::fs::create_dir_all(home.join("sessions")).unwrap();
        let path = home.join("sessions/thread.jsonl");
        let usage =
            serde_json::json!({"total_tokens": 150, "input_tokens": 120, "output_tokens": 30});
        let lines = [
            serde_json::json!({"type": "session_meta", "payload": {"id": "thread"}}).to_string(),
            serde_json::json!({"type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": usage, "last_token_usage": usage, "model_context_window": 200000}}}).to_string(),
            "{\"partial".into(),
        ];
        std::fs::write(&path, lines.join("\n")).unwrap();
        let restored = read_saved_usage(&home, &path, "thread").unwrap().unwrap();
        assert_eq!(restored.total.total_tokens, 150);
        assert_eq!(restored.model_context_window, Some(200000));
        assert!(read_saved_usage(&home, &path, "other").is_err());
        let outside = home.join("outside.jsonl");
        std::fs::copy(&path, &outside).unwrap();
        assert!(read_saved_usage(&home, &outside, "thread").is_err());
        std::fs::remove_dir_all(home).unwrap();
    }
}
