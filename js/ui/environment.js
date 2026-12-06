// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

imports.gi.versions.Clutter = '0';
imports.gi.versions.Gio = '2.0';
imports.gi.versions.Gdk = '3.0';
imports.gi.versions.GdkPixbuf = '2.0';
imports.gi.versions.Gtk = '3.0';
imports.gi.versions.Soup = '3.0';

const GObject = imports.gi.GObject;
const Clutter = imports.gi.Clutter;
const Gettext = imports.gettext;
const Signals = imports.signals;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Cinnamon = imports.gi.Cinnamon;
const St = imports.gi.St;
const Meta = imports.gi.Meta;
const Overrides = imports.ui.overrides;
const Params = imports.misc.params;
const SignalTracker = imports.misc.signalTracker;

// We can't import cinnamon JS modules yet, because they may have
// variable initializations, etc, that depend on init() already having
// been run.


// "monkey patch" in some varargs ClutterContainer methods; we need
// to do this per-container class since there is no representation
// of interfaces in Javascript
function _patchContainerClass(containerClass) {
    // This one is a straightforward mapping of the C method
    containerClass.prototype.child_set = function(actor, props) {
        let meta = this.get_child_meta(actor);
        for (let prop in props)
            meta[prop] = props[prop];
    };

    // clutter_container_add() actually is a an add-many-actors
    // method. We conveniently, but somewhat dubiously, take the
    // this opportunity to make it do something more useful.
    containerClass.prototype.add = function(actor, props) {
        if (actor === undefined) {
            return false;
        }
        this.add_actor(actor);
        if (props)
            this.child_set(actor, props);
    };
}

function _patchLayoutClass(layoutClass, styleProps) {
    if (styleProps)
        layoutClass.prototype.hookup_style = function(container) {
            container.connect('style-changed', () => {
                let node = container.get_theme_node();
                for (let prop in styleProps) {
                    let [found, length] = node.lookup_length(styleProps[prop], false);
                    if (found)
                        this[prop] = length;
                }
            });
        };
}

function readOnlyError(property) {
    global.logError(`The ${property} object is read-only.`);
};


function _makeEaseCallback(params, cleanup) {
    let onComplete = params.onComplete;
    delete params.onComplete;

    let onStopped = params.onStopped;
    delete params.onStopped;

    return isFinished => {
        cleanup();

        if (onStopped)
            onStopped(isFinished);
        if (onComplete && isFinished)
            onComplete();
    };
}

function _makeFrameCallback(params) {
    let onUpdate = params.onUpdate;
    delete params.onUpdate;

    return (transition, timeIndex) => {
        if (onUpdate)
            onUpdate(transition, timeIndex);
    };
}

function _getPropertyTarget(actor, propName) {
    if (!propName.startsWith('@'))
        return [actor, propName];

    let [type, name, prop] = propName.split('.');
    switch (type) {
    case '@layout':
        return [actor.layout_manager, name];
    case '@actions':
        return [actor.get_action(name), prop];
    case '@constraints':
        return [actor.get_constraint(name), prop];
    case '@content':
        return [actor.content, name];
    case '@effects':
        return [actor.get_effect(name), prop];
    }

    throw new Error(`Invalid property name ${propName}`);
}

// The monitors an animation of @actor is drawn on, or null if that is unknown
function _getAnimationMonitors(actor) {
    const Main = imports.ui.main;
    let layoutManager = Main.layoutManager;

    // Animations before the layout exists (startup) inhibit everywhere
    if (!layoutManager || !(actor instanceof Clutter.Actor))
        return null;

    const Panel = imports.ui.panel;

    // A hidden panel and its contents are off-screen, next to its monitor
    for (let a = actor; a; a = a.get_parent()) {
        let owner = a._delegate || a;
        if (owner instanceof Panel.Panel)
            return owner.monitorIndex >= 0 && owner.monitorIndex < layoutManager.monitors.length
                ? [owner.monitorIndex] : null;
    }

    let [x, y] = actor.get_transformed_position();
    let [w, h] = actor.get_transformed_size();
    if (!(w > 0 && h > 0))
        return null;

    let monitors = [];
    layoutManager.monitors.forEach((monitor, i) => {
        if (x < monitor.x + monitor.width && x + w > monitor.x &&
            y < monitor.y + monitor.height && y + h > monitor.y)
            monitors.push(i);
    });
    return monitors.length > 0 ? monitors : null;
}

// Counted up when the monitors change: Muffin then drops the inhibitions
// per monitor (its indices may mean other monitors), so the ones taken before
// are not given back (see init())
let _monitorsGeneration = 0;

// Properties that don't move what an actor draws; animating any other may
// take it onto another monitor
const STILL_PROPERTIES = ['opacity', 'color', 'background-color',
                          'border-color', 'text-color', 'selection-color',
                          'cursor-color', 'brightness', 'contrast',
                          'saturation', 'factor', 'sigma', 'radius',
                          'visible', 'reactive'];

function _normalizePropertyName(name) {
    // @effects.name.prop and @constraints...: the property is last
    name = name.split('.').pop();
    return name.replace(/_/g, '-').replace(/[A-Z]/g, c => '-' + c.toLowerCase());
}

// Keeps fullscreen windows from being unredirected while @actor animates: on
// the monitors it is drawn on (more as it moves onto them, see
// _trackUnredirectForActor()), or on all of them if those are unknown or if
// Muffin can't inhibit per monitor. Returns what
// _enableUnredirectForMonitors() undoes.
function _disableUnredirectForActor(actor) {
    let monitors = null;

    if (Meta.disable_unredirect_for_monitor) {
        try {
            monitors = _getAnimationMonitors(actor);
        } catch (e) {
            global.logError(e);
        }
    }

    if (monitors)
        monitors.forEach(i => Meta.disable_unredirect_for_monitor(global.display, i));
    else
        Meta.disable_unredirect_for_display(global.display);
    return { monitors, generation: _monitorsGeneration };
}

// For an animation that moves @actor: the monitors it moves onto are
// inhibited too, until it ends. Frames come before the actor is laid out
// at its new place, so also where it is heading: its last move, twice over.
function _trackUnredirectForActor(inhibit, actor) {
    if (!inhibit || !inhibit.monitors ||
        inhibit.generation !== _monitorsGeneration)
        return;

    const Main = imports.ui.main;
    let layoutManager = Main.layoutManager;
    if (!layoutManager)
        return;

    // A panel slides within its own monitor's edge (see
    // _getAnimationMonitors())
    const Panel = imports.ui.panel;
    for (let a = actor; a; a = a.get_parent()) {
        if ((a._delegate || a) instanceof Panel.Panel)
            return;
    }

    let monitors = null;
    try {
        monitors = _getAnimationMonitors(actor);
    } catch (e) {
        return;
    }
    if (!monitors) {
        // no size, or between monitors: no move to go by next frame
        inhibit.lastRect = null;
        return;
    }

    let [x, y] = actor.get_transformed_position();
    let [w, h] = actor.get_transformed_size();
    let last = inhibit.lastRect;
    inhibit.lastRect = [x, y, w, h];
    if (last) {
        let ax = x + 2 * (x - last[0]);
        let ay = y + 2 * (y - last[1]);
        let aw = Math.max(w + 2 * (w - last[2]), 0);
        let ah = Math.max(h + 2 * (h - last[3]), 0);
        layoutManager.monitors.forEach((monitor, i) => {
            if (!monitors.includes(i) &&
                ax < monitor.x + monitor.width && ax + aw > monitor.x &&
                ay < monitor.y + monitor.height && ay + ah > monitor.y)
                monitors.push(i);
        });
    }

    monitors.forEach(i => {
        if (!inhibit.monitors.includes(i)) {
            Meta.disable_unredirect_for_monitor(global.display, i);
            inhibit.monitors.push(i);
        }
    });
}

// For an animation that moves @actor: the monitors where it ends up are
// inhibited from the start (a fast move may get there in a frame or two), by
// the final values of its moves
function _inhibitEndOfMove(inhibit, actor) {
    if (!inhibit || !inhibit.monitors)
        return;

    const Main = imports.ui.main;
    let layoutManager = Main.layoutManager;
    if (!layoutManager)
        return;

    // A panel slides within its own monitor's edge
    const Panel = imports.ui.panel;
    for (let a = actor; a; a = a.get_parent()) {
        if ((a._delegate || a) instanceof Panel.Panel)
            return;
    }

    let dx = 0, dy = 0;
    try {
        for (let [prop, axis] of [['x', 'x'], ['y', 'y'],
                                  ['translation-x', 'x'], ['translation-y', 'y']]) {
            let transition = actor.get_transition(prop);
            if (!transition)
                continue;
            let final = transition.get_interval().peek_final_value();
            let current = actor[prop.replace('-', '_')];
            if (typeof final != 'number' || typeof current != 'number')
                continue;
            if (axis == 'x')
                dx += final - current;
            else
                dy += final - current;
        }
    } catch (e) {
        return;
    }
    if (dx == 0 && dy == 0)
        return;

    // The move is in the parent's units: scaled as the parent is drawn
    let parent = actor.get_parent();
    if (parent && parent.width > 0 && parent.height > 0) {
        let [pw, ph] = parent.get_transformed_size();
        dx *= pw / parent.width;
        dy *= ph / parent.height;
    }

    // From where it is to where it ends up: the monitors on the way too.
    // The box moving along that path overlaps a monitor when its corner's
    // path crosses the monitor grown by the box's size (to its left and top).
    let [x, y] = actor.get_transformed_position();
    let [w, h] = actor.get_transformed_size();
    layoutManager.monitors.forEach((monitor, i) => {
        if (inhibit.monitors.includes(i))
            return;

        let [t0, t1] = [0, 1];
        let clip = (p, q) => {
            if (p == 0)
                return q > 0;
            let t = q / p;
            if (p < 0) {
                if (t > t1)
                    return false;
                t0 = Math.max(t0, t);
            } else {
                if (t < t0)
                    return false;
                t1 = Math.min(t1, t);
            }
            return true;
        };
        if (clip(-dx, x - (monitor.x - w)) &&
            clip(dx, monitor.x + monitor.width - x) &&
            clip(-dy, y - (monitor.y - h)) &&
            clip(dy, monitor.y + monitor.height - y) &&
            t0 < t1) {
            Meta.disable_unredirect_for_monitor(global.display, i);
            inhibit.monitors.push(i);
        }
    });
}

function _enableUnredirectForMonitors(inhibit) {
    if (!inhibit.monitors)
        Meta.enable_unredirect_for_display(global.display);
    else if (inhibit.generation === _monitorsGeneration)
        inhibit.monitors.forEach(i => Meta.enable_unredirect_for_monitor(global.display, i));
}

function _movesActor(propNames) {
    return propNames.some(name =>
        !STILL_PROPERTIES.includes(_normalizePropertyName(name)));
}

function _easeActor(actor, params) {
    params = {
        repeatCount: 0,
        autoReverse: false,
        animationRequired: false,
        ...params,
    };

    actor.save_easing_state();

    const animationRequired = params.animationRequired;
    delete params.animationRequired;

    if (params.duration !== undefined)
        actor.set_easing_duration(params.duration, {animationRequired});
    delete params.duration;

    if (params.delay !== undefined)
        actor.set_easing_delay(params.delay, {animationRequired});
    delete params.delay;

    const repeatCount = params.repeatCount;
    delete params.repeatCount;

    const autoReverse = params.autoReverse;
    delete params.autoReverse;

    // repeatCount doesn't include the initial iteration
    const numIterations = repeatCount + 1;
    // whether the transition should finish where it started
    const isReversed = autoReverse && numIterations % 2 === 0;

    if (params.mode !== undefined)
        actor.set_easing_mode(params.mode);
    delete params.mode;

    let monitors = null;
    // the animated properties (the callbacks aren't taken out yet)
    const moves = _movesActor(Object.keys(params).filter(k => !/^on[A-Z]/.test(k)));
    const prepare = () => {
        monitors = _disableUnredirectForActor(actor);
        if (moves)
            _inhibitEndOfMove(monitors, actor);
        global.begin_work();
    };
    const cleanup = () => {
        _enableUnredirectForMonitors(monitors);
        global.end_work();
    };
    let callback = _makeEaseCallback(params, cleanup);
    let frameCallback = _makeFrameCallback(params);
    let updateCallback = (t, timeIndex) => {
        if (moves)
            _trackUnredirectForActor(monitors, actor);
        frameCallback(t, timeIndex);
    };

    // cancel overwritten transitions
    let animatedProps = Object.keys(params).map(p => p.replace('_', '-', 'g'));
    animatedProps.forEach(p => actor.remove_transition(p));

    if (actor.get_easing_duration() > 0 || !isReversed)
        actor.set(params);
    actor.restore_easing_state();

    const transitions = animatedProps
        .map(p => actor.get_transition(p))
        .filter(t => t !== null);

    transitions.forEach(t => t.set({repeatCount, autoReverse}));

    const [transition] = transitions;

    if (transition && transition.delay)
        transition.connect('started', () => prepare());
    else
        prepare();

    if (transition) {
        transition.connect('stopped', (t, finished) => callback(finished));
        transition.connect('new-frame', (t, timeIndex) => updateCallback(t, timeIndex));
    } else {
        callback(true);
    }
}

function _easeActorProperty(actor, propName, target, params) {
    params = {
        repeatCount: 0,
        autoReverse: false,
        animationRequired: false,
        ...params,
    };

    // Avoid pointless difference with ease()
    if (params.mode)
        params.progress_mode = params.mode;
    delete params.mode;

    const animationRequired = params.animationRequired;
    delete params.animationRequired;

    if (params.duration)
        params.duration = adjustAnimationTime(params.duration, {animationRequired});
    let duration = Math.floor(params.duration || 0);

    if (params.delay)
        params.delay = adjustAnimationTime(params.delay, {animationRequired});

    const repeatCount = params.repeatCount;
    delete params.repeatCount;

    const autoReverse = params.autoReverse;
    delete params.autoReverse;

    // repeatCount doesn't include the initial iteration
    const numIterations = repeatCount + 1;
    // whether the transition should finish where it started
    const isReversed = autoReverse && numIterations % 2 === 0;

    // Copy Clutter's behavior for implicit animations, see
    // should_skip_implicit_transition()
    if (actor instanceof Clutter.Actor && !actor.mapped)
        duration = 0;

    let monitors = null;
    const moves = _movesActor([propName]);
    const prepare = () => {
        monitors = _disableUnredirectForActor(actor);
        if (moves)
            _inhibitEndOfMove(monitors, actor);
        global.begin_work();
    };
    const cleanup = () => {
        _enableUnredirectForMonitors(monitors);
        global.end_work();
    };
    let callback = _makeEaseCallback(params, cleanup);
    let frameCallback = _makeFrameCallback(params);
    let updateCallback = (t, timeIndex) => {
        if (moves)
            _trackUnredirectForActor(monitors, actor);
        frameCallback(t, timeIndex);
    };

    // cancel overwritten transition
    actor.remove_transition(propName);

    if (duration === 0) {
        let [obj, prop] = _getPropertyTarget(actor, propName);

        if (!isReversed)
            obj[prop] = target;

        prepare();
        callback(true);

        return;
    }

    let pspec = actor.find_property(propName);
    let transition = new Clutter.PropertyTransition({
        property_name: propName,
        interval: new Clutter.Interval({value_type: pspec.value_type}),
        remove_on_complete: true,
        repeat_count: repeatCount,
        auto_reverse: autoReverse,
        ...params,
    });
    actor.add_transition(propName, transition);

    transition.set_to(target);

    if (transition.delay)
        transition.connect('started', () => prepare());
    else
        prepare();

    transition.connect('stopped', (t, finished) => callback(finished));
    transition.connect('new-frame', (t, timeIndex) => updateCallback(t, timeIndex));
}

function init() {
    // Connected before the layout manager's handler, which may start
    // animations for the new monitors
    Meta.MonitorManager.get().connect('monitors-changed', () => {
        _monitorsGeneration++;
    });

    // Add some bindings to the global JS namespace; (gjs keeps the web
    // browser convention of having that namespace be called 'window'.)
    Object.defineProperty(window, 'global', {
        get: function() {
            return Cinnamon.Global.get();
        },
        set: function() {
            readOnlyError('global');
        },
        configurable: false,
        enumerable: false
    });
    Object.defineProperty(window, '_', {
        get: function() {
            return Gettext.gettext;
        },
        set: function() {
            readOnlyError('gettext');
        },
        configurable: false,
        enumerable: false
    });
    Object.defineProperty(window, 'C_', {
        get: function() {
            return Gettext.pgettext;
        },
        set: function() {
            readOnlyError('pgettext');
        },
        configurable: false,
        enumerable: false
    });
    Object.defineProperty(window, 'ngettext', {
        get: function() {
            return Gettext.ngettext;
        },
        set: function() {
            readOnlyError('ngettext');
        },
        configurable: false,
        enumerable: false
    });
    // Prevent usage of meta_pre_exec_close_fds in the JS context
    Meta.pre_exec_close_fds = null;

    // Set the default direction for St widgets (this needs to be done before any use of St)
    if (Gtk.Widget.get_default_direction() == Gtk.TextDirection.RTL) {
        St.Widget.set_default_direction(St.TextDirection.RTL);
    }

    GObject.gtypeNameBasedOnJSPath = true;

    GObject.Object.prototype.connectObject = function (...args) {
        SignalTracker.connectObject(this, ...args);
    };
    GObject.Object.prototype.connect_object = function (...args) {
        SignalTracker.connectObject(this, ...args);
    };
    GObject.Object.prototype.disconnectObject = function (...args) {
        SignalTracker.disconnectObject(this, ...args);
    };
    GObject.Object.prototype.disconnect_object = function (...args) {
        SignalTracker.disconnectObject(this, ...args);
    };
    const _addSignalMethods = Signals.addSignalMethods;
    Signals.addSignalMethods = function (prototype) {
        _addSignalMethods(prototype);
        SignalTracker.addObjectSignalMethods(prototype);
    };

    // Miscellaneous monkeypatching
    _patchContainerClass(St.BoxLayout);
    _patchContainerClass(St.Table);

    _patchLayoutClass(Clutter.GridLayout, { row_spacing: 'spacing-rows',
                                            column_spacing: 'spacing-columns' });
    _patchLayoutClass(Clutter.BoxLayout, { spacing: 'spacing' });

    // Cache the original toString since it will be overridden for Clutter.Actor
    GObject.Object.prototype._toString = GObject.Object.prototype.toString;
    // Add method to determine if a GObject is finalized - needed to prevent accessing
    // objects that have been disposed in C code.
    GObject.Object.prototype.is_finalized = function is_finalized() {
        return this._toString().includes('DISPOSED');
    };
    // Override destroy so it checks if its finalized before calling the real destroy method.
    Clutter.Actor.prototype._destroy = Clutter.Actor.prototype.destroy;
    Clutter.Actor.prototype.destroy = function destroy() {
        if (!this.is_finalized()) {
            this._destroy();
        }
    };
    Clutter.Actor.prototype.toString = function() {
        return St.describe_actor(this);
    };

    // Safe wrapper for theme inspection
    St.Widget.prototype.style_length = function(property) {
        if (this.is_finalized() || !this.realized) return 0;
        if (!this.themeNode) {
            this.themeNode = this.peek_theme_node();
            this.connect('destroy', () => this.themeNode = null);
        }
        if (!this.themeNode) return 0;
        return this.themeNode.get_length(property);
    };

    St.set_slow_down_factor = function(factor) {
        let { stack } = new Error();
        log(`St.set_slow_down_factor() is deprecated, use St.Settings.slow_down_factor\n${stack}`);
        St.Settings.get().slow_down_factor = factor;
    };

    let origToString = Object.prototype.toString;
    Object.prototype.toString = function() {
        let base = origToString.call(this);
        try {
            if ('actor' in this && this.actor instanceof Clutter.Actor)
                return base.replace(/\]$/, ' delegate for ' + this.actor.toString().substring(1));
            else
                return base;
        } catch(e) {
            return base;
        }
    };

    const origSetEasingDuration = Clutter.Actor.prototype.set_easing_duration;
    Clutter.Actor.prototype.set_easing_duration = function (msecs, params = {}) {
        origSetEasingDuration.call(this, adjustAnimationTime(msecs, params));
    };
    const origSetEasingDelay = Clutter.Actor.prototype.set_easing_delay;
    Clutter.Actor.prototype.set_easing_delay = function (msecs, params = {}) {
        origSetEasingDelay.call(this, adjustAnimationTime(msecs, params));
    };

    Clutter.Actor.prototype.ease = function (props) {
        _easeActor(this, props);
    };
    Clutter.Actor.prototype.ease_property = function (propName, target, params) {
        _easeActorProperty(this, propName, target, params);
    };
    St.Adjustment.prototype.ease = function (target, params) {
        // we're not an actor of course, but we implement the same
        // transition API as Clutter.Actor, so this works anyway
        _easeActorProperty(this, 'value', target, params);
    };

    // Cinnamon.get_event_state() is typed against the ClutterEvent union,
    // which GJS delivers to signal callbacks. Vfunc overrides instead get
    // a boxed subtype struct (ClutterButtonEvent, ClutterKeyEvent, etc.)
    // that GJS refuses to marshal into the union — so wrap the call and
    // fall back to masking event.modifier_state directly in that case.
    const _origGetEventState = Cinnamon.get_event_state;
    const _modMask = Clutter.ModifierType.MODIFIER_MASK
        & ~Clutter.ModifierType.MOD2_MASK
        & ~Clutter.ModifierType.LOCK_MASK;
    Cinnamon.get_event_state = function (event) {
        if (event instanceof Clutter.Event)
            return _origGetEventState(event);
        return event.modifier_state & _modMask;
    };

    // Work around https://bugzilla.mozilla.org/show_bug.cgi?id=508783
    Date.prototype.toLocaleFormat = function(format) {
        return Cinnamon.util_format_date(format, this.getTime());
    };
    Gtk.IconTheme.get_default = () => St.TextureCache.get_default().get_icon_theme();

    let slowdownEnv = GLib.getenv('CINNAMON_SLOWDOWN_FACTOR');
    if (slowdownEnv) {
        let factor = parseFloat(slowdownEnv);
        if (!isNaN(factor) && factor > 0.0)
            St.Settings.get().slow_down_factor = factor;
    }

    // OK, now things are initialized enough that we can import cinnamon JS
    const Format = imports.format;
    const Tweener = imports.ui.tweener;

    Tweener.init();
    String.prototype.format = Format.format;

    Overrides.init();
}


// adjustAnimationTime:
// @msecs - time in milliseconds
// @params - optional parameters (currently just 'animationRequired' - whether to ignore the enable-animations setting
// Adjust @msecs to account for St's enable-animations
// and slow-down-factor settings
function adjustAnimationTime(msecs, params) {
    params = Params.parse(params, {
        animationRequired: false,
    });

    const settings = St.Settings.get();
    if (!settings.animations_enabled && !params.animationRequired)
        return 0;
    return settings.slow_down_factor * msecs;
}
