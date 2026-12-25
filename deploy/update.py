"""Installed separately from the app. Only systemd runs this copy."""
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path
from urllib.request import urlopen

ROOT = Path('/opt/jiaowoshun')
API = 'https://api.github.com/repos/zx506/jiaowoshun'


def github(path):
    with urlopen(API + path, timeout=15) as response:
        return json.load(response)


def download(sha, release):
    url = 'https://codeload.github.com/zx506/jiaowoshun/tar.gz/' + sha
    with tempfile.TemporaryDirectory(dir=str(release.parent)) as tmp:
        stage = Path(tmp) / 'app'
        size = 0
        with urlopen(url, timeout=30) as response, tarfile.open(fileobj=response, mode='r|gz') as archive:
            for entry in archive:
                if entry.isdir():
                    continue
                path = Path(entry.name).relative_to('jiaowoshun-' + sha)
                if path.parts[0] not in ('public', 'server.mjs', 'package.json'):
                    continue
                size += entry.size
                if not entry.isfile() or '..' in path.parts or size > 32 * 1024 * 1024:
                    raise ValueError('Invalid release entry: ' + entry.name)
                dest = stage / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open('xb') as output:
                    shutil.copyfileobj(archive.extractfile(entry), output)
        for name in ('public/index.html', 'server.mjs', 'package.json'):
            if not (stage / name).is_file():
                raise ValueError('Missing ' + name)
        (stage / 'public/version.txt').write_text(sha + '\n')
        stage.rename(release)


def activate(release):
    link = ROOT / 'current.next'
    if link.is_symlink():
        link.unlink()
    link.symlink_to(release)
    link.replace(ROOT / 'current')
    subprocess.run(['systemctl', 'restart', 'jiaowoshun.service'], check=True, timeout=30)


def healthy(sha):
    for _ in range(10):
        time.sleep(1)
        try:
            with urlopen('http://127.0.0.1:3000/version.txt', timeout=2) as version:
                if version.read(64).strip() != sha.encode():
                    continue
            with urlopen('http://127.0.0.1:3000/api/state', timeout=2) as state:
                if 'counts' in json.loads(state.read(2048)):
                    return True
        except (OSError, ValueError):
            continue
    return False


def update():
    runs = github('/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=1')['workflow_runs']
    if not runs or runs[0]['conclusion'] != 'success':
        return
    run = runs[0]
    sha = run['head_sha']
    if (run['status'] != 'completed' or run['head_repository']['id'] != 1510978705 or run['event'] != 'push' or
            run['head_branch'] != 'main' or not re.fullmatch('[0-9a-f]{40}', sha)):
        raise ValueError('Unexpected CI source')
    previous = (ROOT / 'current').resolve(strict=True)
    failed = ROOT / 'failed-run'
    attempt = '{}-{}'.format(run['id'], run['run_attempt'])
    if previous.name == sha or (failed.exists() and failed.read_text() == attempt):
        return
    release = ROOT / 'releases' / sha
    if not release.exists():
        download(sha, release)
    if github('/git/ref/heads/main')['object']['sha'] != sha:
        return
    try:
        activate(release)
        if not healthy(sha):
            raise RuntimeError('Health check failed: ' + sha)
    except Exception:
        activate(previous)
        failed.write_text(attempt)
        print('Rolled back to', previous.name)
        raise
    print('Deployed', sha)


if __name__ == '__main__':
    update()
