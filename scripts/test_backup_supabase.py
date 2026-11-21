import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('nvzn_backup', Path(__file__).with_name('backup-supabase.py'))
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class BackupSafetyTests(unittest.TestCase):
    def args(self, output):
        return argparse.Namespace(output=output, host='example.test', port=5432, user='postgres.fixture')

    def test_exports_are_readonly_credentials_are_not_arguments_and_tampering_is_detected(self):
        calls = []
        def fake_run(command, **kwargs):
            calls.append((command, dict(kwargs['env'])))
            self.assertNotIn('private-fixture-password', ' '.join(command))
            self.assertEqual(kwargs['env']['PGSSLMODE'], 'verify-full')
            self.assertEqual(kwargs['env']['PGSSLROOTCERT'], str(backup.ROOT_CERT))
            self.assertIn('default_transaction_read_only=on', kwargs['env']['PGOPTIONS'])
            for argument in command:
                if argument.startswith('--file=') and argument != '--file=/dev/null':
                    Path(argument.removeprefix('--file=')).write_bytes(b'fixture archive or roles')
            if '--list' in command:
                kwargs['stdout'].write(b'fixture archive listing')
        with tempfile.TemporaryDirectory() as tmp, patch.object(backup.subprocess, 'run', side_effect=fake_run):
            directory = backup.export(self.args(Path(tmp)), {name: name for name in ('pg_dump', 'pg_dumpall', 'pg_restore', 'psql')}, 'private-fixture-password')
            manifest = backup.verify(directory)
            self.assertFalse(manifest['restore_tested'])
            self.assertEqual(calls[0][0][0], 'psql')
            self.assertIn('--no-role-passwords', calls[1][0])
            self.assertTrue(any('--file=/dev/null' in command for command, _ in calls))
            self.assertNotIn('private-fixture-password', (directory / 'manifest.json').read_text())
            (directory / 'database.dump').write_bytes(b'corrupt')
            with self.assertRaisesRegex(RuntimeError, 'verification failed'):
                backup.verify(directory)

    def test_failed_export_never_writes_a_success_manifest(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(backup.subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'pg_dumpall')):
            with self.assertRaisesRegex(RuntimeError, 'Backup incomplete'):
                backup.export(self.args(Path(tmp)), {'psql': 'psql'}, 'fixture')
            self.assertEqual(list(Path(tmp).rglob('manifest.json')), [])

    def test_refuses_a_backup_inside_the_repository_before_running_any_commands(self):
        with patch.object(backup.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'outside the repository'):
                backup.export(self.args(backup.REPO / 'backup-output'), {}, 'fixture')
            run.assert_not_called()

    def test_certificate_matches_the_independently_downloaded_official_root(self):
        self.assertEqual(backup.verify_root_certificate(), str(backup.ROOT_CERT))
        with tempfile.TemporaryDirectory() as tmp:
            invalid = Path(tmp) / 'root.crt'
            invalid.write_text('not a certificate')
            with patch.object(backup, 'ROOT_CERT', invalid), self.assertRaises(ValueError):
                backup.verify_root_certificate()

    def test_restore_evidence_must_match_this_archive_and_record_a_stopped_local_server(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); folder = root / 'restore-rehearsal-fixture'; folder.mkdir()
            path = folder / 'restore-report.json'
            manifest = {'files': {'database.dump': {'sha256': 'expected-checksum'}}}
            report = {'project': backup.PROJECT, 'status': 'application_restore_verified',
                      'archive_sha256': 'different-checksum', 'production_writes': False, 'local_server_stopped': True}
            path.write_text(json.dumps(report))
            self.assertIsNone(backup.verified_application_restore(root, manifest))
            report['archive_sha256'] = 'expected-checksum'; report['local_server_stopped'] = False
            path.write_text(json.dumps(report))
            self.assertIsNone(backup.verified_application_restore(root, manifest))
            report['local_server_stopped'] = True; path.write_text(json.dumps(report))
            self.assertEqual(backup.verified_application_restore(root, manifest), report)


if __name__ == '__main__':
    unittest.main()
