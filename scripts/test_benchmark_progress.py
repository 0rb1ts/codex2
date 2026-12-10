import json
from pathlib import Path
import tempfile
import unittest

from benchmark_complex import validate_output_declarations
from benchmark_progress import ProgressGuard


class ProgressGuardTests(unittest.TestCase):
    def records(self, path, start, count):
        with path.open('a') as stream:
            for index in range(start, start + count):
                stream.write(json.dumps({'type': 'token_usage_record', 'payload': {'response_id': str(index), 'usage': {'total_tokens': 10}}}) + '\n')
                stream.write(json.dumps({'type': 'response_item', 'payload': {'type': 'function_call', 'call_id': str(index)}}) + '\n')

    def test_stagnation_warns_once_then_stops_and_deduplicates_rollout_reads(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'home/sessions').mkdir(parents=True)
            workspace = root / 'workspace'
            workspace.mkdir()
            (workspace / 'source.py').write_text('value = 0\n')
            rollout = root / 'home/sessions/thread.jsonl'
            guard = ProgressGuard(root / 'home', soft_tokens=20, soft_calls=2, hard_tokens=40, hard_calls=4)
            guard.observe('thread', workspace)
            self.records(rollout, 0, 2)
            self.assertEqual(guard.observe('thread', workspace)['action'], 'warn')
            guard.acknowledge('thread', 'warn')
            self.assertIsNone(guard.observe('thread', workspace)['action'])
            self.records(rollout, 2, 2)
            observation = guard.observe('thread', workspace)
            self.assertEqual(observation['action'], 'stop')
            self.assertEqual(observation['total_tokens'], 40)
            guard.acknowledge('thread', 'stop')
            self.assertIsNone(guard.observe('thread', workspace)['action'])

    def test_real_source_progress_resets_stagnation_but_unrelated_edits_do_not(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'home/sessions').mkdir(parents=True)
            workspace = root / 'workspace'
            workspace.mkdir()
            source = workspace / 'owned.py'
            source.write_text('value = 0\n')
            rollout = root / 'home/sessions/thread.jsonl'
            guard = ProgressGuard(root / 'home', soft_tokens=20, soft_calls=2, hard_tokens=40, hard_calls=4)
            guard.observe('thread', workspace, ['owned.py'])
            self.records(rollout, 0, 2)
            source.write_text('value = 1\n')
            self.assertIsNone(guard.observe('thread', workspace, ['owned.py'])['action'])
            self.records(rollout, 2, 2)
            (workspace / 'unrelated.py').write_text('other = 1\n')
            self.assertEqual(guard.observe('thread', workspace, ['owned.py'])['action'], 'warn')

    def test_prose_checkpoints_do_not_count_as_implementation_progress(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'home/sessions').mkdir(parents=True)
            workspace = root / 'workspace'
            (workspace / '.bench-tmp').mkdir(parents=True)
            rollout = root / 'home/sessions/thread.jsonl'
            guard = ProgressGuard(root / 'home', soft_tokens=20, soft_calls=2)
            guard.observe('thread', workspace)
            self.records(rollout, 0, 2)
            (workspace / '.bench-tmp/progress.md').write_text('Still thinking\n')
            self.assertEqual(guard.observe('thread', workspace)['action'], 'warn')

    def test_plan_requires_actual_machine_readable_safe_outputs(self):
        blueprint = {'nodes': [{'id': 'worker', 'kind': 'task', 'goal': 'Outputs: source.py', 'agent': {}}]}
        self.assertTrue(validate_output_declarations(blueprint))
        blueprint['nodes'][0]['agent']['outputs'] = ['source.py', 'tests/test_worker.py']
        self.assertEqual(validate_output_declarations(blueprint), [])
        blueprint['nodes'][0]['agent']['outputs'] = ['../other.py']
        self.assertTrue(validate_output_declarations(blueprint))

    def test_shared_output_files_require_real_dependencies(self):
        blueprint = {'nodes': [{'id': identity, 'kind': 'task', 'agent': {'outputs': ['source.py']}} for identity in ['first', 'second']]}
        self.assertTrue(validate_output_declarations(blueprint))
        blueprint['edges'] = [{'from': 'first', 'to': 'second'}]
        self.assertEqual(validate_output_declarations(blueprint), [])


if __name__ == '__main__':
    unittest.main()
