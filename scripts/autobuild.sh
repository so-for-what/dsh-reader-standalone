#!/usr/bin/env bash
# 检查 dsh-reader 源码是否比构建产物新，新则重建。
# 目的：防止「改了 src 忘了 build:web / build」导致 3847 独立 UI 与 lib/ 插件漂移。
# 只在产物比源码旧时才构建（staleness check），否则零开销退出。
#
# 【2026-10-19 与阅读器顶栏按钮统一口径】
# 顶栏「对齐产物」按钮（src/host/rebuild.ts）做的是同一件事，两处的判据必须一致，
# 否则会出现「定时器说落后、按钮说已对齐」这种自相矛盾的状态：
#   - lib/ 侧取**四个产物里最老**的那个（index/client/server/mcp），不是只看 client.js
#     —— 只重建了一半产物时，旧判据会漏判；
#   - src/ 侧取最新 mtime（与 Node 侧 newestSourceMtime 相同）；
#   - 共用同一把 `.rebuild.lock`，定时器与服务在同一时刻只有一个在构建。
set -u
cd "$(dirname "$0")/.." || exit 1

LOCK=.rebuild.lock
LOCK_STALE_SEC=$((15 * 60))
LOG=/tmp/dsh-reader-autobuild.log

log() { echo "[$(date '+%F %T')] $*"; }

# src/ 最新 mtime（秒）
src_mtime() {
  find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' \) -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1
}

# 单文件 mtime（秒；不存在则 0）
out_mtime() {
  stat -c '%Y' "$1" 2>/dev/null || echo 0
}

# lib/ 侧：四个产物里最老的那个；任一缺失即视为 0（未构建 = 落后）
lib_mtime() {
  local oldest=0 first=1 m
  for f in lib/index.js lib/client.js lib/server.js lib/mcp.js; do
    m=$(out_mtime "$f")
    [ "$m" -eq 0 ] && { echo 0; return; }
    if [ "$first" -eq 1 ] || [ "$m" -lt "$oldest" ]; then oldest=$m; first=0; fi
  done
  echo "$oldest"
}

# 与 src/host/rebuild.ts 的 acquireLock 同语义：存在且未超过 15 分钟则视为他人持有。
acquire_lock() {
  if ! ( set -o noclobber; echo "$$ $(date +%s)" > "$LOCK" ) 2>/dev/null; then
    local mtime now age
    mtime=$(out_mtime "$LOCK"); now=$(date +%s); age=$(( now - mtime ))
    if [ "$mtime" -ne 0 ] && [ "$age" -gt "$LOCK_STALE_SEC" ]; then
      log "removing stale lock (age ${age}s)"
      rm -f "$LOCK"
      ( set -o noclobber; echo "$$ $(date +%s)" > "$LOCK" ) 2>/dev/null || return 1
    else
      return 1
    fi
  fi
  return 0
}

SRC=$(src_mtime)
[ -z "$SRC" ] && SRC=0
WEB=$(out_mtime web/index.html)
LIB=$(lib_mtime)

need_web=0; need_lib=0
[ "$SRC" -gt "$WEB" ] && need_web=1
[ "$SRC" -gt "$LIB" ] && need_lib=1

if [ "$need_web" -eq 0 ] && [ "$need_lib" -eq 0 ]; then
  log "up-to-date (src=$SRC web=$WEB lib=$LIB); nothing to do"
  exit 0
fi

if ! acquire_lock; then
  log "another build holds $LOCK; skipping this run"
  exit 0
fi
trap 'rm -f "$LOCK"' EXIT

log "stale: src=$SRC web=$WEB lib=$LIB → rebuilding:$([ $need_lib -eq 1 ] && echo ' lib')$([ $need_web -eq 1 ] && echo ' web')"

rc=0
if [ "$need_lib" -eq 1 ]; then
  log "pnpm build (lib/)"
  pnpm build >>"$LOG" 2>&1 || { log "pnpm build FAILED (see $LOG)"; rc=1; }
fi
if [ "$need_web" -eq 1 ]; then
  log "pnpm build:web (web/)"
  pnpm build:web >>"$LOG" 2>&1 || { log "pnpm build:web FAILED (see $LOG)"; rc=1; }
fi

if [ "$rc" -eq 0 ]; then
  log "done; NOTE: lib/ changes require manual 'dsh web' restart to take effect (web/ is live immediately)."
else
  log "finished with errors"
fi
exit $rc
