#!/usr/bin/env bash
#
# Notch AI — muesca estilo macOS con asistente de voz para GNOME Shell 50.
#
# Instala la extension y, opcionalmente, la pila de voz (dictado, respuesta
# hablada y palabra de activacion "Hey Hermes").
#
#   ./instalar.sh              extension + voz (pregunta antes de descargar)
#   ./instalar.sh --solo-notch solo la muesca, sin nada de voz
#
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="boring-notch@adrian"
DESTINO="$HOME/.local/share/gnome-shell/extensions/$UUID"
VENV="$HOME/.hermes/hermes-agent/venv"
SOLO_NOTCH=false
[[ "${1:-}" == "--solo-notch" ]] && SOLO_NOTCH=true

azul()  { printf '\033[1;34m%s\033[0m\n' "$*"; }
verde() { printf '\033[1;32m  %s\033[0m\n' "$*"; }
aviso() { printf '\033[1;33m  %s\033[0m\n' "$*"; }

# ---------------------------------------------------------------- requisitos
azul "Comprobando el sistema"

VER="$(gnome-shell --version 2>/dev/null | grep -oE '[0-9]+' | head -1)"
if [[ "${VER:-0}" -lt 50 ]]; then
  aviso "Esta extension usa APIs de GNOME Shell 50 (detectado: ${VER:-ninguno})."
  aviso "En versiones anteriores fallara al arrancar."
  read -rp "  ¿Continuar de todos modos? [s/N] " r
  [[ "${r,,}" == "s" ]] || exit 1
fi

if [[ "${XDG_SESSION_TYPE:-}" != "wayland" ]]; then
  aviso "Sesion $XDG_SESSION_TYPE. Probado en Wayland; en X11 puede variar."
fi
verde "GNOME Shell $VER"

# ------------------------------------------------------------------ extension
azul "Instalando la muesca"
mkdir -p "$DESTINO"
cp "$DIR/$UUID"/{extension.js,panel-ia.js,stylesheet.css,metadata.json} "$DESTINO/"
cp "$DIR/$UUID"/{voz.py,escucha.py} "$DESTINO/" 2>/dev/null || true
verde "Copiada en $DESTINO"

gnome-extensions enable "$UUID" 2>/dev/null \
  && verde "Activada" \
  || aviso "Se activara sola al reiniciar sesion (GNOME aun no la ve)."

# ---------------------------------------------------------------------- dock
if [[ -f "$DIR/tools/fix-dock.sh" ]]; then
  chmod +x "$DIR/tools/fix-dock.sh"
  azul "Dock (opcional)"
  echo "  Dash2Dock Animated tiene un fallo conocido: al ocultarse deja de"
  echo "  poderse pulsar el borde inferior de las ventanas maximizadas, y a"
  echo "  veces no aparece tras iniciar sesion. El vigilante lo reconstruye"
  echo "  solo cuando ocurre."
  read -rp "  ¿Instalar el vigilante del dock? [s/N] " r
  if [[ "${r,,}" == "s" ]]; then
    "$DIR/tools/fix-dock.sh" --vigilar && verde "Vigilante instalado"
  fi
fi

# ----------------------------------------------------------------------- voz
if [[ "$SOLO_NOTCH" == true ]]; then
  azul "Listo (sin la pila de voz)"
  echo
  echo "  Reinicia la sesion para ver la muesca."
  exit 0
fi

azul "Asistente de voz (opcional)"
echo "  El panel de IA puede dictarse y responder hablando. Necesita:"
echo "    - Python con faster-whisper y piper-tts   (~200 MB de dependencias)"
echo "    - modelos de voz Whisper small + Piper es_ES   (~600 MB)"
echo "    - pw-record y pw-play (PipeWire, ya presente en GNOME moderno)"
read -rp "  ¿Instalar la pila de voz? [s/N] " r
if [[ "${r,,}" != "s" ]]; then
  azul "Listo (sin voz)"
  echo
  echo "  Reinicia la sesion. El panel funcionara escribiendo."
  exit 0
fi

# Interprete: se reutiliza el venv de Hermes si existe; si no, uno propio.
if [[ ! -x "$VENV/bin/python" ]]; then
  aviso "No hay venv de Hermes. Creando uno propio en ~/.notch-ai/venv"
  VENV="$HOME/.notch-ai/venv"
  python3 -m venv "$VENV" || { aviso "No se pudo crear el entorno."; exit 1; }
fi

if command -v uv >/dev/null 2>&1; then
  uv pip install --python "$VENV/bin/python" faster-whisper piper-tts
else
  "$VENV/bin/python" -m pip install -q faster-whisper piper-tts
fi

# La ruta del interprete se fija en los scripts: los lanza gnome-shell,
# que no hereda el PATH de tu terminal.
sed -i "s|\$HOME/.hermes/hermes-agent/venv|$VENV|g" "$DESTINO"/*.py 2>/dev/null || true

azul "Descargando modelos"
mkdir -p "$HOME/.hermes/voces"
BASE="https://huggingface.co/rhasspy/piper-voices/resolve/main/es/es_ES/sharvard/medium"
for f in es_ES-sharvard-medium.onnx es_ES-sharvard-medium.onnx.json; do
  [[ -f "$HOME/.hermes/voces/$f" ]] || \
    curl -sL --fail -o "$HOME/.hermes/voces/$f" "$BASE/$f" \
      || aviso "No se pudo descargar $f"
done
verde "Voz en castellano lista"

# Whisper se descarga solo la primera vez; se fuerza aqui para que el
# primer dictado real no tenga que esperar.
"$VENV/bin/python" - <<'PY' 2>/dev/null || true
from faster_whisper import WhisperModel
for m in ('small', 'tiny'):
    WhisperModel(m, device='cpu', compute_type='int8')
    print(f'  modelo {m} listo')
PY

# ------------------------------------------------------------ "Hey Hermes"
if [[ -f "$DIR/tools/hey-hermes.py" ]] && command -v hermes >/dev/null 2>&1; then
  azul "Palabra de activacion (opcional)"
  echo "  Un servicio escucha el microfono en segundo plano y abre el panel"
  echo "  al oir \"Hey Hermes\". El audio NO sale de este equipo: se procesa"
  echo "  con Whisper local. El indicador del microfono quedara encendido"
  echo "  de forma permanente, que es lo honesto: esta escuchando."
  read -rp "  ¿Activar \"Hey Hermes\"? [s/N] " r
  if [[ "${r,,}" == "s" ]]; then
    mkdir -p "$HOME/.local/bin" "$HOME/.config/systemd/user"
    cp "$DIR/tools/hey-hermes.py" "$HOME/.local/bin/"
    chmod +x "$HOME/.local/bin/hey-hermes.py"
    cat > "$HOME/.config/systemd/user/hey-hermes.service" <<EOF
[Unit]
Description=Palabra de activacion "Hey Hermes" para el panel de IA

[Service]
ExecStart=$VENV/bin/python $HOME/.local/bin/hey-hermes.py
Restart=on-failure
RestartSec=5
Nice=10

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now hey-hermes.service \
      && verde "Escuchando. Para pararlo: systemctl --user disable --now hey-hermes"
  fi
fi

# -------------------------------------------------------------------- atajos
azul "Atajos de teclado"
SC=org.gnome.settings-daemon.plugins.media-keys
K=/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings
DBUS="gdbus call --session --dest org.gnome.Shell --object-path /com/adrian/BoringNotch --method com.adrian.BoringNotch"

anadir_atajo() {  # nombre_clave  binding  titulo  metodo
  local ruta="$K/$1/"
  local actual nueva
  actual="$(gsettings get $SC custom-keybindings)"
  if [[ "$actual" != *"$ruta"* ]]; then
    nueva="$(python3 -c "
import ast
l = ast.literal_eval('''$actual''')
l.append('$ruta')
print(str(l).replace(\"'\", '\"'))")"
    gsettings set $SC custom-keybindings "$nueva"
  fi
  local p="$SC.custom-keybinding:$ruta"
  gsettings set "$p" name "$3"
  gsettings set "$p" command "$DBUS.$4"
  gsettings set "$p" binding "$2"
}

anadir_atajo macsetup-iachat    '<Control><Alt>a' 'IA: panel'                        AbrirPanelIA
anadir_atajo macsetup-iaexp     '<Control><Alt>e' 'IA: preguntar sobre la seleccion' PreguntarSeleccion
anadir_atajo macsetup-iapantalla '<Control><Alt>g' 'IA: preguntar sobre la pantalla' PreguntarPantalla
verde "Ctrl+Alt+A (panel) · Ctrl+Alt+E (seleccion) · Ctrl+Alt+G (pantalla)"

echo
azul "Instalacion completada"
echo
echo "  REINICIA LA SESION: GNOME cachea los modulos de las extensiones y"
echo "  no hay forma de recargarlos en caliente en Wayland."
echo
echo "  Despues:  pasa el raton por la muesca para abrirla,"
echo "            Ctrl+Alt+A para el asistente."
