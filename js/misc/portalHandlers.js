// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GObject = imports.gi.GObject;
const GLib = imports.gi.GLib;
const Gdk = imports.gi.Gdk;
const Gtk = imports.gi.Gtk;
const Cinnamon = imports.gi.Cinnamon;
const Meta = imports.gi.Meta;

/* The desktop portal backend, the only caller allowed to grab shortcuts */
const PORTAL_BUS_NAME = 'org.freedesktop.impl.portal.desktop.xapp';

const XdgAppState = {
    BACKGROUND: 0, // window.is_hidden
    RUNNING: 1, // window visible
    ACTIVE: 2  // window focused
}

const CinnamonPortalIface =
    '<node> \
        <interface name="org.cinnamon.PortalHandlers"> \
            <method name="GetAppStates"> \
                <arg type="a{sv}" direction="out" name="apps" /> \
            </method> \
            <signal name="RunningAppsChanged"/> \
            <method name="GetWindows"> \
                <arg type="a{ta{sv}}" direction="out" name="windows" /> \
            </method> \
            <signal name="WindowsChanged"/> \
            <method name="GetWindowThumbnail"> \
                <arg type="t" direction="in" name="window_id" /> \
                <arg type="i" direction="in" name="max_width" /> \
                <arg type="i" direction="in" name="max_height" /> \
                <arg type="i" direction="out" name="width" /> \
                <arg type="i" direction="out" name="height" /> \
                <arg type="i" direction="out" name="stride" /> \
                <arg type="ay" direction="out" name="pixels" /> \
            </method> \
            <method name="GetMonitorThumbnail"> \
                <arg type="s" direction="in" name="connector" /> \
                <arg type="i" direction="in" name="max_width" /> \
                <arg type="i" direction="in" name="max_height" /> \
                <arg type="i" direction="out" name="width" /> \
                <arg type="i" direction="out" name="height" /> \
                <arg type="i" direction="out" name="stride" /> \
                <arg type="ay" direction="out" name="pixels" /> \
            </method> \
            <method name="GrabShortcuts"> \
                <arg type="s" direction="in" name="owner" /> \
                <arg type="a(ss)" direction="in" name="shortcuts" /> \
                <arg type="as" direction="out" name="failed" /> \
            </method> \
            <method name="UngrabShortcuts"> \
                <arg type="s" direction="in" name="owner" /> \
            </method> \
            <signal name="ShortcutActivated"> \
                <arg type="s" name="owner" /> \
                <arg type="s" name="shortcut_id" /> \
                <arg type="u" name="timestamp" /> \
            </signal> \
            <signal name="ShortcutDeactivated"> \
                <arg type="s" name="owner" /> \
                <arg type="s" name="shortcut_id" /> \
                <arg type="u" name="timestamp" /> \
            </signal> \
            <property name="ReportsRelease" type="b" access="read" /> \
        </interface> \
    </node>';


var CinnamonPortalHandler = class CinnamonPortalHandler {
    constructor() {
        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(CinnamonPortalIface, this);
        this._dbusImpl.export(Gio.DBus.session, '/org/Cinnamon');

        this.running_apps = {};
        Cinnamon.AppSystem.get_default().connect("app-state-changed", () => this.EmitRunningAppsChanged());
        Cinnamon.WindowTracker.get_default().connect("notify::focus-app", () => this.EmitRunningAppsChanged());

        /* The screen sharing picker updates its window list with this */
        this._windowsChangedId = 0;
        global.display.connect('window-created', (display, window) => {
            this._watchWindow(window);
            this._queueWindowsChanged();
        });
        for (let actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);
        global.display.connect('notify::focus-window', () => this._queueWindowsChanged());

        /* org.freedesktop.impl.portal.GlobalShortcuts: the keybindings the
         * portal grabbed, by owner (the portal's session) */
        /* owner -> Map of shortcut id -> accelerator action */
        this._shortcutGrabs = new Map();
        /* accelerator action -> { owner, id, accelerator, held } */
        this._shortcutActions = new Map();

        global.display.connect('accelerator-activated',
                               (display, action, device, time) => this._onAccelerator(action, time, true));
        if (this.ReportsRelease)
            global.display.connect('accelerator-deactivated',
                                   (display, action, device, time) => this._onAccelerator(action, time, false));
        /* Muffin's action ids of the shortcuts we let go; Muffin looks keys up
         * in a table it rebuilds when idle, so for a moment they still show
         * up there. Ids are never reused. */
        this._releasedActions = new Set();
        this._portalOwner = null;
        // Whether the name watcher answered, or the bus was asked once
        this._portalOwnerKnown = false;
        Gio.bus_watch_name_on_connection(Gio.DBus.session, PORTAL_BUS_NAME,
                                         Gio.BusNameWatcherFlags.NONE,
                                         (connection, name, owner) => {
                                             // the same owner, already known
                                             // (see _isFromPortal()), keeps
                                             // its shortcuts
                                             if (owner !== this._portalOwner)
                                                 this._ungrabAllShortcuts();
                                             this._portalOwner = owner;
                                             this._portalOwnerKnown = true;
                                         },
                                         () => {
                                             this._ungrabAllShortcuts();
                                             this._portalOwner = null;
                                             this._portalOwnerKnown = true;
                                         });
    }

    _watchWindow(window) {
        const ids = ['notify::title', 'notify::skip-taskbar', 'notify::minimized'].map(
            signal => window.connect(signal, () => this._queueWindowsChanged()));

        ids.push(window.connect('unmanaged', () => {
            for (let id of ids)
                window.disconnect(id);
            this._queueWindowsChanged();
        }));
    }

    /* Coalesced: a window opening changes its title a few times */
    _queueWindowsChanged() {
        if (this._windowsChangedId)
            return;
        this._windowsChangedId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._windowsChangedId = 0;
            this._dbusImpl.emit_signal('WindowsChanged', null);
            return GLib.SOURCE_REMOVE;
        });
    }

    EmitRunningAppsChanged() {
        this._dbusImpl.emit_signal('RunningAppsChanged', null);
    }

    has_focus(app) {
        const fwin = global.display.get_focus_window();
        if (!fwin) {
            return false;
        }
        return app.get_windows().includes(fwin);
    }

    /* org.freedesktop.impl.portal.Background.GetAppState:
     * A big issue right now is that in X11, CinnamonAppSystem stops caring
     * about an app if its windows are closed or *hidden* to tray, so our list
     * here won't contain any background apps until this behavior is addressed. */
    GetAppStates() {
        const appsys = Cinnamon.AppSystem.get_default();
        const running = appsys.get_running();
        const apps = {}

        for (let app of running) {
            var id = null;

            if (app.get_is_flatpak()) {
                id = app.get_flatpak_app_id();
            }
            else {
                id = app.get_id();
            }
            let state;
            if (app.get_n_windows() === 0) {
                state = XdgAppState.BACKGROUND;
            } else if (this.has_focus(app)) {
                state = XdgAppState.ACTIVE;
            } else {
                state = XdgAppState.RUNNING;
            }
            apps[id] = GLib.Variant.new_uint32(state);
        }

        return new GLib.Variant("(a{sv})", [apps]);
    }

    /* org.freedesktop.impl.portal.ScreenCast: the windows that can be shared,
     * by the ID org.cinnamon.Muffin.ScreenCast RecordWindow takes (the same
     * as org.gnome.Shell.Introspect.GetWindows), with their process for
     * sharing an application's sound alone */
    GetWindowsAsync(params, invocation) {
        if (!this._isFromPortal(invocation))
            return;

        const tracker = Cinnamon.WindowTracker.get_default();
        const focus = global.display.get_focus_window();
        const windows = {};

        for (let actor of global.get_window_actors()) {
            const window = actor.meta_window;

            /* A closed window keeps its actor while it plays its close effect */
            if (!window || actor.is_destroyed())
                continue;

            const type = window.get_window_type();

            if (window.is_skip_taskbar() ||
                (type !== Meta.WindowType.NORMAL && type !== Meta.WindowType.DIALOG))
                continue;

            const app = tracker.get_window_app(window);
            const rect = window.get_frame_rect();
            windows[window.get_id()] = {
                'title': GLib.Variant.new_string(window.get_title() || ''),
                'app-id': GLib.Variant.new_string(app ? app.get_id() : ''),
                'wm-class': GLib.Variant.new_string(window.get_wm_class() || ''),
                'client-type': GLib.Variant.new_uint32(window.get_client_type()),
                'pid': GLib.Variant.new_uint32(Math.max(window.get_pid(), 0)),
                'is-hidden': GLib.Variant.new_boolean(window.minimized),
                'has-focus': GLib.Variant.new_boolean(window === focus),
                'width': GLib.Variant.new_uint32(rect.width),
                'height': GLib.Variant.new_uint32(rect.height),
            };
        }

        invocation.return_value(new GLib.Variant("(a{ta{sv}})", [windows]));
    }

    /* Small Cairo ARGB32 previews for the screen sharing picker; an empty
     * result (0 x 0) when the window or monitor is gone */
    _thumbnailVariant(result) {
        let [bytes, width, height, stride] = result || [null, 0, 0, 0];

        if (!bytes) {
            bytes = new GLib.Bytes(new Uint8Array(0));
            width = height = stride = 0;
        }
        return GLib.Variant.new_tuple([
            GLib.Variant.new_int32(width),
            GLib.Variant.new_int32(height),
            GLib.Variant.new_int32(stride),
            GLib.Variant.new_from_bytes(new GLib.VariantType('ay'), bytes, true),
        ]);
    }

    GetWindowThumbnailAsync(params, invocation) {
        if (!this._isFromPortal(invocation))
            return;

        const [windowId, maxWidth, maxHeight] = params;
        const actor = global.get_window_actors().find(
            a => a.meta_window && !a.is_destroyed() &&
                 String(a.meta_window.get_id()) === String(windowId));
        const result = actor ? actor.get_thumbnail(maxWidth, maxHeight) : null;

        invocation.return_value(this._thumbnailVariant(result));
    }

    GetMonitorThumbnailAsync(params, invocation) {
        if (!this._isFromPortal(invocation))
            return;

        const [connector, maxWidth, maxHeight] = params;
        const index = Meta.MonitorManager.get().get_monitor_for_connector(connector);
        const result = index >= 0 ?
            global.display.get_monitor_thumbnail(index, maxWidth, maxHeight) : null;

        invocation.return_value(this._thumbnailVariant(result));
    }

    /* Whether ShortcutDeactivated is sent when a shortcut's key is let go:
     * with a Muffin that reports accelerator releases (its port of Mutter's) */
    get ReportsRelease() {
        return GObject.signal_lookup('accelerator-deactivated', Meta.Display) !== 0;
    }

    /* Window lists, window and screen contents and global key grabs are
     * only for the portal backend, which asks the user first. */
    _isFromPortal(invocation) {
        // Called before the name watcher's first answer (right after Cinnamon
        // started): ask the bus who owns the portal's name (a blocking call,
        // on the compositor's thread), a few times at most
        if (!this._portalOwnerKnown && (this._portalOwnerAsked || 0) < 3) {
            this._portalOwnerAsked = (this._portalOwnerAsked || 0) + 1;
            try {
                let reply = Gio.DBus.session.call_sync('org.freedesktop.DBus',
                                                       '/org/freedesktop/DBus',
                                                       'org.freedesktop.DBus',
                                                       'GetNameOwner',
                                                       new GLib.Variant('(s)', [PORTAL_BUS_NAME]),
                                                       null, Gio.DBusCallFlags.NONE,
                                                       500, null);
                [this._portalOwner] = reply.deep_unpack();
                this._portalOwnerKnown = true;
            } catch (e) {
                // known not to be there; after a timeout asked again, three
                // times at most, then left to the name watcher
                if (e.matches(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER))
                    this._portalOwnerKnown = true;
            }
        }

        if (this._portalOwner && invocation.get_sender() === this._portalOwner)
            return true;

        invocation.return_error_literal(Gio.DBusError, Gio.DBusError.ACCESS_DENIED,
                                        'Only the desktop portal can call this');
        return false;
    }

    /* A portal shortcut pressed or, with a Muffin that reports it, released.
     * Without release reports every press is passed on. */
    _onAccelerator(action, time, pressed) {
        const shortcut = this._shortcutActions.get(action);

        if (!shortcut)
            return;

        if (this.ReportsRelease) {
            if (shortcut.held === pressed)
                return;
            shortcut.held = pressed;
        } else if (!pressed) {
            return;
        }

        this._dbusImpl.emit_signal(pressed ? 'ShortcutActivated' : 'ShortcutDeactivated',
                                   new GLib.Variant('(ssu)', [shortcut.owner, shortcut.id, time]));
    }

    /* Pressed while a Cinnamon menu or popup has the keyboard (see
     * Main._stageEventHandler()), not repeating: Muffin doesn't see that
     * press, so its release isn't known; reported pressed and released */
    _onModalAccelerator(action) {
        const event = Clutter.get_current_event();
        const time = event ? event.get_time() : global.get_current_time();

        if (event && (event.get_flags() & Clutter.EventFlags.REPEATED))
            return;

        // held already (on another keyboard): it stays so
        const shortcut = this._shortcutActions.get(action);
        if (shortcut && shortcut.held)
            return;

        this._onAccelerator(action, time, true);
        if (this.ReportsRelease)
            this._onAccelerator(action, time, false);
    }

    _grabShortcut(owner, id, accelerator) {
        /* An accelerator, as GNOME Shell grabs them: pressed and, with a
         * Muffin that reports it, released (see _onAccelerator()). Muffin
         * refuses keys a binding has. */
        const action = global.display.grab_accelerator(accelerator,
                                                       Meta.KeyBindingFlags.IGNORE_AUTOREPEAT);
        if (action === Meta.KeyBindingAction.NONE)
            return action;

        this._shortcutActions.set(action, { owner, id, accelerator, held: false });

        /* Allowed with a menu or popup open too, as Cinnamon's own shortcuts:
         * there Cinnamon's keyboard handler finds it here */
        imports.ui.main.keybindingManager.bindings.set(action, {
            name: Meta.external_binding_name_for_action(action),
            bindings: [accelerator],
            callback: () => this._onModalAccelerator(action),
            allowedModes: Cinnamon.ActionMode.NORMAL | Cinnamon.ActionMode.POPUP,
        });
        return action;
    }

    _ungrabShortcut(action) {
        const shortcut = this._shortcutActions.get(action);

        // let go of while held: its release won't come anymore
        if (shortcut && shortcut.held && this.ReportsRelease)
            this._onAccelerator(action, global.get_current_time(), false);
        this._shortcutActions.delete(action);
        imports.ui.main.keybindingManager.bindings.delete(action);
        global.display.ungrab_accelerator(action);
        this._releasedActions.add(action);
    }

    _ungrabShortcuts(owner) {
        const grabs = this._shortcutGrabs.get(owner);

        if (!grabs)
            return;

        for (let action of grabs.values())
            this._ungrabShortcut(action);
        this._shortcutGrabs.delete(owner);
    }

    /* The keys an accelerator stands for: its key codes and the real
     * modifier mask Muffin matches them with. Null when GTK can't read it
     * (Muffin reads a few forms GTK doesn't). */
    _resolveAccelerator(accelerator) {
        const display = Gdk.Display.get_default();
        if (!display)
            return null;

        const [keyval, keycodes, mods] = Gtk.accelerator_parse_with_keycode(accelerator);
        if (!keyval || !keycodes || keycodes.length === 0)
            return null;

        /* <Super> and friends are virtual; Muffin uses the Mod key they sit on */
        const [, realMods] = Gdk.Keymap.get_for_display(display).map_virtual_modifiers(mods);
        return { keycodes: keycodes, mask: realMods & 0xff };
    }

    _acceleratorsMatch(a, resolvedA, b) {
        const resolvedB = this._resolveAccelerator(b);

        if (resolvedA && resolvedB)
            return resolvedA.mask === resolvedB.mask &&
                   resolvedA.keycodes.some(code => resolvedB.keycodes.includes(code));

        return a.toLowerCase() === b.trim().toLowerCase();
    }

    /* Whether the accelerator is already a Cinnamon, window manager or
     * other application's portal shortcut. Muffin itself would bind the
     * same keys twice without complaint. */
    _isAcceleratorTaken(accelerator) {
        const resolved = this._resolveAccelerator(accelerator);

        /* The window manager's own bindings (and everything else Muffin has
         * indexed so far) */
        if (resolved) {
            for (let keycode of resolved.keycodes) {
                const action = global.display.get_keybinding_action(keycode, resolved.mask);
                if (action !== Meta.KeyBindingAction.NONE &&
                    !this._releasedActions.has(action))
                    return true;
            }
        }

        /* Cinnamon's bindings, custom and media keys, applet hotkeys and
         * portal shortcuts, including ones added a moment ago that Muffin
         * hasn't indexed yet */
        const keybindingManager = imports.ui.main.keybindingManager;
        for (let entry of keybindingManager.bindings.values()) {
            for (let binding of entry.bindings || []) {
                if (binding && binding.trim() &&
                    this._acceleratorsMatch(accelerator, resolved, binding))
                    return true;
            }
        }

        return false;
    }

    _ungrabAllShortcuts() {
        for (let owner of [...this._shortcutGrabs.keys()])
            this._ungrabShortcuts(owner);
    }

    /* Grabs the (shortcut id, accelerator) pairs for an owner, in place of
     * what it grabbed before; returns the ids that couldn't be grabbed (the
     * accelerator is invalid or already taken) */
    GrabShortcutsAsync(params, invocation) {
        if (!this._isFromPortal(invocation))
            return;

        const [owner, shortcuts] = params;
        const previous = this._shortcutGrabs.get(owner) || new Map();
        const grabs = new Map();
        const failed = [];

        /* A shortcut grabbed with the same keys stays as it is (held or
         * not): the others are let go of first, so their keys are free */
        const wanted = new Map(shortcuts.map(([id, accelerator]) => [id, accelerator.trim()]));
        for (let [id, action] of previous) {
            const shortcut = this._shortcutActions.get(action);
            if (shortcut && wanted.get(id) === shortcut.accelerator) {
                grabs.set(id, action);
            } else {
                this._ungrabShortcut(action);
            }
        }
        this._shortcutGrabs.set(owner, grabs);

        for (let [id, accelerator] of wanted) {
            if (grabs.has(id))
                continue;

            if (!accelerator || this._isAcceleratorTaken(accelerator)) {
                failed.push(id);
                continue;
            }

            const action = this._grabShortcut(owner, id, accelerator);
            if (action === Meta.KeyBindingAction.NONE)
                failed.push(id);
            else
                grabs.set(id, action);
        }

        invocation.return_value(new GLib.Variant('(as)', [failed]));
    }

    UngrabShortcutsAsync(params, invocation) {
        if (!this._isFromPortal(invocation))
            return;

        const [owner] = params;
        this._ungrabShortcuts(owner);
        invocation.return_value(null);
    }
}
