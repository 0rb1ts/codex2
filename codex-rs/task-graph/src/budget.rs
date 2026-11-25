use serde_json::Value;
use serde_json::json;

pub fn bounded_response(mut value: Value, offset: usize, max_bytes: usize) -> Value {
    let budget = max_bytes.clamp(1024, 32_768);
    for key in ["nodes", "results", "changed"] {
        let original = value
            .get(key)
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or(0);
        let mut removed = 0;
        while serde_json::to_vec(&value).is_ok_and(|bytes| bytes.len() > budget.saturating_sub(256))
        {
            let Some(items) = value.get_mut(key).and_then(Value::as_array_mut) else {
                break;
            };
            if items.len() <= 1 {
                break;
            }
            items.pop();
            removed += 1;
        }
        if removed > 0 {
            value["next_offset"] = json!(offset.saturating_add(original - removed));
            if value.get("omitted_nodes").is_some() {
                value["omitted_nodes"] =
                    json!(value["omitted_nodes"].as_u64().unwrap_or(0) + removed as u64);
            }
            value["budget_omitted_items"] = json!(removed);
        }
    }
    let mut omitted = Vec::new();
    for field in ["details", "result", "summary", "validation", "next_step"] {
        if serde_json::to_vec(&value).is_ok_and(|bytes| bytes.len() <= budget.saturating_sub(256)) {
            break;
        }
        if let Some(object) = value.as_object_mut() {
            if object.remove(field).is_some() {
                omitted.push(field);
            }
        }
    }
    if !omitted.is_empty() {
        value["omitted_fields"] = json!(omitted);
    }
    value["response_budget_bytes"] = json!(budget);
    if serde_json::to_vec(&value).is_ok_and(|bytes| bytes.len() <= budget) {
        return value;
    }
    json!({"error":"response_budget_exceeded","response_budget_bytes":budget,
        "id":value.get("id"),"result_id":value.get("result_id"),
        "retry":"Reduce limit/max_bytes, or read a node text field or one result section with offset pagination. No partial JSON was returned."})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pagination_advances_by_rendered_items_and_never_breaks_json() {
        let value = json!({"nodes":(0..100).map(|index|json!({"id":index,"title":"x".repeat(100)})).collect::<Vec<_>>(),"next_offset":100});
        let bounded = bounded_response(value, 20, 2048);
        assert!(serde_json::to_vec(&bounded).unwrap().len() <= 2048);
        assert_eq!(
            bounded["next_offset"],
            20 + bounded["nodes"].as_array().unwrap().len()
        );
        assert!(bounded["budget_omitted_items"].as_u64().unwrap() > 0);
    }

    #[test]
    fn oversized_details_are_explicitly_omitted_not_silently_truncated() {
        let value = json!({"id":"a","details":"x".repeat(16_384),"version":3});
        let bounded = bounded_response(value, 0, 2048);
        assert_eq!(bounded["omitted_fields"], json!(["details"]));
        assert_eq!(bounded["version"], 3);
        let bounded = bounded_response(json!({"text":"x".repeat(16_384)}), 0, 2048);
        assert_eq!(bounded["error"], "response_budget_exceeded");
    }
}
