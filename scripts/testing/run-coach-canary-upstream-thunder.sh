#!/bin/bash
# Provision a Thunder L40, materialize the pinned v33 free-form bundle on it, start the
# real coach listener, and expose it over an authenticated SSH tunnel plus a
# cloudflared quick tunnel so a deployed canary Worker can reach it over https.
# Leaves the instance and tunnels running; prints the state directory.
set -euo pipefail
umask 077
cd /home/vivi/pixelated
T=$HOME/.tnr/bin/tnr
C=$PWD/planning/v32b-reconstruction/interactive-v33-freeform
D=$(mktemp -d planning/v32b-reconstruction/thunder-canary.XXXXXX)
D=$(cd "$D" && pwd)
export D
RELEASE=$(cat "$C/release.sha256")
COACH_KEY=${COACH_LOCAL_KEY:-$(python3 -c 'import secrets;print(secrets.token_hex(32))')}
printf '%s' "$COACH_KEY" > "$D/coach_key"
printf 'header = "Authorization: Bearer %s"\n' "$COACH_KEY" > "$D/curl-auth.cfg"
if [[ -z "${COACH_LOCAL_KEY:-}" ]]; then
  echo "WARNING: COACH_LOCAL_KEY is unset, so this run generated a fresh listener key." >&2
  echo "         The Worker presents CF_WORKER_COACH_LOCAL_KEY; redeploy it with this key ($D/coach_key) or every upstream call is refused 401." >&2
fi
if [[ -z "${COACH_TUNNEL_TOKEN:-}" ]]; then
  echo "WARNING: COACH_TUNNEL_TOKEN is unset, so this run uses a quick tunnel; the Worker's COACH_UPSTREAM_URL names the coach-pilot tunnel and cannot reach it." >&2
fi
cat > "$D/teardown.sh" <<EOF
#!/bin/bash
set -u
for f in "$D/cloudflared.pid" "$D/ssh-tunnel.pid"; do
  [[ -f "\$f" ]] && kill "\$(cat "\$f")" 2>/dev/null || true
done
pkill -f 'cloudflared --config $D/cf-empty.yml' 2>/dev/null || true
D="$D" python3 "$D/delete.py" && touch "$D/deleted"
EOF
chmod 700 "$D/teardown.sh"
trap 'status=$?; echo "provisioning failed; tearing down" >&2; bash "$D/teardown.sh" || true; exit $status' ERR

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
for i in range(15):
    try:
        with urllib.request.urlopen(urllib.request.Request(base+'/instances/list',headers=headers),timeout=8) as r:
            instances=json.load(r)
        uid=json.loads(identity.read_text())['uuid'] if identity.exists() else None
        rows=[(idx,row['uuid']) for idx,row in instances.items() if (row.get('uuid')==uid if uid else pub in json.dumps(row.get('sshPublicKeys')))]
        if not rows and ((uid and i>0) or not instances and i>=2):
            print('Instance deletion verified'); break
        for idx, instance_uuid in rows:
            req=urllib.request.Request(f'{base}/instances/{idx}/delete?expected_uuid={instance_uuid}',data=b'',headers=headers,method='POST')
            with urllib.request.urlopen(req,timeout=8): pass
    except OSError:
        pass
    time.sleep(5)
else:
    raise SystemExit('Deletion not confirmed')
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
ssh "${opts[@]}" -p "$port" "$host" 'nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv; mkdir -p ~/v32-journey/inference/api ~/v32-journey/bundle/base ~/v32-journey/bundle/adapter; df -h ~' > "$D/gpu.txt"

# Small files come from the local verified bundle; the five base shards and the
# tokenizer are fetched from the pinned public Hugging Face revision and then
# hash-checked against the manifest before the listener can pass verification.
scp "${opts[@]}" -P "$port" "$C/release.sha256" "$host:v32-journey/"
scp "${opts[@]}" -P "$port" "$C/bundle/manifest.json" "$host:v32-journey/bundle/"
scp "${opts[@]}" -P "$port" "$C/bundle/adapter/adapter_config.json" "$C/bundle/adapter/adapter_model.safetensors" "$host:v32-journey/bundle/adapter/"
scp "${opts[@]}" -P "$port" "$C/bundle/base/config.json" "$C/bundle/base/generation_config.json" "$C/bundle/base/model.safetensors.index.json" "$C/bundle/base/tokenizer_config.json" "$host:v32-journey/bundle/base/"
scp "${opts[@]}" -P "$port" ai/inference/api/{coach_local,training_coach}.py "$host:v32-journey/inference/api/"
scp "${opts[@]}" -P "$port" "$D/start_coach.sh" "$D/stop_coach.sh" "$D/restart_coach.sh" "$host:v32-journey/"
ssh "${opts[@]}" -p "$port" "$host" 'chmod 700 ~/v32-journey/{start_coach,stop_coach,restart_coach}.sh'

python3 - "$C/bundle/manifest.json" > "$D/fetch_base.sh" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
rev = m.get('revision') or 'b968826d9c46dd6066d109eabc6255188de91218'
files = m['files']
names = sorted(k[len('base/'):] for k in files if k.startswith('base/'))
print('set -euo pipefail')
print('cd "$HOME/v32-journey/bundle/base"')
print('fetch() {')
print('  local name="$1" want="$2"')
print('  curl -fsSL --retry 3 --retry-delay 2 -o "$name.part" "https://huggingface.co/Qwen/Qwen3-8B/resolve/%s/$name"' % rev)
print('  echo "$want  $name.part" | sha256sum -c - >/dev/null')
print('  mv "$name.part" "$name"')
print('  echo "ok $name"')
print('}')
for name in names:
    if name.startswith('model-') or name == 'tokenizer.json':
        print('fetch %s %s' % (name, files['base/' + name]))
PY
scp "${opts[@]}" -P "$port" "$D/fetch_base.sh" "$host:v32-journey/fetch_base.sh"

cat > "$D/remote_setup.sh" <<'SH'
#!/bin/bash
set -euo pipefail
cd "$HOME/v32-journey"
rm -f runtime.done fetch.done
nohup bash -c '
  set -euo pipefail
  mkdir -p "$HOME/.local/bin"
  curl -fsSL https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh
  "$HOME/.local/bin/uv" venv --python 3.14.8 "$HOME/v32-journey/venv"
  "$HOME/.local/bin/uv" pip install --python "$HOME/v32-journey/venv/bin/python" torch==2.13.0 transformers==5.23.0 peft==0.20.0 safetensors==0.8.0 tokenizers==0.23.2
  "$HOME/v32-journey/venv/bin/python" -c "import torch; print(torch.__version__,torch.version.cuda); assert torch.cuda.is_available() and torch.cuda.is_bf16_supported(including_emulation=False)"
  echo done > "$HOME/v32-journey/runtime.done"
' > runtime.log 2>&1 < /dev/null &
runtime=$!
nohup bash -c '
  set -euo pipefail
  bash "$HOME/v32-journey/fetch_base.sh"
  echo done > "$HOME/v32-journey/fetch.done"
' > fetch.log 2>&1 < /dev/null &
fetch=$!
for i in $(seq 1 900); do
  if [[ -f runtime.done && -f fetch.done ]]; then break; fi
  if ! kill -0 "$runtime" 2>/dev/null && [[ ! -f runtime.done ]]; then
    echo 'runtime setup failed' >&2; cat runtime.log >&2; exit 1
  fi
  if ! kill -0 "$fetch" 2>/dev/null && [[ ! -f fetch.done ]]; then
    echo 'base fetch failed' >&2; cat fetch.log >&2; exit 1
  fi
  sleep 2
done
test -f runtime.done && test -f fetch.done
cat fetch.log
tail -3 runtime.log
SH
scp "${opts[@]}" -P "$port" "$D/remote_setup.sh" "$host:v32-journey/remote_setup.sh"
ssh "${opts[@]}" -p "$port" "$host" 'bash ~/v32-journey/remote_setup.sh' > "$D/remote-setup.log" 2>&1
tail -12 "$D/remote-setup.log"

printf 'export COACH_RELEASE=%q\nexport COACH_LOCAL_KEY=%q\n' "$RELEASE" "$COACH_KEY" | ssh "${opts[@]}" -p "$port" "$host" 'cat > ~/v32-journey/coach_env && chmod 600 ~/v32-journey/coach_env'
ssh "${opts[@]}" -p "$port" "$host" 'cd ~/v32-journey; nohup ./start_coach.sh > listener.log 2>&1 & echo $! > listener.pid'
ready=0
for i in {1..300}; do
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$COACH_KEY" | ssh "${opts[@]}" -p "$port" "$host" "curl -sS -K - -o /dev/null -w '%{http_code}' http://127.0.0.1:18732/ready" 2>/dev/null || true)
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

setsid nohup ssh -N -L 18732:127.0.0.1:18732 "${opts[@]}" -p "$port" "$host" > "$D/ssh-tunnel.log" 2>&1 &
echo $! > "$D/ssh-tunnel.pid"
for i in {1..30}; do
  code=$(curl -sS -K "$D/curl-auth.cfg" -o /dev/null -w '%{http_code}' http://127.0.0.1:18732/ready 2>/dev/null || true)
  [[ "$code" == "204" ]] && break
  sleep 1
done
[[ "$code" == "204" ]] || { echo "local tunnel not ready ($code)" >&2; exit 1; }

: > "$D/cf-empty.yml"
upstream=""
if [[ -n "${COACH_TUNNEL_TOKEN:-}" ]]; then
  TUNNEL_TOKEN="$COACH_TUNNEL_TOKEN" setsid nohup cloudflared --no-autoupdate tunnel --url http://127.0.0.1:18732 run > "$D/cloudflared.log" 2>&1 &
  echo $! > "$D/cloudflared.pid"
  upstream=${COACH_UPSTREAM_URL:-https://coach-pilot.pixelatedempathy.com}
  upstream=${upstream%/}
else
  setsid nohup cloudflared --config "$D/cf-empty.yml" tunnel --no-autoupdate --url http://127.0.0.1:18732 > "$D/cloudflared.log" 2>&1 &
  echo $! > "$D/cloudflared.pid"
  for i in {1..60}; do
    upstream=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$D/cloudflared.log" | head -1 || true)
    [[ -n "$upstream" ]] && break
    sleep 1
  done
  [[ -n "$upstream" ]] || { echo 'quick tunnel did not start' >&2; cat "$D/cloudflared.log" >&2; exit 1; }
fi
pub=0
for i in {1..60}; do
  code=$(curl -sS -K "$D/curl-auth.cfg" -m 10 -o /dev/null -w '%{http_code}' "$upstream/ready" 2>/dev/null || true)
  if [[ "$code" == "204" ]]; then pub=1; break; fi
  sleep 2
done
if [[ "$pub" != 1 ]]; then
  echo "public upstream not ready ($code)" >&2; exit 1
fi

python3 - "$D" "$upstream" "$RELEASE" "$host" "$port" <<'PY'
import json, sys
from pathlib import Path
d, upstream, release, host, port = sys.argv[1:6]
state = {
    'dir': d,
    'upstream_url': upstream,
    'release': release,
    'host': host,
    'port': int(port),
    'key_file': d + '/coach_key',
    'instance_uuid': json.loads((Path(d)/'instance.json').read_text())['uuid'],
}
(Path(d)/'canary-upstream.json').write_text(json.dumps(state, indent=2))
print('UPSTREAM=' + upstream)
print('STATE_DIR=' + d)
PY

echo "canary upstream ready"
