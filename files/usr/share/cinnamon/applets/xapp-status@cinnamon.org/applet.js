const Cinnamon = imports.gi.Cinnamon;
const Lang = imports.lang;
const St = imports.gi.St;
const Gio = imports.gi.Gio;
const Clutter = imports.gi.Clutter;
const Meta = imports.gi.Meta;
const Interfaces = imports.misc.interfaces;
const Applet = imports.ui.applet;
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
const SignalManager = imports.misc.signalManager;
const Gtk = imports.gi.Gtk;
const XApp = imports.gi.XApp;
const GLib = imports.gi.GLib;
const Tooltips = imports.ui.tooltips;

const HORIZONTAL_STYLE = 'padding-left: 2px; padding-right: 2px; padding-top: 0; padding-bottom: 0';
const VERTICAL_STYLE = 'padding-left: 0; padding-right: 0; padding-top: 2px; padding-bottom: 2px';

/* Icons on the monitor of their application. With this applet on panels on
 * several monitors, an icon shows on the panel of the monitor its
 * application's windows are on, or were on last when the application is
 * closed to the tray. An icon with no known monitor, or whose monitor has no
 * such panel, shows on the primary monitor's panel. With all the applets on
 * one monitor, every applet shows every icon, as before. */
const busPids = new Map();        // bus name -> process id, as the bus told it
const busPidLookups = new Map();  // bus name -> lookup waiting for the bus
let nameOwnerChangedId = 0;

/* application -> monitor, kept across sessions, so an application that
 * starts in the tray (no window yet) goes where it was last time. A monitor
 * is kept as its EDID identity, as Muffin's monitor configuration does
 * (vendor/product/serial, plus the connector when there's no serial), so
 * it's the same screen whatever port or order it's in. Entries saved as a
 * monitor index (older versions) are taken as that index and converted. */
const MONITORS_FILE = GLib.build_filenamev([GLib.get_user_config_dir(), "cinnamon", "xapp-status-monitors.json"]);
const lastMonitors = new Map();
let saveMonitorsId = 0;

try {
    let [ok, contents] = GLib.file_get_contents(MONITORS_FILE);
    if (ok) {
        let saved = JSON.parse(new TextDecoder().decode(contents));
        for (let key in saved) {
            /* dropping bus names kept by earlier versions */
            if (!isBusName(key)) {
                lastMonitors.set(key, saved[key]);
            }
        }
    }
} catch (e) {
}

/* Monitor index <-> identity, from DisplayConfig (asynchronously: it's served
 * by this process) */
const monitorIds = new Map();     // index -> identity
const monitorIndices = new Map(); // identity -> index
const trayApplets = new Set();
let monitorIdsSerial = 0;
/* Set while the identities are being asked for: after a monitor change the
 * indices above can be out of date, so nothing is saved until they're back */
let monitorIdsPending = false;

function refreshMonitorIds() {
    let serial = ++monitorIdsSerial;
    monitorIdsPending = true;

    Gio.DBus.session.call("org.cinnamon.Muffin.DisplayConfig", "/org/cinnamon/Muffin/DisplayConfig",
                          "org.cinnamon.Muffin.DisplayConfig", "GetCurrentState",
                          null, null, Gio.DBusCallFlags.NONE, 5000, null, (connection, result) => {
        if (serial != monitorIdsSerial) {
            return;
        }

        monitorIdsPending = false;

        try {
            let monitors = connection.call_finish(result).deep_unpack()[1];
            let manager = Meta.MonitorManager.get();

            monitorIds.clear();
            monitorIndices.clear();
            for (let monitor of monitors) {
                let spec = monitor[0].deep_unpack ? monitor[0].deep_unpack() : monitor[0];
                let [connector, vendor, product, monitorSerial] = spec;
                let index = manager.get_monitor_for_connector(connector);
                if (index < 0) {
                    continue;
                }

                let id = vendor + "/" + product + "/" + monitorSerial;
                if (!monitorSerial || /^(0x)?0*$/.test(monitorSerial)) {
                    id += "@" + connector;
                }
                monitorIds.set(index, id);
                monitorIndices.set(id, index);
            }

            /* Convert entries saved as an index */
            let converted = false;
            for (let [key, value] of lastMonitors) {
                if (typeof value == "number" && monitorIds.has(value)) {
                    lastMonitors.set(key, monitorIds.get(value));
                    converted = true;
                }
            }
            if (converted) {
                saveMonitors();
            }
        } catch (e) {
            global.logError(e);
        }

        for (let applet of trayApplets) {
            applet.queueIconMonitorsUpdate();
        }
    });
}

function saveMonitors() {
    if (saveMonitorsId > 0) {
        return;
    }

    saveMonitorsId = Mainloop.timeout_add_seconds(2, () => {
        saveMonitorsId = 0;
        try {
            GLib.file_set_contents(MONITORS_FILE, JSON.stringify(Object.fromEntries(lastMonitors)));
        } catch (e) {
            global.logError(e);
        }
        return GLib.SOURCE_REMOVE;
    });
}

/* A key for the application that stays the same between runs (process ids
 * change with each start): its program's name, and its first argument that
 * isn't an option (an Electron application's resources) */
function stableKey(owner) {
    if (!owner.pid) {
        return owner.key;
    }

    if (owner.stable === undefined) {
        owner.stable = owner.key;
        try {
            let [ok, contents] = GLib.file_get_contents("/proc/" + owner.pid + "/cmdline");
            let args = new TextDecoder().decode(contents).split("\0").filter(arg => arg.length > 0);
            /* Chromium-based programs rewrite their command line as one string */
            if (args.length == 1) {
                args = args[0].split(" ").filter(arg => arg.length > 0);
            }
            /* A sandboxed (Flatpak) application reaches the bus through
             * xdg-dbus-proxy, which is the same program for all of them:
             * keep the process id key, which isn't saved */
            if (args.length > 0 && GLib.path_get_basename(args[0]) != "xdg-dbus-proxy") {
                let first = args.slice(1).find(arg => !arg.startsWith("-"));
                owner.stable = "exe:" + GLib.path_get_basename(args[0]) + (first ? " " + first : "");
            }
        } catch (e) {
        }
    }

    return owner.stable;
}

/* The process id behind a bus name, as the bus knows it. It's asked for
 * asynchronously (this is the compositor's thread on Wayland): returns the
 * id if it's known, otherwise asks the bus and returns undefined, and
 * callback(pid) is called with the answer (0 if the bus doesn't know the
 * name). Answers are kept until the name gets a new owner or goes away;
 * failures aren't kept. */
function busPid(busName, callback) {
    let pid = busPids.get(busName);
    if (pid !== undefined) {
        return pid;
    }

    let lookup = busPidLookups.get(busName);
    if (lookup) {
        lookup.callbacks.push(callback);
        return undefined;
    }

    lookup = { callbacks: [callback], stale: false };
    busPidLookups.set(busName, lookup);

    Gio.DBus.session.call("org.freedesktop.DBus",
                          "/org/freedesktop/DBus",
                          "org.freedesktop.DBus",
                          "GetConnectionUnixProcessID",
                          new GLib.Variant("(s)", [busName]),
                          null, Gio.DBusCallFlags.NONE, 5000, null, (connection, result) => {
        /* 0: the bus doesn't know the name; -1: no answer (a timeout at a
         * busy login), which may come another time */
        let pid = 0;
        try {
            pid = connection.call_finish(result).deep_unpack()[0];
        } catch (e) {
            if (!e.matches(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER)) {
                pid = -1;
            }
        }

        if (busPidLookups.get(busName) === lookup) {
            busPidLookups.delete(busName);
        }
        /* Not kept if the name changed owner while it was asked for */
        if (pid > 0 && !lookup.stale) {
            busPids.set(busName, pid);
        }

        for (let cb of lookup.callbacks) {
            try {
                cb(busName, pid);
            } catch (e) {
                global.logError(e);
            }
        }
    });

    return undefined;
}

/* Forget the process id of a bus name when it changes owner (a restarted
 * application owning the same well-known name) */
function watchBusNames() {
    if (nameOwnerChangedId > 0) {
        return;
    }

    nameOwnerChangedId = Gio.DBus.session.signal_subscribe("org.freedesktop.DBus",
                                                           "org.freedesktop.DBus",
                                                           "NameOwnerChanged",
                                                           "/org/freedesktop/DBus",
                                                           null, Gio.DBusSignalFlags.NONE,
                                                           (connection, sender, path, iface, signal, params) => {
        let [name] = params.deep_unpack();
        busPids.delete(name);

        let lookup = busPidLookups.get(name);
        if (lookup) {
            lookup.stale = true;
        }
    });
}

function unwatchBusNames() {
    if (nameOwnerChangedId > 0) {
        Gio.DBus.session.signal_unsubscribe(nameOwnerChangedId);
        nameOwnerChangedId = 0;
    }
    busPids.clear();
}

/* Who an icon belongs to: the process behind it, from the bus name of the
 * StatusNotifierItem it comes from (xapp-sn-watcher puts it in the icon's
 * metadata) or from its name when that is a bus name, and its name, an
 * application name matched against the windows' class and app id when the
 * process has no windows (a tray helper process) or isn't known.
 *
 * The bus is asked first: a StatusNotifierItem name carries a process id too
 * ("org.kde.StatusNotifierItem-<pid>-<n>"), but in a sandbox (Flatpak) that's
 * the sandbox's own id, so it's only used when the bus doesn't know the
 * name. While the bus hasn't answered yet the owner is "pending", and
 * callback(busName, pid) is called with the answer. Names in failed (bus
 * names the bus didn't know) aren't asked for again. */
function iconOwner(name, busName, failed, callback) {
    name = name || "";
    let lowerName = name.toLowerCase();

    let busNames = [];
    if (busName) {
        busNames.push(busName);
    }
    if (name != busName && (name.match(/statusnotifieritem-\d+-\d+$/i) || name.startsWith(":"))) {
        busNames.push(name);
    }

    let pid = 0;
    for (let candidate of busNames) {
        if (failed.has(candidate)) {
            continue;
        }

        pid = busPid(candidate, callback);
        if (pid === undefined) {
            return { pid: 0, key: lowerName, name: lowerName, pending: true };
        }
        if (pid) {
            break;
        }
    }

    if (!pid) {
        for (let candidate of busNames) {
            let m = candidate.match(/statusnotifieritem-(\d+)-\d+$/i);
            if (m) {
                pid = parseInt(m[1]);
                break;
            }
        }
    }

    if (pid) {
        return { pid: pid, key: "pid:" + pid, name: lowerName };
    }

    return { pid: 0, key: lowerName, name: lowerName };
}

/* The bus name of the StatusNotifierItem an icon comes from, if any */
function iconBusName(proxy) {
    try {
        let metadata = JSON.parse(proxy.metadata || "{}");
        if (typeof metadata["sn-bus-name"] == "string") {
            return metadata["sn-bus-name"];
        }
    } catch (e) {
    }
    return null;
}

function ownerWindows(owner) {
    let tracker = Cinnamon.WindowTracker.get_default();

    let windows = global.display.list_windows(0).filter(w => {
        let type = w.get_window_type();
        return type == Meta.WindowType.NORMAL || type == Meta.WindowType.DIALOG;
    });

    if (owner.pid) {
        let own = windows.filter(w => w.get_pid() == owner.pid);
        if (own.length > 0) {
            return own;
        }
    }

    let key = owner.name;
    return windows.filter(w => {
        let wmClass = (w.get_wm_class() || "").toLowerCase();
        let wmInstance = (w.get_wm_class_instance() || "").toLowerCase();
        let app = tracker.get_window_app(w);
        let appId = app ? app.get_id().toLowerCase().replace(/\.desktop$/, "") : "";

        return key && (wmClass == key || wmInstance == key || appId == key || appId.endsWith("." + key));
    });
}

/* Whether a key is a bus name, which another program may have in the next
 * session: not saved, nor looked up */
function isBusName(key) {
    return !!key && (key.startsWith(":") || !!key.match(/statusnotifieritem-\d+-\d+$/i));
}

/* The monitor an icon belongs on, or -1 if not known */
function ownerMonitor(owner) {
    let windows = ownerWindows(owner);

    if (windows.length > 0) {
        let latest = windows.reduce((a, b) => (b.get_user_time() > a.get_user_time() ? b : a));
        let monitor = latest.get_monitor();

        if (monitor >= 0) {
            let key = stableKey(owner);
            let id = monitorIds.get(monitor);
            /* A process id means nothing in the next session (a sandboxed
             * application, or one whose command line couldn't be read): kept
             * under the icon's name then, where the restore looks too */
            if (key.startsWith("pid:")) {
                key = owner.name || null;
            }
            /* ... unless that is a bus name, which another program may have
             * in the next session */
            if (isBusName(key)) {
                key = null;
            }
            /* Not saved while the bus hasn't said whose icon it is, or while
             * the monitor identities are being refreshed (they can be out
             * of date) */
            if (key && id !== undefined && !owner.pending && !monitorIdsPending &&
                lastMonitors.get(key) !== id) {
                lastMonitors.set(key, id);
                saveMonitors();
            }
            return monitor;
        }
    }

    /* Not by a bus name, which another program may have now */
    let saved = isBusName(stableKey(owner)) ? undefined : lastMonitors.get(stableKey(owner));
    if (saved === undefined && owner.name && !isBusName(owner.name)) {
        /* Remembered by the icon's name (before its program was known) */
        saved = lastMonitors.get(owner.name);
    }
    if (typeof saved == "number") {
        return saved;
    }
    if (saved !== undefined && monitorIndices.has(saved)) {
        return monitorIndices.get(saved);
    }
    /* Not known, or that monitor isn't connected */
    return -1;
}


class RecorderIcon {
    constructor(applet) {
        this.applet = applet;
        this.actor = new St.BoxLayout({
            style_class: "applet-box",
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true
        });

        this.icon_holder = new St.Bin();
        this.iconSize = this.applet.getPanelIconSize(St.IconType.FULLCOLOR);

        this.actor.add_actor(this.icon_holder);

        this._indicator = new St.DrawingArea();
        this._indicator.connect("repaint", (area) => this._paint(area));
        this.icon_holder.add_actor(this._indicator);

        this._recordListenerId = Main.screenRecorder.connect("recording", () => this._recordingStateChanged());
        this._recordingStateChanged();

        this.refresh();
    }

    _recordingStateChanged() {
        this.actor.visible = Main.screenRecorder.recording;
        this._indicator.queue_repaint();
    }

    _paint(area) {
        let [width, height] = area.get_surface_size();
        let size = Math.max(width, height);
        let node = area.get_theme_node();
        let border = node.get_foreground_color();

        let cr = area.get_context();

        let color = new Clutter.Color({ red: 255, green: 0, blue: 0, alpha: 255 });
        Clutter.cairo_set_source_color(cr, color);

        cr.arc(
            width / 2,
            height / 2,
            size / 4.0,
            0.0,
            2.0 * Math.PI
        )

        cr.fillPreserve();
        Clutter.cairo_set_source_color(cr, border);
        cr.stroke();
        cr.$dispose();
    }

    refresh() {
        this.setOrientation(this.applet.orientation);
        this._indicator.set_size(this.iconSize * global.ui_scale, this.iconSize * global.ui_scale);
        this._indicator.queue_repaint();
    }

    setOrientation(orientation) {
        switch (orientation) {
            case St.Side.TOP:
            case St.Side.BOTTOM:
                this.actor.vertical = false;
                this.actor.remove_style_class_name("vertical");
                break;
            case St.Side.LEFT:
            case St.Side.RIGHT:
                this.actor.vertical = true;
                this.actor.add_style_class_name("vertical");
                break;
        }
    }

    destroy() {
        if (this._recordListenerId > 0) {
            Main.screenRecorder.disconnect(this._recordListenerId);
            this._recordListenerId = 0;
        }
        this.actor.destroy();
    }
}

class XAppStatusIcon {
    constructor(applet, proxy) {
        this.name = proxy.get_name();
        this.applet = applet;
        this.proxy = proxy;
        this._wantVisible = true;
        this._destroyed = false;

        this.iconName = null;
        this.icon_loader_handle = null;
        this._imageResourceScale = null;

        this.actor = new St.BoxLayout({
            style_class: "applet-box",
            reactive: !global.settings.get_boolean('panel-edit-mode'),
            track_hover: true,
            // The systray use a layout manager, we need to fill the space of the actor
            // or otherwise the menu will be displayed inside the panel.
            x_expand: true,
            y_expand: true
        });

        this.icon_holder = new St.Bin();
        this.iconSize = this.applet.getPanelIconSize(St.IconType.FULLCOLOR);

        this.proxy.icon_size = this.iconSize;

        this.label = new St.Label({
            'y-align': St.Align.END,
        });

        this.actor.add_actor(this.icon_holder);
        this.actor.add_actor(this.label);

        this._tooltip = new Tooltips.PanelItemTooltip(this, "", applet.orientation);

        this.actor.connect('button-press-event', Lang.bind(this, this.onButtonPressEvent));
        this.actor.connect('button-release-event', Lang.bind(this, this.onButtonReleaseEvent));
        this.actor.connect('scroll-event', (...args) => this.onScrollEvent(...args));
        this.actor.connect('enter-event', Lang.bind(this, this.onEnterEvent));
        this.actor.connect('resource-scale-changed', () => this._onResourceScaleChanged());

        this._proxy_prop_change_id = this.proxy.connect('g-properties-changed', Lang.bind(this, this.on_properties_changed))

        this.refresh();
    }

    on_properties_changed(proxy, changed_props, invalidated_props) {
        let prop_names = changed_props.deep_unpack();

        if ('IconName' in prop_names) {
            this.setIconName(proxy.icon_name);
        }
        if ('TooltipText' in prop_names) {
            this.setTooltipText(proxy.tooltip_text);
        }
        if ('Label' in prop_names) {
            this.setLabel(proxy.label);
        }
        if ('Visible' in prop_names) {
            this.setVisible(proxy.visible);
        }
        if ('Name' in prop_names) {
            this.applet.sortIcons();
        }
        if ('Name' in prop_names || 'Metadata' in prop_names) {
            /* Whose icon it is can come after the icon: place it again */
            this.updateVisible();
        }
        if ('PrimaryMenuIsOpen' in prop_names) {
            if (!proxy.primary_menu_is_open) {
                this.actor.sync_hover();
            }
        }
        if ('SecondaryMenuIsOpen' in prop_names) {
            if (!proxy.secondary_menu_is_open) {
                this.actor.sync_hover();
            }
        }
        return;
    }

    refresh() {
        this.setIconName(this.proxy.icon_name);
        this.setLabel(this.proxy.label);
        this.setTooltipText(this.proxy.tooltip_text);
        this.setVisible(this.proxy.visible);
        this.setOrientation(this.applet.orientation);

        this.actor.queue_relayout();
    }

    setOrientation(orientation) {
        switch (orientation) {
            case St.Side.TOP:
            case St.Side.BOTTOM:
                this.actor.vertical = false;
                this.actor.remove_style_class_name("vertical");
                break;
            case St.Side.LEFT:
            case St.Side.RIGHT:
                this.actor.vertical = true;
                this.actor.add_style_class_name("vertical");
                break;
        }
    }

    setIconName(iconName) {
        if (iconName) {
            let type, icon;

            if (iconName.match(/symbolic/)) {
                type = St.IconType.SYMBOLIC;
            }
            else {
                type = St.IconType.FULLCOLOR;
            }

            this.iconName = iconName;
            this.iconSize = this.applet.getPanelIconSize(type);
            this.proxy.icon_size = this.iconSize;

            // Assume symbolic icons would always be square/suitable for an StIcon.
            if (iconName.includes("/") && type != St.IconType.SYMBOLIC) {
                this._imageResourceScale = this.actor.get_resource_scale();
                const scaledIconSize = this.iconSize * global.ui_scale * this._imageResourceScale;
                this.icon_loader_handle = St.TextureCache.get_default().load_image_from_file_async(
                    iconName,
                    /* If top/bottom panel, allow the image to expand horizontally,
                     * otherwise, restrict it to a square (but keep aspect ratio.) */
                    this.actor.vertical ? scaledIconSize : -1,
                    scaledIconSize,
                    (...args)=>this._onImageLoaded(...args)
                );

                return;
            }
            else {
                // Invalidate any in-flight image load
                this.icon_loader_handle = null;
                this._imageResourceScale = null;

                if (iconName.includes("/")) {
                    // A symbolic file outside any theme (e.g. from an SNI IconThemePath). A GFileIcon
                    // still goes through the symbolic recoloring path, a bare path as icon-name does not.
                    const gicon = new Gio.FileIcon({ file: Gio.File.new_for_path(iconName) });
                    icon = new St.Icon( { "icon-type": type, "icon-size": this.iconSize, "gicon": gicon });
                } else {
                    icon = new St.Icon( { "icon-type": type, "icon-size": this.iconSize, "icon-name": iconName });
                }
                this.icon_holder.show();
                this.icon_holder.child = icon;
            }
        }
        else {
            this.iconName = null;
            this.icon_loader_handle = null;
            this._imageResourceScale = null;
            this.icon_holder.hide();
        }
    }

    _onResourceScaleChanged() {
        if (this._imageResourceScale !== null &&
            this.actor.get_resource_scale() !== this._imageResourceScale) {
            this.setIconName(this.iconName);
        }
    }

    _onImageLoaded(cache, handle, actor, data=null) {
        /* The icon changed again (or this icon was destroyed) while the
         * image was loading - discard the result. */
        if (handle !== this.icon_loader_handle) {
            return;
        }

        this.icon_loader_handle = null;
        actor.set_size(actor.width / this._imageResourceScale, actor.height / this._imageResourceScale);
        this.icon_holder.child = actor;
        this.icon_holder.show();
    }

    setTooltipText(tooltipText) {
        if (tooltipText) {
            this._tooltip.preventShow = false;
        }
        else {
            tooltipText = "";
            this._tooltip.preventShow = true;
        }
        this._tooltip.set_markup(tooltipText);
        // If the tooltip is currently visible, then we might need to trigger a realignment of the tooltip after changing the text length
        if (this._tooltip.visible) {
           this._tooltip.hide();
           this._tooltip.show();
        }
    }

    setLabel(label) {
        if (label) {
            this.label.set_text(label);
        } else {
            this.label.set_text("");
        }

        this.show_label = (this.applet.orientation == St.Side.TOP || this.applet.orientation == St.Side.BOTTOM) &&
                           (label != null && label.length > 0);

        this.label.visible = this.show_label;
    }

    setVisible(visible) {
        this._wantVisible = visible;
        this.updateVisible();
    }

    /* The application the icon belongs to; its name can come after the icon */
    get owner() {
        let name = this.proxy.name || "";
        let busName = iconBusName(this.proxy);

        if (this._ownerName !== name || this._ownerBusName !== busName) {
            this._ownerName = name;
            this._ownerBusName = busName;
            this._failedBusNames = new Set();
            this._busRetries = null;
            this._owner = null;
        }

        if (!this._owner) {
            this._owner = iconOwner(name, busName, this._failedBusNames,
                                    (answeredName, pid) => this._onBusPid(answeredName, pid));
        }

        return this._owner;
    }

    /* The bus told the process behind one of the icon's bus names: place the
     * icon again */
    _onBusPid(busName, pid) {
        if (this._destroyed) {
            return;
        }

        /* A name the bus doesn't know isn't asked again; one it didn't
         * answer for is, a few times */
        if (pid > 0) {
            if (this._busRetries) {
                this._busRetries.delete(busName);
            }
        } else if (pid == 0) {
            this._failedBusNames.add(busName);
        } else {
            if (!this._busRetries) {
                this._busRetries = new Map();
            }
            let retries = (this._busRetries.get(busName) || 0) + 1;
            this._busRetries.set(busName, retries);
            if (retries >= 3) {
                this._failedBusNames.add(busName);
            }
        }

        if (this._owner && this._owner.pending) {
            this._owner = null;
            this.updateVisible();
        }
    }

    updateVisible() {
        let here = true;

        try {
            here = this.applet.iconIsHere(this);
        } catch (e) {
            /* Never lose an icon over this */
            global.logError(e);
        }

        if (this._wantVisible && here) {
            this.actor.show();
        }
        else {
            this.actor.hide();
        }
    }

    onEnterEvent(actor, event) {
        this._tooltip.preventShow = false;
    }

    getEventPositionInfo(actor) {
        let allocation = Cinnamon.util_get_transformed_allocation(actor);

        let x = Math.round(allocation.x1 / global.ui_scale);
        let y = Math.round(allocation.y1 / global.ui_scale);
        let w = Math.round((allocation.x2 - allocation.x1) / global.ui_scale)
        let h = Math.round((allocation.y2 - allocation.y1) / global.ui_scale)

        let final_x, final_y, final_o;

        switch (this.applet.orientation) {
            case St.Side.TOP:
                final_x = x;
                final_y = y + h;
                final_o = Gtk.PositionType.TOP;
                break;
            case St.Side.BOTTOM:
            default:
                final_x = x;
                final_y = y;
                final_o = Gtk.PositionType.BOTTOM;
                break;
            case St.Side.LEFT:
                final_x = x + w;
                final_y = y
                final_o = Gtk.PositionType.LEFT;
                break;
            case St.Side.RIGHT:
                final_x = x;
                final_y = y;
                final_o = Gtk.PositionType.RIGHT;
                break;
        }

        return [final_x, final_y, final_o];
    }

    onButtonPressEvent(actor, event) {
        this._tooltip.hide();
        this._tooltip.preventShow = true;

        if (event.get_button() == Clutter.BUTTON_SECONDARY && event.get_state() & Clutter.ModifierType.CONTROL_MASK) {
            return Clutter.EVENT_PROPAGATE;
        }

        let [x, y, o] = this.getEventPositionInfo(actor);

        // Whatever this click triggers lives in another process, so nothing on
        // the stage takes key focus for it. Drop focus ourselves, as any other
        // focus change would, so an open Cinnamon menu closes before the click is
        // forwarded.
        global.stage.set_key_focus(null);

        this.proxy.call_button_press(x, y, event.get_button(), event.get_time(), o, null, null);

        return Clutter.EVENT_STOP;
    }

    onButtonReleaseEvent(actor, event) {
        let [x, y, o] = this.getEventPositionInfo(actor);

        this.proxy.call_button_release(x, y, event.get_button(), event.get_time(), o, null, null);

        return Clutter.EVENT_STOP;
    }

    onScrollEvent(actor, event) {
        let direction = event.get_scroll_direction();

        if (direction != Clutter.ScrollDirection.SMOOTH) {
            let x_dir = XApp.ScrollDirection.UP;
            let delta = 0;

            if (direction == Clutter.ScrollDirection.UP) {
                x_dir = XApp.ScrollDirection.UP;
                delta = -1;
            } else if (direction == Clutter.ScrollDirection.DOWN) {
                x_dir = XApp.ScrollDirection.DOWN;
                delta = 1;
            } else if (direction == Clutter.ScrollDirection.LEFT) {
                x_dir = XApp.ScrollDirection.LEFT;
                delta = -1;
            } else if (direction == Clutter.ScrollDirection.RIGHT) {
                x_dir = XApp.ScrollDirection.RIGHT;
                delta = 1;
            }

            this.proxy.call_scroll(delta, x_dir, event.get_time(), null, null);
        }

        return Clutter.EVENT_STOP;
    }

    destroy() {
        this._destroyed = true;
        this.proxy.disconnect(this._proxy_prop_change_id);
        this._proxy_prop_change_id = 0;
        this.icon_loader_handle = null;
        this._tooltip.destroy();
        this.actor.destroy();
    }
}

class CinnamonXAppStatusApplet extends Applet.Applet {
    constructor(orientation, panel_height, instance_id) {
        super(orientation, panel_height, instance_id);

        this.orientation = orientation;

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        this.actor.remove_style_class_name('applet-box');
        this.actor.set_important(true);  // ensure we get class details from the default theme if not present

        if (this.orientation == St.Side.TOP || this.orientation == St.Side.BOTTOM) {
            this.manager_container = new St.BoxLayout( { vertical: false, style: HORIZONTAL_STYLE });
        } else {
            this.manager_container = new St.BoxLayout( { vertical: true, style: VERTICAL_STYLE });
        }

        this.actor.add_actor (this.manager_container);
        this.manager_container.show();

        this._recording_indicator = new RecorderIcon(this);
        this.manager_container.add_actor(this._recording_indicator.actor);

        this.statusIcons = {};

        /* This doesn't really work 100% because applets get reloaded and we end up losing this
         * list. Not that big a deal in practice*/
        this.ignoredProxies = {};

        this.signalManager = new SignalManager.SignalManager(null);
        this._scaleUpdateId = 0;

        this.monitor = new XApp.StatusIconMonitor();
        this.signalManager.connect(this.monitor, "icon-added", this.onMonitorIconAdded, this);
        this.signalManager.connect(this.monitor, "icon-removed", this.onMonitorIconRemoved, this);

        this.signalManager.connect(Gtk.IconTheme.get_default(), 'changed', this.on_icon_theme_changed, this);
        this.signalManager.connect(global.settings, 'changed::panel-edit-mode', this.on_panel_edit_mode_changed, this);

        this.signalManager.connect(Main.systrayManager, "changed", this.onSystrayRolesChanged, this);

        /* HACK - the built-in on_panel_icon_size_changed() call only sends if the type (symbolic, fullcolor)
         * of the icon size matches the last type used by the applet.  Since this applet can contain both
         * types, listen to the panel signal directly, so we always receive the update. */
        this.signalManager.connect(this.panel, "icon-size-changed", this.icon_size_changed, this);
        this.signalManager.connect(global, "scale-changed", this.ui_scale_changed, this);

        this._monitorsUpdateId = 0;
        this.signalManager.connect(global.display, "window-created", this.queueIconMonitorsUpdate, this);
        this.signalManager.connect(global.display, "window-entered-monitor", this.queueIconMonitorsUpdate, this);
        this.signalManager.connect(global.display, "window-left-monitor", this.queueIconMonitorsUpdate, this);
        this.signalManager.connect(Main.layoutManager, "monitors-changed", refreshMonitorIds);
        /* A panel moved to another monitor keeps its applets (and no
         * monitors-changed is emitted), so place the icons again */
        this.signalManager.connect(global.settings, "changed::panels-enabled", this.queueIconMonitorsUpdate, this);

        trayApplets.add(this);
        watchBusNames();
        refreshMonitorIds();
    }

    /* Whether an icon shows on this applet (see lastMonitors) */
    iconIsHere(icon) {
        let instances = Main.AppletManager.getRunningInstancesForUuid(this._uuid);
        let monitors = instances.map(applet => applet.panel.monitorIndex);

        if (monitors.every(monitor => monitor == monitors[0])) {
            return true;
        }

        let monitor = ownerMonitor(icon.owner);
        if (!monitors.includes(monitor)) {
            let primary = Main.layoutManager.primaryIndex;
            monitor = monitors.includes(primary) ? primary : monitors[0];
        }

        return this.panel.monitorIndex == monitor;
    }

    queueIconMonitorsUpdate() {
        if (this._monitorsUpdateId > 0) {
            return;
        }

        this._monitorsUpdateId = Mainloop.idle_add(() => {
            this._monitorsUpdateId = 0;

            for (let key in this.statusIcons) {
                this.statusIcons[key].updateVisible();
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    on_applet_instances_changed() {
        this.queueIconMonitorsUpdate();
    }

    getKey(icon_proxy) {
        let proxy_name = icon_proxy.get_name();
        let proxy_path = icon_proxy.get_object_path()

        return proxy_name + proxy_path;
    }

    onMonitorIconAdded(monitor, icon_proxy) {
        let key = this.getKey(icon_proxy);

        if (this.statusIcons[key]) {
            return;
        }

        if (this.shouldIgnoreStatusIcon(icon_proxy)) {
            global.log(`Hiding XAppStatusIcon (we have an applet): ${icon_proxy.name}`);
            this.ignoreStatusIcon(icon_proxy);

            return;
        }

        global.log(`Adding XAppStatusIcon: ${icon_proxy.name} (${key})`);
        this.addStatusIcon(icon_proxy);
    }

    onMonitorIconRemoved(monitor, icon_proxy) {
        let key = this.getKey(icon_proxy);

        if (!this.statusIcons[key]) {
            if (this.ignoredProxies[key]) {
                delete this.ignoredProxies[key];
            }

            return;
        }

        global.log(`Removing XAppStatusIcon: ${icon_proxy.name} (${key})`);
        this.removeStatusIcon(icon_proxy);
    }

    onSystrayRolesChanged() {
        let hiddenIcons = Main.systrayManager.getRoles();

        for (let i in this.statusIcons) {
            let icon_proxy = this.statusIcons[i].proxy;

            if (this.shouldIgnoreStatusIcon(icon_proxy)) {
                global.log(`Hiding XAppStatusIcon (we have an applet): ${icon_proxy.name} (${i})`);
                this.removeStatusIcon(icon_proxy);
                this.ignoreStatusIcon(icon_proxy);
            }
        }

        for (let i in this.ignoredProxies) {
            let icon_proxy = this.ignoredProxies[i];

            if (!this.shouldIgnoreStatusIcon(icon_proxy)) {
                delete this.ignoredProxies[i];

                global.log(`Restoring hidden XAppStatusIcon (native applet gone): ${icon_proxy.name} (${i})`);
                this.addStatusIcon(icon_proxy);
            }
        }
    }

    addStatusIcon(icon_proxy) {
        let key = this.getKey(icon_proxy);
        let statusIcon = new XAppStatusIcon(this, icon_proxy);

        this.manager_container.insert_child_at_index(statusIcon.actor, 0);
        this.statusIcons[key] = statusIcon;

        this.sortIcons();
    }

    removeStatusIcon(icon_proxy) {
        let key = this.getKey(icon_proxy);

        if (!this.statusIcons[key]) {
            return;
        }

        this.manager_container.remove_child(this.statusIcons[key].actor);
        this.statusIcons[key].destroy();
        delete this.statusIcons[key];

        this.sortIcons();
    }

    ignoreStatusIcon(icon_proxy) {
        let key = this.getKey(icon_proxy);

        if (this.ignoredProxies[key]) {
            return;
        }

        this.ignoredProxies[key] = icon_proxy;
    }

    shouldIgnoreStatusIcon(icon_proxy) {
        let hiddenIcons = Main.systrayManager.getRoles();

        let name = (icon_proxy.name || "").toLowerCase();

        if (hiddenIcons.indexOf(name) != -1 ) {
            return true;
        }

        return false;
    }

    _sortFunc(a, b) {
        /* These properties belong to another process and can't be assumed to be strings. */
        let aname = a.proxy.name || "";
        let bname = b.proxy.name || "";

        let asym = (a.proxy.icon_name || "").includes("-symbolic");
        let bsym = (b.proxy.icon_name || "").includes("-symbolic");

        if (asym && !bsym) {
            return 1;
        }

        if (bsym && !asym) {
            return -1;
        }

        return GLib.utf8_collate(aname.replace("org.x.StatusIcon.", "").toLowerCase(),
                                 bname.replace("org.x.StatusIcon.", "").toLowerCase());
    }

    sortIcons() {
        this.onSystrayRolesChanged();

        let icon_list = []

        for (let i in this.statusIcons) {
            icon_list.push(this.statusIcons[i]);
        }

        icon_list.sort(this._sortFunc);
        icon_list.reverse()

        for (let icon of icon_list) {
            this.manager_container.set_child_at_index(icon.actor, 0);
        }

        this.manager_container.set_child_at_index(this._recording_indicator.actor, -1);
    }

    refreshIcons() {
        for (let owner in this.statusIcons) {
            let icon = this.statusIcons[owner];
            icon.refresh();
        }

        this._recording_indicator.refresh();
    }

    icon_size_changed() {
        this.refreshIcons();
    }

    on_icon_theme_changed() {
        this.refreshIcons();
    }

    ui_scale_changed() {
        if (this._scaleUpdateId > 0) {
            Mainloop.source_remove(this._scaleUpdateId);
        }

        this._scaleUpdateId = Mainloop.timeout_add(1500, () => {
            this.refreshIcons();

            this._scaleUpdateId = 0;
            return GLib.SOURCE_REMOVE;
        })
    }

    on_applet_removed_from_panel() {
        if (this._scaleUpdateId > 0) {
            Mainloop.source_remove(this._scaleUpdateId);
            this._scaleUpdateId = 0;
        }

        if (this._monitorsUpdateId > 0) {
            Mainloop.source_remove(this._monitorsUpdateId);
            this._monitorsUpdateId = 0;
        }

        trayApplets.delete(this);
        if (trayApplets.size == 0) {
            unwatchBusNames();
        }

        this.signalManager.disconnectAllSignals();

        for (let key in this.statusIcons) {
            this.statusIcons[key].destroy();
            delete this.statusIcons[key];
        };

        for (let key in this.ignoredProxies) {
            delete this.ignoredProxies[key];
        };

        this._recording_indicator.destroy();
        this._recording_indicator = null;

        this.monitor = null;
    }

    on_panel_edit_mode_changed() {
        let reactive = !global.settings.get_boolean('panel-edit-mode');
        for (let owner in this.statusIcons) {
            let icon = this.statusIcons[owner];
            icon.actor.reactive = reactive;
        }
    }

    on_orientation_changed(newOrientation) {
        this.orientation = newOrientation;

        if (newOrientation == St.Side.TOP || newOrientation == St.Side.BOTTOM) {
            this.manager_container.vertical = false;
            this.manager_container.style = HORIZONTAL_STYLE;
        } else {
            this.manager_container.vertical = true;
            this.manager_container.style = VERTICAL_STYLE;
        }

        this.refreshIcons();
    }
}

function main(metadata, orientation, panel_height, instance_id) {
    return new CinnamonXAppStatusApplet(orientation, panel_height, instance_id);
}
