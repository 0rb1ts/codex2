use crate::Error;
use crate::Store;
use crate::model::new_id;
use crate::runtime::Attempt;
use crate::runtime::descendants;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeSet;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn receipt(attempt: &Attempt) -> Value {
    json!({"attempt_id":attempt.id,"thread_id":attempt.thread_id,"mode":attempt.conversation.as_ref().map(|conversation|&conversation["mode"]),
        "delivery":if attempt.status=="queued" || attempt.status=="starting" {"queued"}else if attempt.turn_id.is_some(){"accepted"}else{"not_delivered"},"error":attempt.error,
        "turnId":attempt.turn_id,"status":attempt.status,"node_id":attempt.node_id,
        "answer":attempt.conversation.as_ref().map(|conversation|&conversation["answer"]),"answer_truncated":attempt.conversation.as_ref().map(|conversation|&conversation["answer_truncated"]),
        "client_id":attempt.conversation.as_ref().map(|conversation|&conversation["client_id"])})
}

impl Store {
    pub async fn node_message_result(&self, run_id: &str, node_id: &str) -> Result<Value, Error> {
        let run = self.run(run_id).await?;
        Ok(run
            .attempts
            .iter()
            .rev()
            .find(|attempt| attempt.node_id == node_id && attempt.conversation.is_some())
            .map(receipt)
            .unwrap_or_else(|| json!({"message":null})))
    }

    pub async fn conversation_answer(
        &self,
        run_id: &str,
        attempt_id: &str,
        answer: &str,
    ) -> Result<(), Error> {
        self.change_run(run_id, "host", "worker_answer", |run| {
            let conversation = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .and_then(|attempt| attempt.conversation.as_mut())
                .ok_or_else(|| Error::invalid("Followup not found"))?;
            conversation["answer"] = json!(&answer[..answer.floor_char_boundary(8000)]);
            conversation["answer_truncated"] = json!(answer.len() > 8000);
            Ok(())
        })
        .await
    }

    pub async fn supervisor_answer_delivered(
        &self,
        run_id: &str,
        attempt_id: &str,
    ) -> Result<(), Error> {
        self.change_run(run_id, "host", "worker_answer_delivered", |run| {
            let conversation = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .and_then(|attempt| attempt.conversation.as_mut())
                .ok_or_else(|| Error::invalid("Followup not found"))?;
            conversation["supervisor_delivered"] = json!(true);
            Ok(())
        })
        .await
    }
    pub async fn message_receipt(&self, run_id: &str, client_id: &str) -> Result<Value, Error> {
        let run = self.run(run_id).await?;
        for attempt in &run.attempts {
            if attempt
                .conversation
                .as_ref()
                .is_some_and(|conversation| conversation["client_id"] == client_id)
            {
                return Ok(receipt(attempt));
            }
            if let Some(message) = attempt
                .interventions
                .iter()
                .find(|message| message["client_id"] == client_id)
            {
                return Ok(
                    json!({"attempt_id":attempt.id,"thread_id":attempt.thread_id,"mode":"steer","delivery":message["delivery"],"turnId":attempt.turn_id,"client_id":client_id,"error":message["reason"]}),
                );
            }
        }
        Err(Error::invalid("Message receipt not found"))
    }

    pub async fn stop_conversation(
        &self,
        run_id: &str,
        attempt_id: &str,
        actor: &str,
    ) -> Result<Value, Error> {
        self.change_run(run_id, actor, "conversation_stop", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if !["queued", "starting", "running"].contains(&attempt.status.as_str()) {
                return Err(Error::invalid(
                    "The selected conversation is no longer running",
                ));
            }
            if attempt.status == "queued" {
                attempt.status = "stopped".into();
                attempt.completed_at = Some(now());
            } else {
                attempt.status = "cancel_requested".into();
            }
            if !attempt
                .conversation
                .as_ref()
                .is_some_and(|conversation| conversation["mode"] == "question")
            {
                if let Some(state) = run.nodes.get_mut(&attempt.node_id) {
                    state.status = "blocked".into();
                    state.message = "The worker conversation was stopped".into();
                }
                run.status = "paused".into();
                run.reason = "node_stopped".into();
            }
            Ok(json!({"stop_requested":true}))
        })
        .await
    }

    pub async fn conversation_restored(&self, run_id: &str, attempt_id: &str) -> Result<(), Error> {
        self.change_run(run_id, "host", "conversation_permissions_restored", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if let Some(conversation) = attempt.conversation.as_mut() {
                conversation["restored"] = json!(true);
            }
            Ok(())
        })
        .await
    }
    pub async fn message_node(
        &self,
        run_id: &str,
        node_id: &str,
        thread_id: Option<&str>,
        mode: &str,
        input: Value,
        client_id: &str,
        actor: &str,
    ) -> Result<Value, Error> {
        if !["auto", "question", "continue"].contains(&mode)
            || client_id.is_empty()
            || client_id.len() > 128
        {
            return Err(Error::invalid(
                "Use question or continue and a client message ID",
            ));
        }
        let parts = input
            .as_array()
            .ok_or_else(|| Error::invalid("input must be an array"))?;
        if parts.is_empty()
            || parts.len() > 20
            || input.to_string().len() > 1024 * 1024
            || parts.iter().any(|part| {
                !["text", "image"].contains(&part["type"].as_str().unwrap_or_default())
                    || part["type"] == "text" && part["text"].as_str().is_none()
                    || part["type"] == "image" && part["url"].as_str().is_none()
            })
        {
            return Err(Error::invalid(
                "Provide text or image input within the 1 MiB workflow message limit",
            ));
        }
        if !parts.iter().any(|part| {
            part["type"] == "image"
                || part["text"]
                    .as_str()
                    .is_some_and(|text| !text.trim().is_empty())
        }) {
            return Err(Error::invalid("Message is empty"));
        }
        self.change_run(run_id,actor,"node_message",|run|{
            for attempt in &run.attempts {
                if let Some(conversation)=attempt.conversation.as_ref()
                    && conversation["client_id"]==client_id {
                    if conversation["input"]!=input || conversation["actor"]!=actor || attempt.node_id!=node_id {return Err(Error::invalid("Client message ID was already used for different input"));}
                    return Ok(receipt(attempt));
                }
                if let Some(message)=attempt.interventions.iter().find(|message|message["client_id"]==client_id) {
                    if message["input"]!=input || message["actor"]!=actor || attempt.node_id!=node_id {return Err(Error::invalid("Client message ID was already used for different input"));}
                    return Ok(json!({"attempt_id":attempt.id,"thread_id":attempt.thread_id,"mode":"steer","delivery":message["delivery"],"turnId":attempt.turn_id,"client_id":client_id}));
                }
            }
            if run.node(node_id).is_none_or(|node|node["kind"]!="task") {return Err(Error::invalid("Choose an executed task node"));}
            let current_id=run.nodes.get(node_id).and_then(|state|state.attempt_id.as_deref());
            let source=if let Some(thread_id)=thread_id {
                run.attempts.iter().rev().find(|attempt|attempt.node_id==node_id && attempt.thread_id==thread_id)
            }else{
                current_id.and_then(|id|run.attempt(id))
            }.cloned().ok_or_else(||Error::invalid("This node has no saved worker conversation"))?;
            if let Some(active)=run.attempts.iter_mut().rev().find(|attempt|attempt.thread_id==source.thread_id && ["queued","starting","running","cancel_requested","recovery_required"].contains(&attempt.status.as_str())) {
                if active.status!="running" {return Err(Error::invalid("Wait for the pending worker message or resolve the interrupted attempt before sending again"));}
                let question=active.conversation.as_ref().is_some_and(|conversation|conversation["mode"]=="question");
                if active.interventions.len()>=100 {return Err(Error::invalid("Intervention limit reached for this turn"));}
                if mode=="auto" || mode=="question" && question {
                    active.interventions.push(json!({"id":new_id("i"),"client_id":client_id,"input":input,"text":parts.iter().filter_map(|part|part["text"].as_str()).collect::<Vec<_>>().join("\n"),"actor":actor,"delivery":"queued","at":now()}));
                    return Ok(json!({"attempt_id":active.id,"thread_id":active.thread_id,"mode":"steer","delivery":"queued","turnId":active.turn_id,"client_id":client_id}));
                }
            }
            if run.total_tokens>=run.policy.token_budget {return Err(Error::invalid("This run's worker token budget has been exhausted"));}
            if run.attempts.iter().filter(|attempt|attempt.conversation.is_some()).count()>=100 {return Err(Error::invalid("Conversation followup limit reached for this run"));}
            let mode=if mode=="auto" {"question"}else{mode};
            let mut affected=BTreeSet::new();
            if mode=="continue" {
                if source.conversation.as_ref().is_some_and(|conversation|conversation["mode"]=="question") {
                    if run.nodes.get(node_id).and_then(|state|state.attempt_id.as_deref()).and_then(|id|run.attempt(id)).is_none_or(|attempt|attempt.thread_id!=source.thread_id) {
                        return Err(Error::new("stale_attempt","This is an older worker; continue work in the node's current conversation"));
                    }
                }else if current_id!=Some(source.id.as_str()) {return Err(Error::new("stale_attempt","This is an older worker; continue work in the node's current conversation"));}
                if run.attempts.iter().any(|attempt|attempt.status=="recovery_required") {return Err(Error::invalid("Resolve uncertain worker effects before continuing work"));}
                affected=descendants(&run.plan,&BTreeSet::from([node_id.into()]));
                run.invalidate(&affected);
                run.status="running".into();run.reason.clear();
            }
            let attempt=Attempt {
                id:new_id("a"),node_id:node_id.into(),thread_id:source.thread_id.clone(),turn_id:None,input_key:run.input_key(node_id),
                status:"queued".into(),report:None,error:String::new(),started_at:now(),completed_at:None,tokens:0,interventions:vec![],workspace_path:source.workspace_path,
                conversation:Some(json!({"mode":mode,"source_attempt_id":source.id,"input":input,"client_id":client_id,"actor":actor,"affected_nodes":affected})),
            };
            if mode=="continue" {
                let state=run.nodes.get_mut(node_id).ok_or_else(||Error::invalid("Node not found"))?;
                state.status="queued".into();state.attempt_id=Some(attempt.id.clone());
            }
            let result=receipt(&attempt);
            run.attempts.push(attempt);
            Ok(result)
        }).await.map_err(|error|if error.message.contains("UNIQUE constraint failed: workflow_runs.blueprint_id") {Error::invalid("A newer run is active for this blueprint; continue work in that run")}else{error})
    }

    pub async fn claim_conversation(
        &self,
        run_id: &str,
        attempt_id: &str,
    ) -> Result<Option<Attempt>, Error> {
        self.change_run(run_id, "host", "conversation_claimed", |run| {
            let Some(index) = run.attempts.iter().position(|attempt| {
                attempt.id == attempt_id
                    && attempt.status == "queued"
                    && attempt.conversation.is_some()
            }) else {
                return Ok(None);
            };
            let candidate = &run.attempts[index];
            let question = candidate
                .conversation
                .as_ref()
                .is_some_and(|conversation| conversation["mode"] == "question");
            if run
                .attempts
                .iter()
                .filter(|attempt| {
                    [
                        "starting",
                        "running",
                        "cancel_requested",
                        "recovery_required",
                    ]
                    .contains(&attempt.status.as_str())
                })
                .count()
                >= run.policy.max_parallel
                || run.attempts.iter().any(|other| {
                    other.id != candidate.id
                        && [
                            "starting",
                            "running",
                            "cancel_requested",
                            "recovery_required",
                        ]
                        .contains(&other.status.as_str())
                        && (other.thread_id == candidate.thread_id
                            || !question
                                && run.conflicts(
                                    run.node(&candidate.node_id).unwrap_or(&Value::Null),
                                    other,
                                ))
                })
            {
                return Ok(None);
            }
            run.attempts[index].status = "starting".into();
            Ok(Some(run.attempts[index].clone()))
        })
        .await
    }

    pub async fn conversation_settings(
        &self,
        run_id: &str,
        attempt_id: &str,
        settings: Value,
        token_baseline: i64,
    ) -> Result<(), Error> {
        self.change_run(run_id, "host", "conversation_prepared", |run| {
            let attempt = run
                .attempts
                .iter_mut()
                .find(|attempt| attempt.id == attempt_id)
                .ok_or_else(|| Error::invalid("Attempt not found"))?;
            if attempt.status != "starting" {
                return Err(Error::new(
                    "stale_attempt",
                    "The followup was stopped before delivery",
                ));
            }
            let conversation = attempt
                .conversation
                .as_mut()
                .ok_or_else(|| Error::invalid("Not a followup"))?;
            conversation["restore_settings"] = settings;
            conversation["token_baseline"] = json!(token_baseline);
            Ok(())
        })
        .await
    }
}
