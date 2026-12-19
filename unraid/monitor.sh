#!/bin/bash
# Host-owned policy. No shell, Docker socket or passwords in the bot.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/sbin:/sbin:/usr/local/bin:/usr/bin:/bin
umask 077
dir=$(cd "$(dirname "$0")" && pwd)
policy=$(cat "$dir/monitor.json")
jq -e '
  def name: type=="string" and test("^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$");
  def within($l;$h): type=="number" and floor==. and .>=$l and .<=$h;
  (.bot|name) and (.failures|within(2;30)) and (.cooldownMinutes|within(5;1440)) and
  (.maxPerDay|within(1;5)) and (.targets|length|within(1;20)) and
  ([.targets[].name]|unique|length)==(.targets|length) and
  (.bot as $b | all(.targets[]; (.name|name) and .name!=$b and
    (.mode=="observe" or .mode=="manual" or .mode=="auto") and
    (.url|test("^https?://[a-zA-Z0-9.-]+:[0-9]{1,5}/[a-zA-Z0-9._/-]*$"))))
' <<<"$policy" >/dev/null
bot=$(jq -r .bot <<<"$policy")
run=/run/media-agentcy-$bot
mkdir -p "$run"
exec 9>"$run/lock"
flock -n 9 || exit 0
pid=$(docker inspect -f '{{.State.Pid}}' "$bot")
[[ $pid =~ ^[1-9][0-9]*$ ]] || exit 1
now=$(date +%s)
threshold=$(jq .failures <<<"$policy")
cooldown=$(($(jq .cooldownMinutes <<<"$policy")*60))
max=$(jq .maxPerDay <<<"$policy")
request=$(timeout 4 docker exec "$bot" node -e '
const fs=require("fs"),f="/tmp/agentcy-request";
if(fs.existsSync(f)){const s=fs.readFileSync(f,"utf8");fs.unlinkSync(f);process.stdout.write(s.slice(0,100))}' 2>/dev/null | head -c 100 || true)
manual=''
if [[ $request =~ ^[A-Za-z0-9_.-]+:[1-9][0-9]{9}$ ]]; then
  age=$((now-$(cut -d: -f2 <<<"$request")))
  if ((age>=0 && age<150)); then manual=$(cut -d: -f1 <<<"$request"); fi
fi
read_cpu() { awk '/^cpu /{print $2+$3+$4+$5+$6+$7+$8+$9,$5+$6;exit}' /proc/stat; }
read -r ticks idle < <(read_cpu)
ram=$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{printf "%.1f",100*(1-a/t)}' /proc/meminfo)
: >"$run/gpu"
for card in /sys/class/drm/card[0-9]*; do
  [[ -f $card/device/vendor ]] || continue
  busy=null
  vendor=$(cat "$card/device/vendor")
  case "$vendor" in
    0x8086)
      vendor=Intel
      busy=$({ timeout -s INT -k 2 2 intel_gpu_top -J -s 400 2>/dev/null || true; } |
        awk '/"engines"/ {e=1} /"clients"/ {e=0} e && /"busy"/ {n++;if($2+0>m)m=$2+0} END{if(n)print m+0}') ;;
    0x1002) vendor=AMD; busy=$(cat "$card/device/gpu_busy_percent" 2>/dev/null || true) ;;
    0x10de) continue ;;
  esac
  [[ $busy =~ ^[0-9]+([.][0-9]+)?$ ]] || busy=null
  jq -nc --arg name "$vendor $(basename "$card")" --argjson busy "$busy" '{name:$name,busy:$busy}' >> "$run/gpu"
done
if command -v nvidia-smi >/dev/null; then
  timeout 3 nvidia-smi --query-gpu=index,utilization.gpu --format=csv,noheader,nounits 2>/dev/null |
    awk -F', ' '$2~/^[0-9]+$/{printf "{\"name\":\"NVIDIA %s\",\"busy\":%s}\n",$1,$2}' >> "$run/gpu" || true
fi
sleep 0.3
read -r ticks2 idle2 < <(read_cpu)
cpu=$(awk -v t="$((ticks2-ticks))" -v i="$((idle2-idle))" 'BEGIN{printf "%.1f",(t>0 ? 100*(1-i/t) : 0)}')
df -P -k -l | awk '($6~/^\/mnt\/[a-zA-Z0-9_.-]+$/ || $6=="/var/lib/docker" || $6=="/boot") && $2>1024 {print $6,$2,$4}' |
  jq -R 'split(" ")|{mount:.[0],totalKiB:(.[1]|tonumber),freeKiB:(.[2]|tonumber)}' > "$run/storage"
awk -F= '/^\[/{gsub(/[\[\]"]/,"");name=$0;next} $1~/^(status|temp|numErrors)$/{gsub(/"/,"",$2);print name,$1,$2}' /var/local/emhttp/disks.ini |
  jq -Rs 'split("\n")|map(split(" ")|select(length==3))|group_by(.[0])|map(reduce .[] as $p ({name:.[0][0]}; .[$p[1]]=$p[2]))|map(select(.status!="DISK_NP"))' >"$run/disks"
# Names have been validated above.
timeout 8 docker stats --no-stream --format '{{json .}}' $(jq -r '.targets[].name' <<<"$policy") >"$run/stats" 2>/dev/null || true
probe() {
  local code
  code=$(nsenter -t "$pid" -n curl -q --noproxy '*' -s --max-time 3 -o /dev/null -w '%{http_code}' "$1" || true)
  [[ $code =~ ^[1-5][0-9][0-9]$ ]] && echo "$code" || echo 0
}
: >"$run/rows"
while IFS=$'\t' read -r name url mode; do
  state=$(docker inspect --type container "$name" 2>/dev/null | jq -er '.[0]|[.State.Status,(.State.Health.Status // "none"),.Id,.State.StartedAt]|join(" ")' || echo 'missing none - -')
  read -r status health id started <<<"$state"
  code=$(probe "$url")
  count=0
  if [[ -s $run/$name.count ]]; then
    read -r old last count <"$run/$name.count"
    if [[ $old != "$id:$started" ]] || ((now-last>180)); then count=0; fi
  fi
  if [[ $status != running || $health == unhealthy || $code == 0 || $code -ge 500 ]]; then count=$((count+1)); else count=0; fi
  echo "$id:$started $now $count" >"$run/$name.count"
  if timeout 5 docker logs --since 5m --tail 300 "$name" 2>&1 | awk '
    {s=tolower($0);if(s~/level=(info|debug|trace)|"level":"(info|debug|trace)"|\[(inf|info|debug|trace)\]/) next; if(s~/out of memory|oomkill|cannot allocate memory/) m++;
     else if(s~/no space left|disk full|read-only file system|i\/o error/) d++;
     else if(s~/permission denied|access denied|eacces/) p++;
     else if(s~/connection refused|timed? ?out|econnreset|enotfound/) n++;
     else if(s~/error|exception|fatal|panic/) e++}
     END{printf "{\"memory\":%d,\"disk\":%d,\"permissions\":%d,\"network\":%d,\"other\":%d}",m,d,p,n,e}' >"$run/logs"; then :; else echo null >"$run/logs"; fi
  result=''
  if [[ $mode != observe && ( $manual == "$name" || ( $mode == auto && $count -ge $threshold ) ) ]]; then
    history="$dir/restarts-$name"
    recent=$(if [[ -f $history ]]; then awk -v t="$now" '$1>t-86400{print $1}' "$history"; fi)
    if [[ $status != running || $health == starting ]]; then result=skipped
    elif [[ -n $recent ]] && { ((now-$(tail -1 <<<"$recent")<cooldown)) || (($(wc -l <<<"$recent")>=max)); }; then result=limited
    elif [[ $manual != "$name" && $health != unhealthy && $(probe "$url") =~ ^[234] ]]; then result=recovered
    else
      { if [[ -n $recent ]]; then echo "$recent"; fi; echo "$now"; } >"$history.tmp"
      mv "$history.tmp" "$history"
      result=failed
      if timeout 35 docker restart -t 20 "$id" >/dev/null; then
        for i in 1 2 3 4 5; do
          sleep 3
          code=$(probe "$url")
          read -r status health < <(docker inspect --type container "$id" | jq -er '.[0]|[.State.Status,(.State.Health.Status // "none")]|join(" ")')
          if [[ $status == running && ( $health == none || $health == healthy ) && $code -ge 200 && $code -lt 400 ]]; then
            result=verified
            count=0
            break
          fi
        done
      fi
    fi
  fi
  jq -nc --arg name "$name" --arg state "$status" --arg health "$health" --arg mode "$mode" --arg result "$result" \
    --argjson http "$code" --argjson failures "$count" --slurpfile logs "$run/logs" --slurpfile stats "$run/stats" \
    '($stats|map(select(.Name==$name))|first) as $s|{name:$name,state:$state,health:$health,mode:$mode,result:$result,http:$http,
     failures:$failures,logs:$logs[0],cpu:$s.CPUPerc,memory:$s.MemUsage}' >>"$run/rows"
done < <(jq -r '.targets[]|[.name,.url,.mode]|@tsv' <<<"$policy")
jq -nc --argjson at "$(date +%s)000" --argjson cpu "$cpu" --argjson ram "$ram" --argjson failures "$threshold" \
  --argjson cooldown "$((cooldown/60))" --argjson max "$max" --slurpfile gpu "$run/gpu" --slurpfile storage "$run/storage" \
  --slurpfile disks "$run/disks" --slurpfile containers "$run/rows" \
  '{at:$at,cpu:$cpu,ram:$ram,gpu:$gpu,storage:$storage,disks:$disks[0],containers:$containers,threshold:$failures,cooldown:$cooldown,max:$max}' |
  timeout 6 docker exec -i "$bot" node -e '
    const fs=require("fs"),f="/tmp/agentcy-monitor.json",s=fs.readFileSync(0);
    JSON.parse(s);fs.writeFileSync(f+".tmp",s,{mode:0o600});fs.renameSync(f+".tmp",f);'
