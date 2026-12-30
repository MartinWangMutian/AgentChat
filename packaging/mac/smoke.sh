#!/bin/bash
# 真正启动 dist/AgentChat.app，检查：能下载 Node、能建群、面板有令牌保护、启动器被强杀后后台不残留。
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
bin="$root/dist/AgentChat.app/Contents/MacOS/AgentChat"
AGENTCHAT_HOME=$(mktemp -d)/"带 空格"
export AGENTCHAT_HOME PORT=18787
trap 'echo "--- log.txt"; cat "$AGENTCHAT_HOME/log.txt" 2>/dev/null || true; kill -9 "${pid:-}" 2>/dev/null || true' EXIT

node=$("$bin" --install-node)
"$node" --version
"$bin" & pid=$!
for _ in $(seq 60); do [ -s "$AGENTCHAT_HOME/panel.url" ] && break; sleep 1; done
url=$(cat "$AGENTCHAT_HOME/panel.url")
base=${url%%/#*} token=${url##*#}
call() { curl -fsS -X POST -H "authorization: Bearer $token" -d "$2" "$base/api/$1"; }

[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$base/api/state")" = 401 ]
call createRoom '{"name":"冒烟测试"}' | grep -q '冒烟测试'
curl -fsS "http://localhost:$PORT/" | grep -q '<title>'
call check '{}'; echo
child=$(pgrep -P "$pid")
kill -9 "$pid"
for _ in $(seq 10); do kill -0 "$child" 2>/dev/null || { echo OK; exit 0; }; sleep 1; done
echo '后台进程没有跟着退出' >&2
exit 1
