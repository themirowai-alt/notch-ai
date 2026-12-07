// Panel de IA dentro del Shell.
//
// A diferencia de la version en GTK, aqui SI hay desenfoque real del fondo
// (Shell.BlurEffect en modo BACKGROUND), control de posicion y las mismas
// capacidades graficas que el panel de GNOME.

import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const PILL_W = 560;
const PILL_H = 68;
const PANEL_W = 620;
const PANEL_H = 520;

// Cada entrada declara su motor: 'hermes' llama al agente local (con el
// modelo que tenga configurado: DeepSeek via la API del usuario), 'claude'
// al CLI de Claude Code. Hermes va primero: es el cerebro tipo Siri.
// 'rapido' habla directo con Ollama: ~5 s. 'hermes' arranca el agente
// entero (~30 s de mas solo en cargar skills y herramientas) pero puede
// HACER cosas: terminal, ficheros, memoria.
const MODELOS = [
    {nombre: 'Rapido', motor: 'ollama'},
    {nombre: 'Hermes', motor: 'hermes'},
    {nombre: 'Haiku 4.5', motor: 'claude', alias: 'haiku'},
    {nombre: 'Sonnet 5',  motor: 'claude', alias: 'sonnet'},
    {nombre: 'Opus 5',    motor: 'claude', alias: 'opus'},
];

export class PanelIA {
    constructor() {
        this._abierto = false;
        this._ocupado = false;
        this._expandido = false;
        this._modelo = 0;
        this._construir();
    }

    destroy() {
        this._cerrar();
        if (this._raiz) {
            Main.layoutManager.removeChrome(this._raiz);
            this._raiz.destroy();
            this._raiz = null;
        }
    }

    // ---------------------------------------------------------------- UI ---

    _construir() {
        // Dos capas: debajo, el CRISTAL pintado con Cairo (material Liquid
        // Glass: tinte, borde especular, brillo interior, ceja de luz y el
        // barrido de apertura); encima, el contenido. La receta del
        // material viene de LiquidGlassKit: lo unico irreproducible en el
        // Shell es la refraccion del fondo, que ninguna API expone con
        // esquinas redondeadas (Shell.BlurEffect es rectangular).
        this._raiz = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            track_hover: true,
            visible: false,
            clip_to_allocation: true,
        });

        // SIN Shell.BlurEffect: en modo BACKGROUND recaptura el fondo en
        // cada fotograma y, con el vidrio repintandose encima (aura, barrido),
        // entra en un bucle que se ve como parpadeo. Ademas es rectangular
        // y sangraba por las esquinas. El material Cairo da el aspecto de
        // vidrio sin ninguno de los dos problemas.

        this._vidrio = new St.DrawingArea({
            x_expand: true,
            y_expand: true,
        });
        this._vidrio.connect('repaint', a => this._pintarVidrio(a));
        this._raiz.add_child(this._vidrio);

        this._caja = new St.BoxLayout({
            style_class: 'ia-cristal',
            vertical: true,
            x_expand: true,
            y_expand: true,
        });
        this._raiz.add_child(this._caja);

        // --- conversacion (oculta hasta la primera pregunta) ---
        this._lista = new St.BoxLayout({
            style_class: 'ia-conversacion',
            vertical: true,
            x_expand: true,
        });
        this._scroll = new St.ScrollView({
            style_class: 'ia-scroll',
            y_expand: true,
            x_expand: true,
            visible: false,
            // Sin barra horizontal el hijo se cine al ancho visible; con
            // AUTOMATIC recibia su ancho natural, Pango no tenia donde
            // partir y las respuestas salian cortadas con puntos
            // suspensivos. Van como propiedades de construccion porque
            // set_policy() ya no existe en esta version de St.
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this._scroll.set_child(this._lista);
        this._caja.add_child(this._scroll);

        // --- cabecera a lo Siri: X a la izquierda, modelo y tamano a la
        // derecha. Solo aparece con la conversacion expandida; la pastilla
        // compacta queda limpia como la de Apple. ---
        this._cab = new St.BoxLayout({
            style_class: 'ia-cab',
            visible: false,
        });
        this._btnCerrar = this._boton('window-close-symbolic',
            () => this._cerrar());
        this._cab.add_child(this._btnCerrar);
        this._cab.add_child(new St.Widget({x_expand: true}));
        // se rellenan mas abajo (modelo y tamano)
        this._caja.insert_child_at_index(this._cab, 0);

        // --- fila de entrada (centrada en el alto de la pastilla) ---
        const fila = new St.BoxLayout({
            style_class: 'ia-fila',
            y_expand: true,
            // En compacto centra; expandido, el scroll crece por encima y
            // esta alineacion la deja pegada al fondo del cristal.
            y_align: Clutter.ActorAlign.END,
        });

        this._entrada = new St.Entry({
            style_class: 'ia-entrada',
            hint_text: 'Pregunta lo que quieras',
            can_focus: true,
            x_expand: true,
        });
        this._entrada.clutter_text.connect('activate',
            () => this._enviar(this._entrada.get_text()));
        // Iconos dentro del propio campo, como el Ask Siri de Apple:
        // el + adjunta la pantalla, la flecha envia.
        this._entrada.set_primary_icon(new St.Icon({
            icon_name: 'list-add-symbolic',
            style_class: 'ia-icono-mas',
            icon_size: 15,
        }));
        this._micIcono = new St.Icon({
            icon_name: 'audio-input-microphone-symbolic',
            style_class: 'ia-icono-enviar',
            icon_size: 15,
        });
        this._entrada.set_secondary_icon(this._micIcono);
        this._entrada.connect('primary-icon-clicked',
            () => this._adjuntarArchivo());
        this._entrada.connect('secondary-icon-clicked',
            () => this._voz());

        this._btnModelo = new St.Button({
            style_class: 'ia-modelo',
            label: MODELOS[0].nombre,
        });
        this._btnModelo.connect('clicked', () => {
            this._modelo = (this._modelo + 1) % MODELOS.length;
            this._btnModelo.label = MODELOS[this._modelo].nombre;
        });

        this._grande = false;
        this._btnTamano = this._boton('view-fullscreen-symbolic', () => {
            if (!this._expandido)
                return;
            this._grande = !this._grande;
            this._btnTamano.child.icon_name = this._grande
                ? 'view-restore-symbolic' : 'view-fullscreen-symbolic';
            const w = this._grande ? PANEL_W + 220 : PANEL_W;
            const h = this._grande ? PANEL_H + 200 : PANEL_H;
            const [x0] = this._raiz.get_position();
            const centro = x0 + this._raiz.width / 2;
            this._raiz.ease({
                width: w,
                height: h,
                x: Math.round(centro - w / 2),
                duration: 280,
                mode: Clutter.AnimationMode.EASE_OUT_QUINT,
            });
        });

        // Historial dentro del propio panel: lista de conversaciones.
        this._cab.add_child(this._boton('document-open-recent-symbolic',
            () => this._mostrarHistorial()));
        // Camara: adjunta lo que hay en pantalla.
        this._cab.add_child(this._boton('camera-photo-symbolic',
            () => this._adjuntarPantalla()));
        this._cab.add_child(this._btnModelo);
        this._cab.add_child(this._btnTamano);

        // En compacto: una x pequena y el historial, discretos, a la
        // izquierda. Al expandirse se esconden (la cabecera ya los tiene).
        this._pillCerrar = this._boton('window-close-symbolic',
            () => this._cerrar());
        this._pillHist = this._boton('document-open-recent-symbolic',
            () => this._mostrarHistorial());
        for (const b of [this._pillCerrar, this._pillHist])
            b.add_style_class_name('ia-btn-mini');

        // Orbe Siri: aparece mientras escucha o habla, con los colores y
        // el brillo de cristal del de Apple. Se pinta con Cairo cada 40 ms.
        this._orb = new St.DrawingArea({
            width: 40,
            height: 40,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._orb.connect('repaint', a => this._pintarOrb(a));

        fila.add_child(this._pillCerrar);
        fila.add_child(this._pillHist);
        fila.add_child(this._entrada);
        this._caja.add_child(fila);

        // Arrastre: el panel del Shell no es una ventana, asi que el gestor
        // no lo mueve; hay que implementarlo a mano.
        // En fase de CAPTURA: si se engancha en la normal, los hijos
        // (campo de texto y botones) se comen el evento antes de llegar.
        this._raiz.connect('captured-event', (a, ev) => {
            const tipo = ev.type();
            if (tipo === Clutter.EventType.BUTTON_PRESS) {
                const [bx, by] = ev.get_coords();
                const [ax, ay] = this._raiz.get_position();
                this._arrastre = {bx, by, ax, ay, movido: false};
            } else if (tipo === Clutter.EventType.MOTION && this._arrastre) {
                if (!(ev.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
                    this._arrastre = null;
                    return Clutter.EVENT_PROPAGATE;
                }
                const [mx, my] = ev.get_coords();
                const dx = mx - this._arrastre.bx;
                const dy = my - this._arrastre.by;
                // Umbral de 4 px: por debajo se considera clic, no arrastre,
                // para no robarle las pulsaciones a los botones.
                if (!this._arrastre.movido &&
                    Math.abs(dx) + Math.abs(dy) < 4)
                    return Clutter.EVENT_PROPAGATE;
                if (!this._arrastre.movido && this._blur)
                    this._blur.enabled = false;   // pesado en cada fotograma
                this._arrastre.movido = true;
                this._raiz.set_position(
                    Math.round(this._arrastre.ax + dx),
                    Math.round(this._arrastre.ay + dy));
                return Clutter.EVENT_STOP;
            } else if (tipo === Clutter.EventType.BUTTON_RELEASE) {
                const movido = this._arrastre?.movido;
                this._arrastre = null;
                if (this._blur)
                    this._blur.enabled = true;
                if (movido)
                    return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // trackFullscreen NO: el gestor toma el control de la visibilidad y
        // la fuerza a true, asi que el panel aparecia solo al iniciar sesion
        // pese a crearse oculto. La visibilidad la gestionamos nosotros.
        Main.layoutManager.addTopChrome(this._raiz, {trackFullscreen: false});
        this._raiz.set_size(PILL_W, PILL_H);
        this._raiz.hide();
    }

    // Adjunta una captura de pantalla a la pregunta actual, como el "+"
    // de Siri. El panel vive dentro del Shell, asi que puede capturar.
    _adjuntarPantalla() {
        const destino = GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'boring-notch-pantalla.png']);
        try {
            // El panel se esconde un instante para no salir en la foto.
            const visible = this._raiz.visible;
            this._raiz.hide();
            const fichero = Gio.File.new_for_path(destino);
            const flujo = fichero.replace(
                null, false, Gio.FileCreateFlags.NONE, null);
            const camara = new Shell.Screenshot();
            camara.screenshot(false, flujo, (obj, res) => {
                try {
                    camara.screenshot_finish(res);
                    flujo.close(null);
                } catch (e) {
                    logError(e, 'panel-ia: captura');
                } finally {
                    this._raiz.visible = visible;
                    this._ponerCaptura(destino);
                }
            });
        } catch (e) {
            logError(e, 'panel-ia: captura');
            this._raiz.show();
        }
    }

    // Subir un archivo: zenity abre el selector nativo y la ruta viaja en
    // el prompt (los dos motores saben leer ficheros locales).
    // Dictado natural: hablas y corta solo al callar (VAD por energia en
    // escucha.py), transcribe y envia. La respuesta llega HABLADA.
    // Tocar el micro mientras escucha, cancela.
    _voz() {
        if (this._oido) {
            this._live = false;
            this._oido.force_exit();
            this._oido = null;
            this._orbEstado();
            this._vozReset();
            return;
        }
        const home = GLib.get_home_dir();
        this._micIcono.icon_name = 'media-record-symbolic';
        this._micIcono.add_style_class_name('ia-grabando');
        this._entrada.hint_text = 'Te escucho…';
        try {
            this._oido = Gio.Subprocess.new([
                `${home}/.hermes/hermes-agent/venv/bin/python`,
                `${home}/.local/share/gnome-shell/extensions/` +
                    'boring-notch@adrian/escucha.py',
            ], Gio.SubprocessFlags.STDOUT_PIPE |
               Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            logError(e, 'panel-ia: dictado');
            this._vozReset();
            return;
        }
        this._live = true;
        this._orbEstado();
        this._oido.communicate_utf8_async(null, null, (pr, res) => {
            this._oido = null;
            this._orbEstado();
            this._vozReset();
            try {
                const [, texto] = pr.communicate_utf8_finish(res);
                const limpio = (texto || '').trim();
                if (!limpio) {
                    // No has hablado: el bucle live se apaga en silencio.
                    this._live = false;
                    return;
                }
                // Despedida corta: cierra la conversacion, no la envia.
                const despedida =
                    /^(adios|adiós|hasta luego|para|cierra|ciérrate|cierrate|gracias,? (adios|adiós))[.!]?$/i;
                if (despedida.test(limpio)) {
                    this._live = false;
                    this._cerrar();
                    return;
                }
                // Pregunta por voz: la respuesta se lee en voz alta.
                this._hablar = true;
                this._enviar(limpio);
            } catch (e) {
                // cancelado
            }
        });
    }

    // --- material Liquid Glass ---

    _rectRedondo(cr, x, y, w, h, r) {
        cr.newPath();
        cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
        cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
        cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
        cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
        cr.closePath();
    }

    _pintarVidrio(area) {
        const [w, h] = area.get_surface_size();
        if (w <= 0 || h <= 0)
            return;
        const cr = area.get_context();
        const R = Math.min(34, h / 2);
        const Cairo = imports.cairo;

        // tinte del cristal: claro, para que el desenfoque del fondo se
        // vea a traves (eso es lo que lo hace vidrio y no plastico)
        this._rectRedondo(cr, 0, 0, w, h, R);
        const tinte = new Cairo.LinearGradient(0, 0, 0, h);
        tinte.addColorStopRGBA(0, 0.11, 0.11, 0.14, 0.93);
        tinte.addColorStopRGBA(1, 0.05, 0.05, 0.07, 0.96);
        cr.setSource(tinte);
        cr.fillPreserve();
        cr.clip();

        // brillo interior: un halo blanco tenue pegado al borde
        this._rectRedondo(cr, 1.5, 1.5, w - 3, h - 3, R - 1.5);
        cr.setSourceRGBA(1, 1, 1, 0.045);
        cr.setLineWidth(5);
        cr.stroke();

        // ceja de luz superior (el reflejo del techo en el vidrio)
        const ceja = new Cairo.LinearGradient(0, 0, 0, h * 0.42);
        ceja.addColorStopRGBA(0, 1, 1, 1, 0.10);
        ceja.addColorStopRGBA(1, 1, 1, 1, 0);
        cr.setSource(ceja);
        cr.rectangle(0, 0, w, h * 0.42);
        cr.fill();

        // barrido de apertura: una banda de luz cruza el cristal una vez
        const p = this._vidrioBarrido ?? 0;
        if (p > 0 && p < 1) {
            const bx = -w * 0.45 + p * w * 1.9;
            const banda = new Cairo.LinearGradient(bx, 0, bx + w * 0.3, 0);
            banda.addColorStopRGBA(0, 1, 1, 1, 0);
            banda.addColorStopRGBA(0.5, 1, 1, 1, 0.10);
            banda.addColorStopRGBA(1, 1, 1, 1, 0);
            cr.setSource(banda);
            cr.rectangle(0, 0, w, h);
            cr.fill();
        }

        // canto especular doble: linea nitida + halo, la firma del vidrio
        const canto = new Cairo.LinearGradient(0, 0, w * 0.3, h);
        canto.addColorStopRGBA(0, 1, 1, 1, 0.75);
        canto.addColorStopRGBA(0.3, 1, 1, 1, 0.18);
        canto.addColorStopRGBA(0.75, 1, 1, 1, 0.08);
        canto.addColorStopRGBA(1, 1, 1, 1, 0.42);
        cr.setSource(canto);
        this._rectRedondo(cr, 0.75, 0.75, w - 1.5, h - 1.5, R - 0.75);
        cr.setLineWidth(1.6);
        cr.stroke();
        // halo del canto: el mismo trazo, gordo y tenue
        cr.setSourceRGBA(1, 1, 1, 0.06);
        this._rectRedondo(cr, 2, 2, w - 4, h - 4, R - 2);
        cr.setLineWidth(4);
        cr.stroke();

        // aura Siri: mientras escucha o habla, el borde entero respira con
        // los colores del Siri nuevo girando alrededor del cristal
        if (this._auraViva) {
            const t = this._auraFase ?? 0;
            const cxg = w / 2 + Math.cos(t) * w * 0.45;
            const cyg = h / 2 + Math.sin(t) * h * 0.45;
            const colores = [
                [0.20, 0.82, 1.00],
                [0.69, 0.42, 1.00],
                [1.00, 0.62, 0.35],
            ];
            for (let k = 0; k < 3; k++) {
                const fase = t + k * 2.09;
                const gx = w / 2 + Math.cos(fase) * w * 0.42;
                const gy = h / 2 + Math.sin(fase) * h * 0.42;
                const [rr, gg, bb] = colores[k];
                const g = new Cairo.RadialGradient(
                    gx, gy, 0, gx, gy, Math.max(w, h) * 0.5);
                g.addColorStopRGBA(0, rr, gg, bb, 0.55);
                g.addColorStopRGBA(1, rr, gg, bb, 0);
                cr.setSource(g);
                this._rectRedondo(cr, 1, 1, w - 2, h - 2, R - 1);
                cr.setLineWidth(5);
                cr.stroke();
            }
        }

        cr.$dispose();
    }

    // Lanza el barrido de luz (al abrir y al expandirse).
    _barrerLuz() {
        if (this._barridoLinea)
            this._barridoLinea.stop();
        const linea = new Clutter.Timeline({
            actor: this._raiz,
            duration: 760,
        });
        linea.connect('new-frame', () => {
            this._vidrioBarrido = linea.get_progress();
            this._vidrio.queue_repaint();
        });
        linea.connect('completed', () => {
            this._vidrioBarrido = 0;
            this._vidrio.queue_repaint();
            this._barridoLinea = null;
        });
        this._barridoLinea = linea;
        linea.start();
    }

    // --- orbe Siri ---

    _orbEstado() {
        const activo = !!(this._oido || this._locutor);
        if (activo === !!this._orbTimer)
            return;
        if (activo) {
            this._auraViva = true;
            this._auraFase = 0;
            this._orbTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40,
                () => {
                    this._auraFase += 0.075;
                    this._vidrio.queue_repaint();
                    return GLib.SOURCE_CONTINUE;
                });
        } else {
            GLib.Source.remove(this._orbTimer);
            this._orbTimer = null;
            this._auraViva = false;
            this._vidrio.queue_repaint();
        }
    }

    _pintarOrb(area) {
        const [w, h] = area.get_surface_size();
        const cr = area.get_context();
        const cx = w / 2;
        const cy = h / 2;
        const r = Math.min(w, h) / 2 - 1;
        const t = this._orbFase ?? 0;

        // recorte circular: todo pasa dentro de la esfera
        cr.arc(cx, cy, r, 0, 2 * Math.PI);
        cr.clip();

        // base de cristal oscuro
        cr.setSourceRGBA(1, 1, 1, 0.05);
        cr.paint();

        // tres manchas de color orbitando, como la onda del Siri nuevo
        const manchas = [
            [0.20, 0.82, 1.00, 1.0, 0.0],     // cian
            [0.69, 0.42, 1.00, 0.8, 2.1],     // violeta
            [1.00, 0.62, 0.35, 0.6, 4.2],     // naranja
        ];
        for (const [cr_, cg, cb, vel, des] of manchas) {
            const mx = cx + Math.cos(t * vel + des) * r * 0.45;
            const my = cy + Math.sin(t * vel * 1.3 + des) * r * 0.45;
            const grad = new imports.cairo.RadialGradient(
                mx, my, 0, mx, my, r * 0.95);
            grad.addColorStopRGBA(0, cr_, cg, cb, 0.85);
            grad.addColorStopRGBA(1, cr_, cg, cb, 0);
            cr.setSource(grad);
            cr.paint();
        }

        // liquid glass: reflejo blanco arriba y canto luminoso
        const brillo = new imports.cairo.LinearGradient(0, 0, 0, h * 0.55);
        brillo.addColorStopRGBA(0, 1, 1, 1, 0.38);
        brillo.addColorStopRGBA(1, 1, 1, 1, 0);
        cr.setSource(brillo);
        cr.arc(cx, cy - r * 0.35, r * 0.72, 0, 2 * Math.PI);
        cr.fill();

        cr.setSourceRGBA(1, 1, 1, 0.28);
        cr.setLineWidth(1.2);
        cr.arc(cx, cy, r - 0.6, 0, 2 * Math.PI);
        cr.stroke();

        cr.$dispose();
    }

    _vozReset() {
        this._micIcono.remove_style_class_name('ia-grabando');
        this._micIcono.icon_name = 'audio-input-microphone-symbolic';
        this._entrada.hint_text = 'Pregunta lo que quieras';
    }

    // Llamada directa al modelo local (Ollama). Sin el arranque del agente,
    // la misma pregunta baja de ~34 s a ~5 s.
    _preguntarOllama(pregunta, espera, autoCopiar) {
        if (!this._soup)
            this._soup = new Soup.Session({timeout: 120});
        const cuerpo = JSON.stringify({
            model: 'gemma4:12b',
            messages: [
                {
                    role: 'system',
                    content: 'Eres el asistente del sistema, como Siri. ' +
                        'Responde en espanol, breve y directo. Nada de ' +
                        'preambulos ni de repetir la pregunta.',
                },
                {role: 'user', content: pregunta},
            ],
            stream: false,
        });
        const msg = Soup.Message.new(
            'POST', 'http://localhost:11434/v1/chat/completions');
        msg.set_request_body_from_bytes(
            'application/json',
            new GLib.Bytes(new TextEncoder().encode(cuerpo)));

        this._soup.send_and_read_async(
            msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
                this._ocupado = false;
                let texto = '';
                try {
                    const bytes = sess.send_and_read_finish(res);
                    const d = JSON.parse(
                        new TextDecoder().decode(bytes.get_data()));
                    texto = d?.choices?.[0]?.message?.content ?? '';
                } catch (e) {
                    texto = '';
                }
                if (!texto.trim()) {
                    espera.text = 'El modelo local no respondio. ' +
                        '¿Esta Ollama en marcha?';
                    espera.style_class = 'ia-msg-error';
                    return;
                }
                espera.destroy();
                this._mensaje(texto.trim(), 'ia-msg-ia');
                if (autoCopiar) {
                    St.Clipboard.get_default().set_text(
                        St.ClipboardType.CLIPBOARD, texto.trim());
                }
                if (this._hablar) {
                    this._hablar = false;
                    this._decir(texto.trim());
                }
            });
    }

    // Lee la respuesta en voz alta con Piper (voz local en castellano).
    _decir(texto) {
        // Fuera adornos de markdown y bloques de codigo: se leen fatal.
        let plano = texto
            .replace(/```[\s\S]*?```/g, ' codigo omitido ')
            .replace(/[*_#`>|]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (plano.length > 800)
            plano = `${plano.slice(0, 800)}…`;
        if (!plano)
            return;
        this._callar();
        const home = GLib.get_home_dir();
        const fTxt = GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'boring-notch-tts.txt']);
        const fWav = GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'boring-notch-tts.wav']);
        try {
            GLib.file_set_contents(fTxt, plano);
            this._locutor = Gio.Subprocess.new(['bash', '-c',
                `"${home}/.hermes/hermes-agent/venv/bin/python" -m piper ` +
                `-m "${home}/.hermes/voces/es_ES-sharvard-medium.onnx" ` +
                '--length_scale 1.05 ' +
                `-f "${fWav}" < "${fTxt}" && pw-play "${fWav}"`,
            ], Gio.SubprocessFlags.STDERR_SILENCE);
            this._orbEstado();
            this._locutor.wait_async(null, () => {
                this._locutor = null;
                this._orbEstado();
                // Modo live: en cuanto termina de hablar, vuelve a
                // escucharte. Conversacion continua sin tocar nada.
                if (this._live && this._abierto && !this._oido) {
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                        if (this._live && this._abierto && !this._oido)
                            this._voz();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
        } catch (e) {
            logError(e, 'panel-ia: voz de respuesta');
        }
    }

    _callar() {
        if (this._locutor) {
            this._locutor.force_exit();
            this._locutor = null;
        }
        this._orbEstado();
    }

    _adjuntarArchivo() {
        try {
            const proc = Gio.Subprocess.new(
                ['zenity', '--file-selection',
                 '--title=Adjuntar archivo'],
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, salida] = p.communicate_utf8_finish(res);
                    const ruta = (salida || '').trim();
                    if (ruta)
                        this._ponerArchivo(ruta);
                } catch (e) {
                    // cancelado: nada que hacer
                }
            });
        } catch (e) {
            logError(e, 'panel-ia: selector de archivos');
        }
    }

    _ponerArchivo(ruta) {
        this._quitarArchivo();
        this._archivo = ruta;
        this._tarjetaArch = new St.BoxLayout({
            style_class: 'ia-contexto',
            x_expand: true,
        });
        this._tarjetaArch.add_child(new St.Icon({
            icon_name: 'text-x-generic-symbolic',
            icon_size: 13,
            style_class: 'ia-contexto-icono',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const nombre = new St.Label({
            text: GLib.path_get_basename(ruta),
            style_class: 'ia-contexto-titulo',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tarjetaArch.add_child(nombre);
        const quitar = new St.Button({
            style_class: 'ia-contexto-quitar',
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: 11,
            }),
        });
        quitar.connect('clicked', () => this._quitarArchivo());
        this._tarjetaArch.add_child(quitar);
        this._lista.insert_child_at_index(this._tarjetaArch, 0);
        this._expandir();
        this._alFinal();
    }

    _quitarArchivo() {
        this._archivo = null;
        if (this._tarjetaArch) {
            this._tarjetaArch.destroy();
            this._tarjetaArch = null;
        }
    }

    // Lista las conversaciones recientes de Hermes en el propio panel.
    _mostrarHistorial() {
        this._expandir();
        const home = GLib.get_home_dir();
        try {
            const proc = Gio.Subprocess.new(
                [`${home}/.local/bin/hermes`, 'sessions', 'list'],
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, null, (pr, res) => {
                try {
                    const [, salida] = pr.communicate_utf8_finish(res);
                    const filas = (salida || '').split('\n')
                        .filter(l => /\d{8}_\d{6}/.test(l))
                        .slice(0, 8);
                    if (!filas.length) {
                        this._mensaje('Sin conversaciones todavia.',
                            'ia-msg-ia');
                        return;
                    }
                    this._mensaje('Conversaciones recientes ' +
                        '(toca una para retomarla):', 'ia-msg-ia');
                    for (const l of filas) {
                        const id = (/(\d{8}_\d{6}_[0-9a-f]+)/.exec(l)
                            ?? [null, null])[1];
                        // Columnas fijas: titulo | workspace | cuando | id.
                        // Las sesiones sin titular traen un guion largo,
                        // asi que se cae a la fecha del propio ID.
                        let titulo = l.slice(0, 28).trim();
                        const cuando = l.slice(47, 61).trim() || '';
                        if (!titulo || titulo === '—' || titulo === '-') {
                            const m = /^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)/
                                .exec(id ?? '');
                            titulo = m
                                ? `Conversacion ${m[3]}/${m[2]} ${m[4]}:${m[5]}`
                                : 'Sin titulo';
                        }
                        const b = new St.Button({
                            style_class: 'ia-sesion',
                            label: `•  ${titulo}   —  ${cuando}`,
                            x_align: Clutter.ActorAlign.START,
                        });
                        b.connect('clicked', () => {
                            this._resumeId = id;
                            this._continuar = false;
                            this._mensaje(
                                `Retomando «${titulo}». Escribe o dicta ` +
                                'tu siguiente mensaje.', 'ia-msg-espera');
                            global.stage.set_key_focus(
                                this._entrada.clutter_text);
                        });
                        this._lista.add_child(b);
                    }
                    this._alFinal();
                } catch (e) {
                    this._mensaje('No se pudo leer el historial.',
                        'ia-msg-error');
                }
            });
        } catch (e) {
            this._mensaje('No se pudo leer el historial.', 'ia-msg-error');
        }
    }

    _boton(icono, cb) {
        const b = new St.Button({
            style_class: 'ia-btn',
            child: new St.Icon({icon_name: icono, icon_size: 16}),
        });
        b.connect('clicked', cb);
        return b;
    }

    // ------------------------------------------------------- abrir/cerrar ---

    // contexto: texto seleccionado en otra aplicacion. Si llega, se muestra
    // una tarjeta con el fragmento y unos botones de accion rapida.
    // Para el "Hey Hermes": abre el panel y arranca la conversacion LIVE:
    // escucha -> responde hablando -> vuelve a escuchar, en bucle, hasta
    // que digas "adios" (o similar), no hables, escribas, o lo cierres.
    abrirConVoz() {
        this.abrir();
        this._live = true;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._voz();
            return GLib.SOURCE_REMOVE;
        });
    }

    abrir(contexto = null) {
        if (this._abierto) {
            if (contexto)
                this._ponerContexto(contexto);
            return;
        }
        this._abierto = true;
        this._ponerContexto(contexto);

        this._raiz.visible = true;
        this._colocar(PILL_W, PILL_H);
        // La asignacion inicial pisa la posicion: se reafirma un ciclo
        // despues, cuando el actor ya tiene su tamano definitivo.
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._abierto && !this._expandido)
                this._colocar(PILL_W, PILL_H);
            return GLib.SOURCE_REMOVE;
        });
        this._raiz.opacity = 0;
        this._raiz.set_pivot_point(0.5, 0.5);
        this._raiz.scale_x = 0.9;
        this._raiz.scale_y = 0.9;
        this._raiz.ease({
            opacity: 255,
            duration: 170,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        // La escala va aparte y con rebote: el "pop" del Siri de macOS.
        this._raiz.ease({
            scale_x: 1,
            scale_y: 1,
            duration: 340,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
        this._barrerLuz();

        // NADA de pushModal: capturaba todo el teclado y raton del escritorio
        // (no se podia usar el resto del sistema) y ademas bloqueaba el
        // arrastre. Basta con darle el foco de teclado al campo.
        global.stage.set_key_focus(this._entrada.clutter_text);

        // Pinchar fuera del panel lo cierra (fondo, barra, notch...), y
        // cambiar el foco a otra ventana tambien: el gesto natural de Siri.
        this._fueraId = global.stage.connect('captured-event', (st, ev) => {
            if (ev.type() !== Clutter.EventType.BUTTON_PRESS)
                return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = ev.get_coords();
            const [ax, ay] = this._raiz.get_transformed_position();
            const [aw, ah] = this._raiz.get_transformed_size();
            if (ex < ax || ex > ax + aw || ey < ay || ey > ay + ah)
                this._cerrar();
            return Clutter.EVENT_PROPAGATE;
        });
        this._focoId = global.display.connect('notify::focus-window',
            () => this._cerrar());

        this._teclaId = this._raiz.connect('key-press-event', (a, ev) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._cerrar();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _cerrar() {
        if (!this._abierto)
            return;
        this._abierto = false;
        this._quitarContexto();
        this._quitarCaptura();
        this._quitarArchivo();
        this._continuar = false;
        this._resumeId = null;
        this._live = false;

        if (this._teclaId) {
            this._raiz.disconnect(this._teclaId);
            this._teclaId = null;
        }
        if (this._fueraId) {
            global.stage.disconnect(this._fueraId);
            this._fueraId = null;
        }
        if (this._focoId) {
            global.display.disconnect(this._focoId);
            this._focoId = null;
        }
        if (this._oido) {
            this._oido.force_exit();
            this._oido = null;
        }
        this._callar();
        global.stage.set_key_focus(null);

        this._raiz.ease({
            opacity: 0,
            scale_x: 0.96,
            scale_y: 0.96,
            duration: 160,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                this._raiz.visible = false;
                this._raiz.scale_x = 1;
                this._raiz.scale_y = 1;
                // Se vacia para que la proxima vez abra limpio
                this._lista.destroy_all_children();
                this._scroll.visible = false;
                this._cab.visible = false;
                this._pillCerrar.visible = true;
                this._pillHist.visible = true;
                this._expandido = false;
                this._raiz.set_size(PILL_W, PILL_H);
            },
        });
    }

    // Centrado horizontal, a un tercio de la altura: mas natural que el
    // centro exacto para un panel de consulta.
    _colocar(w, h) {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        this._raiz.set_position(
            mon.x + Math.floor((mon.width - w) / 2),
            mon.y + Math.floor(mon.height * 0.22));
    }

    _expandir() {
        if (this._expandido)
            return;
        this._expandido = true;
        this._scroll.visible = true;
        this._cab.visible = true;
        this._barrerLuz();
        this._pillCerrar.visible = false;
        this._pillHist.visible = false;

        // Se conserva el centro actual para que no salte si lo has movido.
        const [x0] = this._raiz.get_position();
        const centro = x0 + PILL_W / 2;
        this._raiz.ease({
            width: PANEL_W,
            height: PANEL_H,
            x: Math.round(centro - PANEL_W / 2),
            duration: 320,
            mode: Clutter.AnimationMode.EASE_OUT_QUINT,
        });
    }

    // Abre el panel con una captura de pantalla adjunta. La ruta viaja en el
    // prompt: Claude Code lee imagenes locales con su herramienta Read, asi
    // que basta con nombrarle el fichero.
    abrirConPantalla(ruta) {
        this.abrir();
        this._ponerCaptura(ruta);
    }

    _ponerCaptura(ruta) {
        this._quitarCaptura();
        if (!ruta)
            return;
        this._captura = ruta;

        this._tarjetaCap = new St.BoxLayout({
            style_class: 'ia-contexto',
            vertical: true,
            x_expand: true,
        });

        const cab = new St.BoxLayout({style_class: 'ia-contexto-cab'});
        cab.add_child(new St.Icon({
            icon_name: 'camera-photo-symbolic',
            icon_size: 13,
            style_class: 'ia-contexto-icono',
        }));
        cab.add_child(new St.Label({
            text: 'Captura de pantalla',
            style_class: 'ia-contexto-titulo',
            x_expand: true,
        }));
        const quitar = new St.Button({
            style_class: 'ia-contexto-quitar',
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: 11,
            }),
        });
        quitar.connect('clicked', () => this._quitarCaptura());
        cab.add_child(quitar);
        this._tarjetaCap.add_child(cab);

        // La miniatura por CSS: cover recorta sin deformar la proporcion.
        // Se cuelga un ?t= para que St no reutilice la imagen cacheada de
        // la captura anterior, que tiene siempre la misma ruta.
        const vista = new St.Widget({style_class: 'ia-captura-vista'});
        vista.set_style(
            `background-image: url("${ruta}"); background-size: cover;`);
        this._tarjetaCap.add_child(vista);

        const acciones = new St.BoxLayout({style_class: 'ia-acciones'});
        for (const [etiqueta, orden, copiar] of [
            ['Que es esto', 'Mira la captura y dime que estoy viendo, breve',
             false],
            ['Explicar', 'Explica lo que aparece en la captura, claro y breve',
             false],
            ['Leer texto', 'Transcribe TODO el texto que aparezca en la ' +
                           'captura. Devuelve solo el texto', true],
            ['Traducir', 'Traduce al espanol el texto de la captura. ' +
                         'Devuelve solo la traduccion', true],
        ]) {
            const b = new St.Button({style_class: 'ia-accion', label: etiqueta});
            b.connect('clicked', () => {
                const img = this._captura;
                this._quitarCaptura();
                this._enviar(etiqueta,
                    `${orden}.\n\nImagen: ${img}`, copiar);
            });
            acciones.add_child(b);
        }
        this._tarjetaCap.add_child(acciones);

        this._lista.insert_child_at_index(this._tarjetaCap, 0);
        this._alFinal();
    }

    _quitarCaptura() {
        this._captura = null;
        if (this._tarjetaCap) {
            this._tarjetaCap.destroy();
            this._tarjetaCap = null;
        }
    }

    // ------------------------------------------------------- seleccion ---

    _ponerContexto(texto) {
        this._quitarContexto();
        const sel = (texto || '').trim();
        if (!sel)
            return;
        this._contexto = sel;

        // Se recorta lo que se ENSENA, no lo que se envia: el modelo recibe
        // la seleccion entera.
        const corto = sel.length > 220 ? `${sel.slice(0, 220)}…` : sel;

        this._tarjeta = new St.BoxLayout({
            style_class: 'ia-contexto',
            vertical: true,
            x_expand: true,
        });

        const cab = new St.BoxLayout({style_class: 'ia-contexto-cab'});
        cab.add_child(new St.Icon({
            icon_name: 'edit-select-all-symbolic',
            icon_size: 13,
            style_class: 'ia-contexto-icono',
        }));
        cab.add_child(new St.Label({
            text: 'Texto seleccionado',
            style_class: 'ia-contexto-titulo',
            x_expand: true,
        }));
        const quitar = new St.Button({
            style_class: 'ia-contexto-quitar',
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: 11,
            }),
        });
        quitar.connect('clicked', () => this._quitarContexto());
        cab.add_child(quitar);
        this._tarjeta.add_child(cab);

        const cuerpo = new St.Label({
            style_class: 'ia-contexto-texto',
            text: corto,
        });
        cuerpo.clutter_text.set_line_wrap(true);
        cuerpo.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        this._tarjeta.add_child(cuerpo);

        const acciones = new St.BoxLayout({style_class: 'ia-acciones'});
        // copiar=true: el resultado sustituye al texto original, asi que
        // se deja en el portapapeles listo para pegar (Escribir con Siri).
        for (const [etiqueta, orden, copiar] of [
            ['Explicar', 'Explica esto de forma clara y breve', false],
            ['Traducir', 'Traduce esto al espanol; si ya esta en espanol, ' +
                         'traducelo al ingles. Devuelve solo la traduccion',
             true],
            ['Resumir', 'Resume esto en tres puntos como maximo', false],
            ['Corregir', 'Corrige la ortografia y la gramatica. Devuelve ' +
                         'solo el texto corregido', true],
            ['Reescribir', 'Reescribe esto mejorando claridad y tono, sin ' +
                           'cambiar el significado. Devuelve solo el texto',
             true],
        ]) {
            const b = new St.Button({
                style_class: 'ia-accion',
                label: etiqueta,
            });
            b.connect('clicked', () => {
                const sel2 = this._contexto;
                this._quitarContexto();
                this._enviar(etiqueta,
                    `${orden}:\n\n---\n${sel2}\n---`, copiar);
            });
            acciones.add_child(b);
        }
        this._tarjeta.add_child(acciones);

        this._lista.insert_child_at_index(this._tarjeta, 0);
        this._alFinal();
    }

    _quitarContexto() {
        this._contexto = null;
        if (this._tarjeta) {
            this._tarjeta.destroy();
            this._tarjeta = null;
        }
    }

    // ------------------------------------------------------------ mensajes ---

    _mensaje(texto, clase, derecha = false) {
        const l = new St.Label({
            style_class: clase,
            text: texto,
            reactive: true,
            can_focus: true,
        });
        l.clutter_text.set_line_wrap(true);
        l.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        // NONE explicito: si queda el recorte por defecto, la ultima linea
        // se corta en vez de continuar abajo.
        l.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);
        // Seleccionable con el raton, como en cualquier chat.
        l.clutter_text.selectable = true;
        l.clutter_text.connect('key-press-event', (a, ev) => {
            const ctrl = ev.get_state() & Clutter.ModifierType.CONTROL_MASK;
            const k = ev.get_key_symbol();
            if (ctrl && (k === Clutter.KEY_c || k === Clutter.KEY_C)) {
                this._copiar(l);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const fila = new St.BoxLayout({style_class: 'ia-msg-fila'});
        if (derecha) {
            fila.add_child(new St.Widget({x_expand: true}));
            fila.add_child(l);
        } else {
            l.x_expand = true;
            fila.add_child(l);
            // Boton de copiar: aparece al pasar por encima del mensaje.
            const copiar = new St.Button({
                style_class: 'ia-copiar',
                child: new St.Icon({
                    icon_name: 'edit-copy-symbolic',
                    icon_size: 13,
                }),
                y_align: Clutter.ActorAlign.START,
                opacity: 0,
            });
            copiar.connect('clicked', () => {
                this._copiar(l, true);
                copiar.child.icon_name = 'object-select-symbolic';
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
                    if (copiar.child)
                        copiar.child.icon_name = 'edit-copy-symbolic';
                    return GLib.SOURCE_REMOVE;
                });
            });
            fila.reactive = true;
            fila.connect('enter-event', () => {
                copiar.ease({opacity: 255, duration: 150});
                return Clutter.EVENT_PROPAGATE;
            });
            fila.connect('leave-event', () => {
                copiar.ease({opacity: 0, duration: 150});
                return Clutter.EVENT_PROPAGATE;
            });
            fila.add_child(copiar);
        }
        this._lista.add_child(fila);
        this._alFinal();
        return l;
    }

    // Copia la seleccion del mensaje; si no hay nada seleccionado (o se
    // pulsa el boton), copia el mensaje entero.
    _copiar(label, entero = false) {
        let texto = null;
        if (!entero) {
            try {
                texto = label.clutter_text.get_selection();
            } catch (e) {
                texto = null;
            }
        }
        if (!texto)
            texto = label.text;
        if (texto)
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, texto);
    }

    _alFinal() {
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            const adj = this._scroll.vscroll?.adjustment ??
                        this._scroll.get_vadjustment?.();
            if (adj)
                adj.value = adj.upper;
            return GLib.SOURCE_REMOVE;
        });
    }

    // mostrado: lo que se ve en la burbuja. completo: lo que recibe el
    // modelo. Se separan para que las acciones rapidas ensenen "Explicar"
    // en vez de volcar toda la seleccion en la conversacion.
    _enviar(texto, completo = null, autoCopiar = false) {
        const mostrado = (texto || '').trim();
        if (this._ocupado || !mostrado)
            return;

        // Pregunta escrita a mano con una captura o archivo activos.
        let pregunta = completo ?? mostrado;
        if (!completo && this._captura) {
            pregunta = `${mostrado}\n\nImagen: ${this._captura}`;
            this._quitarCaptura();
        }
        if (!completo && this._archivo) {
            pregunta = `${pregunta}\n\nArchivo adjunto: ${this._archivo}`;
            this._quitarArchivo();
        }
        if (!completo && this._contexto) {
            pregunta = `${mostrado}\n\nTexto de referencia:\n---\n` +
                       `${this._contexto}\n---`;
            this._quitarContexto();
        }

        // Escribir a mano apaga el bucle de voz: has cambiado de modo.
        if (!this._hablar)
            this._live = false;
        this._expandir();
        this._mensaje(mostrado, 'ia-msg-usuario', true);
        this._entrada.set_text('');
        this._ocupado = true;
        // Si esta sonando una respuesta anterior, se calla: vas a hablar tu.
        this._callar();

        const espera = this._mensaje('Pensando…', 'ia-msg-espera');
        let m = MODELOS[this._modelo];
        // Las preguntas con captura van siempre por Claude: Hermes no tiene
        // vision configurada y se quedaria mirando una ruta sin poder verla.
        if (m.motor === 'hermes' && /\nImagen: \//.test(pregunta))
            m = MODELOS.find(x => x.motor === 'claude') ?? m;

        if (m.motor === 'ollama') {
            this._preguntarOllama(pregunta, espera, autoCopiar);
            return;
        }

        try {
            const lanzador = Gio.SubprocessLauncher.new(
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_MERGE);
            const home = GLib.get_home_dir();
            const path = GLib.getenv('PATH') || '';
            lanzador.setenv('PATH',
                `${home}/.local/bin:${home}/.npm-global/bin:${path}`, true);

            const preludio =
                'Eres el asistente del sistema (como Siri). Responde en ' +
                'espanol, breve y directo. Si te piden hacer algo (abrir, ' +
                'crear, buscar ficheros, recordar), usa tus herramientas y ' +
                'hazlo; si es solo una pregunta, responde sin rodeos.\n\n';
            let argv;
            if (m.motor === 'hermes') {
                argv = [`${home}/.local/bin/hermes`];
                // Retomar una conversacion del historial, o continuar la
                // que este panel ya tiene en marcha.
                if (this._resumeId) {
                    argv.push('--resume', this._resumeId);
                    this._resumeId = null;
                } else if (this._continuar) {
                    argv.push('--continue');
                }
                argv.push('-z', preludio + pregunta);
                this._continuar = true;
            } else {
                argv = ['claude', '-p', pregunta, '--model', m.alias];
            }
            const proc = lanzador.spawnv(argv);

            const flujo = new Gio.DataInputStream({
                base_stream: proc.get_stdout_pipe(),
                close_base_stream: true,
            });
            let etiqueta = null;
            let acumulado = '';

            const leer = () => {
                flujo.read_line_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
                    let linea = null;
                    try {
                        [linea] = f.read_line_finish_utf8(res);
                    } catch (e) {
                        linea = null;
                    }

                    if (linea === null) {
                        this._ocupado = false;
                        if (!acumulado.trim()) {
                            espera.text = 'Sin respuesta.';
                            espera.style_class = 'ia-msg-error';
                        } else if (autoCopiar) {
                            // Accion de texto (traducir, corregir...): el
                            // resultado queda en el portapapeles listo para
                            // pegar donde estaba el original.
                            St.Clipboard.get_default().set_text(
                                St.ClipboardType.CLIPBOARD, acumulado);
                        }
                        if (this._hablar && acumulado.trim()) {
                            this._hablar = false;
                            this._decir(acumulado);
                        }
                        return;
                    }

                    if (/not logged in|please run \/login/i.test(linea)) {
                        espera.text = 'El CLI de Claude no ha iniciado ' +
                            'sesión.\n\nAbre una terminal, escribe «claude» ' +
                            'y sigue los pasos.';
                        espera.style_class = 'ia-msg-error';
                        acumulado = ' ';
                        leer();
                        return;
                    }

                    if (etiqueta === null) {
                        espera.destroy();
                        etiqueta = this._mensaje('', 'ia-msg-ia');
                    }
                    acumulado += (acumulado ? '\n' : '') + linea;
                    etiqueta.text = acumulado;
                    this._alFinal();
                    leer();
                });
            };
            leer();
        } catch (e) {
            this._ocupado = false;
            espera.text = m.motor === 'hermes'
                ? 'No se encontró el comando «hermes».'
                : 'No se encontró el comando «claude».';
            espera.style_class = 'ia-msg-error';
        }
    }
}
