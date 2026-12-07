#!/usr/bin/env bash
#
# Reconstruye el dock. Arregla el fallo por el que, con autoocultado activo,
# deja de poderse pulsar los botones del borde inferior de las ventanas
# maximizadas.
#
# Uso:  ./fix-dock.sh              reconstruir ahora
#       ./fix-dock.sh --vigilar    instalar el vigilante automatico
#       ./fix-dock.sh --parar      desinstalar el vigilante
#       ./fix-dock.sh --seguir     (interno) bucle del vigilante
#
# El vigilante NO es un temporizador: sigue el diario del sistema en vivo
# y reconstruye a los pocos segundos de aparecer la firma del fallo
# ("this.dash is null" / "unable to layout"). Un temporizador ciego
# reconstruia sin motivo y aun asi dejaba minutos de dock roto.

set -uo pipefail

UUID="dash2dock-lite@icedman.github.com"
SERVICIO="$HOME/.config/systemd/user/fix-dock.service"
TEMPORIZADOR="$HOME/.config/systemd/user/fix-dock.timer"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INTERVALO="${FIX_DOCK_MIN:-8}"    # minutos

recargar() {
  gnome-extensions disable "$UUID" 2>/dev/null
  sleep 3
  gnome-extensions enable "$UUID" 2>/dev/null
}

case "${1:-}" in
  --vigilar)
    mkdir -p "$HOME/.config/systemd/user"
    # se retira el temporizador antiguo si existia
    systemctl --user disable --now fix-dock.timer 2>/dev/null
    rm -f "$TEMPORIZADOR"
    cat > "$SERVICIO" <<EOF
[Unit]
Description=Vigilante del dock: reconstruye al detectar el fallo

[Service]
ExecStart=/usr/bin/env bash "$DIR/fix-dock.sh" --seguir
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
    # Reconstruccion unica al iniciar sesion: el bug de la referencia
    # muerta al Dash aparece en la carrera del arranque, ANTES de que el
    # vigilante empiece a seguir el diario, y ademas puede no dejar rastro.
    cat > "$HOME/.config/systemd/user/fix-dock-arranque.service" <<EOF
[Unit]
Description=Reconstruye el dock al iniciar sesion

[Service]
Type=oneshot
ExecStart=/usr/bin/env bash "$DIR/fix-dock.sh"
EOF
    cat > "$HOME/.config/systemd/user/fix-dock-arranque.timer" <<EOF
[Unit]
Description=Dock: reconstruccion unica tras iniciar sesion

[Timer]
OnStartupSec=18

[Install]
WantedBy=timers.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now fix-dock.service
    systemctl --user enable fix-dock-arranque.timer
    echo "  Vigilante activo: reconstruye al detectar el fallo y al iniciar sesion."
    echo "  Para pararlo:  $0 --parar"
    ;;

  --seguir)
    ultima=0
    journalctl --user -f -o cat --since now 2>/dev/null | \
    while IFS= read -r linea; do
      case "$linea" in
        *"this.dash is null"*|*"unable to layout"*)
          ahora=$(date +%s)
          # Con el dock roto el diario escupe cientos de lineas por
          # segundo: sin este freno se reconstruiria en bucle.
          if (( ahora - ultima > 90 )); then
            ultima=$ahora
            echo "fallo detectado, reconstruyendo dock"
            recargar
          fi
          ;;
      esac
    done
    ;;

  --parar)
    systemctl --user disable --now fix-dock.service 2>/dev/null
    systemctl --user disable --now fix-dock.timer 2>/dev/null
    systemctl --user disable --now fix-dock-arranque.timer 2>/dev/null
    rm -f "$SERVICIO" "$TEMPORIZADOR" \
      "$HOME/.config/systemd/user/fix-dock-arranque.service" \
      "$HOME/.config/systemd/user/fix-dock-arranque.timer"
    systemctl --user daemon-reload
    echo "  Vigilante desinstalado."
    ;;

  *)
    recargar
    command -v notify-send >/dev/null 2>&1 && \
      notify-send -a "Dock" -i "preferences-desktop" "Dock reconstruido" 2>/dev/null
    echo "  Dock reconstruido."
    ;;
esac
