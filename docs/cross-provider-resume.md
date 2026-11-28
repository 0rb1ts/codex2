# Cross-provider resume

Codex2 does not require a saved thread's provider ID to match the current default provider.

- A cold `thread/resume` uses the current effective provider, or an explicit `modelProvider` / `config.model_provider` override. The original provider no longer needs to exist.
- When the provider changes, historical model, effort, service tier and reasoning-summary defaults do not replace the new provider's settings. Conversation history, permissions, working directory and other session state remain intact.
- A loaded thread retains its existing connection. Changing global defaults does not interrupt active work or silently redirect its next tool step. Restarting the Codex2 backend, or unloading and resuming an idle thread, applies current defaults. Resume responses report the effective provider.
- Existing supported resume overrides can reload an idle unsubscribed thread; they are not forced onto a thread another client is using.
- Web session lists, pagination, project restoration and project deletion selection explicitly include all providers. TUI resume already searches across providers.
- Managed organization requirements, permission checks and invalid configuration errors still apply. An explicitly requested missing provider still fails normally.

This relaxes admission, not provider protocol compatibility. Encrypted reasoning, opaque compaction checkpoints, remote file IDs or provider-specific tool declarations may still be rejected by a different service. History is not deleted or rewritten to remove such items; a later model request may require a compatible provider or a separately prepared plaintext context.
