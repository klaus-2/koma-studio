#!/bin/bash
set -euo pipefail

for tool in xvfb-run dbus-run-session dbus-send timeout openbox xprop; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "::error::required command not on PATH: ${tool}" >&2
    exit 1
  fi
done

if [[ "$#" -lt 1 ]]; then
  echo "::error::run-linux-xvfb-smoke.sh requires a command" >&2
  exit 1
fi

tmp_dir="$(mktemp -d)"
openbox_pid=""
openbox_pid_file="${tmp_dir}/openbox.pid"
dbus_conf="${tmp_dir}/dbus-session.conf"
openbox_log="${tmp_dir}/openbox.log"

cleanup() {
  local status=$?
  if [[ -z "${openbox_pid}" && -f "${openbox_pid_file}" ]]; then
    IFS= read -r openbox_pid <"${openbox_pid_file}" || true
  fi
  if [[ "${openbox_pid}" =~ ^[0-9]+$ ]] && [[ "${openbox_pid}" -gt 1 ]]; then
    kill "${openbox_pid}" 2>/dev/null || true
  fi
  if [[ -n "${tmp_dir}" && "${tmp_dir}" != "/" && -d "${tmp_dir}" ]]; then
    rm -rf "${tmp_dir}"
  fi
  exit "${status}"
}
trap cleanup EXIT

cat >"${dbus_conf}" <<'EOF'
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <keep_umask/>
  <listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
EOF

xvfb-run -a -s "-screen 0 1440x900x24 -ac +extension GLX +render -noreset" \
  dbus-run-session --config-file="${dbus_conf}" -- \
  env \
    GDK_BACKEND=x11 \
    NO_AT_BRIDGE=1 \
    GTK_USE_PORTAL=0 \
    WEBKIT_DISABLE_DMABUF_RENDERER=1 \
    WEBKIT_DISABLE_COMPOSITING_MODE=1 \
    LIBGL_ALWAYS_SOFTWARE=1 \
    KOMA_SMOKE_OPENBOX_LOG="${openbox_log}" \
  bash -c '
    set -euo pipefail
    pid_file="$1"
    shift
    if ! timeout 5 dbus-send --session --dest=org.freedesktop.DBus --type=method_call --print-reply --reply-timeout=2000 /org/freedesktop/DBus org.freedesktop.DBus.GetId >/dev/null; then
      echo "::error::Isolated D-Bus session bus did not reply to org.freedesktop.DBus.GetId" >&2
      exit 1
    fi
    portal_probe="$(timeout 5 dbus-send --session --dest=org.freedesktop.portal.Desktop --type=method_call --print-reply --reply-timeout=1000 /org/freedesktop/portal/desktop org.freedesktop.portal.Settings.Read string:org.freedesktop.appearance string:color-scheme 2>&1 || true)"
    case "$portal_probe" in
      *org.freedesktop.DBus.Error.ServiceUnknown*) ;;
      *)
        echo "::error::Isolated D-Bus session bus did not reject org.freedesktop.portal.Desktop with ServiceUnknown: ${portal_probe}" >&2
        exit 1
        ;;
    esac
    openbox >"$KOMA_SMOKE_OPENBOX_LOG" 2>&1 &
    echo $! >"$pid_file"
    ready=0
    for _ in $(seq 1 50); do
      if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q "window id # 0x"; then
        ready=1
        break
      fi
      sleep 0.1
    done
    if [ "$ready" != 1 ]; then
      echo "::error::Openbox did not advertise _NET_SUPPORTING_WM_CHECK" >&2
      cat "$KOMA_SMOKE_OPENBOX_LOG" >&2 || true
      exit 1
    fi
    exec "$@"
  ' bash "${openbox_pid_file}" "$@"
