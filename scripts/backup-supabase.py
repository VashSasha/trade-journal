#!/usr/bin/env python3
"""Read-only logical export. Password is entered locally, never saved in the repo.

An archive readability check is NOT a successful database restore rehearsal.
"""

import argparse
import datetime as dt
import getpass
import hashlib
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import sys

PROJECT = 'elbcjsewyqptrckdydha'
REPO = Path(__file__).resolve().parents[1]
ROOT_CERT = Path(__file__).resolve().parent / 'certs/supabase-root-2021.crt'
ROOT_CERT_SHA256 = '807025ad50d4ed219d2c9c7d299c004f824eb00cf7f65afef607d07b72e6cafa'


def verify_root_certificate():
    certificate = ssl.PEM_cert_to_DER_cert(ROOT_CERT.read_text())
    if hashlib.sha256(certificate).hexdigest() != ROOT_CERT_SHA256:
        raise RuntimeError('The bundled Supabase root certificate failed verification. Nothing was exported.')
    return str(ROOT_CERT)


def find_tools():
    candidates = [Path('/opt/homebrew/opt/postgresql@17/bin')]
    candidates += sorted(Path('/opt/homebrew/Cellar/postgresql@17').glob('*/bin'), reverse=True)
    tools = {}
    for name in ('pg_dump', 'pg_dumpall', 'pg_restore', 'psql'):
        installed = shutil.which(name)
        tools[name] = installed or next((str(folder / name) for folder in candidates if (folder / name).is_file()), None)
        if not tools[name]:
            raise RuntimeError('PostgreSQL backup tools are missing. Install PostgreSQL 17 first.')
        subprocess.run([tools[name], '--version'], check=True, stdout=subprocess.DEVNULL)
    return tools


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()


def verify(directory):
    directory = Path(directory).resolve()
    manifest = json.loads((directory / 'manifest.json').read_text())
    if manifest.get('project') != PROJECT or manifest.get('status') != 'archive_verified_restore_pending':
        raise RuntimeError('This is not a completed NVZN archive export.')
    for name in ('database.dump', 'roles.sql', 'archive-list.txt'):
        recorded = manifest['files'][name]
        path = directory / name
        if path.stat().st_size != recorded['bytes'] or digest(path) != recorded['sha256']:
            raise RuntimeError('Backup verification failed for ' + name)
    return manifest


def verified_application_restore(directory, manifest):
    for path in sorted(Path(directory).glob('restore-rehearsal*/restore-report.json'), reverse=True):
        try:
            report = json.loads(path.read_text())
            if (report.get('project') == PROJECT
                    and report.get('status') == 'application_restore_verified'
                    and report.get('archive_sha256') == manifest['files']['database.dump']['sha256']
                    and report.get('production_writes') is False
                    and report.get('local_server_stopped') is True):
                return report
        except (ValueError, OSError, KeyError):
            continue
    return None


def export(args, tools, password):
    root = args.output.resolve()
    if root == REPO or REPO in root.parents:
        raise RuntimeError('Choose a private backup location outside the repository.')
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    timestamp = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ')
    directory = root / (PROJECT + '-' + timestamp)
    directory.mkdir(mode=0o700)
    # Do not inherit a different service, connection or libpq options by accident.
    env = {key: value for key, value in os.environ.items() if not key.startswith('PG')}
    env.update(PGHOST=args.host, PGPORT=str(args.port), PGUSER=args.user,
               PGDATABASE='postgres', PGPASSWORD=password, PGSSLMODE='verify-full',
               PGSSLROOTCERT=verify_root_certificate(), PGCONNECT_TIMEOUT='15',
               PGAPPNAME='nvzn_readonly_backup', PGOPTIONS='-c default_transaction_read_only=on')
    log = directory / 'export.log'

    def run(command, output=None):
        with log.open('ab') as errors:
            subprocess.run(command, env=env, check=True, stdin=subprocess.DEVNULL,
                           stdout=output if output is not None else subprocess.DEVNULL, stderr=errors)

    try:
        print('Checking the secure read-only connection…', flush=True)
        # Unlike pg_dumpall's initial-connect error, psql reports the underlying
        # TLS/auth/network problem. No trade or account data is queried here.
        run([tools['psql'], '-X', '--no-password', '--set=ON_ERROR_STOP=1',
             '--command=SELECT current_setting(\'default_transaction_read_only\');'])
        print('Exporting database roles (passwords excluded)…', flush=True)
        run([tools['pg_dumpall'], '--roles-only', '--no-role-passwords', '--no-password',
             '--database=postgres', '--file=' + str(directory / 'roles.sql.partial')])
        print('Exporting a consistent snapshot of the database…', flush=True)
        run([tools['pg_dump'], '--format=custom', '--no-password', '--lock-wait-timeout=15s',
             '--file=' + str(directory / 'database.dump.partial')])
        # This only generates SQL to /dev/null; it never connects to or restores a DB.
        print('Reading and decompressing the complete archive…', flush=True)
        run([tools['pg_restore'], '--no-owner', '--no-privileges', '--file=/dev/null',
             str(directory / 'database.dump.partial')])
        with (directory / 'archive-list.txt').open('wb') as listing:
            run([tools['pg_restore'], '--list', str(directory / 'database.dump.partial')], listing)
        for name in ('database.dump', 'roles.sql'):
            (directory / (name + '.partial')).rename(directory / name)
        manifest = {
            'project': PROJECT, 'created_at': timestamp,
            'status': 'archive_verified_restore_pending', 'restore_tested': False,
            'database_snapshot': 'pg_dump consistent transaction snapshot; roles exported separately',
            'files': {name: {'bytes': (directory / name).stat().st_size, 'sha256': digest(directory / name)}
                      for name in ('database.dump', 'roles.sql', 'archive-list.txt')},
            'not_included': ['Storage file contents', 'Edge Function code and secrets',
                             'Dashboard/OAuth configuration', 'Database role passwords'],
            'restore_note': 'Managed Supabase schemas/extensions require a compatible isolated Supabase environment. Do not restore directly over production.',
        }
        (directory / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
        verify(directory)
        print('\nArchive and checksums verified: ' + str(directory), flush=True)
        print('Restore rehearsal still pending. No live database writes were performed.', flush=True)
        return directory
    except (subprocess.CalledProcessError, OSError) as error:
        # Keep partial output for diagnosis, but never label it a usable backup.
        print('\nExport did not complete. Private diagnostic log: ' + str(log), file=sys.stderr)
        if log.exists():
            details = log.read_text(errors='replace')[-4000:].replace(password, '[REDACTED]')
            if details.strip(): print(details.strip(), file=sys.stderr)
        raise RuntimeError('Backup incomplete; live database changes must remain blocked.') from error
    finally:
        env.pop('PGPASSWORD', None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='aws-0-us-east-1.pooler.supabase.com')
    parser.add_argument('--port', type=int, default=5432)
    parser.add_argument('--user', default='postgres.' + PROJECT)
    parser.add_argument('--output', type=Path, default=Path.home() / '.nvzn-backups')
    parser.add_argument('--check-tools', action='store_true')
    parser.add_argument('--verify', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    if args.verify:
        manifest = verify(args.verify)
        if verified_application_restore(args.verify, manifest):
            print('Archive checksums match. Application restore rehearsal passed.')
            print('Supabase Vault and external files/configuration were not tested.')
        else:
            print('Archive checksums match. Restore rehearsal is still pending.')
        return
    tools = find_tools()
    verify_root_certificate()
    if args.check_tools:
        print('All PostgreSQL backup clients are available.')
        return
    if not sys.stdin.isatty():
        raise RuntimeError('Run this script in your own Terminal to enter the password privately.')
    print('NVZN read-only backup. Enter the database password, not your website login password.')
    password = getpass.getpass('Database password (hidden; not saved): ')
    if not password:
        raise RuntimeError('No password entered. Nothing was exported.')
    try:
        export(args, tools, password)
    finally:
        password = None


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print('\nCancelled. No completed backup is claimed.', file=sys.stderr)
        sys.exit(130)
