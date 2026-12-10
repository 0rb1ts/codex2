import hashlib
import json
from pathlib import Path


class ProgressGuard:
    def __init__(self, home, soft_tokens=1000000, soft_calls=40, hard_tokens=2000000, hard_calls=80):
        self.home = Path(home)
        self.soft_tokens = soft_tokens
        self.soft_calls = soft_calls
        self.hard_tokens = hard_tokens
        self.hard_calls = hard_calls
        self.threads = {}
        self.offsets = {}

    def source_signature(self, workspace, outputs=None):
        workspace = Path(workspace).resolve()
        roots = [workspace / output for output in outputs] if outputs else [workspace]
        files = set()
        for root in roots:
            candidates = root.rglob('*.py') if root.is_dir() else [root]
            for candidate in candidates:
                if not candidate.is_file() or candidate.suffix != '.py':
                    continue
                resolved = candidate.resolve()
                if not resolved.is_relative_to(workspace):
                    raise ValueError('Progress outputs must stay inside the workspace')
                relative = resolved.relative_to(workspace)
                if any(part in ['vendor', '.bench-tmp', '__pycache__', '.git'] for part in relative.parts):
                    continue
                files.add(resolved)
        signature = []
        for source in sorted(files):
            signature.append((str(source.relative_to(workspace)), hashlib.sha256(source.read_bytes()).hexdigest()))
        return tuple(signature)

    def observe(self, thread_id, workspace, outputs=None, thread_ids=None):
        state = self.threads.setdefault(thread_id, {'tokens': 0, 'calls': set(), 'responses': set(), 'base_tokens': 0, 'base_calls': 0, 'warned': False, 'stopped': False})
        members = set(thread_ids or [thread_id])
        for rollout in (self.home / 'sessions').rglob('*.jsonl'):
            if not any(rollout.name.endswith(identity + '.jsonl') for identity in members):
                continue
            with rollout.open('rb') as stream:
                stream.seek(self.offsets.get(rollout, 0))
                while True:
                    position = stream.tell()
                    line = stream.readline()
                    if not line.endswith(b'\n'):
                        self.offsets[rollout] = position
                        break
                    record = json.loads(line)
                    payload = record.get('payload', {})
                    if record['type'] == 'token_usage_record' and payload.get('thread_id', thread_id) in members and payload['response_id'] not in state['responses']:
                        state['responses'].add(payload['response_id'])
                        state['tokens'] += payload['usage']['total_tokens']
                    if record['type'] == 'response_item' and payload.get('type') in ['function_call', 'custom_tool_call']:
                        state['calls'].add(payload.get('call_id', payload.get('id')))
        signature = self.source_signature(workspace, outputs)
        if 'signature' in state and signature != state['signature']:
            state['base_tokens'] = state['tokens']
            state['base_calls'] = len(state['calls'])
        state['signature'] = signature
        tokens = state['tokens'] - state['base_tokens']
        calls = len(state['calls']) - state['base_calls']
        action = None
        soft_limit = (tokens >= self.soft_tokens and calls >= min(self.soft_calls, 8)) or (calls >= self.soft_calls and tokens >= min(self.soft_tokens, 250000))
        hard_limit = (tokens >= self.hard_tokens and calls >= min(self.hard_calls, 16)) or (calls >= self.hard_calls and tokens >= min(self.hard_tokens, 500000))
        if not state['stopped']:
            if state['warned'] and hard_limit:
                action = 'stop'
            elif not state['warned'] and soft_limit:
                action = 'warn'
        return {'thread_id': thread_id, 'action': action, 'tokens_since_code_change': tokens, 'calls_since_code_change': calls, 'total_tokens': state['tokens']}

    def acknowledge(self, thread_id, action):
        self.threads[thread_id]['warned' if action == 'warn' else 'stopped'] = True
