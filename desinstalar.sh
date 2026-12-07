#!/usr/bin/env bash
# Retira Notch AI: extension, servicios de voz y atajos.
set -uo pipefail
UUID="boring-notch@adrian"

gnome-extensions disable "$UUID" 2>/dev/null
rm -rf "$HOME/.local/share/gnome-shell/extensions/$UUID"

for s in hey-hermes fix-dock fix-dock-arranque; do
  systemctl --user disable --now "$s.service" 2>/dev/null
  systemctl --user disable --now "$s.timer" 2>/dev/null
  rm -f "$HOME/.config/systemd/user/$s."{service,timer}
done
systemctl --user daemon-reload
rm -f "$HOME/.local/bin/hey-hermes.py"

SC=org.gnome.settings-daemon.plugins.media-keys
K=/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings
ACTUAL="$(gsettings get $SC custom-keybindings)"
NUEVA="$(python3 -c "
import ast
l = ast.literal_eval('''$ACTUAL''')
l = [x for x in l if 'macsetup-ia' not in x]
print(str(l).replace(\"'\", '\"'))")"
gsettings set $SC custom-keybindings "$NUEVA"

echo "  Notch AI desinstalado. Reinicia la sesion."
echo "  Se conservan los modelos de voz (~/.hermes/voces, ~/.cache/huggingface)."
echo "  Para borrarlos tambien:  rm -rf ~/.hermes/voces ~/.cache/huggingface"
