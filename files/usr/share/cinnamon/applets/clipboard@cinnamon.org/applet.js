const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const Meta = imports.gi.Meta;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const St = imports.gi.St;

// What a copied item may be read as, from the most to the least preferred
const TEXT_MIMETYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING'];
const IMAGE_MIMETYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'];
// Set by password managers (KeePassXC, KDE) on what they copy
const SECRET_MIMETYPE = 'x-kde-passwordManagerHint';

const MAX_IMAGE_SIZE = 32 * 1024 * 1024;
const MAX_LABEL_LENGTH = 60;
const IMAGE_SIZE = 64;
const SAVE_DELAY = 1000; // ms

function getStoreDir() {
    return GLib.build_filenamev([GLib.get_user_data_dir(), 'cinnamon', 'clipboard']);
}

function itemLabel(text) {
    let label = text.replace(/\s+/g, ' ').trim();
    if (label.length > MAX_LABEL_LENGTH)
        label = label.substring(0, MAX_LABEL_LENGTH - 1) + '…';
    return label;
}

class ClipboardItem {
    static newText(text) {
        let item = new ClipboardItem();
        item.text = text;
        return item;
    }

    static newImage(mimetype, bytes) {
        let item = new ClipboardItem();
        item.mimetype = mimetype;
        item.bytes = bytes;
        item.checksum = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes);
        return item;
    }

    get isImage() {
        return this.bytes != null;
    }

    equals(other) {
        if (this.isImage != other.isImage)
            return false;
        return this.isImage ? this.checksum == other.checksum : this.text == other.text;
    }
}

class ClipboardMenuItem extends PopupMenu.PopupBaseMenuItem {
    constructor(item) {
        super();

        this.item = item;

        if (item.isImage) {
            this._image = new St.Icon({
                gicon: Gio.BytesIcon.new(item.bytes),
                icon_size: IMAGE_SIZE,
                x_align: Clutter.ActorAlign.START,
            });
            this.addActor(this._image, { expand: true, span: 1 });
            this.actor.accessible_name = _("Picture");
        } else {
            this.label = new St.Label({ text: itemLabel(item.text), y_align: Clutter.ActorAlign.CENTER });
            this.addActor(this.label, { expand: true, span: 1 });
            this.actor.label_actor = this.label;
        }

        this._removeButton = new St.Button({
            style_class: 'popup-menu-item-button',
            child: new St.Icon({ icon_name: 'xsi-window-close-symbolic', icon_type: St.IconType.SYMBOLIC, style_class: 'popup-menu-icon' }),
            accessible_name: _("Remove from the history"),
            y_align: St.Align.MIDDLE,
        });
        this._removeButton.connect('clicked', () => this.emit('remove'));
        this.addActor(this._removeButton, { expand: false, align: St.Align.END });
    }
}

class CinnamonClipboardApplet extends Applet.IconApplet {
    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);
        this.set_applet_icon_symbolic_name('xsi-edit-paste');

        this._history = [];
        this._saveId = 0;
        this._readCancellable = null;

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        this.settings.bind('historySize', 'historySize', this._onHistorySizeChanged);
        this.settings.bind('includeImages', 'includeImages', this._onIncludeImagesChanged);
        this.settings.bind('keepAfterLogout', 'keepAfterLogout', this._onKeepAfterLogoutChanged);
        this.settings.bind('pasteOnSelect', 'pasteOnSelect');
        this.settings.bind('keyOpen', 'keyOpen', this._setKeybinding);
        this.settings.bind('paused', 'paused', this._updatePaused);

        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menuManager.addMenu(this.menu);

        this._scrollBox = new St.ScrollView({ x_fill: true, y_fill: false, y_align: St.Align.START });
        this._scrollBox.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        this._scrollBox.set_auto_scrolling(true);
        this._itemsBox = new St.BoxLayout({ vertical: true });
        this._scrollBox.add_actor(this._itemsBox);
        this.menu.addActor(this._scrollBox);

        this._emptyItem = new PopupMenu.PopupMenuItem(_("Nothing copied yet"), { reactive: false });
        this.menu.addMenuItem(this._emptyItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._pauseItem = new PopupMenu.PopupSwitchMenuItem(_("Pause the history"), this.paused);
        this._pauseItem.connect('toggled', (item, state) => { this.paused = state; });
        this.menu.addMenuItem(this._pauseItem);

        this._clearItem = this.menu.addAction(_("Clear the history"), () => this._clear());

        this.menu.connect('open-state-changed', (menu, open) => {
            if (open)
                this._limitMenuHeight();
        });

        this._selection = global.display.get_selection();
        this._clipboard = St.Clipboard.get_default();
        this._ownerChangedId = this._selection.connect('owner-changed', (selection, type, source) => {
            if (type == Meta.SelectionType.SELECTION_CLIPBOARD)
                this._onClipboardChanged();
        });

        this._load();
        this._rebuildMenu();
        this._updatePaused();
        this._setKeybinding();
    }

    on_applet_clicked() {
        this.menu.toggle();
    }

    on_applet_removed_from_panel() {
        Main.keybindingManager.removeXletHotKey(this, 'show-history');
        this._selection.disconnect(this._ownerChangedId);
        if (this._readCancellable)
            this._readCancellable.cancel();
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
            this._save();
        }
        this.settings.finalize();
    }

    _setKeybinding() {
        Main.keybindingManager.addXletHotKey(this, 'show-history', this.keyOpen, () => {
            if (!Main.overview.visible && !Main.expo.visible)
                this.menu.toggle();
        });
    }

    _updatePaused() {
        this._pauseItem.setToggleState(this.paused);
        this.actor.opacity = this.paused ? 128 : 255;
        this.set_applet_tooltip(this.paused ? _("Clipboard history (paused)") : _("Clipboard history"));
    }

    _limitMenuHeight() {
        let monitor = Main.layoutManager.findMonitorForActor(this.actor);
        if (monitor)
            this._scrollBox.style = `max-height: ${Math.round(monitor.height * 0.6 / global.ui_scale)}px;`;
    }

    /* Reading what was copied */

    _onClipboardChanged() {
        if (this.paused)
            return;

        if (this._readCancellable)
            this._readCancellable.cancel();
        this._readCancellable = null;

        let mimetypes = this._selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD);
        if (mimetypes.length == 0 || mimetypes.includes(SECRET_MIMETYPE))
            return;

        if (TEXT_MIMETYPES.some(m => mimetypes.includes(m))) {
            this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (clipboard, text) => {
                if (text && text.trim().length > 0)
                    this._add(ClipboardItem.newText(text));
            });
            return;
        }

        if (!this.includeImages)
            return;

        let mimetype = IMAGE_MIMETYPES.find(m => mimetypes.includes(m));
        if (mimetype)
            this._readImage(mimetype);
    }

    _readImage(mimetype) {
        let cancellable = new Gio.Cancellable();
        let stream = Gio.MemoryOutputStream.new_resizable();

        this._readCancellable = cancellable;
        this._selection.transfer_async(Meta.SelectionType.SELECTION_CLIPBOARD,
                                       mimetype, MAX_IMAGE_SIZE, stream, cancellable,
                                       (selection, result) => {
            if (this._readCancellable == cancellable)
                this._readCancellable = null;

            try {
                selection.transfer_finish(result);
                stream.close(null);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    global.logWarning(`Clipboard: could not read a ${mimetype} picture: ${e.message}`);
                return;
            }

            let bytes = stream.steal_as_bytes();
            if (bytes.get_size() > 0 && bytes.get_size() < MAX_IMAGE_SIZE)
                this._add(ClipboardItem.newImage(mimetype, bytes));
        });
    }

    /* The history */

    _add(item) {
        let index = this._history.findIndex(other => other.equals(item));
        if (index == 0)
            return;
        if (index > 0)
            this._history.splice(index, 1);

        this._history.unshift(item);
        this._trim();
        this._changed();
    }

    _remove(item) {
        let index = this._history.indexOf(item);
        if (index < 0)
            return;

        this._history.splice(index, 1);
        this._changed();
    }

    _clear() {
        this._history = [];
        this._changed();
    }

    _trim() {
        if (this._history.length > this.historySize)
            this._history.length = this.historySize;
    }

    _changed() {
        this._rebuildMenu();
        this._queueSave();
    }

    _onHistorySizeChanged() {
        this._trim();
        this._changed();
    }

    _onIncludeImagesChanged() {
        if (!this.includeImages) {
            this._history = this._history.filter(item => !item.isImage);
            this._changed();
        }
    }

    _onKeepAfterLogoutChanged() {
        if (this.keepAfterLogout)
            this._queueSave();
        else
            this._deleteStore();
    }

    /* Copying an item again */

    _choose(item) {
        if (item.isImage)
            this._clipboard.set_content(St.ClipboardType.CLIPBOARD, item.mimetype, item.bytes);
        else
            this._clipboard.set_text(St.ClipboardType.CLIPBOARD, item.text);

        if (this.pasteOnSelect) {
            // After the menu has closed and given the focus back
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                this._paste();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _paste() {
        let seat = Clutter.get_default_backend().get_default_seat();
        if (!this._virtualKeyboard)
            this._virtualKeyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);

        let keyboard = this._virtualKeyboard;
        let time = GLib.get_monotonic_time();
        keyboard.notify_keyval(time, Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
        keyboard.notify_keyval(time, Clutter.KEY_v, Clutter.KeyState.PRESSED);
        keyboard.notify_keyval(time, Clutter.KEY_v, Clutter.KeyState.RELEASED);
        keyboard.notify_keyval(time, Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
    }

    /* The menu */

    _rebuildMenu() {
        this._itemsBox.destroy_all_children();

        for (let item of this._history) {
            let menuItem = new ClipboardMenuItem(item);
            menuItem.connect('activate', () => this._choose(item));
            menuItem.connect('remove', () => this._remove(item));
            // The menu closes on its own items only; these sit in the scroll box
            menuItem.connect('activate', () => this.menu.close());
            this._itemsBox.add_child(menuItem.actor);
        }

        let empty = this._history.length == 0;
        this._scrollBox.visible = !empty;
        this._emptyItem.actor.visible = empty;
        this._clearItem.setSensitive(!empty);
    }

    /* Saving the history */

    _queueSave() {
        if (!this.keepAfterLogout || this._saveId)
            return;

        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAVE_DELAY, () => {
            this._saveId = 0;
            this._save();
            return GLib.SOURCE_REMOVE;
        });
    }

    _save() {
        if (!this.keepAfterLogout)
            return;

        let dir = getStoreDir();
        try {
            GLib.mkdir_with_parents(dir, 0o700);

            let entries = [];
            let images = new Set();
            for (let item of this._history) {
                if (item.isImage) {
                    let name = `${item.checksum}.img`;
                    let file = Gio.File.new_for_path(GLib.build_filenamev([dir, name]));
                    if (!file.query_exists(null))
                        file.replace_contents(item.bytes.toArray(), null, false,
                                              Gio.FileCreateFlags.PRIVATE, null);
                    images.add(name);
                    entries.push({ mimetype: item.mimetype, file: name });
                } else {
                    entries.push({ text: item.text });
                }
            }

            Gio.File.new_for_path(GLib.build_filenamev([dir, 'history.json']))
                .replace_contents(new TextEncoder().encode(JSON.stringify(entries)), null, false,
                                  Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
                                  null);

            // Pictures no longer in the history
            let enumerator = Gio.File.new_for_path(dir).enumerate_children('standard::name', 0, null);
            let info;
            while ((info = enumerator.next_file(null))) {
                let name = info.get_name();
                if (name.endsWith('.img') && !images.has(name))
                    enumerator.get_child(info).delete(null);
            }
            enumerator.close(null);
        } catch (e) {
            global.logWarning(`Clipboard: could not save the history: ${e.message}`);
        }
    }

    _load() {
        if (!this.keepAfterLogout)
            return;

        let dir = getStoreDir();
        try {
            let [ok, contents] = GLib.file_get_contents(GLib.build_filenamev([dir, 'history.json']));
            if (!ok)
                return;

            for (let entry of JSON.parse(new TextDecoder().decode(contents))) {
                if (typeof entry.text == 'string') {
                    this._history.push(ClipboardItem.newText(entry.text));
                } else if (typeof entry.file == 'string' && this.includeImages &&
                           IMAGE_MIMETYPES.includes(entry.mimetype) &&
                           GLib.path_get_basename(entry.file) == entry.file) {
                    let [, data] = GLib.file_get_contents(GLib.build_filenamev([dir, entry.file]));
                    this._history.push(ClipboardItem.newImage(entry.mimetype, new GLib.Bytes(data)));
                }
            }
            this._trim();
        } catch (e) {
            if (!(e instanceof GLib.Error && e.matches(GLib.FileError, GLib.FileError.NOENT)))
                global.logWarning(`Clipboard: could not read the saved history: ${e.message}`);
        }
    }

    _deleteStore() {
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }

        let dir = Gio.File.new_for_path(getStoreDir());
        try {
            let enumerator = dir.enumerate_children('standard::name', 0, null);
            let info;
            while ((info = enumerator.next_file(null)))
                enumerator.get_child(info).delete(null);
            enumerator.close(null);
            dir.delete(null);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                global.logWarning(`Clipboard: could not remove the saved history: ${e.message}`);
        }
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new CinnamonClipboardApplet(metadata, orientation, panelHeight, instanceId);
}
