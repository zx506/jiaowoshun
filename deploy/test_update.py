import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from . import update


class Deployment(unittest.TestCase):
    def test_only_tested_main_and_rollback(self):
        sha = 'a' * 40
        run = dict(id=1, run_attempt=1, status='completed', head_repository={'id': 1510978705},
                   head_branch='main', event='push', head_sha=sha, conclusion='failure')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            current = root / 'current'
            previous = root / 'releases' / 'old'
            previous.mkdir(parents=True)
            current.symlink_to(previous)
            release = previous.parent / sha
            release.mkdir()
            response = {'workflow_runs': [run], 'object': {'sha': 'b' * 40}}
            with patch.object(update, 'ROOT', root), patch.object(update, 'github', return_value=response), \
                    patch.object(update.subprocess, 'run') as restart, patch.object(update, 'healthy', return_value=False) as health:
                update.update()
                run['conclusion'] = 'success'
                update.update()
                restart.assert_not_called()
                response['object']['sha'] = sha
                with self.assertRaises(RuntimeError):
                    update.update()
                self.assertEqual(current.resolve(), previous)
                update.update()
                self.assertEqual(restart.call_count, 2)
                run['run_attempt'] += 1
                health.return_value = True
                update.update()
                update.update()
                self.assertEqual(current.resolve(), release)
                self.assertEqual(restart.call_count, 3)
