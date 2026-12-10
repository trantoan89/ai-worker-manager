#!/usr/bin/env bash
# Run the AI Worker Manager daemon unattended on Linux: a systemd user service
# runs `awm supervise` (DESIGN.md §15.4). The Windows counterpart is autostart.ps1.
#
#   scripts/autostart.sh enable [--now] [--dry-run] [--no-linger]
#       Write (or update) the user unit and enable it. --now also starts it
#       (restarts it if it runs). --dry-run prints the unit and changes nothing.
#   scripts/autostart.sh disable
#       Stop the daemon gracefully (awm stop, running turns finish), disable and
#       remove the unit. Logs and data are kept.
#   scripts/autostart.sh status
#       The service, lingering, and `awm status`.
#
# Options:
#   --config <file>  default: $AWM_CONFIG, else awm.config.json in the repo root
#   --name <unit>    default: awm (awm.service); use one per config for several teams
#
# Lingering: `enable` turns it on for your user (loginctl enable-linger), so the
# service starts at boot and keeps running after you log out or your SSH session
# ends. With --no-linger it runs only while you have a session, like the Windows
# logon task. `disable` leaves lingering as it is (other user services may need it).
#
# Stop the daemon with `awm stop` or `systemctl --user stop <unit>`: both wait for
# running turns. The service is not restarted after `awm stop`; it starts again at
# the next boot (or login), or with `systemctl --user start <unit>`.
set -euo pipefail

REPO=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)
SCRIPT="$REPO/scripts/autostart.sh"
CLI="$REPO/src/cli.ts"

die() { echo "autostart: $*" >&2; exit 1; }

action=${1:-}
[ -n "$action" ] || die "usage: $0 enable|disable|status [--config <file>] [--name <unit>] [--now] [--dry-run] [--no-linger]"
shift
config=${AWM_CONFIG:-$REPO/awm.config.json}
name=awm
now=0 dry=0 linger=1
while [ $# -gt 0 ]; do
  case $1 in
    --config) [ $# -ge 2 ] || die "--config needs a file"; config=$2; shift 2 ;;
    --name) [ $# -ge 2 ] || die "--name needs a unit name"; name=${2%.service}; shift 2 ;;
    --now) now=1; shift ;;
    --dry-run) dry=1; shift ;;
    --no-linger) linger=0; shift ;;
    *) [ "$action" = _stop-daemon ] && break; die "unknown option: $1" ;;
  esac
done
config=$(realpath -m -- "$config")
unit="$name.service"
unit_file="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"

node=${AWM_NODE:-$(command -v node || true)}
[ -n "$node" ] || die "node is not on PATH. Install Node 24 (22.18 or later works)."

awm() { AWM_CONFIG=$config "$node" --no-warnings "$CLI" "$@"; }
daemon_running() { awm status 2>/dev/null | grep -q '^daemon: running'; }

# ExecStop of the unit: ask the daemon to stop, then wait for the supervisor
# (the unit's main process) to exit. systemd kills this after TimeoutStopSec.
if [ "$action" = _stop-daemon ]; then
  mainpid=${1:-}
  [ -n "$mainpid" ] || exit 0
  daemon_running && awm stop >/dev/null || true
  while kill -0 "$mainpid" 2>/dev/null; do sleep 1; done
  exit 0
fi

check_node() {
  local v major minor
  v=$("$node" -p process.versions.node)
  major=${v%%.*}; minor=${v#*.}; minor=${minor%%.*}
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 18 ]; }; then
    die "Node 22.18 or later is required, 24 recommended (found $v at $node)."
  fi
}

check_systemd() {
  systemctl --user show-environment >/dev/null 2>&1 ||
    die "no systemd user manager here (is XDG_RUNTIME_DIR set? log in through SSH or a desktop session, not su/sudo)."
}

# A double-quoted word for systemd. % starts a specifier everywhere; $ expands
# variables only in Exec*= lines.
sd_word() { local s=$1; s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//%/%%}; printf '"%s"' "$s"; }
sd_exec() { local s=$1; s=${s//\$/\$\$}; sd_word "$s"; }

unit_text() {
  cat <<EOF
# Managed by scripts/autostart.sh; rerun it instead of editing this file.
[Unit]
Description=AI Worker Manager daemon (awm supervise) for ${config//%/%%}
Documentation=file://${REPO//%/%%}/DESIGN.md

[Service]
Type=simple
WorkingDirectory=${REPO//%/%%}
Environment=$(sd_word "AWM_CONFIG=$config") $(sd_word "AWM_NODE=$node") $(sd_word "PATH=$PATH")
ExecStart=$(sd_exec "$node") --no-warnings $(sd_exec "$CLI") supervise
# Graceful stop: awm stop lets running turns finish. A plain SIGTERM would also
# reach the workers' claude processes and cut their turns off.
ExecStop=$(sd_exec "$SCRIPT") _stop-daemon \$MAINPID
TimeoutStopSec=120
# supervise restarts a crashed daemon itself; this covers supervise crashing.
# It exits 0 after awm stop, which is not restarted.
Restart=on-failure
RestartSec=30
# When the kernel OOM killer kills one process here (a worker's browser, a test
# run), keep the rest. The default (stop) SIGTERMs the whole unit, daemon
# included, and it exits 0, so nothing restarts it.
OOMPolicy=continue
# The daemon's output is in <dataDir>/logs/awm.log; the journal gets errors only.
StandardOutput=null
StandardError=journal

[Install]
WantedBy=default.target
EOF
}

linger_state() { loginctl show-user "$USER" --property=Linger --value 2>/dev/null || echo unknown; }

case $action in
  enable|install)
    check_node
    [ -f "$config" ] || die "config not found: $config (copy awm.config.example.json, or pass --config)."
    # Fail early on a bad config, with the manager's own message.
    awm status >/dev/null || die "awm status failed for $config; fix the config first."

    echo "Unit      : $unit_file"
    echo "Runs as   : $USER (systemd user service)"
    if [ $linger = 1 ]; then echo "Starts    : at boot (lingering on), keeps running after logout"
    else echo "Starts    : at your first login, stops after your last session ends (no lingering)"; fi
    echo "Command   : $node --no-warnings $CLI supervise"
    echo "Config    : $config"
    echo "Log       : <dataDir>/logs/awm.log of that config; supervisor errors: journalctl --user -u $unit"
    if [ $dry = 1 ]; then
      echo; echo "Dry run: nothing written. Unit file that would be written:"; echo
      unit_text
      exit 0
    fi

    check_systemd
    existed=0; [ -f "$unit_file" ] && existed=1
    mkdir -p "$(dirname "$unit_file")"
    unit_text > "$unit_file.tmp" && mv "$unit_file.tmp" "$unit_file"
    systemctl --user daemon-reload
    systemctl --user enable "$unit" 2>/dev/null
    if [ $existed = 1 ]; then echo; echo "Updated and enabled $unit."; else echo; echo "Installed and enabled $unit."; fi

    if [ $linger = 1 ] && [ "$(linger_state)" != yes ]; then
      if loginctl enable-linger "$USER" 2>/dev/null; then echo "Lingering turned on for $USER."
      else echo "WARNING: could not turn lingering on; run: sudo loginctl enable-linger $USER" >&2; fi
    fi

    if [ $now = 1 ]; then
      if systemctl --user is-active --quiet "$unit"; then
        echo "Restarting $unit (running turns finish first)..."
        systemctl --user restart "$unit"
        echo "Restarted."
      elif daemon_running; then
        echo "A daemon is already running for this config outside systemd; not starting $unit."
        echo "Stop it (awm stop), then: systemctl --user start $unit"
      else
        systemctl --user start "$unit"
        echo "Started. Check with: systemctl --user status $unit"
      fi
    elif systemctl --user is-active --quiet "$unit"; then
      echo "$unit is running with the old settings; apply them with: systemctl --user restart $unit"
    else
      echo "It starts at the next boot (or login). To start it now: systemctl --user start $unit"
    fi
    ;;

  disable|uninstall)
    check_systemd
    if [ -f "$unit_file" ]; then
      if systemctl --user is-active --quiet "$unit"; then
        echo "Stopping $unit (awm stop; running turns finish, at most 2 min)..."
      fi
      systemctl --user disable --now "$unit" 2>/dev/null || true
      rm -f "$unit_file"
      systemctl --user daemon-reload
      systemctl --user reset-failed "$unit" 2>/dev/null || true
      echo "Removed $unit. Logs and data are kept."
    else
      echo "No unit $unit_file (not installed)."
    fi
    if [ -f "$config" ] && daemon_running; then
      echo "A daemon is still running for this config; stopping it (awm stop)..."
      awm stop >/dev/null || true
      for _ in $(seq 45); do daemon_running || break; sleep 2; done
      daemon_running && echo "WARNING: the daemon is still running after 90 s (a long turn?). It stops after its running turns finish." >&2
    fi
    echo "Lingering is left $(linger_state) for $USER (turn it off with: loginctl disable-linger $USER)."
    ;;

  status)
    if [ -f "$unit_file" ]; then
      systemctl --user status "$unit" --no-pager --lines=5 2>/dev/null || true
    else
      echo "No unit $unit_file (not installed)."
    fi
    echo "Lingering for $USER: $(linger_state)"
    echo
    if [ -f "$config" ]; then awm status; else echo "Config not found: $config"; fi
    ;;

  *) die "unknown action: $action (enable, disable or status)" ;;
esac
