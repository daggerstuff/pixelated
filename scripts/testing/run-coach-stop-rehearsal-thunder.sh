#!/bin/bash
set -euo pipefail
umask 077
cd /home/vivi/pixelated
T=$HOME/.tnr/bin/tnr
C=$PWD/planning/v32b-reconstruction/interactive-thunder-cuda-v2
if [[ ${1:-} == cleanup ]]; then
  : "${D:?Set D to the rehearsal directory}"
  python3 "$D/delete.py" && touch "$D/deleted"
  exit 0
fi
D=$(mktemp -d planning/v32b-reconstruction/thunder-stop.XXXXXX)
D=$(cd "$D" && pwd)
export D
RELEASE=$(cat "$C/release.sha256")
COACH_KEY=$(python3 -c 'import secrets;print(secrets.token_hex(32))')
printf '%s' "$COACH_KEY" > "$D/coach_key"
TUNNEL=""
cleanup() {
  local status=$?
  if [[ -n "$TUNNEL" ]]; then kill "$TUNNEL" 2>/dev/null || true; fi
  if (( status != 0 )) && [[ ${KEEP_ON_FAILURE:-0} == 1 ]]; then
    echo "Keeping instance for retry (D=$D); delete with: D=$D python3 $D/delete.py" >&2
    return
  fi
  python3 "$D/delete.py" && touch "$D/deleted" || echo 'Cleanup not yet confirmed' >&2
}
trap cleanup EXIT
trap 'exit 124' TERM INT

cat > "$D/create.py" <<'PY'
from pathlib import Path
import json, os, urllib.request

d = Path(os.environ['D'])
key = next(line.split('=',1)[1].strip().strip('"\'') for line in Path('.env').read_text().splitlines() if line.startswith('THUNDER_COMPUTE_API_KEY='))
headers = {'Authorization':'Bearer '+key,'User-Agent':'Go-http-client/1.1','Content-Type':'application/json'}
base='https://api.thundercompute.com:8443/v1'
with urllib.request.urlopen(urllib.request.Request(base+'/instances/list',headers=headers),timeout=12) as response:
    assert not json.load(response), 'Account is not empty; refuse provisioning'
(d/'create-attempted').touch()
data=dict(cpu_cores=6,disk_size_gb=100,gpu_type='l40',num_gpus=1,template='base',public_key=(d/'key.pub').read_text().strip())
try:
    with urllib.request.urlopen(urllib.request.Request(base+'/instances/create',json.dumps(data).encode(),headers),timeout=45) as response:
        obj=json.load(response)
except urllib.error.HTTPError as exc:
    print(exc.code,exc.read(3000).decode(errors='replace'))
    raise SystemExit(1)
(d/'instance.json').write_text(json.dumps({k:obj[k] for k in ('uuid','identifier')}))
PY
cat > "$D/delete.py" <<'PY'
from pathlib import Path
import json, os, time, urllib.request

d=Path(os.environ['D'])
if not (d/'create-attempted').exists(): raise SystemExit(0)
key=next(line.split('=',1)[1].strip().strip('"\'') for line in Path('.env').read_text().splitlines() if line.startswith('THUNDER_COMPUTE_API_KEY='))
headers={'Authorization':'Bearer '+key,'User-Agent':'Go-http-client/1.1'}
base='https://api.thundercompute.com:8443/v1'
pub=(d/'key.pub').read_text().split()[1]
identity=d/'instance.json'
issued=False
last_error=None
for i in range(15):
    try:
        with urllib.request.urlopen(urllib.request.Request(base+'/instances/list',headers=headers),timeout=8) as r:
            instances=json.load(r)
        uid=json.loads(identity.read_text())['uuid'] if identity.exists() else None
        rows=[(idx,row['uuid']) for idx,row in instances.items() if (row.get('uuid')==uid if uid else pub in json.dumps(row.get('sshPublicKeys')))]
        if not rows and issued:
            print('Instance deletion verified after a delete request'); break
        if not rows and not issued:
            if i >= 3:
                print('instance vanished without a delete request; nothing to verify'); break
            time.sleep(5)
            continue
        for idx, instance_uuid in rows:
            req=urllib.request.Request(f'{base}/instances/{idx}/delete?expected_uuid={instance_uuid}',data=b'',headers=headers,method='POST')
            with urllib.request.urlopen(req,timeout=8): issued=True
    except OSError as exc:
        last_error=type(exc).__name__
    time.sleep(5)
else:
    raise SystemExit(f'Deletion not confirmed (issued={issued}, last error={last_error})')
PY
cat > "$D/start_coach.sh" <<'SH'
#!/bin/bash
set -euo pipefail
cd "$HOME/v32-journey"
source ./coach_env
export PYTHONPATH="$PWD" COACH_ROOT="$PWD/bundle" WANDB_MODE=offline HF_HUB_OFFLINE=1
exec ./venv/bin/python -m inference.api.coach_local
SH
cat > "$D/stop_coach.sh" <<'SH'
#!/bin/bash
set -euo pipefail
cd "$HOME/v32-journey"
pid=$(cat listener.pid)
kill "$pid" 2>/dev/null || true
for i in $(seq 1 100); do
  if ! kill -0 "$pid" 2>/dev/null; then exit 0; fi
  sleep 0.1
done
kill -9 "$pid" 2>/dev/null || true
SH
cat > "$D/restart_coach.sh" <<'SH'
#!/bin/bash
set -euo pipefail
cd "$HOME/v32-journey"
nohup ./start_coach.sh > listener.log 2>&1 &
echo $! > listener.pid
SH

"$T" status --json | jq -e 'length==0' >/dev/null
ssh-keygen -q -t ed25519 -N '' -f "$D/key"
python3 "$D/create.py"
id=$(jq -er .identifier "$D/instance.json")
for i in {1..90}; do
  if timeout 15 "$T" connect "$id" --json > "$D/ssh.json" 2> "$D/connect.log"; then break; fi
  sleep 3
done
jq -e --arg uid "$(jq -r .uuid "$D/instance.json")" '.uuid==$uid and (.ip|length>0)' "$D/ssh.json" >/dev/null
host=ubuntu@$(jq -er .ip "$D/ssh.json"); port=$(jq -er .port "$D/ssh.json")
opts=(-i "$D/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$D/hosts" -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
ssh "${opts[@]}" -p "$port" "$host" 'nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv; mkdir -p ~/v32-journey/inference/api; df -h ~' > "$D/gpu.txt"
ssh "${opts[@]}" -p "$port" "$host" 'set -e; mkdir -p ~/.local/bin; curl -fsSL https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh; ~/.local/bin/uv venv --python 3.14.8 ~/v32-journey/venv; ~/.local/bin/uv pip install --python ~/v32-journey/venv/bin/python torch==2.13.0 transformers==5.23.0 peft==0.20.0 safetensors==0.8.0 tokenizers==0.23.2; ~/v32-journey/venv/bin/python -c "import torch; print(torch.__version__,torch.version.cuda); assert torch.cuda.is_available() and torch.cuda.is_bf16_supported(including_emulation=False)"' > "$D/runtime.log" 2>&1
scp "${opts[@]}" -P "$port" -r "$C/bundle" "$C/release.sha256" "$host:v32-journey/"
scp "${opts[@]}" -P "$port" ai/inference/api/{coach_local,training_coach}.py "$host:v32-journey/inference/api/"
scp "${opts[@]}" -P "$port" "$D/start_coach.sh" "$D/stop_coach.sh" "$D/restart_coach.sh" "$host:v32-journey/"
ssh "${opts[@]}" -p "$port" "$host" 'chmod 700 ~/v32-journey/{start_coach,stop_coach,restart_coach}.sh'
printf 'export COACH_RELEASE=%q\nexport COACH_LOCAL_KEY=%q\n' "$RELEASE" "$COACH_KEY" | ssh "${opts[@]}" -p "$port" "$host" 'cat > ~/v32-journey/coach_env && chmod 600 ~/v32-journey/coach_env'
ssh "${opts[@]}" -p "$port" "$host" 'cd ~/v32-journey; nohup ./start_coach.sh > listener.log 2>&1 & echo $! > listener.pid'
ready=0
for i in {1..300}; do
  code=$(ssh "${opts[@]}" -p "$port" "$host" "curl -sS -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer $COACH_KEY' http://127.0.0.1:18732/ready" 2>/dev/null || true)
  if [[ "$code" == "204" ]]; then ready=1; break; fi
  if ! ssh "${opts[@]}" -p "$port" "$host" 'kill -0 $(cat ~/v32-journey/listener.pid)' 2>/dev/null; then
    echo 'listener exited early' >&2; ssh "${opts[@]}" -p "$port" "$host" 'cat ~/v32-journey/listener.log' >&2 || true; exit 1
  fi
  sleep 2
done
if [[ "$ready" != 1 ]]; then
  echo 'listener did not become ready' >&2
  ssh "${opts[@]}" -p "$port" "$host" 'cat ~/v32-journey/listener.log' >&2 || true
  exit 1
fi
echo "listener ready after ${i} checks"
ssh -N -L 18732:127.0.0.1:18732 "${opts[@]}" -p "$port" "$host" > "$D/tunnel.log" 2>&1 &
TUNNEL=$!
for i in {1..30}; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $COACH_KEY" http://127.0.0.1:18732/ready 2>/dev/null || true)
  [[ "$code" == "204" ]] && break
  sleep 1
done
[[ "$code" == "204" ]] || { echo "tunnel not ready ($code)" >&2; exit 1; }

cat > "$D/stop-remote.sh" <<EOF
#!/bin/bash
exec ssh ${opts[*]} -p $port $host 'bash ~/v32-journey/stop_coach.sh'
EOF
cat > "$D/restore-remote.sh" <<EOF
#!/bin/bash
exec ssh ${opts[*]} -p $port $host 'bash ~/v32-journey/restart_coach.sh'
EOF
chmod 700 "$D/stop-remote.sh" "$D/restore-remote.sh"

export COACH_RELEASE="$RELEASE"
export COACH_LOCAL_KEY="$COACH_KEY"
export COACH_STOP_CMD="$D/stop-remote.sh"
export COACH_RESTORE_CMD="$D/restore-remote.sh"
export COACH_OPENING=$(jq -r '.[] | select(.role=="client") | .text' "$C/turns.json")
export COACH_REVIEWED_TRAINEE_TEXT=$(jq -r '.[] | select(.role=="trainee") | .text' "$C/turns.json")
export RECEIPT=${RECEIPT:-$D/stop-rehearsal-receipt.json}
printf 'rehearsal dir: %s\n' "$D"
bash scripts/testing/run-coach-stop-rehearsal.sh
