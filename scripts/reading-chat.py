#!/usr/bin/env python3
"""Manage only this checkout's standalone Reading service."""
import argparse, json, os, shutil, signal, subprocess, time
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
PID = ROOT / '.run/reading-chat.pid'
ENTRY = ROOT / 'apps/server/src/reading.ts'
LOG = ROOT / '.logs/reading-chat.log'
def verified():
    if not PID.exists(): return None
    pid = int(PID.read_text())
    try:
        cmd = [x.decode() for x in Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0') if x]
        cwd = Path(os.readlink(f'/proc/{pid}/cwd'))
    except FileNotFoundError: return None
    if str(ENTRY) not in cmd or cwd != ROOT: raise SystemExit('Refusing to control a process outside this checkout')
    return pid
p = argparse.ArgumentParser(description=__doc__)
p.add_argument('action', choices=['start', 'stop', 'status'])
p.add_argument('--config', default=os.environ.get('READING_CHAT_CONFIG'))
a = p.parse_args(); pid = verified()
if a.action == 'status': print(json.dumps({'running': bool(pid), 'pid': pid, 'log': str(LOG)}))
elif a.action == 'stop':
    if pid:
        os.kill(pid, signal.SIGTERM)
        for _ in range(200):
            try: os.kill(pid, 0)
            except ProcessLookupError: break
            time.sleep(.1)
        else: raise SystemExit('Service is still stopping; no forced kill issued')
    PID.unlink(missing_ok=True); print('Reading service stopped')
else:
    if pid: raise SystemExit(f'Reading service is already running (pid {pid})')
    if not a.config: p.error('--config or READING_CHAT_CONFIG is required')
    config = Path(a.config).resolve()
    if not config.is_file(): p.error('configuration file does not exist')
    PID.parent.mkdir(exist_ok=True); LOG.parent.mkdir(exist_ok=True)
    with LOG.open('ab') as output:
        child = subprocess.Popen([shutil.which('node'), '--import', 'tsx/esm', str(ENTRY), '--config', str(config)], cwd=ROOT, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
    PID.write_text(str(child.pid)+'\n')
    time.sleep(1)
    if child.poll() is not None: PID.unlink(missing_ok=True); raise SystemExit(f'Service failed to start; inspect {LOG}')
    print(json.dumps({'pid':child.pid,'log':str(LOG),'config':str(config)}))
