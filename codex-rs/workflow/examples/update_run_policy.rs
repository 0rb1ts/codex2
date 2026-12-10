use codex_workflow::Store;
use serde_json::json;
use std::path::PathBuf;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut arguments = std::env::args().skip(1);
    let home = PathBuf::from(arguments.next().ok_or("home is required")?);
    let id = arguments.next().ok_or("run id is required")?;
    let policy: serde_json::Value =
        serde_json::from_str(&arguments.next().ok_or("policy JSON is required")?)?;
    if arguments.next().is_some() {
        return Err("unexpected argument".into());
    }
    let response = Store::open(&home)
        .await?
        .handle(json!({"action":"run_policy","id":id,"policy":policy}))
        .await?;
    println!("{}", serde_json::to_string(&response)?);
    Ok(())
}
