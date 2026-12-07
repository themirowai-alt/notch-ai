import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import Soup from 'gi://Soup';
import GdkPixbuf from 'gi://GdkPixbuf';
import Pango from 'gi://Pango';
import Cogl from 'gi://Cogl';
import GWeather from 'gi://GWeather';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {DBusEventSource} from 'resource:///org/gnome/shell/ui/calendar.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';
import * as Weather from 'resource:///org/gnome/shell/misc/weather.js';

import {PanelIA} from './panel-ia.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';

// Geometria de la muesca
const COLLAPSED_W = 300;
const COLLAPSED_H = 40;
// Valores de respaldo: normalmente se usa el tamano medido del contenido.
const EXPANDED_W = 500;
const EXPANDED_H = 170;

// Animacion suave y lenta, sin rebote: EASE_OUT_EXPO frena muy
// progresivamente al final, que es la sensacion del dock.
// EASE_OUT_QUINT arranca mas suave que EXPO (que sale disparado) y tiene
// una cola larga: es la curva que se siente menos brusca.
// Medido fotograma a fotograma sobre el video de NeatNook (60 fps): la
// apertura arranca en ~250 ms y asienta en ~540 ms, o sea unos 290 ms. La
// progresion del alto (63>82>97>132>183>205>216>233>246>250 px) es lenta
// al principio, rapida en medio y suave al final: eso NO es un ease-out,
// es una curva simetrica. Y no hay rebote: ningun fotograma se pasa del
// tamano final para luego volver.
const OPEN_MS = 300;
const CLOSE_MS = 240;
const OPEN_MODE = Clutter.AnimationMode.EASE_IN_OUT_CUBIC;
const CLOSE_MODE = Clutter.AnimationMode.EASE_IN_OUT_CUBIC;
// Desenfoque del contenido al entrar y al salir: es la firma de NeatNook.
// El contenido no aparece nitido de golpe, se enfoca segun llega.
// OJO: en GNOME 50 la propiedad es "radius", NO "sigma" (se renombro en
// GNOME 46). Con sigma el constructor lanza excepcion y no hay desenfoque.
// La equivalencia es radius ~ sigma * 3: el propio Shell usa radius 90
// donde antes ponia sigma 30.
const BLUR_RADIO = 42;
// Pequena espera antes de abrir: evita que se dispare al pasar de largo.
const HOVER_DELAY_MS = 130;

const BAR_COUNT = 5;

// Radio del filete concavo que une la muesca con el borde de la pantalla.
// El actor es FILETE px mas ancho por cada lado que el cuerpo visible.
const FILETE = 20;
const RADIO_CERRADA = 22;
// Sapphire salta de 10 cerrado a 40 abierto: el contraste entre estados es
// parte del efecto. El nuestro iba de 22 a 30, demasiado timido.
const RADIO_ABIERTA = 40;

// Pre-expansion al pasar el raton, ANTES de abrirse (Sapphire scaleFactor
// 1.10 con su propio muelle). Es lo que hace que la muesca se sienta viva
// al acercarte en vez de estar muerta hasta que se abre del todo.
const HOVER_ESCALA = 1.10;

// Muelles copiados de Sapphire (NotchConfiguration.swift). SwiftUI los
// define con response/dampingFraction; Clutter no tiene muelles, asi que
// abajo se implementa la formula y se anima a mano.
//   response       = periodo natural del muelle en segundos
//   damping  < 1   = rebota;  = 1 = frena justo sin pasarse
// Las duraciones NO son libres: hay que darle al muelle el tiempo que
// necesita para asentarse, o el ultimo tramo se pega de golpe. Calculadas
// para que quede dentro del 0.3% del destino (cerrar con 260 ms se quedaba
// al 97.7% y daba un tiron visible al final).
const MUELLE_ABRIR  = {response: 0.40, damping: 0.55, ms: 610};
const MUELLE_CERRAR = {response: 0.30, damping: 0.98, ms: 370};
const MUELLE_HOVER  = {response: 0.25, damping: 0.55, ms: 380};
// Muelles medidos del codigo de Sapphire: el desplazamiento de la letra
// usa spring(0.8, 0.8) (LyricsView.swift) y el calendario spring(0.4, 0.8)
// (CalendarWidgetView.swift). Duraciones = tiempo real de asentamiento.
const MUELLE_LETRA = {response: 0.8, damping: 0.8, ms: 760};
const MUELLE_ROSCA = {response: 0.4, damping: 0.8, ms: 400};
const LY_ALTO = 52;      // alto fijo por linea, como el lineSpacing de Sapphire
const LY_VISOR = 312;    // alto del visor: 6 lineas justas

// Notificacion como actividad compacta en la muesca (la idea de las Live
// Activities de Sapphire). No abre el panel entero: crece lo justo, ensena
// app + titulo + cuerpo, y se recoge sola.
// Reparto en barra de widgets, como Sapphire (WidgetLayoutPolicy.swift).
// Cada widget declara su ancho, van separados por divisores, y la barra
// ocupa una fraccion de la pantalla en vez de encogerse al contenido.
const ANCHO_WIDGET = {musica: 300, tiempo: 210, calendario: 200};
const SEP_WIDGET = 18;      // interWidgetSpacing
const DIVISOR_W = 1;        // dividerWidth
const FRACCION_PANTALLA = 0.42;

const NOTIF_W = 430;
const NOTIF_H = 58;
const NOTIF_MS = 4500;

const PlayerIface = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="PlayPause"/>
    <method name="Next"/>
    <method name="Previous"/>
    <method name="SetPosition"><arg type="o" direction="in"/><arg type="x" direction="in"/></method>
    <method name="Seek"><arg type="x" direction="in"/></method>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
  </interface>
</node>`;

const AppIface = `
<node>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
  </interface>
</node>`;

// Interfaz para abrir el panel desde un atajo de teclado externo.
const NotchIface = `
<node>
  <interface name="com.adrian.BoringNotch">
    <method name="AbrirPanelIA"/>
    <method name="PreguntarSeleccion"/>
    <method name="PreguntarPantalla"/>
    <method name="AbrirPanelIAVoz"/>
  </interface>
</node>`;

const PlayerProxy = Gio.DBusProxy.makeProxyWrapper(PlayerIface);
const AppProxy = Gio.DBusProxy.makeProxyWrapper(AppIface);

export default class BoringNotchExtension extends Extension {
    enable() {
        this._players = new Map();
        this._timeouts = [];
        this._expanded = false;
        this._lastArt = null;
        this._cpuPrev = null;
        this._artFile = GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'boring-notch-art']);

        this._buildNotch();
        this._hidePanelClock();

        this._panelIA = new PanelIA();
        this._dbus = Gio.DBusExportedObject.wrapJSObject(NotchIface, {
            AbrirPanelIA: () => this._panelIA?.abrir(),
            PreguntarSeleccion: () => this._preguntarSeleccion(),
            PreguntarPantalla: () => this._preguntarPantalla(),
            AbrirPanelIAVoz: () => this._panelIA?.abrirConVoz(),
        });
        this._dbus.export(Gio.DBus.session, '/com/adrian/BoringNotch');
        this._initGuardianDock();
        this._initEvents();
        this._initNotificaciones();
        this._initVolume();
        this._initWeather();
        this._watchPlayers();

        // Relojes internos: uno lento para fecha/hora/CPU, uno rapido para
        // la posicion de reproduccion, y otro para el visualizador.
        this._addTimeout(1, () => this._tickSlow());
        this._addTimeout(1, () => this._tickPosition());
        this._addTimeout(0, () => this._tickBars(), 55);

        this._tickSlow();
        this._render();
    }

    disable() {
        // --- temporizadores ---
        for (const id of this._timeouts)
            GLib.Source.remove(id);
        this._timeouts = [];

        // --- dbus ---
        if (this._nameOwnerId) {
            Gio.DBus.session.signal_unsubscribe(this._nameOwnerId);
            this._nameOwnerId = null;
        }
        for (const name of [...this._players.keys()])
            this._removePlayer(name);
        this._players.clear();

        if (this._artCancel) {
            this._artCancel.cancel();
            this._artCancel = null;
        }
        if (this._prevArtPath) {
            try {
                GLib.unlink(this._prevArtPath);
            } catch (e) {
                // ya borrado
            }
            this._prevArtPath = null;
        }

        if (this._hoverTimer) {
            GLib.Source.remove(this._hoverTimer);
            this._hoverTimer = null;
        }

        // --- volumen ---
        if (this._sink && this._sinkVolId) {
            try {
                this._sink.disconnect(this._sinkVolId);
            } catch (e) {
                // sumidero ya destruido
            }
        }
        this._sinkVolId = null;
        this._sink = null;
        if (this._mixer && this._sinkChangedId) {
            try {
                this._mixer.disconnect(this._sinkChangedId);
            } catch (e) {
                // mezclador ya destruido
            }
        }
        this._sinkChangedId = null;
        this._mixer = null;

        // --- meteorologia ---
        if (this._weather) {
            if (this._weatherChangedId)
                this._weather.disconnect(this._weatherChangedId);
            this._weatherChangedId = null;
            this._weather = null;
        }

        // --- calendario ---
        const dm = Main.panel?.statusArea?.dateMenu;
        if (dm && this._calCerradoId) {
            try {
                dm.menu.disconnect(this._calCerradoId);
            } catch (e) {
                // menu ya destruido
            }
            this._calCerradoId = null;
        }
        if (this._eventSource) {
            if (this._eventsChangedId)
                this._eventSource.disconnect(this._eventsChangedId);
            this._eventsChangedId = null;
            this._eventSource.destroy?.();
            this._eventSource = null;
        }

        // --- ui ---
        if (this._monitorsId) {
            Main.layoutManager.disconnect(this._monitorsId);
            this._monitorsId = null;
        }
        if (this._notch) {
            Main.layoutManager.removeChrome(this._notch);
            this._notch.destroy();
            this._notch = null;
        }

        if (this._dockAjustes && this._dockTapado)
            this._dockAjustes.set_boolean('autohide-dash', true);
        this._pararMuelle(this._notch, 'geom');
        this._pararMuelle(this._notch, 'escala');
        this._apagarCamara();

        if (this._notifTimer) {
            GLib.Source.remove(this._notifTimer);
            this._notifTimer = null;
        }
        for (const [fuente, id] of this._notifIds ?? []) {
            try {
                fuente.disconnect(id);
            } catch (e) {
                // la fuente ya se destruyo con su notificacion
            }
        }
        this._notifIds = [];
        if (this._fuenteId) {
            Main.messageTray?.disconnect(this._fuenteId);
            this._fuenteId = null;
        }

        if (this._dbus) {
            this._dbus.unexport();
            this._dbus = null;
        }
        if (this._panelIA) {
            this._panelIA.destroy();
            this._panelIA = null;
        }

        this._restorePanelClock();
    }

    _addTimeout(seconds, fn, ms = null) {
        const id = ms !== null
            ? GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                fn();
                return GLib.SOURCE_CONTINUE;
            })
            : GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
                fn();
                return GLib.SOURCE_CONTINUE;
            });
        this._timeouts.push(id);
        return id;
    }

    // ------------------------------------------------- reloj del panel ---

    // La muesca sustituye al reloj: se oculta el dateMenu de GNOME.
    _hidePanelClock() {
        const dm = Main.panel?.statusArea?.dateMenu;
        if (!dm)
            return;
        this._clockWasVisible = dm.container.visible;
        dm.container.hide();
    }

    _restorePanelClock() {
        const dm = Main.panel?.statusArea?.dateMenu;
        if (!dm)
            return;
        if (this._clockWasVisible !== false)
            dm.container.show();
    }

    // ------------------------------------------------------------- UI ---

    _buildNotch() {
        // El fondo NO se pinta con CSS: border-radius solo hace esquinas
        // convexas, y necesitamos concavas arriba para que la muesca parezca
        // brotar del borde de la pantalla. Se dibuja con Cairo.
        this._notch = new St.Widget({
            style_class: 'boring-notch',
            reactive: true,
            track_hover: true,
            layout_manager: new Clutter.BinLayout(),
        });

        this._fondo = new St.DrawingArea({x_expand: true, y_expand: true});
        this._fondo.connect('repaint', () => this._pintarFondo());
        this._notch.add_child(this._fondo);

        this._contenido = new St.BoxLayout({
            style_class: 'notch-contenido',
            vertical: true,
            clip_to_allocation: true,
        });
        this._notch.add_child(this._contenido);

        this._notch.set_size(COLLAPSED_W + 2 * FILETE, COLLAPSED_H);

        this._buildCollapsed();
        this._buildExpanded();

        this._buildNotif();

        this._contenido.add_child(this._collapsed);
        this._contenido.add_child(this._notif);
        this._contenido.add_child(this._expandedBox);

        this._notch.connect('notify::hover', () => {
            if (this._hoverTimer) {
                GLib.Source.remove(this._hoverTimer);
                this._hoverTimer = null;
            }
            if (this._notch.hover) {
                this._preExpandir(true);
                this._hoverTimer = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, HOVER_DELAY_MS, () => {
                        this._hoverTimer = null;
                        if (this._notch?.hover)
                            this._open();
                        return GLib.SOURCE_REMOVE;
                    });
            } else {
                // En una vista de detalle (espejo, tiempo, letras) el
                // cierre por sacar el raton se suprime: al abrirse, la
                // tarjeta es mas estrecha que la barra y el cursor queda
                // fuera sin que el usuario se haya movido — se cerraba
                // sola nada mas abrir. Se sale con el boton de volver.
                if (this._vistaCam || this._vistaDetalle ||
                    this._vistaLetras)
                    return;
                this._preExpandir(false);
                this._close();
            }
        });

        // Rueda del raton sobre la muesca: sube y baja el volumen.
        this._notch.connect('scroll-event', (a, ev) => this._onScroll(ev));

        // GNOME 50: addChrome solo admite trackFullscreen y affectsStruts.
        // addTopChrome la dibuja por encima de las ventanas, como una muesca real.
        Main.layoutManager.addTopChrome(this._notch, {
            trackFullscreen: true,
        });

        this._place(COLLAPSED_W + 2 * FILETE);
        this._monitorsId = Main.layoutManager.connect(
            'monitors-changed', () => this._place(
                this._expanded ? (this._openW ?? EXPANDED_W)
                    : COLLAPSED_W + 2 * FILETE));
    }

    // Actividad de notificacion: icono de la app + titulo + cuerpo.
    _buildNotif() {
        this._notif = new St.BoxLayout({
            style_class: 'notch-notif',
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._notifIcon = new St.Icon({
            style_class: 'notch-notif-icono',
            icon_size: 26,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const texto = new St.BoxLayout({
            style_class: 'notch-notif-texto',
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._notifTitulo = new St.Label({style_class: 'notch-notif-titulo'});
        this._notifCuerpo = new St.Label({style_class: 'notch-notif-cuerpo'});
        for (const l of [this._notifTitulo, this._notifCuerpo])
            l.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        texto.add_child(this._notifTitulo);
        texto.add_child(this._notifCuerpo);
        this._notif.add_child(this._notifIcon);
        this._notif.add_child(texto);
    }

    _initNotificaciones() {
        const bandeja = Main.messageTray;
        if (!bandeja)
            return;
        this._notifIds = [];
        const engancha = fuente => {
            const id = fuente.connect('notification-added',
                (_f, n) => this._mostrarNotif(n));
            this._notifIds.push([fuente, id]);
        };
        for (const f of bandeja.getSources())
            engancha(f);
        this._fuenteId = bandeja.connect('source-added',
            (_b, f) => engancha(f));
    }

    _mostrarNotif(n) {
        // Si la muesca ya esta abierta no la interrumpimos: el usuario esta
        // mirando otra cosa y robarle la vista seria peor que esperar.
        if (!this._notch || this._expanded || !n)
            return;
        try {
            this._notifTitulo.text = n.title || n.source?.title || '';
            this._notifCuerpo.text = (n.body || '').replace(/\s+/g, ' ').trim();
            this._notifIcon.gicon = n.gicon ?? n.source?.icon ?? null;
        } catch (e) {
            return;
        }

        if (this._notifTimer) {
            GLib.Source.remove(this._notifTimer);
            this._notifTimer = null;
        }

        this._collapsed.hide();
        this._notif.show();
        this._notif.opacity = 0;
        this._enNotif = true;
        // Sin duplicados: al ensenarla aqui, el banner de GNOME se calla.
        try {
            n.acknowledged = true;
        } catch (e) {
            // notificacion destruida a mitad: da igual
        }

        const w = NOTIF_W + 2 * FILETE;
        const mon = Main.layoutManager.primaryMonitor;
        this._notch.remove_all_transitions();
        this._notch.scale_x = 1;
        this._notch.scale_y = 1;
        this._muelle(this._notch, {
            width: w,
            height: NOTIF_H,
            x: mon ? mon.x + Math.floor((mon.width - w) / 2) : 0,
        }, MUELLE_ABRIR);
        this._notif.ease({
            opacity: 255,
            duration: Math.round(OPEN_MS * 0.6),
            delay: Math.round(OPEN_MS * 0.25),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._desenfocar(this._notif, BLUR_RADIO, 0,
            Math.round(OPEN_MS * 0.65), Math.round(OPEN_MS * 0.25));
        this._fondo?.queue_repaint();

        this._notifTimer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, NOTIF_MS, () => {
                this._notifTimer = null;
                this._ocultarNotif();
                return GLib.SOURCE_REMOVE;
            });
    }

    _ocultarNotif() {
        if (!this._notch || !this._enNotif)
            return;
        this._enNotif = false;
        const w = COLLAPSED_W + 2 * FILETE;
        const mon = Main.layoutManager.primaryMonitor;
        this._notif.ease({
            opacity: 0,
            duration: Math.round(CLOSE_MS * 0.4),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._notch.remove_all_transitions();
        this._muelle(this._notch, {
            width: w,
            height: COLLAPSED_H,
            x: mon ? mon.x + Math.floor((mon.width - w) / 2) : 0,
        }, MUELLE_CERRAR, () => {
            if (!this._notch)
                return;
            this._notif.hide();
            if (!this._expanded)
                this._collapsed.show();
            this._fondo?.queue_repaint();
        });
    }

    // Estado cerrado: miniatura + reloj (sustituye al del panel) + barras
    _buildCollapsed() {
        // y_expand ademas de y_align: sin expandir, la caja se queda pegada
        // arriba y el reloj no queda centrado en el alto de la muesca.
        this._collapsed = new St.BoxLayout({
            style_class: 'notch-collapsed',
            vertical: false,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._miniArt = new St.Widget({
            style_class: 'notch-mini-art',
            y_align: Clutter.ActorAlign.CENTER,
            layout_manager: new Clutter.BinLayout(),
        });
        // Pivote al centro: sin esto giraria alrededor de su esquina.
        this._miniArt.set_pivot_point(0.5, 0.5);

        // Respaldo del disco cerrado. Brave viene empaquetado como snap y
        // publica la portada en /tmp/snap-private-tmp (root:root 0700), que
        // gnome-shell no puede leer. Sin esto el disco quedaba negro sobre
        // negro y no se distinguia nada.
        this._miniFallback = new St.Icon({
            style_class: 'notch-mini-fallback',
            icon_size: 22,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._miniArt.add_child(this._miniFallback);

        this._clockLabel = new St.Label({
            style_class: 'notch-clock',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        this._clockLabel.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);

        this._bars = new St.BoxLayout({
            style_class: 'notch-bars',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._barActors = [];
        for (let i = 0; i < BAR_COUNT; i++) {
            const b = new St.Widget({
                style_class: 'notch-bar',
                y_align: Clutter.ActorAlign.END,
            });
            // Alto fijo por CSS: lo que se anima es la escala vertical,
            // porque el BoxLayout ignora cualquier height que le pongamos.
            b.set_pivot_point(0.5, 1.0);
            b.scale_y = 0.2;
            this._barActors.push(b);
            this._bars.add_child(b);
        }

        this._collapsed.add_child(this._miniArt);
        this._collapsed.add_child(this._clockLabel);
        this._collapsed.add_child(this._bars);
    }

    _buildExpanded() {
        this._expandedBox = new St.BoxLayout({
            style_class: 'notch-expanded',
            vertical: true,
            visible: false,
        });

        // ---- fila superior de iconos ----
        const top = new St.BoxLayout({style_class: 'notch-top'});
        top.add_child(this._mkIconBtn('go-home-symbolic',
            () => this._openApp('org.gnome.Nautilus.desktop')));
        top.add_child(this._mkIconBtn('mail-inbox-symbolic',
            () => this._abrirCalendario()));

        // Selector de reproductores: un boton por cada fuente activa.
        // Solo aparece cuando hay mas de una sonando a la vez.
        this._playerBar = new St.BoxLayout({style_class: 'notch-players'});
        top.add_child(this._playerBar);

        const spacer = new St.Widget({x_expand: true});
        top.add_child(spacer);

        // En vez de bateria (esto es un sobremesa) mostramos la temperatura
        // de la ubicacion configurada en GNOME.
        this._weatherIcon = new St.Icon({
            style_class: 'notch-weather-icon',
            icon_size: 15,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._cpuLabel = new St.Label({
            style_class: 'notch-cpu',
            y_align: Clutter.ActorAlign.CENTER,
        });
        // El icono chico de la fila superior se retira: el widget grande
        // de la barra ya ensena el estado del cielo con mas detalle.
        this._weatherIcon.visible = false;
        top.add_child(this._weatherIcon);
        // En Ubuntu 26.04 el .desktop es org.gnome.Settings, no
        // gnome-control-center: con el id viejo el boton no hacia nada.
        top.add_child(this._mkIconBtn('camera-web-symbolic',
            () => this._mostrarCamara()));

        // Boton de IA: abre el panel de Claude del propio notch, como el
        // boton de Gemini de Sapphire pero con lo que ya hay conectado.
        top.add_child(this._mkIconBtn('starred-symbolic',
            () => {
                this._close();
                this._panelIA?.abrir();
            }));

        // La hora tambien en la vista abierta: al expandirse, el reloj del
        // estado cerrado desaparece y no habia forma de ver la hora.
        this._topClock = new St.Label({
            style_class: 'notch-top-clock',
            y_align: Clutter.ActorAlign.CENTER,
        });
        top.add_child(this._topClock);

        top.add_child(this._mkIconBtn('emblem-system-symbolic',
            () => this._openApp('org.gnome.Settings.desktop')));
        top.add_child(this._cpuLabel);
        this._expandedBox.add_child(top);

        // ---- fila principal ----
        const main = new St.BoxLayout({style_class: 'notch-main'});

        // Caratula con distintivo del reproductor
        const artStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'notch-art-stack',
        });
        // La caratula se pinta con background-image por CSS: es mucho mas
        // fiable que un gicon para imagenes arbitrarias de cualquier tamano.
        this._art = new St.Widget({style_class: 'notch-art'});
        // Respaldo: si la portada no se puede leer (p.ej. navegadores snap,
        // que la dejan en su /tmp privado) mostramos el icono de la app.
        this._artFallback = new St.Icon({
            style_class: 'notch-art-fallback',
            icon_size: 46,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._badge = new St.Icon({
            style_class: 'notch-badge',
            icon_size: 26,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.END,
        });
        artStack.add_child(this._art);
        artStack.add_child(this._artFallback);
        artStack.add_child(this._badge);

        // Informacion + progreso + controles
        const info = new St.BoxLayout({
            style_class: 'notch-info',
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title = new St.Label({style_class: 'notch-title'});
        this._artist = new St.Label({style_class: 'notch-artist'});
        for (const l of [this._title, this._artist]) {
            l.clutter_text.set_line_wrap(false);
            l.clutter_text.set_ellipsize(3); // ELLIPSIZE_END
        }

        // Una sola etiqueta: el separador expansible que habia antes
        // empujaba la duracion fuera de su columna y descuadraba la fila.
        const times = new St.BoxLayout({style_class: 'notch-times'});
        this._timeLabel = new St.Label({style_class: 'notch-time'});
        times.add_child(this._timeLabel);

        const controls = new St.BoxLayout({
            style_class: 'notch-controls',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._prevBtn = this._mkCtl('media-skip-backward-symbolic',
            () => this._call('Previous'));
        this._playBtn = this._mkCtl('media-playback-start-symbolic',
            () => this._call('PlayPause'), true);
        this._nextBtn = this._mkCtl('media-skip-forward-symbolic',
            () => this._call('Next'));
        controls.add_child(this._prevBtn);
        controls.add_child(this._playBtn);
        controls.add_child(this._nextBtn);

        // --- volumen (sustituye a la barra de progreso) ---
        const volRow = new St.BoxLayout({style_class: 'notch-vol-row'});
        this._volIcon = new St.Icon({
            style_class: 'notch-vol-icon',
            icon_name: 'audio-volume-high-symbolic',
            icon_size: 14,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // St.Widget reactivo, no St.Button: el boton se come el evento de
        // pulsacion y no deja leer las coordenadas del clic.
        // BoxLayout en vez de BinLayout: BinLayout centraba el relleno en
        // lugar de anclarlo a la izquierda. Con un hueco expansible detras,
        // el relleno crece desde el borde izquierdo como debe.
        this._volTrack = new St.BoxLayout({
            style_class: 'notch-vol-track',
            x_expand: true,
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            vertical: false,
        });
        this._volFill = new St.Widget({
            style_class: 'notch-vol-fill',
            y_align: Clutter.ActorAlign.FILL,
        });
        this._volTrack.add_child(this._volFill);
        this._volTrack.add_child(new St.Widget({x_expand: true}));
        this._volTrack.connect('button-press-event',
            (a, ev) => this._onVolumeClick(a, ev));
        this._volTrack.connect('motion-event', (a, ev) => {
            // Arrastrar con el boton pulsado ajusta en continuo.
            if (ev.get_state() & Clutter.ModifierType.BUTTON1_MASK)
                return this._onVolumeClick(a, ev);
            return Clutter.EVENT_PROPAGATE;
        });
        this._volTrack.connect('notify::width', () => this._applyVolFill());
        this._volLabel = new St.Label({
            style_class: 'notch-vol-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        volRow.add_child(this._volIcon);
        volRow.add_child(this._volTrack);
        volRow.add_child(this._volLabel);

        // Una sola linea de letra, en ambar, dentro del propio widget de
        // musica (entre el tiempo y los controles, como Sapphire). La vista
        // completa sigue al pulsar la cancion.
        this._letraLabel = new St.Label({
            style_class: 'notch-letra',
            visible: false,
        });
        this._letraLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        this._letraLabel.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);

        // La barra de volumen ocupa el sitio donde estaba la de progreso.
        info.add_child(this._title);
        info.add_child(this._artist);
        info.add_child(volRow);
        info.add_child(times);
        info.add_child(this._letraLabel);
        info.add_child(controls);

        // ---- calendario ----
        const cal = new St.BoxLayout({
            style_class: 'notch-cal',
            vertical: true,
        });
        const calHead = new St.BoxLayout({style_class: 'notch-cal-head'});
        const monthBox = new St.BoxLayout({vertical: true});
        this._monthLabel = new St.Label({style_class: 'notch-month'});
        this._yearLabel = new St.Label({style_class: 'notch-year'});
        monthBox.add_child(this._monthLabel);
        monthBox.add_child(this._yearLabel);

        // Rosca de verdad: un visor recortado con NUEVE celdas (una extra
        // por cada lado). Al rodar, la tira entera se desplaza una celda y
        // la nueva entra por el borde mientras la vieja sale — no un
        // empujon de la caja, que era lo que no rodaba.
        const CELDA_W = 30;
        const CELDA_SEP = 2;
        this._pasoCelda = CELDA_W + CELDA_SEP;

        this._weekInner = new St.BoxLayout({style_class: 'notch-week'});
        this._dayCells = [];
        for (let i = 0; i < 9; i++) {
            const cell = new St.BoxLayout({
                style_class: 'notch-day',
                vertical: true,
                width: CELDA_W,
            });
            const dow = new St.Label({style_class: 'notch-dow'});
            const num = new St.Label({style_class: 'notch-dnum'});
            dow.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
            num.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
            cell.add_child(dow);
            cell.add_child(num);
            this._dayCells.push({cell, dow, num});
            this._weekInner.add_child(cell);
        }
        // El visor ensena exactamente 7 celdas; la primera y la novena
        // viven fuera del recorte hasta que la rosca las trae.
        this._weekBox = new St.Widget({
            clip_to_allocation: true,
            width: 7 * this._pasoCelda - CELDA_SEP,
            height: 36,
        });
        this._weekInner.set_position(-this._pasoCelda, 0);
        this._weekBox.add_child(this._weekInner);
        calHead.add_child(monthBox);
        calHead.add_child(this._weekBox);

        cal.add_child(calHead);

        // Rejilla del mes completo: oculta hasta que se pulsa el calendario.
        this._mesGrid = new St.BoxLayout({
            reactive: true,
            style_class: 'notch-mes',
            vertical: true,
            visible: false,
        });
        this._mesGrid.connect('scroll-event', (a, ev) => {
            const dir = ev.get_scroll_direction();
            let paso = 0;
            if (dir === Clutter.ScrollDirection.UP)
                paso = -1;
            else if (dir === Clutter.ScrollDirection.DOWN)
                paso = 1;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = ev.get_scroll_delta();
                paso = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
            }
            if (!paso)
                return Clutter.EVENT_PROPAGATE;
            this._mesOffset = (this._mesOffset ?? 0) + paso;
            this._construirMes();
            return Clutter.EVENT_STOP;
        });
        cal.add_child(this._mesGrid);

        // Todo el calendario es pulsable: abre el calendario completo de
        // GNOME, con su mes entero, eventos y notificaciones.
        const calBtn = new St.Button({
            style_class: 'notch-cal-btn',
            child: cal,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Un solo manejador de clic: si la tira esta rodada lejos de hoy,
        // el primer clic solo vuelve a hoy; el siguiente abre el calendario.
        calBtn.connect('clicked', () => {
            if (this._calOffset) {
                this._calOffset = 0;
            this._mesOffset = 0;
                this._refreshCalendar();
                return;
            }
            this._abrirCalendario();
        });
        // Rodar sobre el calendario desplaza los dias como una rueda.
        calBtn.reactive = true;
        calBtn.connect('scroll-event', (a, ev) => {
            const dir = ev.get_scroll_direction();
            let paso = 0;
            if (dir === Clutter.ScrollDirection.UP)
                paso = -1;
            else if (dir === Clutter.ScrollDirection.DOWN)
                paso = 1;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = ev.get_scroll_delta();
                paso = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
            }
            if (!paso)
                return Clutter.EVENT_PROPAGATE;
            this._calOffset = (this._calOffset ?? 0) + paso;
            this._refreshCalendar();
            // El contenido ya es el nuevo: se coloca la tira donde estaba
            // el viejo (una celda mas alla en el sentido del giro) y se
            // desliza a su sitio. La celda entrante cruza el borde del
            // visor mientras la saliente desaparece: eso es la rosca.
            this._weekInner.translation_x = paso * this._pasoCelda;
            this._muelle(this._weekInner, {translation_x: 0}, MUELLE_ROSCA);
            return Clutter.EVENT_STOP;
        });


        main.add_child(artStack);
        // La cancion es pulsable: abre la vista de letras a lo Sapphire.
        const infoBtn = new St.Button({
            style_class: 'notch-cal-btn',
            child: info,
            y_align: Clutter.ActorAlign.CENTER,
        });
        infoBtn.connect('clicked', () => this._mostrarLetras());
        main.add_child(infoBtn);
        main.add_child(this._divisor());
        main.add_child(this._buildTiempo());
        main.add_child(this._divisor());
        main.add_child(calBtn);
        this._mainBox = main;
        this._expandedBox.add_child(main);
        this._buildTiempoDetalle();
        this._expandedBox.add_child(this._tDetalle);
        this._buildLetrasDetalle();
        this._expandedBox.add_child(this._lyBox);
        // Si la vista de camara falla al construirse, se pierde SOLO la
        // camara: este fallo llego a tumbar la extension entera (y con
        // ella toda la barra superior) por un constructor retirado.
        try {
            this._buildCamara();
            this._expandedBox.add_child(this._camBox);
        } catch (e) {
            logError(e, 'boring-notch: camara no disponible');
            this._camBox = null;
        }
    }

    // Widget del tiempo completo, como el de Sapphire: icono grande,
    // temperatura, ciudad y condicion, mas viento y humedad al lado.
    _buildTiempo() {
        const caja = new St.BoxLayout({
            style_class: 'notch-tiempo',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._tIcono = new St.Icon({
            style_class: 'notch-tiempo-icono',
            icon_name: 'weather-clear-symbolic',
            icon_size: 44,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const centro = new St.BoxLayout({
            style_class: 'notch-tiempo-centro',
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tGrados = new St.Label({
            style_class: 'notch-tiempo-grados',
            text: '--°',
        });
        this._tCiudad = new St.Label({
            style_class: 'notch-tiempo-ciudad',
            text: '',
        });
        this._tCond = new St.Label({
            style_class: 'notch-tiempo-cond',
            text: '',
        });
        centro.add_child(this._tGrados);
        centro.add_child(this._tCiudad);
        centro.add_child(this._tCond);

        const lateral = new St.BoxLayout({
            style_class: 'notch-tiempo-lateral',
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tViento = this._filaDato('weather-windy-symbolic');
        this._tHumedad = this._filaDato('weather-showers-symbolic');
        lateral.add_child(this._tViento.fila);
        lateral.add_child(this._tHumedad.fila);

        caja.add_child(this._tIcono);
        caja.add_child(centro);
        caja.add_child(lateral);

        // Pulsable: abre Meteorologia de GNOME, el "detalle" del widget.
        const btn = new St.Button({
            style_class: 'notch-cal-btn',
            child: caja,
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.connect('clicked', () => this._mostrarDetalleTiempo());
        return btn;
    }

    // Vista de detalle del tiempo DENTRO del notch, como Sapphire: cabecera
    // con volver, fila grande con icono/temperatura/condicion, y el
    // pronostico de las proximas horas debajo.
    _buildTiempoDetalle() {
        this._tDetalle = new St.BoxLayout({
            style_class: 'notch-tdet',
            vertical: true,
            visible: false,
        });

        const cab = new St.BoxLayout({style_class: 'notch-tdet-cab'});
        const volver = this._mkIconBtn('go-previous-symbolic',
            () => this._ocultarDetalleTiempo());
        cab.add_child(volver);
        this._tdCiudad = new St.Label({
            style_class: 'notch-tdet-ciudad',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tdCiudad.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
        cab.add_child(this._tdCiudad);
        // hueco simetrico al boton de volver para que el titulo centre bien
        cab.add_child(new St.Widget({style_class: 'notch-top-btn'}));
        this._tDetalle.add_child(cab);

        const grande = new St.BoxLayout({
            style_class: 'notch-tdet-grande',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._tdIcono = new St.Icon({
            icon_size: 54,
            style_class: 'notch-tiempo-icono',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const centro = new St.BoxLayout({
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'notch-tdet-centro',
        });
        this._tdGrados = new St.Label({style_class: 'notch-tdet-grados'});
        this._tdCond = new St.Label({style_class: 'notch-tiempo-cond'});
        this._tdExtra = new St.Label({style_class: 'notch-tdet-extra'});
        centro.add_child(this._tdGrados);
        centro.add_child(this._tdCond);
        centro.add_child(this._tdExtra);
        grande.add_child(this._tdIcono);
        grande.add_child(centro);
        this._tDetalle.add_child(grande);

        this._tdHoras = new St.BoxLayout({
            style_class: 'notch-tdet-horas',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._tDetalle.add_child(this._tdHoras);
    }

    // Espejo de camara dentro del notch. El video no puede pintarse
    // directo (clutter-gst ya no existe): una tuberia GStreamer escribe
    // JPEG sobre el mismo fichero y un reloj de 66 ms lo vuelca en un
    // Clutter.Image. A 480x270 el coste es despreciable.
    _buildCamara() {
        this._camBox = new St.BoxLayout({
            style_class: 'notch-cam',
            vertical: true,
            visible: false,
        });
        const cab = new St.BoxLayout({style_class: 'notch-tdet-cab'});
        cab.add_child(this._mkIconBtn('go-previous-symbolic',
            () => this._ocultarCamara()));
        const tit = new St.Label({
            text: 'Espejo',
            style_class: 'notch-tdet-ciudad',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        tit.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
        cab.add_child(tit);
        cab.add_child(new St.Widget({style_class: 'notch-top-btn'}));
        this._camBox.add_child(cab);

        // Clutter.Image ya no se puede instanciar en Mutter 18: el Shell
        // usa St.ImageContent + set_bytes con el contexto de Cogl (asi lo
        // hace ui/screenshot.js para las miniaturas de las capturas).
        this._camImagen = St.ImageContent.new_with_preferred_size(480, 270);
        this._camVista = new St.Widget({
            style_class: 'notch-cam-vista',
            width: 480,
            height: 270,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._camVista.set_content(this._camImagen);
        this._camVista.set_content_gravity(
            Clutter.ContentGravity.RESIZE_ASPECT);
        this._camBox.add_child(this._camVista);
    }

    _mostrarCamara() {
        if (!this._expanded || this._vistaCam || !this._camBox)
            return;
        this._camFichero = GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'boring-notch-cam.jpg']);
        try {
            this._camProc = Gio.Subprocess.new([
                'gst-launch-1.0', '-q',
                'v4l2src', 'device=/dev/video0',
                '!', 'videoconvert', '!', 'videoscale',
                '!', 'video/x-raw,width=480,height=270',
                '!', 'videoflip', 'method=horizontal-flip',
                '!', 'jpegenc', 'quality=80',
                '!', 'multifilesink', `location=${this._camFichero}`,
            ], Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            logError(e, 'boring-notch: camara');
            return;
        }

        this._vistaCam = true;
        this._vistaDetalle = false;
        this._tDetalle?.hide();
        this._mainBox.hide();
        this._camBox.show();
        this._camBox.opacity = 0;
        this._reajustarTamano();
        this._camBox.ease({
            opacity: 255,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        this._camTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 66, () => {
            try {
                const pb = GdkPixbuf.Pixbuf.new_from_file(this._camFichero);
                const ctx = global.stage.context
                    .get_backend().get_cogl_context();
                this._camImagen.set_bytes(
                    ctx,
                    pb.read_pixel_bytes(),
                    pb.get_has_alpha()
                        ? Cogl.PixelFormat.RGBA_8888
                        : Cogl.PixelFormat.RGB_888,
                    pb.get_width(), pb.get_height(), pb.get_rowstride());
            } catch (e) {
                // fotograma a medio escribir: se salta y ya
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _ocultarCamara() {
        if (!this._vistaCam)
            return;
        this._vistaCam = false;
        this._apagarCamara();
        this._camBox.hide();
        this._mainBox.show();
        this._mainBox.opacity = 0;
        this._reajustarTamano();
        this._mainBox.ease({
            opacity: 255,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._cerrarSiFuera();
    }

    // Suelta la camara de verdad: proceso muerto y reloj quitado. Dejarla
    // encendida con el notch cerrado seria una luz de camara mintiendo.
    _apagarCamara() {
        if (this._camTimer) {
            GLib.Source.remove(this._camTimer);
            this._camTimer = null;
        }
        if (this._camProc) {
            this._camProc.force_exit();
            this._camProc = null;
        }
    }

    // Vista de letras a pantalla del notch: anterior tenue, actual grande
    // en ambar, siguiente tenue. Se abre pulsando la cancion.
    // Como LyricsView.swift: TODAS las lineas apiladas con alto fijo, la
    // pila entera se desplaza con muelle para centrar la actual, y unos
    // degradados funden los bordes del visor.
    _buildLetrasDetalle() {
        // Como la vista de Sapphire: la letra LLENA la tarjeta y el boton
        // de volver flota encima, sin cabecera que robe altura ni vacios.
        this._lyBox = new St.Widget({
            style_class: 'notch-ly',
            layout_manager: new Clutter.BinLayout(),
            visible: false,
        });

        this._lyVisor = new St.Widget({
            clip_to_allocation: true,
            height: LY_VISOR,
            width: 430,
            x_expand: true,
            y_expand: true,
        });
        this._lyStack = new St.BoxLayout({vertical: true});
        // La pila se cine al ancho del visor: sin esto queda anclada a la
        // izquierda con el ancho de su linea mas larga.
        this._lyStack.add_constraint(new Clutter.BindConstraint({
            source: this._lyVisor,
            coordinate: Clutter.BindCoordinate.WIDTH,
        }));
        this._lyVisor.add_child(this._lyStack);
        this._lyBox.add_child(this._lyVisor);

        const volver = this._mkIconBtn('go-previous-symbolic',
            () => this._ocultarLetras());
        volver.x_align = Clutter.ActorAlign.START;
        volver.y_align = Clutter.ActorAlign.START;
        this._lyBox.add_child(volver);

        this._lyStackTrack = null;
        this._lyMarcada = -1;
    }

    // Reconstruye la pila (una vez por cancion) y las marca todas tenues.
    _montarPilaLetras() {
        this._lyStack.destroy_all_children();
        this._lyLineas = [];
        for (const {texto} of this._letra ?? []) {
            const fila = new St.BoxLayout({height: LY_ALTO, x_expand: true});
            const l = new St.Label({
                style_class: 'notch-ly-linea',
                text: texto || '♪',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            l.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            l.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
            fila.add_child(l);
            this._lyStack.add_child(fila);
            this._lyLineas.push(l);
        }
        this._lyStackTrack = this._letraTrack;
        this._lyMarcada = -1;
        this._lyStack.translation_y = LY_VISOR / 2 - LY_ALTO / 2;
    }

    _mostrarLetras() {
        // Sin letra sincronizada no hay vista que ensenar.
        if (!this._expanded || this._vistaLetras || !this._letra)
            return;
        if (this._vistaCam) {
            this._vistaCam = false;
            this._apagarCamara();
            this._camBox.hide();
        }
        if (this._vistaDetalle) {
            this._vistaDetalle = false;
            this._tDetalle.hide();
        }
        this._vistaLetras = true;
        this._lyStackTrack = null;   // fuerza montar la pila de esta cancion
        this._pintarLetras();
        this._mainBox.hide();
        this._lyBox.show();
        this._lyBox.opacity = 0;
        this._reajustarTamano();
        this._lyBox.ease({
            opacity: 255,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _ocultarLetras() {
        if (!this._vistaLetras)
            return;
        this._vistaLetras = false;
        this._lyBox.hide();
        this._mainBox.show();
        this._mainBox.opacity = 0;
        this._reajustarTamano();
        this._mainBox.ease({
            opacity: 255,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._cerrarSiFuera();
    }

    _pintarLetras() {
        if (!this._lyBox || !this._letra)
            return;
        if (this._lyStackTrack !== this._letraTrack)
            this._montarPilaLetras();
        const i = Math.max(0, this._letraIdx);

        // Fundido por opacidad segun la distancia a la linea actual: es lo
        // que hacia la mascara de Sapphire, sin velos que pinten rayas.
        if (this._lyMarcada !== i) {
            const vieja = this._lyLineas[this._lyMarcada];
            if (vieja)
                vieja.style_class = 'notch-ly-linea';
            const nueva = this._lyLineas[i];
            if (nueva)
                nueva.style_class = 'notch-ly-linea notch-ly-linea-actual';
            this._lyMarcada = i;
            for (let j = 0; j < this._lyLineas.length; j++) {
                const d = Math.abs(j - i);
                const op = d === 0 ? 255 : d === 1 ? 150 : d === 2 ? 80 : 35;
                this._lyLineas[j].ease({
                    opacity: op,
                    duration: 300,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        }

        // La linea actual se centra en el VISOR (la ventana visible de la
        // letra), no en la tarjeta: el visor es lo que ves, y centrar ahi
        // deja la actual justo en medio con igual numero de lineas arriba
        // y abajo. Medir la tarjeta la dejaba en el tercio superior.
        const destino = LY_VISOR / 2 - LY_ALTO / 2 - i * LY_ALTO;
        this._muelle(this._lyStack, {translation_y: destino}, MUELLE_LETRA);
    }

    _mostrarDetalleTiempo() {
        if (!this._expanded || !this._tDetalle)
            return;
        const info = this._weather?.info;
        if (!info)
            return;

        this._tdCiudad.text = this._weather.location?.get_name?.() ?? '';
        const [ok, temp] = info.get_value_temp(GWeather.TemperatureUnit.DEFAULT);
        this._tdGrados.text = ok ? `${Math.round(temp)}°` : '--°';
        const limpio = v => (v && v !== '-') ? v : '--';
        this._tdCond.text = limpio(info.get_sky());
        this._tdExtra.text =
            `${limpio(info.get_wind())}   ${limpio(info.get_humidity())}`;
        const ic = info.get_symbolic_icon_name();
        if (ic)
            this._tdIcono.icon_name = ic;

        // Pronostico: met.no da entradas por horas. Se toman las 8
        // siguientes a ahora mismo.
        this._tdHoras.destroy_all_children();
        const ahora = GLib.get_real_time() / 1e6;
        let puestas = 0;
        for (const f of info.get_forecast_list()) {
            if (puestas >= 8)
                break;
            const [okT, ts] = f.get_value_update();
            if (!okT || ts < ahora)
                continue;
            const col = new St.BoxLayout({
                style_class: 'notch-tdet-hora',
                vertical: true,
            });
            const hora = new St.Label({
                style_class: 'notch-tdet-hora-txt',
                text: GLib.DateTime.new_from_unix_local(ts).format('%H:%M'),
            });
            const icono = new St.Icon({
                icon_size: 18,
                style_class: 'notch-weather-icon',
                icon_name: f.get_symbolic_icon_name() ??
                    'weather-clear-symbolic',
                x_align: Clutter.ActorAlign.CENTER,
            });
            const [okG, g] = f.get_value_temp(GWeather.TemperatureUnit.DEFAULT);
            const gl = new St.Label({
                style_class: 'notch-tdet-hora-temp',
                text: okG ? `${Math.round(g)}°` : '--',
            });
            for (const w of [hora, icono, gl]) {
                col.add_child(w);
                if (w.clutter_text)
                    w.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
            }
            this._tdHoras.add_child(col);
            puestas++;
        }

        // Cambio de vista con el mismo idioma del resto: fundido + muelle
        // al tamano que pida el detalle.
        if (this._vistaCam) {
            this._vistaCam = false;
            this._apagarCamara();
            this._camBox.hide();
        }
        this._vistaDetalle = true;
        this._mainBox.hide();
        this._tDetalle.show();
        this._tDetalle.opacity = 0;
        this._reajustarTamano();
        this._tDetalle.ease({
            opacity: 255,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _ocultarDetalleTiempo() {
        if (!this._vistaDetalle)
            return;
        this._vistaDetalle = false;
        this._tDetalle.hide();
        this._mainBox.show();
        this._mainBox.opacity = 0;
        this._reajustarTamano();
        this._mainBox.ease({
            opacity: 255,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._cerrarSiFuera();
    }

    // Al volver de una vista de detalle, si el cursor ya no esta sobre la
    // muesca, se cierra con normalidad (el cierre estuvo suprimido).
    _cerrarSiFuera() {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            if (this._expanded && !this._notch?.hover &&
                !this._vistaCam && !this._vistaDetalle && !this._vistaLetras)
                this._close();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Reanima la caja al tamano natural de la vista visible.
    _reajustarTamano() {
        if (!this._expanded)
            return;
        const [wCuerpo, h] = this._measureExpanded();
        const w = wCuerpo + 2 * FILETE;
        this._openW = w;
        this._openH = h;
        const mon = Main.layoutManager.primaryMonitor;
        this._muelle(this._notch, {
            width: w,
            height: h,
            x: mon ? mon.x + Math.floor((mon.width - w) / 2) : 0,
        }, MUELLE_ABRIR);
    }

    _filaDato(icono) {
        const fila = new St.BoxLayout({style_class: 'notch-tiempo-dato'});
        fila.add_child(new St.Icon({
            style_class: 'notch-tiempo-dato-icono',
            icon_name: icono,
            icon_size: 12,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const label = new St.Label({
            style_class: 'notch-tiempo-dato-texto',
            text: '--',
            y_align: Clutter.ActorAlign.CENTER,
        });
        fila.add_child(label);
        return {fila, label};
    }

    // Divisor vertical entre widgets: es lo que hace que el contenido se
    // lea como una barra de piezas y no como un unico bloque amontonado.
    _divisor() {
        return new St.Widget({
            style_class: 'notch-divisor',
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });
    }

    _mkIconBtn(iconName, cb) {
        const b = new St.Button({
            style_class: 'notch-top-btn',
            child: new St.Icon({icon_name: iconName, icon_size: 17}),
        });
        b.connect('clicked', cb);
        return b;
    }

    _mkCtl(iconName, cb, primary = false) {
        const b = new St.Button({
            style_class: primary ? 'notch-ctl notch-ctl-main' : 'notch-ctl',
            child: new St.Icon({icon_name: iconName, icon_size: primary ? 22 : 18}),
        });
        b.connect('clicked', cb);
        return b;
    }

    // Despliega el mes completo dentro de la muesca. Se evita a proposito
    // el menu de GNOME: trae reproductor, notificaciones y relojes del
    // mundo, y lo que se busca aqui es un calendario limpio.
    _abrirCalendario() {
        if (!this._mesGrid)
            return;
        const abrir = !this._mesGrid.visible;
        if (abrir)
            this._construirMes();
        this._mesGrid.visible = abrir;
        this._weekBox.visible = !abrir;

        // El panel cambia de alto: se remide y se anima hasta el nuevo tamano.
        const [wCuerpo, h] = this._measureExpanded();
        const w = wCuerpo + 2 * FILETE;
        const mon = Main.layoutManager.primaryMonitor;
        this._openW = w;
        this._notch.remove_all_transitions();
        this._notch.ease({
            width: w,
            height: h,
            x: mon ? mon.x + Math.floor((mon.width - w) / 2) : 0,
            duration: 320,
            mode: Clutter.AnimationMode.EASE_OUT_QUINT,
            onComplete: () => this._fondo?.queue_repaint(),
        });
    }

    // Rejilla de 7 columnas con el mes actual, semanas empezando en lunes.
    _construirMes() {
        this._mesGrid.destroy_all_children();
        const hoy = new Date();
        // El desplazamiento en meses permite hojear adelante y atras.
        const off = this._mesOffset ?? 0;
        const base = new Date(hoy.getFullYear(), hoy.getMonth() + off, 1);
        const anio = base.getFullYear();
        const mes = base.getMonth();

        // Cabecera con flechas: ‹ mes › — tambien rueda del raton.
        const nav = new St.BoxLayout({style_class: 'notch-mes-nav'});
        const flecha = (icono, delta) => {
            const b = new St.Button({
                style_class: 'notch-top-btn',
                child: new St.Icon({icon_name: icono, icon_size: 12}),
                y_align: Clutter.ActorAlign.CENTER,
            });
            b.connect('clicked', () => {
                this._mesOffset = (this._mesOffset ?? 0) + delta;
                this._construirMes();
            });
            return b;
        };
        nav.add_child(flecha('go-previous-symbolic', -1));
        const titulo = new St.Label({
            style_class: 'notch-mes-titulo',
            text: GLib.DateTime.new_local(anio, mes + 1, 1, 0, 0, 0)
                .format('%B %Y'),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        titulo.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
        nav.add_child(titulo);
        nav.add_child(flecha('go-next-symbolic', 1));
        this._mesGrid.add_child(nav);

        const cabecera = new St.BoxLayout({style_class: 'notch-mes-fila'});
        const dt0 = GLib.DateTime.new_local(2024, 1, 1, 0, 0, 0);  // lunes
        for (let i = 0; i < 7; i++) {
            const l = new St.Label({
                style_class: 'notch-mes-dow',
                text: dt0.add_days(i).format('%a').slice(0, 2),
            });
            l.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
            cabecera.add_child(l);
        }
        this._mesGrid.add_child(cabecera);

        const primero = new Date(anio, mes, 1);
        const desfase = (primero.getDay() + 6) % 7;      // lunes = 0
        const dias = new Date(anio, mes + 1, 0).getDate();

        let dia = 1;
        for (let semana = 0; semana < 6 && dia <= dias; semana++) {
            const fila = new St.BoxLayout({style_class: 'notch-mes-fila'});
            for (let col = 0; col < 7; col++) {
                const vacia = (semana === 0 && col < desfase) || dia > dias;
                const l = new St.Label({
                    style_class: vacia ? 'notch-mes-dia notch-mes-vacio'
                        : 'notch-mes-dia',
                    text: vacia ? '' : String(dia),
                });
                l.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
                if (!vacia && dia === hoy.getDate() &&
                    mes === hoy.getMonth() && anio === hoy.getFullYear())
                    l.add_style_class_name('notch-mes-hoy');
                if (!vacia)
                    dia++;
                fila.add_child(l);
            }
            this._mesGrid.add_child(fila);
        }
    }

    _openApp(desktopId) {
        const app = Shell.AppSystem.get_default().lookup_app(desktopId);
        app?.activate();
    }

    // --------------------------------------------------- animaciones ---

    // Dibuja la silueta: filetes concavos arriba (donde toca el borde de la
    // pantalla) y esquinas convexas abajo. Es lo que da la sensacion de que
    // la muesca brota del panel en vez de estar posada encima.
    _pintarFondo() {
        if (!this._fondo)
            return;
        const [ancho, alto] = this._fondo.get_surface_size();
        if (ancho <= 0 || alto <= 0)
            return;

        const cr = this._fondo.get_context();
        const c = FILETE;
        const r = Math.min(this._expanded ? RADIO_ABIERTA : RADIO_CERRADA,
                           alto - 1, (ancho - 2 * c) / 2);

        cr.setOperator(1);              // CAIRO_OPERATOR_SOURCE
        cr.setSourceRGBA(0, 0, 0, 0);
        cr.paint();
        cr.setOperator(2);              // CAIRO_OPERATOR_OVER

        // Filetes superiores con Bezier CUADRATICA en vez de arco de
        // circunferencia (portado de Sapphire/CustomNotchShape.swift). El
        // arco entra al borde con curvatura constante y se lee como un
        // recorte de compas; la cuadratica entra tangente al borde y se va
        // afilando, que es lo que hace que la muesca parezca moldeada en la
        // pantalla. Cairo solo tiene cubicas, asi que se eleva el grado:
        //   C1 = P0 + 2/3 (Q - P0)      C2 = P2 + 2/3 (Q - P2)
        // con Q = la esquina exterior, que es el punto de control.
        const t = c * 2 / 3;   // 2/3 del filete, para los puntos de control
        cr.newPath();
        cr.moveTo(0, 0);
        cr.lineTo(ancho, 0);
        // filete derecho: de (ancho,0) baja a (ancho-c,c), control (ancho-c,0)
        cr.curveTo(ancho - t, 0, ancho - c, c - t, ancho - c, c);
        cr.lineTo(ancho - c, alto - r);
        // esquina inferior derecha, convexa
        cr.arc(ancho - c - r, alto - r, r, 0, Math.PI / 2);
        cr.lineTo(c + r, alto);
        // esquina inferior izquierda, convexa
        cr.arc(c + r, alto - r, r, Math.PI / 2, Math.PI);
        cr.lineTo(c, c);
        // filete izquierdo: de (c,c) sube a (0,0), control (c,0)
        cr.curveTo(c, c - t, t, 0, 0, 0);
        cr.closePath();

        const col = this._colorFondo ?? {r: 0, g: 0, b: 0};
        // Opaco de verdad: con alfa < 1 el negro se mezclaba con lo que
        // hubiera detras (una web, el fondo, la barra) y el color final
        // variaba segun el contenido, dando la sensacion de un parche
        // pegado en vez de una pieza solida como el notch fisico real.
        const alfa = 1.0;
        cr.setSourceRGBA(col.r / 255, col.g / 255, col.b / 255, alfa);
        cr.fill();

        cr.$dispose();
    }

    // Tamano real que pide el contenido, acotado para no desbordar pantalla.
    _measureExpanded() {
        let w = EXPANDED_W;
        let h = EXPANDED_H;
        try {
            const [, natW] = this._expandedBox.get_preferred_width(-1);
            const [, natH] = this._expandedBox.get_preferred_height(natW);
            if (natW > 0)
                w = Math.ceil(natW);
            if (natH > 0)
                h = Math.ceil(natH);
        } catch (e) {
            // si la medida falla nos quedamos con los valores por defecto
        }
        // Ancho por politica, no por contenido: Sapphire reserva una barra
        // proporcional a la pantalla y coloca los widgets dentro. Encoger la
        // caja al contenido es lo que hacia que todo se viera apretujado.
        // La vista de detalle es la excepcion: una tarjeta, ancho natural.
        const mon = Main.layoutManager.primaryMonitor;
        const maxW = mon ? Math.floor(mon.width * 0.7) : EXPANDED_W;
        // El detalle del tiempo respira mas ancho que el resto de tarjetas:
        // la fila de horas quedaba apretada a 380.
        const minTarjeta = this._vistaDetalle ? 470 : 380;
        if (this._vistaDetalle || this._vistaCam || this._vistaLetras)
            return [Math.min(Math.max(w, minTarjeta), maxW),
                Math.max(h, COLLAPSED_H)];
        const barra = ANCHO_WIDGET.musica + SEP_WIDGET + DIVISOR_W +
                      SEP_WIDGET + ANCHO_WIDGET.calendario;
        const objetivo = mon
            ? Math.max(barra, Math.floor(mon.width * FRACCION_PANTALLA))
            : barra;
        return [
            Math.min(Math.max(w, objetivo), maxW),
            Math.max(h, COLLAPSED_H),
        ];
    }

    // Crece un pelin al acercar el raton. El pivote va arriba-centro para
    // que el borde superior siga pegado a la pantalla mientras escala; con
    // el pivote al centro la muesca se despegaria del borde.
    _preExpandir(activo) {
        if (!this._notch || this._expanded)
            return;
        this._notch.set_pivot_point(0.5, 0.0);
        const e = activo ? HOVER_ESCALA : 1;
        this._muelle(this._notch, {scale_x: e, scale_y: e},
            MUELLE_HOVER, null, 'escala');
    }

    // Posicion normalizada de un muelle amortiguado, igual que
    // SwiftUI Animation.spring(response:dampingFraction:).
    //   w0 = 2*PI/response        (frecuencia natural)
    //   z  = dampingFraction
    // Con z<1 hay rebote: oscila y se va apagando. Con z>=1 llega y para.
    _muellePos(t, response, damping) {
        const w0 = 2 * Math.PI / response;
        const z = damping;
        if (z < 1) {
            const wd = w0 * Math.sqrt(1 - z * z);
            return 1 - Math.exp(-z * w0 * t) *
                (Math.cos(wd * t) + (z * w0 / wd) * Math.sin(wd * t));
        }
        return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
    }

    // Anima propiedades con muelle. Clutter solo sabe de curvas fijas, asi
    // que se lleva la linea de tiempo a mano y se escriben los valores en
    // cada fotograma.
    // Cada animacion va en un carril ('geom' para tamano/posicion,
    // 'escala' para el hover): pararse entre si era el fallo que dejaba la
    // muesca gigante y vacia — el hover mataba al muelle de cierre y su
    // callback final (que esconde lo expandido y ensena lo cerrado) nunca
    // llegaba a ejecutarse.
    _muelle(actor, destino, cfg, alTerminar = null, carril = 'geom') {
        if (!actor)
            return;
        this._pararMuelle(actor, carril);
        const desde = {};
        for (const k of Object.keys(destino))
            desde[k] = actor[k];

        let linea;
        try {
            linea = new Clutter.Timeline({actor, duration: cfg.ms});
        } catch (e) {
            // Si la linea de tiempo no se puede crear, mejor una curva
            // normal que dejar la muesca clavada sin animar.
            logError(e, 'boring-notch: muelle');
            actor.ease({
                ...destino,
                duration: cfg.ms,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => alTerminar?.(),
            });
            return;
        }
        const fin = () => {
            for (const k of Object.keys(destino))
                actor[k] = destino[k];
            actor[`_muelle_${carril}`] = null;
            alTerminar?.();
        };
        linea.connect('new-frame', () => {
            const t = linea.get_progress() * cfg.ms / 1000;
            const p = this._muellePos(t, cfg.response, cfg.damping);
            for (const k of Object.keys(destino))
                actor[k] = desde[k] + (destino[k] - desde[k]) * p;
        });
        linea.connect('completed', fin);
        actor[`_muelle_${carril}`] = linea;
        linea.start();
    }

    _pararMuelle(actor, carril = 'geom') {
        // Se guarda la referencia y se limpia el campo ANTES de parar: la
        // senal de parada podria reentrar aqui.
        const clave = `_muelle_${carril}`;
        const linea = actor?.[clave];
        if (!linea)
            return;
        actor[clave] = null;
        linea.stop();
        linea.run_dispose();
    }

    _place(width) {
        if (!this._notch)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        this._notch.set_position(
            mon.x + Math.floor((mon.width - width) / 2), mon.y);
    }

    // Desenfoca un actor y lleva el sigma hasta su destino. El efecto se
    // retira al terminar: dejarlo puesto cuesta GPU aunque el sigma sea 0.
    _desenfocar(actor, desde, hasta, duracion, retardo = 0) {
        actor.remove_effect_by_name('notch-blur');
        try {
            actor.add_effect_with_name('notch-blur', new Shell.BlurEffect({
                mode: Shell.BlurMode.ACTOR,
                radius: desde,
                brightness: 1.0,
            }));
        } catch (e) {
            logError(e, 'boring-notch: desenfoque');
            return;   // sin desenfoque el resto de la animacion sigue igual
        }
        actor.ease_property('@effects.notch-blur.radius', hasta, {
            duration: duracion,
            delay: retardo,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => actor.remove_effect_by_name('notch-blur'),
        });
    }

    _open() {
        if (this._expanded)
            return;
        this._expanded = true;

        // Parar el muelle del hover primero: si sigue corriendo, sus
        // fotogramas pisarian la escala que fijamos aqui.
        this._pararMuelle(this._notch, 'escala');
        this._notch.scale_x = 1;
        this._notch.scale_y = 1;

        // Si habia una notificacion en curso, el panel manda: se retira sin
        // animacion para no pelearse con la de apertura.
        if (this._notifTimer) {
            GLib.Source.remove(this._notifTimer);
            this._notifTimer = null;
        }
        this._enNotif = false;
        this._notif?.hide();

        this._collapsed.hide();
        this._expandedBox.show();
        this._expandedBox.opacity = 0;
        // El contenido entra ligeramente encogido y crece hasta su tamano:
        // es lo que da la sensacion de que la caja "cobra cuerpo".
        this._expandedBox.set_pivot_point(0.5, 0);
        this._expandedBox.scale_x = 0.92;
        this._expandedBox.scale_y = 0.92;
        this._notch.add_style_class_name('notch-open');
        this._fondo?.queue_repaint();
        this._applyAura();
        this._refreshCalendar();

        // Medimos lo que el contenido pide de verdad en vez de imponer un
        // tamano fijo: es lo que evita que se amontone o se recorte.
        const [wCuerpo, h] = this._measureExpanded();
        const w = wCuerpo + 2 * FILETE;
        this._openW = w;
        this._openH = h;

        const mon = Main.layoutManager.primaryMonitor;
        this._notch.remove_all_transitions();
        this._muelle(this._notch, {
            width: w,
            height: h,
            x: mon ? mon.x + Math.floor((mon.width - w) / 2) : 0,
        }, MUELLE_ABRIR);
        // El contenido entra con un fundido corto para que no aparezca
        // de golpe mientras la caja todavia esta creciendo.
        this._expandedBox.ease({
            opacity: 255,
            duration: Math.round(OPEN_MS * 0.55),
            delay: Math.round(OPEN_MS * 0.30),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        // Sin EASE_OUT_BACK: en el video no hay rebote, el tamano final no
        // se sobrepasa en ningun fotograma.
        this._expandedBox.ease({
            scale_x: 1,
            scale_y: 1,
            duration: Math.round(OPEN_MS * 0.85),
            delay: Math.round(OPEN_MS * 0.18),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._desenfocar(this._expandedBox, BLUR_RADIO, 0,
            Math.round(OPEN_MS * 0.65), Math.round(OPEN_MS * 0.25));
    }

    _close() {
        if (!this._expanded)
            return;
        this._expanded = false;

        const mon = Main.layoutManager.primaryMonitor;
        this._notch.remove_all_transitions();
        this._expandedBox.remove_all_transitions();
        // Al cerrar, el contenido se encoge y se desvanece ANTES de que la
        // caja termine de recogerse: asi no se ve recortarse el texto.
        this._expandedBox.ease({
            opacity: 0,
            duration: Math.round(CLOSE_MS * 0.35),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._expandedBox.ease({
            scale_x: 0.96,
            scale_y: 0.96,
            duration: Math.round(CLOSE_MS * 0.45),
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
        });
        // Al recogerse el contenido se desenfoca en vez de solo apagarse.
        this._desenfocar(this._expandedBox, 0, BLUR_RADIO,
            Math.round(CLOSE_MS * 0.4));
        // Muelle de cierre casi sin rebote (damping 0.98): recogerse
        // rebotando se lee como un fallo, no como un efecto.
        const wCerrada = COLLAPSED_W + 2 * FILETE;
        this._muelle(this._notch, {
            width: wCerrada,
            height: COLLAPSED_H,
            x: mon ? mon.x + Math.floor((mon.width - wCerrada) / 2) : 0,
        }, MUELLE_CERRAR, () => {
            if (!this._notch)
                return;
            this._notch.remove_style_class_name('notch-open');
            this._fondo?.queue_repaint();
            this._expandedBox.hide();
            this._expandedBox.scale_x = 1;
            this._expandedBox.scale_y = 1;
            this._collapsed.show();
            this._applyAura();
            this._calOffset = 0;
            // La proxima apertura empieza en la vista principal.
            if (this._vistaCam) {
                this._vistaCam = false;
                this._apagarCamara();
                this._camBox.hide();
            }
            if (this._vistaDetalle) {
                this._vistaDetalle = false;
                this._tDetalle.hide();
            }
            if (this._vistaLetras) {
                this._vistaLetras = false;
                this._lyBox.hide();
            }
            this._mainBox.show();
            this._mainBox.opacity = 255;
        });
    }

    // ------------------------------------------------------- relojes ---

    _tickSlow() {
        this._guardianDock();
        if (this._topClock) {
            this._topClock.text =
                GLib.DateTime.new_now_local().format('%H:%M');
        }
        if (!this._notch)
            return;
        const now = GLib.DateTime.new_now_local();
        // %-d evita el cero inicial; formato "8 ago 04:26"
        this._clockLabel.text = now.format('%-d %b  %H:%M');
        if (this._expanded)
            this._refreshCalendar();

        // El tiempo cambia despacio: refrescarlo cada 10 minutos basta.
        this._weatherTick = (this._weatherTick ?? 0) + 1;
        if (this._weatherTick % 600 === 0)
            this._weather?.update();
    }

    _cpuPercent() {
        try {
            const [ok, data] = GLib.file_get_contents('/proc/stat');
            if (!ok)
                return 0;
            const line = new TextDecoder().decode(data).split('\n')[0];
            const v = line.split(/\s+/).slice(1).map(Number);
            const idle = v[3] + v[4];
            const total = v.reduce((a, b) => a + b, 0);
            let pct = 0;
            if (this._cpuPrev) {
                const dt = total - this._cpuPrev.total;
                const di = idle - this._cpuPrev.idle;
                if (dt > 0)
                    pct = Math.round(100 * (1 - di / dt));
            }
            this._cpuPrev = {idle, total};
            return Math.max(0, Math.min(100, pct));
        } catch (e) {
            return 0;
        }
    }

    // Barras del visualizador: sinteticas, solo se mueven si algo suena.
    // No hay captura real de audio (ver notas del README).
    // Ecualizador clasico: cada barra oscila con su propia frecuencia y
    // desfase, asi el conjunto ondula en lugar de saltar al azar.
    // La caratula gira como un vinilo mientras suena, y se para al pausar.
    _girar() {
        if (!this._miniArt || !this._girando)
            return;
        this._miniArt.rotation_angle_z = 0;
        this._miniArt.ease({
            rotation_angle_z: 360,
            duration: 7000,
            mode: Clutter.AnimationMode.LINEAR,
            onComplete: () => this._girar(),
        });
    }

    _tickBars() {
        if (!this._notch || this._expanded)
            return;
        const playing = this._pick()?.PlaybackStatus === 'Playing';
        this._diagTick = (this._diagTick ?? 0) + 1;
        if (this._diagTick % 40 === 0) {
            log(`NOTCH-DIAG tick=${this._diagTick} sonando=${playing} ` +
                `reproductores=${this._players.size}`);
        }

        this._extrapolarLetra(playing);

        // Giro del vinilo: incremento manual. Encadenar animaciones daba
        // problemas al detectar si ya habia una en curso.
        if (playing && !this._sinPortada) {
            this._angulo = ((this._angulo ?? 0) + 5.5) % 360;
            this._miniArt.rotation_angle_z = this._angulo;
        } else if (this._sinPortada && this._miniArt.rotation_angle_z !== 0) {
            this._angulo = 0;
            this._miniArt.rotation_angle_z = 0;
        }

        // Ecualizador clasico: cada barra con su frecuencia y desfase.
        this._barPhase = (this._barPhase ?? 0) + 1;
        const t = this._barPhase * 0.18;

        for (let i = 0; i < this._barActors.length; i++) {
            const b = this._barActors[i];
            let escala = 0.2;
            if (playing) {
                const o1 = Math.abs(Math.sin(t * (0.85 + i * 0.19) + i * 1.05));
                const o2 = Math.abs(Math.sin(t * (0.41 + i * 0.07)));
                escala = 0.2 + (o1 * 0.7 + o2 * 0.3) * 0.8;
            }
            b.remove_all_transitions();
            b.ease({
                scale_y: escala,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            });
        }
    }

    // La posicion NO puede leerse del proxy: el spec de MPRIS exime a
    // Position de emitir PropertiesChanged, asi que la cache del proxy se
    // queda congelada en el valor inicial (el sintoma: "0:00" fijo con la
    // cancion sonando, y la letra sin aparecer nunca). Se pide por D-Bus
    // directo en cada tick.
    _tickPosition() {
        if (!this._notch || !this._expanded)
            return;
        const entry = this._pickEntry();
        if (!entry?.bus || this._posEnVuelo)
            return;
        this._posEnVuelo = true;
        Gio.DBus.session.call(
            entry.bus, '/org/mpris/MediaPlayer2',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)',
                ['org.mpris.MediaPlayer2.Player', 'Position']),
            null, Gio.DBusCallFlags.NONE, 900, null,
            (conn, res) => {
                this._posEnVuelo = false;
                try {
                    const [v] = conn.call_finish(res).deep_unpack();
                    const pos = Number(v.deep_unpack());
                    // Ancla para extrapolar entre lecturas (el tick va a 1 s
                    // pero la letra necesita mas finura).
                    this._posAncla = pos;
                    this._posAnclaT = GLib.get_monotonic_time();
                    this._setProgress(pos, this._length ?? 0);
                    this._sincronizarLetra(pos / 1000);
                } catch (e) {
                    // reproductor cerrado a mitad de consulta: se ignora
                }
            });
    }

    // Entre lecturas de D-Bus la posicion se extrapola con el reloj local:
    // corre desde el tick rapido de las barras (55 ms) y da la suavidad
    // que la consulta de 1 s no puede dar.
    _extrapolarLetra(sonando) {
        if (!this._expanded || !sonando || this._posAncla === undefined)
            return;
        const pos = this._posAncla +
            (GLib.get_monotonic_time() - this._posAnclaT);
        this._sincronizarLetra(pos / 1000);
    }

    // Pide la letra sincronizada a LRCLIB (api libre, sin clave) y la deja
    // parseada como [{ms, texto}] ordenada por tiempo.
    _pedirLetra(titulo, artista) {
        // Con lista de artistas ("Alex Rose, Jhay Cortez") LRCLIB no
        // encuentra nada: se consulta solo con el primero.
        const primero = artista.split(',')[0].trim();
        const url = 'https://lrclib.net/api/get' +
            `?artist_name=${encodeURIComponent(primero)}` +
            `&track_name=${encodeURIComponent(titulo)}`;
        this._httpLetra(url, d => {
            if (d?.syncedLyrics) {
                this._letra = this._parsearLRC(d.syncedLyrics);
                this._letraIdx = -1;
                return;
            }
            // Respaldo: busqueda difusa; vale el primer resultado con letra
            // sincronizada. Cubre remixes y titulos con adornos.
            const q = 'https://lrclib.net/api/search' +
                `?q=${encodeURIComponent(`${primero} ${titulo}`)}`;
            this._httpLetra(q, lista => {
                const con = Array.isArray(lista)
                    ? lista.find(x => x?.syncedLyrics) : null;
                if (con) {
                    this._letra = this._parsearLRC(con.syncedLyrics);
                    this._letraIdx = -1;
                }
            });
        });
    }

    _httpLetra(url, cb) {
        if (!this._soup)
            this._soup = new Soup.Session({timeout: 15});
        const pista = this._letraTrack;
        const msg = Soup.Message.new('GET', url);
        this._soup.send_and_read_async(
            msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
                try {
                    // Si mientras descargaba cambio la cancion, se descarta.
                    if (pista !== this._letraTrack)
                        return;
                    if (msg.get_status() !== 200)
                        return;
                    const bytes = sess.send_and_read_finish(res);
                    cb(JSON.parse(
                        new TextDecoder().decode(bytes.get_data())));
                } catch (e) {
                    // sin letra no pasa nada: la caja queda oculta
                }
            });
    }

    _parsearLRC(texto) {
        const lineas = [];
        for (const cruda of texto.split('\n')) {
            const m = /^\[(\d+):(\d+)(?:\.(\d+))?\]\s*(.*)$/.exec(cruda);
            if (!m)
                continue;
            const ms = (Number(m[1]) * 60 + Number(m[2])) * 1000 +
                Number((m[3] ?? '0').padEnd(3, '0').slice(0, 3));
            lineas.push({ms, texto: m[4]});
        }
        return lineas.length ? lineas : null;
    }

    // Linea vigente para una posicion dada. Busqueda lineal desde el indice
    // anterior: la posicion casi siempre avanza, asi que es O(1) amortizado.
    _sincronizarLetra(posMs) {
        if (!this._letra || !this._letraLabel)
            return;
        let i = this._letraIdx;
        // retrocedio (seek atras): se reencuentra desde el principio
        if (i >= 0 && this._letra[i].ms > posMs)
            i = -1;
        while (i + 1 < this._letra.length && this._letra[i + 1].ms <= posMs)
            i++;
        if (i === this._letraIdx)
            return;
        this._letraIdx = i;
        const linea = j => this._letra[j]?.texto ?? '';
        const actual = i >= 0 ? linea(i) : '';

        this._letraLabel.text = actual || '♪';
        this._letraLabel.visible = true;
        // La linea nueva sube deslizando y enfocandose, como en Sapphire.
        this._letraLabel.translation_y = 9;
        this._letraLabel.opacity = 70;
        this._letraLabel.ease({
            translation_y: 0,
            opacity: 255,
            duration: 300,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        if (this._vistaLetras)
            this._pintarLetras();
        // Fundido corto al cambiar de linea, como Sapphire.
        this._letraLabel.opacity = 90;
        this._letraLabel.ease({
            opacity: 255,
            duration: 260,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    // La posicion se muestra solo como texto: la unica barra es la de volumen.
    _setProgress(posUs, lenUs) {
        const total = lenUs > 0 ? this._fmt(lenUs) : '--:--';
        this._timeLabel.text = `${this._fmt(posUs)} / ${total}`;
    }

    _fmt(us) {
        const s = Math.floor(us / 1e6);
        const m = Math.floor(s / 60);
        return `${m}:${String(s % 60).padStart(2, '0')}`;
    }


    // ------------------------------------------------------- volumen ---

    _initVolume() {
        try {
            this._mixer = getMixerControl();
            this._sinkChangedId = this._mixer.connect(
                'default-sink-changed', () => this._bindSink());
            this._bindSink();
        } catch (e) {
            logError(e, 'boring-notch: mezclador');
            this._mixer = null;
        }
    }

    _bindSink() {
        if (this._sink && this._sinkVolId) {
            try {
                this._sink.disconnect(this._sinkVolId);
            } catch (e) {
                // sumidero ya destruido
            }
        }
        this._sinkVolId = null;
        this._sink = this._mixer?.get_default_sink() ?? null;
        if (this._sink) {
            this._sinkVolId = this._sink.connect('notify::volume',
                () => this._syncVolume());
        }
        this._syncVolume();
    }

    _volumeFraction() {
        if (!this._sink || !this._mixer)
            return 0;
        const max = this._mixer.get_vol_max_norm();
        return max > 0 ? Math.max(0, Math.min(1, this._sink.volume / max)) : 0;
    }

    _setVolume(frac) {
        if (!this._sink || !this._mixer)
            return;
        const f = Math.max(0, Math.min(1, frac));
        this._sink.volume = Math.round(f * this._mixer.get_vol_max_norm());
        this._sink.push_volume();
        this._syncVolume();
    }

    _syncVolume() {
        if (!this._notch)
            return;
        this._volFrac = this._volumeFraction();
        this._applyVolFill();
        const muted = this._sink?.is_muted ?? false;
        const f = this._volFrac;
        if (this._volLabel)
            this._volLabel.text = muted ? '--' : `${Math.round(f * 100)}%`;
        this._volIcon.icon_name = (muted || f === 0)
            ? 'audio-volume-muted-symbolic'
            : f < 0.34 ? 'audio-volume-low-symbolic'
                : f < 0.67 ? 'audio-volume-medium-symbolic'
                    : 'audio-volume-high-symbolic';
    }

    // El ancho se fija por CSS: BinLayout ignora set_width() y asigna a los
    // hijos su ancho preferido, que es justo por lo que no se veia el relleno.
    _applyVolFill() {
        if (!this._volTrack || !this._volFill)
            return;
        const w = this._volTrack.get_width();
        if (w <= 0)
            return;
        const px = Math.round(w * (this._volFrac ?? 0));
        this._volFill.set_style(`width: ${px}px;`);
    }

    _onVolumeClick(actor, event) {
        const [x] = event.get_coords();
        const [ok, lx] = actor.transform_stage_point(x, 0);
        if (!ok)
            return Clutter.EVENT_PROPAGATE;
        const w = actor.get_width();
        if (w <= 0)
            return Clutter.EVENT_PROPAGATE;
        this._setVolume(lx / w);
        return Clutter.EVENT_STOP;
    }

    _onScroll(event) {
        const dir = event.get_scroll_direction();
        let step = 0;
        if (dir === Clutter.ScrollDirection.UP)
            step = 0.05;
        else if (dir === Clutter.ScrollDirection.DOWN)
            step = -0.05;
        else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            step = -dy * 0.05;
        }
        if (step === 0)
            return Clutter.EVENT_PROPAGATE;
        this._setVolume(this._volumeFraction() + step);
        return Clutter.EVENT_STOP;
    }

    // --------------------------------------------------- meteorologia ---

    _initWeather() {
        try {
            this._weather = new Weather.WeatherClient();
            this._weatherChangedId = this._weather.connect(
                'changed', () => this._syncWeather());
            this._weather.update();
            this._syncWeather();
        } catch (e) {
            logError(e, 'boring-notch: meteorologia');
            this._weather = null;
        }
    }

    _syncWeather() {
        if (!this._notch || !this._cpuLabel)
            return;
        if (!this._weather?.hasLocation) {
            // Sin ubicacion configurada no hay nada que mostrar.
            this._cpuLabel.text = '--°';
            this._weatherIcon.icon_name = 'weather-severe-alert-symbolic';
            return;
        }
        const info = this._weather.info;
        if (!info || this._weather.loading) {
            this._cpuLabel.text = '···';
            return;
        }
        const [ok, temp] = info.get_value_temp(GWeather.TemperatureUnit.DEFAULT);
        this._cpuLabel.text = ok ? `${Math.round(temp)}°` : '--°';
        const icon = info.get_symbolic_icon_name();
        if (icon)
            this._weatherIcon.icon_name = icon;

        // --- widget grande de la barra ---
        if (this._tGrados) {
            this._tGrados.text = ok ? `${Math.round(temp)}°` : '--°';
            if (icon)
                this._tIcono.icon_name = icon;
            this._tCiudad.text =
                this._weather.location?.get_name?.() ?? '';
            // GWeather devuelve cadenas ya formateadas ("12 km/h (NO)",
            // "54 %"), o "-" cuando no hay dato.
            const limpio = v => (v && v !== '-') ? v : '--';
            this._tCond.text = limpio(info.get_sky());
            this._tViento.label.text = limpio(info.get_wind());
            this._tHumedad.label.text = limpio(info.get_humidity());
        }
    }

    // ---------------------------------------------------- calendario ---

    _initEvents() {
        try {
            this._eventSource = new DBusEventSource();
            this._eventsChangedId = this._eventSource.connect(
                'changed', () => {
                    if (this._expanded)
                        this._refreshCalendar();
                });
        } catch (e) {
            // Sin evolution-data-server no hay eventos: se degrada solo.
            this._eventSource = null;
        }
    }

    _refreshCalendar() {
        if (!this._notch)
            return;
        const now = new Date();
        // La rosca del raton desplaza la tira de dias (this._calOffset, en
        // dias). El mes/ano de la cabecera siguen al PRIMER dia visible,
        // asi al rodar hacia otro mes la cabecera acompana.
        const off = this._calOffset ?? 0;

        const dow = (now.getDay() + 6) % 7;
        const monday = new Date(now);
        monday.setDate(now.getDate() - dow + off);
        monday.setHours(0, 0, 0, 0);

        const cab = GLib.DateTime.new_local(
            monday.getFullYear(), monday.getMonth() + 1, monday.getDate(),
            0, 0, 0);
        this._monthLabel.text = cab.format('%b');
        this._yearLabel.text = cab.format('%Y');

        // Nueve celdas: indice 0 = dia previo al lunes visible, 8 = el
        // posterior al domingo. Solo 1..7 se ven; 0 y 8 esperan su turno
        // fuera del recorte.
        for (let i = 0; i < 9; i++) {
            const d = new Date(monday);
            d.setDate(monday.getDate() + i - 1);
            const cellDt = GLib.DateTime.new_local(
                d.getFullYear(), d.getMonth() + 1, d.getDate(), 0, 0, 0);
            const c = this._dayCells[i];
            c.dow.text = cellDt.format('%a');
            c.num.text = String(d.getDate());
            const esHoy = d.getFullYear() === now.getFullYear() &&
                d.getMonth() === now.getMonth() &&
                d.getDate() === now.getDate();
            if (esHoy)
                c.cell.add_style_class_name('notch-day-today');
            else
                c.cell.remove_style_class_name('notch-day-today');
        }
    }

    // --------------------------------------------------------- MPRIS ---

    _watchPlayers() {
        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ListNames', null,
            new GLib.VariantType('(as)'), Gio.DBusCallFlags.NONE, -1, null,
            (bus, res) => {
                try {
                    const [names] = bus.call_finish(res).deep_unpack();
                    for (const n of names) {
                        if (n.startsWith(MPRIS_PREFIX))
                            this._addPlayer(n);
                    }
                    this._render();
                } catch (e) {
                    logError(e, 'boring-notch: ListNames');
                }
            });

        this._nameOwnerId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus',
            'NameOwnerChanged', '/org/freedesktop/DBus', null,
            Gio.DBusSignalFlags.NONE,
            (conn, sender, path, iface, signal, params) => {
                const [name, oldOwner, newOwner] = params.deep_unpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (newOwner && !oldOwner)
                    this._addPlayer(name);
                else if (!newOwner)
                    this._removePlayer(name);
                this._render();
            });
    }

    _addPlayer(name) {
        if (this._players.has(name))
            return;
        try {
            const proxy = new PlayerProxy(Gio.DBus.session, name,
                '/org/mpris/MediaPlayer2');
            const id = proxy.connect('g-properties-changed',
                () => this._render());
            let app = null;
            try {
                app = new AppProxy(Gio.DBus.session, name,
                    '/org/mpris/MediaPlayer2');
            } catch (e) {
                app = null;
            }
            this._players.set(name, {proxy, id, app, bus: name});
        } catch (e) {
            logError(e, 'boring-notch: addPlayer');
        }
    }

    _removePlayer(name) {
        const p = this._players.get(name);
        if (!p)
            return;
        try {
            p.proxy.disconnect(p.id);
        } catch (e) {
            // proxy ya muerto
        }
        this._players.delete(name);
        // Si cerraste el que estaba elegido, volvemos a la eleccion automatica
        if (this._selected === name) {
            this._selected = null;
            this._lastArt = null;
        }
    }

    _pick() {
        let fallback = null;
        for (const {proxy} of this._players.values()) {
            try {
                if (proxy.PlaybackStatus === 'Playing')
                    return proxy;
            } catch (e) {
                continue;
            }
            if (!fallback)
                fallback = proxy;
        }
        return fallback;
    }

    // Prioridad: el elegido a mano > el que esta sonando > el primero.
    _pickEntry() {
        if (this._selected && this._players.has(this._selected))
            return this._players.get(this._selected);
        this._selected = null;

        for (const e of this._players.values()) {
            try {
                if (e.proxy.PlaybackStatus === 'Playing')
                    return e;
            } catch (err) {
                continue;
            }
        }
        return [...this._players.values()][0] ?? null;
    }

    // Reconstruye la fila de botones de reproductor.
    _refreshPlayerBar() {
        if (!this._playerBar)
            return;
        this._playerBar.destroy_all_children();

        // Con un solo reproductor no hay nada que elegir: se oculta.
        if (this._players.size < 2) {
            this._playerBar.hide();
            return;
        }
        this._playerBar.show();

        const activa = this._pickEntry();
        for (const [bus, entry] of this._players) {
            const icon = this._appIconFor(entry);
            const btn = new St.Button({
                style_class: entry === activa
                    ? 'notch-player-btn notch-player-activo'
                    : 'notch-player-btn',
                child: new St.Icon({
                    gicon: icon,
                    icon_name: icon ? null : 'audio-x-generic-symbolic',
                    icon_size: 18,
                }),
            });
            let sonando = false;
            try {
                sonando = entry.proxy.PlaybackStatus === 'Playing';
            } catch (e) {
                sonando = false;
            }
            if (sonando)
                btn.add_style_class_name('notch-player-sonando');

            btn.connect('clicked', () => {
                this._selected = bus;
                this._lastArt = null;     // fuerza repintar la portada
                this._render();
            });
            this._playerBar.add_child(btn);
        }
    }

    // Abre el panel con lo que haya seleccionado. En Wayland no existe un
    // aviso global de "se ha seleccionado texto", asi que se lee el
    // portapapeles PRIMARY bajo demanda: es donde el sistema deja siempre
    // la ultima seleccion, sin que el usuario tenga que copiar nada.
    _initGuardianDock() {
        try {
            const dir = GLib.get_home_dir() +
                '/.local/share/gnome-shell/extensions/' +
                'dash2dock-lite@icedman.github.com/schemas';
            const fuente = Gio.SettingsSchemaSource.new_from_directory(
                dir, Gio.SettingsSchemaSource.get_default(), false);
            const esquema = fuente.lookup(
                'org.gnome.shell.extensions.dash2dock-lite', false);
            this._dockAjustes = esquema
                ? new Gio.Settings({settings_schema: esquema}) : null;
        } catch (e) {
            this._dockAjustes = null;
        }
        this._dockTapado = null;
    }

    // Cazador del bug de los clics robados.
    //
    // El fallo real de dash2dock: al esconderse, sus ICONOS siguen siendo
    // reactivos (la reactividad no se hereda en Clutter), y su zona de
    // entrada se queda plantada sobre el borde inferior de la ventana.
    // Es silencioso: no escribe nada en el diario, asi que el vigilante
    // de registros no lo ve.
    //
    // Aqui se detecta el ESTADO, no el sintoma: se le pregunta al
    // compositor quien recibiria un clic 35 px por encima del borde
    // inferior. Si responde "el dock" con el dock escondido, el bug esta
    // activo y se reconstruye solo. Dos detecciones seguidas y freno de
    // 90 s para no confundir la animacion de ocultado con el fallo.
    _guardianDock() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const w = global.display.focus_window;
        const maximizada = !!w && (w.is_fullscreen() ||
            (w.maximized_horizontally && w.maximized_vertically));
        if (!maximizada) {
            this._dockSospechas = 0;
            return;
        }
        let actor = null;
        try {
            actor = global.stage.get_actor_at_pos(
                Clutter.PickMode.REACTIVE,
                mon.x + Math.floor(mon.width / 2),
                mon.y + mon.height - 35);
        } catch (e) {
            return;
        }
        let dock = null;
        for (let p = actor; p; p = p.get_parent()) {
            if (p.name === 'dashtodockContainer') {
                dock = p;
                break;
            }
        }
        // Solo es el bug si el dock recibe el clic SIN estar a la vista:
        // escondido de verdad (_hidden), sin mapear, o transparente. El
        // estado roto del arranque (animador muerto, dash null) deja el
        // dock invisible SIN marcar _hidden — exigir solo _hidden se lo
        // saltaba y por eso seguia robando clics. Un dock visible ahi es
        // normal: lo revelas tu con el raton.
        const aLaVista = dock && dock.visible && dock.opacity > 40 &&
            dock._hidden !== true;
        if (!dock || aLaVista) {
            this._dockSospechas = 0;
            return;
        }
        this._dockSospechas = (this._dockSospechas ?? 0) + 1;
        const ahora = GLib.get_monotonic_time() / 1e6;
        if (this._dockSospechas >= 3 &&
            ahora - (this._dockUltimoArreglo ?? 0) > 90) {
            this._dockUltimoArreglo = ahora;
            this._dockSospechas = 0;
            log('boring-notch: dock robando clics, reconstruyendo');
            try {
                Gio.Subprocess.new(['bash', '-c',
                    'gnome-extensions disable ' +
                    'dash2dock-lite@icedman.github.com; sleep 3; ' +
                    'gnome-extensions enable ' +
                    'dash2dock-lite@icedman.github.com'],
                Gio.SubprocessFlags.NONE);
            } catch (e) {
                logError(e, 'boring-notch: reconstruir dock');
            }
        }
    }

    _preguntarSeleccion() {
        const cb = St.Clipboard.get_default();
        cb.get_text(St.ClipboardType.PRIMARY, (_c, texto) => {
            if (texto && texto.trim()) {
                this._panelIA?.abrir(texto);
                return;
            }
            // Sin seleccion primaria caemos al portapapeles normal.
            cb.get_text(St.ClipboardType.CLIPBOARD, (_c2, copiado) => {
                this._panelIA?.abrir(copiado?.trim() ? copiado : null);
            });
        });
    }

    // Captura la pantalla y abre el panel con la imagen adjunta. La captura
    // se hace DESDE el Shell (Shell.Screenshot), que es el unico que puede:
    // en Wayland un proceso externo tiene el permiso denegado por diseno.
    _preguntarPantalla() {
        const destino = GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'boring-notch-pantalla.png']);
        try {
            const fichero = Gio.File.new_for_path(destino);
            const flujo = fichero.replace(
                null, false, Gio.FileCreateFlags.NONE, null);
            const camara = new Shell.Screenshot();
            // false = sin puntero: el cursor en la imagen solo despista al
            // modelo, no aporta nada a la pregunta.
            camara.screenshot(false, flujo, (obj, res) => {
                try {
                    camara.screenshot_finish(res);
                    flujo.close(null);
                    this._panelIA?.abrirConPantalla(destino);
                } catch (e) {
                    logError(e, 'boring-notch: captura');
                    this._panelIA?.abrir();
                }
            });
        } catch (e) {
            logError(e, 'boring-notch: captura');
            this._panelIA?.abrir();
        }
    }

    _call(method) {
        const p = this._pick();
        if (!p)
            return;
        try {
            p[`${method}Remote`]();
        } catch (e) {
            logError(e, `boring-notch: ${method}`);
        }
    }

    // -------------------------------------------------------- render ---

    _render() {
        if (!this._notch)
            return;

        const entry = this._pickEntry();
        const p = entry?.proxy ?? null;

        if (!p) {
            this._length = 0;
            this._trackId = null;
            this._title.text = 'Nada sonando';
            this._artist.text = '';
            this._art.gicon = null;
            this._badge.gicon = null;
            this._miniArt.set_style(null);
            this._miniFallback.visible = false;
            this._miniArt.remove_style_class_name('notch-mini-vacio');
            this._sinPortada = true;
            this._playBtn.child.icon_name = 'media-playback-start-symbolic';
            this._setProgress(0, 0);
            return;
        }

        let meta = {};
        try {
            meta = p.Metadata ?? {};
        } catch (e) {
            meta = {};
        }

        const title = this._u(meta['xesam:title']) || 'Reproduciendo';
        const artistRaw = this._u(meta['xesam:artist']);
        const artist = Array.isArray(artistRaw)
            ? artistRaw.join(', ')
            : (artistRaw || '');

        this._length = Number(this._u(meta['mpris:length'])) || 0;
        this._trackId = this._u(meta['mpris:trackid']) || null;

        this._title.text = title;
        this._artist.text = artist;

        // Letra: se pide una vez por pista, no en cada render.
        if (this._trackId !== this._letraTrack) {
            this._letraTrack = this._trackId;
            this._letra = null;
            this._letraIdx = -1;
            if (this._letraLabel) {
                this._letraLabel.visible = false;
                this._letraLabel.text = '';
            }
            // Si estabas viendo las letras y la nueva cancion no tiene,
            // la vista quedaria congelada en la anterior: se sale.
            if (this._vistaLetras)
                this._ocultarLetras();
            if (title && artist)
                this._pedirLetra(title, artist);
        }

        const playing = p.PlaybackStatus === 'Playing';
        this._playBtn.child.icon_name = playing
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';

        // Diagnostico: que claves llegan realmente y con que valor de portada.
        const artRaw = this._u(meta['mpris:artUrl']);
        if (artRaw !== this._loggedArt) {
            this._loggedArt = artRaw;
            log(`boring-notch: claves=[${Object.keys(meta).join(',')}] ` +
                `artUrl=${artRaw === null ? 'NULL' : `"${artRaw}"`}`);
        }

        // El icono de la app PRIMERO: _setArt lo necesita como respaldo
        // cuando la portada no se puede leer (navegadores snap).
        this._setBadge(entry);
        this._setArt(artRaw);
        this._refreshPlayerBar();
    }

    _u(v) {
        if (v === undefined || v === null)
            return null;
        return typeof v.deep_unpack === 'function' ? v.deep_unpack() : v;
    }

    // Distintivo: icono de la app que reproduce (Spotify, Brave, ...)
    // Icono de la app que reproduce. Muchos reproductores no declaran
    // DesktopEntry, asi que hay un segundo intento por nombre visible.
    // Candidatos de fichero .desktop a partir del nombre del bus MPRIS.
    // org.mpris.MediaPlayer2.brave.instance32198 -> "brave". Los snaps se
    // publican como <snap>_<app>.desktop (brave_brave.desktop), que no
    // coincide con ninguna variante del nombre visible: por eso Brave no
    // encontraba icono.
    _candidatosDesde(bus) {
        const m = /^org\.mpris\.MediaPlayer2\.([^.]+)/.exec(bus ?? '');
        if (!m)
            return [];
        const base = m[1].toLowerCase();
        return [
            `${base}.desktop`,
            `${base}_${base}.desktop`,
            `${base}-browser.desktop`,
            `com.${base}.${base}.desktop`,
            `org.${base}.${base}.desktop`,
        ];
    }

    _appIconFor(entry) {
        const sys = Shell.AppSystem.get_default();
        for (const cand of this._candidatosDesde(entry?.bus)) {
            try {
                const app = sys.lookup_app(cand);
                if (app)
                    return app.get_app_info().get_icon();
            } catch (e) {
                // siguiente candidato
            }
        }
        try {
            const de = entry?.app?.DesktopEntry;
            if (de) {
                const id = de.endsWith('.desktop') ? de : `${de}.desktop`;
                const app = sys.lookup_app(id);
                if (app)
                    return app.get_app_info().get_icon();
            }
        } catch (e) {
            // seguimos con la busqueda por nombre
        }
        try {
            const name = entry?.app?.Identity;
            if (name) {
                // Brave publica Identity "Brave" -> brave-browser.desktop
                for (const cand of [
                    `${name.toLowerCase().replace(/\s+/g, '-')}.desktop`,
                    `${name.toLowerCase().replace(/\s+/g, '')}.desktop`,
                    `${name.toLowerCase()}-browser.desktop`,
                    `${name}.desktop`,
                ]) {
                    const app = sys.lookup_app(cand);
                    if (app)
                        return app.get_app_info().get_icon();
                }
                const hits = sys.search(name);
                const first = hits?.[0]?.[0];
                if (first) {
                    const app = sys.lookup_app(first);
                    if (app)
                        return app.get_app_info().get_icon();
                }
            }
        } catch (e) {
            // seguimos al respaldo generico
        }
        // Ultimo recurso: antes se devolvia null y el disco quedaba negro.
        return new Gio.ThemedIcon({name: 'audio-x-generic-symbolic'});
    }

    _setBadge(entry) {
        this._appIcon = this._appIconFor(entry);
        const nom = this._appIcon?.to_string?.() ?? 'null';
        if (nom !== this._loggedIcon) {
            this._loggedIcon = nom;
            log(`boring-notch: bus=${entry?.bus} icono=${nom}`);
        }
        this._badge.gicon = this._appIcon;
    }

    // Pinta la caratula como background-image. Aceptamos rutas locales;
    // las remotas se descargan antes a la cache.
    // Miniatura reescalada con GdkPixbuf (filtrado bilineal) en vez de dejar
    // que St reduzca la imagen original: asi no sale pixelada a 24 px.
    _miniatura(path) {
        try {
            const destino = `${this._artFile}-mini`;
            const pb = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                path, 160, 160, false);
            if (!pb)
                return path;
            pb.savev(destino, 'png', [], []);
            return destino;
        } catch (e) {
            return path;
        }
    }

    _paintArt(path) {
        if (!this._notch)
            return;
        if (!path) {
            this._art.set_style(null);
            this._miniArt.set_style(null);
            // Sin portada legible: cae al icono de la aplicacion.
            this._artFallback.gicon = this._appIcon ?? null;
            this._artFallback.visible = !!this._appIcon;
            this._miniFallback.gicon = this._appIcon ?? null;
            this._miniFallback.visible = !!this._appIcon;
            this._miniArt.add_style_class_name('notch-mini-vacio');
            this._sinPortada = true;
            this._aura = null;
            this._applyAura();
            return;
        }
        const bg = `background-image: url("${path}");` +
                   ' background-size: cover;';
        const mini = this._miniatura(path);
        this._miniArt.set_style(
            `background-image: url("${mini}"); background-size: cover;`);
        this._artFallback.visible = false;
        this._miniFallback.visible = false;
        this._miniArt.remove_style_class_name('notch-mini-vacio');
        this._sinPortada = false;

        this._aura = this._dominantColor(path);
        if (this._aura) {
            const {r, g, b} = this._aura;
            // Halo de color alrededor de la portada, contenido.
            this._art.set_style(
                `${bg} box-shadow: 0 0 20px 2px rgba(${r},${g},${b},0.45);`);
        } else {
            this._art.set_style(bg);
        }
        this._applyAura();
    }

    // Tine el fondo de la muesca con una version MUY oscura del color
    // dominante en vez de negro puro. Es un matiz, no un tinte pleno.
    _applyAura() {
        if (!this._notch)
            return;
        if (!this._aura) {
            this._colorFondo = {r: 0, g: 0, b: 0};
        } else {
            const {r, g, b} = this._aura;
            const k = 0.13;   // cuanto del color se cuela sobre el negro
            this._colorFondo = {
                r: Math.round(r * k),
                g: Math.round(g * k),
                b: Math.round(b * k),
            };
        }
        this._fondo?.queue_repaint();
    }

    _rgbToHsv(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const d = max - min;
        let hue = 0;
        if (d !== 0) {
            if (max === r)
                hue = ((g - b) / d) % 6;
            else if (max === g)
                hue = (b - r) / d + 2;
            else
                hue = (r - g) / d + 4;
            hue *= 60;
            if (hue < 0)
                hue += 360;
        }
        return {h: hue, s: max === 0 ? 0 : d / max, v: max};
    }

    _hsvToRgb(h, s, v) {
        const c = v * s;
        const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
        const m = v - c;
        let r = 0, g = 0, b = 0;
        if (h < 60) [r, g, b] = [c, x, 0];
        else if (h < 120) [r, g, b] = [x, c, 0];
        else if (h < 180) [r, g, b] = [0, c, x];
        else if (h < 240) [r, g, b] = [0, x, c];
        else if (h < 300) [r, g, b] = [x, 0, c];
        else [r, g, b] = [c, 0, x];
        const cl = q => Math.max(0, Math.min(255, Math.round((q + m) * 255)));
        return {r: cl(r), g: cl(g), b: cl(b)};
    }

    // Tono dominante por histograma. Promediar RGB entre matices opuestos
    // da un gris sucio; con histograma nos quedamos con el matiz que
    // realmente manda y luego sintetizamos el color con saturacion y
    // luminosidad controladas, para que TODAS las portadas luzcan igual
    // de bien y solo cambie el tono.
    _dominantColor(path) {
        try {
            const pb = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                path, 24, 24, false);
            if (!pb)
                return null;
            const px = pb.get_pixels();
            const nch = pb.get_n_channels();
            const stride = pb.get_rowstride();
            const w = pb.get_width();
            const h = pb.get_height();

            const BINS = 36;                    // bins de 10 grados
            const bins = new Float64Array(BINS);
            let pixels = [];

            // Dos pasadas: la segunda relaja los umbrales para que las
            // portadas casi monocromas tambien reciban aura en vez de nada.
            for (const [minS, minV] of [[0.20, 0.12], [0.06, 0.05]]) {
                bins.fill(0);
                pixels = [];
                for (let y = 0; y < h; y++) {
                    for (let x = 0; x < w; x++) {
                        const o = y * stride + x * nch;
                        if (nch === 4 && px[o + 3] < 128)
                            continue;
                        const hsv = this._rgbToHsv(px[o], px[o + 1], px[o + 2]);
                        if (hsv.v < minV || hsv.v > 0.99 || hsv.s < minS)
                            continue;
                        const weight = hsv.s * hsv.s * hsv.v;
                        bins[Math.min(BINS - 1, Math.floor(hsv.h / 10))] += weight;
                        pixels.push(hsv);
                    }
                }
                if (pixels.length > 0)
                    break;
            }
            if (pixels.length === 0)
                return null;

            // Pico del histograma, sumando cada bin con sus dos vecinos
            // para que un tono repartido entre bins contiguos no pierda.
            let best = 0, bestScore = -1;
            for (let i = 0; i < BINS; i++) {
                const score = bins[(i - 1 + BINS) % BINS] +
                              bins[i] * 2 +
                              bins[(i + 1) % BINS];
                if (score > bestScore) {
                    bestScore = score;
                    best = i;
                }
            }
            if (bestScore <= 0)
                return null;

            // Media circular de los tonos cercanos al pico
            const center = best * 10 + 5;
            let sx = 0, sy = 0, ss = 0, sv = 0, n = 0;
            for (const p of pixels) {
                let diff = Math.abs(p.h - center);
                if (diff > 180)
                    diff = 360 - diff;
                if (diff > 25)
                    continue;
                const wt = p.s * p.s * p.v;
                const rad = p.h * Math.PI / 180;
                sx += Math.cos(rad) * wt;
                sy += Math.sin(rad) * wt;
                ss += p.s * wt;
                sv += p.v * wt;
                n += wt;
            }
            if (n === 0)
                return null;

            let hue = Math.atan2(sy / n, sx / n) * 180 / Math.PI;
            if (hue < 0)
                hue += 360;

            // Normalizamos saturacion y valor a un rango agradable: es lo
            // que hace que un verde apagado luzca tan bien como un rojo vivo.
            const sat = Math.max(0.55, Math.min(0.85, ss / n));
            const val = Math.max(0.62, Math.min(0.92, sv / n));

            // Los amarillos y verdes puros cansan la vista en un halo:
            // se les baja un poco la saturacion para equilibrarlos.
            const tiring = hue > 45 && hue < 165;
            return this._hsvToRgb(hue, tiring ? sat * 0.82 : sat, val);
        } catch (e) {
            logError(e, 'boring-notch: color dominante');
            return null;
        }
    }

    _setArt(url) {
        if (!url) {
            this._lastArt = null;
            this._paintArt(null);
            return;
        }
        if (url === this._lastArt)
            return;
        this._lastArt = url;

        if (url.startsWith('file://')) {
            const path = Gio.File.new_for_uri(url).get_path();
            // Los navegadores empaquetados como snap dejan la portada en su
            // /tmp privado (root:root 0700): existe, pero es ilegible para
            // gnome-shell. Sin comprobarlo, St pintaria un hueco vacio.
            if (path && GLib.file_test(path, GLib.FileTest.IS_REGULAR)) {
                this._paintArt(path);
            } else {
                log(`boring-notch: portada inaccesible (confinamiento snap?): ${path}`);
                this._paintArt(null);
            }
            return;
        }
        // data:image/...;base64,XXXX  (lo dan algunos navegadores)
        if (url.startsWith('data:')) {
            try {
                const b64 = url.slice(url.indexOf(',') + 1);
                this._writeArt(GLib.base64_decode(b64));
            } catch (e) {
                logError(e, 'boring-notch: data art');
                this._paintArt(null);
            }
            return;
        }

        if (!url.startsWith('http')) {
            this._paintArt(null);
            return;
        }

        // HTTP con libsoup. Gio.File NO sirve aqui: este sistema no tiene
        // backend http en gvfs, asi que load_contents_async fallaria siempre.
        if (this._artCancel)
            this._artCancel.cancel();
        this._artCancel = new Gio.Cancellable();

        if (!this._soup)
            this._soup = new Soup.Session({timeout: 15});

        const msg = Soup.Message.new('GET', url);
        if (!msg) {
            log(`boring-notch: URL de caratula invalida: ${url}`);
            this._paintArt(null);
            return;
        }

        this._soup.send_and_read_async(
            msg, GLib.PRIORITY_DEFAULT, this._artCancel, (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    const status = msg.get_status();
                    if (status !== Soup.Status.OK) {
                        log(`boring-notch: caratula HTTP ${status}`);
                        return;
                    }
                    const data = bytes?.get_data();
                    if (!data || data.length === 0) {
                        log('boring-notch: caratula vacia');
                        return;
                    }
                    this._writeArt(data);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError(e, 'boring-notch: descarga de caratula');
                }
            });
    }

    // Guarda los bytes en cache y los pinta. Usa un nombre distinto cada vez
    // porque St cachea las texturas por ruta y no repintaria al cambiar.
    _writeArt(data) {
        if (!this._notch)
            return;
        try {
            this._artSeq = (this._artSeq ?? 0) + 1;
            const path = `${this._artFile}-${this._artSeq}`;
            GLib.file_set_contents(path, data);
            if (this._prevArtPath) {
                try {
                    GLib.unlink(this._prevArtPath);
                } catch (e) {
                    // el anterior ya no esta: sin problema
                }
            }
            this._prevArtPath = path;
            this._paintArt(path);
        } catch (e) {
            logError(e, 'boring-notch: guardar caratula');
            this._paintArt(null);
        }
    }
}
