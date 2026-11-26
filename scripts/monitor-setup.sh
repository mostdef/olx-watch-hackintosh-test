#!/bin/zsh
# Install / remove the connectivity monitor as its own launchd agent. Changes nothing else (no Tailscale, power or app settings).
#   scripts/monitor-setup.sh install | uninstall | status | restart
set -e
LABEL=local.olx-watch.monitor; PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"; DOMAIN="gui/$(id -u)"
REL="${OLX_WATCH_RELEASE:-$HOME/olx-watch-release}"; DATA="${OLX_WATCH_DATA:-$HOME/olx-watch-data}"; NODE="${NODE_BIN:-$(command -v node)}"
case "$1" in
  install)
    [ -f "$REL/scripts/monitor.mjs" ] || { echo "✗ $REL/scripts/monitor.mjs not found — release first"; exit 1; }
    mkdir -p "$DATA/monitor" "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>$NODE</string><string>--disable-warning=ExperimentalWarning</string><string>scripts/monitor.mjs</string></array>
<key>WorkingDirectory</key><string>$REL</string>
<key>EnvironmentVariables</key><dict><key>OLX_WATCH_DATA</key><string>$DATA</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>$DATA/monitor/monitor.out</string><key>StandardErrorPath</key><string>$DATA/monitor/monitor.out</string>
</dict></plist>
XML
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    for i in 1 2 3 4 5; do launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null && break; sleep 1; done
    launchctl print "$DOMAIN/$LABEL" >/dev/null && echo "✓ installed $LABEL (logs: $DATA/monitor/)";;
  uninstall) launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true; rm -f "$PLIST"; echo "✓ removed $LABEL (logs kept in $DATA/monitor/ — delete that folder yourself if you want them gone)";;
  restart) launchctl kickstart -k "$DOMAIN/$LABEL" && echo "✓ restarted";;
  status) launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state =|pid =|last exit" || echo "not installed";;
  *) echo "usage: scripts/monitor-setup.sh install | uninstall | status | restart"; exit 2;;
esac
