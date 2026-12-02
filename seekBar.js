import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {loadInterfaceXML} from 'resource:///org/gnome/shell/misc/fileUtils.js';

const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

const MprisPlayerProxy = Gio.DBusProxy.makeProxyWrapper(loadInterfaceXML(PLAYER_IFACE));

const EXTENSION_DIR = Gio.File.new_for_uri(import.meta.url).get_parent();
const SEEK_ARROW_ICON = new Gio.FileIcon({
    file: EXTENSION_DIR.get_child('icons').get_child('seek-arrow-symbolic.svg'),
});

function formatTime(microseconds) {
    const iso = new Date(Math.max(0, microseconds) / 1000).toISOString();
    return iso.slice(11, 13) === '00' ? iso.slice(14, 19) : iso.slice(11, 19);
}

export class SeekBarManager {
    constructor(messageView) {
        this._messageView = messageView;
        this.bars = {};
        this._syncId = 0;

        this._sync();

        // watch players appear/disappear
        this._nameOwnerId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', 'org.mpris.MediaPlayer2',
            Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
            () => this._queueSync());

        // a MediaMessage can be destroyed and recreated for the same bus
        // (e.g. YouTube ad break) without NameOwnerChanged firing
        this._childAddedId = this._messageView.connect('child-added',
            () => this._queueSync());
    }

    // debounce; the MediaMessage shows up a bit after NameOwnerChanged
    _queueSync() {
        if (this._syncId)
            return;
        this._syncId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._syncId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        const present = new Set();
        for (const message of this._messageView.messages) {
            const busName = message._player?._busName;
            if (!busName)
                continue;
            present.add(busName);
            const existing = this.bars[busName];
            if (!existing || existing.get_parent() !== message.get_child()) {
                const bar = new SeekBar(busName);
                message.get_child().add_child(bar);
                this.bars[busName] = bar;
            }
        }
        // the shell already destroyed the orphan bars; drop refs
        for (const busName in this.bars) {
            if (!present.has(busName))
                delete this.bars[busName];
        }
    }

    destroy() {
        if (this._syncId)
            GLib.source_remove(this._syncId);
        if (this._nameOwnerId)
            Gio.DBus.session.signal_unsubscribe(this._nameOwnerId);
        if (this._childAddedId)
            this._messageView.disconnect(this._childAddedId);
        for (const bar of Object.values(this.bars))
            bar.destroy();
    }
}

export class SeekBar extends St.BoxLayout {
    _init(busName) {
        super._init({style_class: 'seek-bar', x_expand: true, visible: false});

        this._busName = busName;
        this._length = 0;
        this._trackId = null;
        this._canSeek = false;
        this._dragging = false;
        this._timerId = 0;
        this._basePosition = 0;
        this._baseAt = GLib.get_monotonic_time();

        const timeLabel = () => new St.Label({
            style_class: 'seek-timestamp', text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._positionLabel = timeLabel();

        const stepButton = (seconds) => {
            const icon = new St.Icon({
                gicon: SEEK_ARROW_ICON,
                icon_size: 30,
                style_class: 'seek-step-icon-image',
            });
            if (seconds > 0) {
                icon.set_pivot_point(0.5, 0.5);
                icon.scale_x = -1;
            }

            const label = new St.Label({
                style_class: 'seek-step-label',
                text: '15',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            label.set_translation(0, 1, 0);

            const content = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: 'seek-step-icon',
            });
            content.add_child(icon);
            content.add_child(label);

            const button = new St.Button({
                style_class: 'seek-step-button',
                can_focus: true,
                reactive: false,
                child: content,
            });
            button.accessible_name = seconds < 0 ? '-15 seconds' : '+15 seconds';
            button.connect('clicked', () => this._seekRelative(seconds));
            return button;
        };
        this._seekBackButton = stepButton(-15);
        this._seekForwardButton = stepButton(15);

        this._slider = new Slider(0);
        this._slider.add_style_class_name('seek-slider');
        this._slider.x_expand = true;
        this._slider.y_align = Clutter.ActorAlign.CENTER;
        this._slider.connect('drag-begin', () => {
            this._dragging = true;
        });
        this._slider.connect('drag-end', () => {
            this._dragging = false;
            this._seek(this._slider.value);
        });
        this._slider.connect('notify::value', () => {
            if (this._dragging && this._length > 0)
                this._positionLabel.text = formatTime(this._slider.value * this._length);
        });
        this._durationLabel = timeLabel();

        this.add_child(this._positionLabel);
        this.add_child(this._seekBackButton);
        this.add_child(this._slider);
        this.add_child(this._seekForwardButton);
        this.add_child(this._durationLabel);

        this._proxy = MprisPlayerProxy(Gio.DBus.session, busName, MPRIS_PATH,
            () => this._onProxyReady());
    }

    destroy() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._proxy.disconnectObject(this);

        super.destroy();
    }

    _onProxyReady() {
        this._proxy.connectObject('g-properties-changed', () => this._updateInfo(), this);
        this._updateInfo();
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            if (this._proxy.PlaybackStatus === 'Playing')
                this._renderPosition();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _updateInfo() {
        const metadata = this._proxy.Metadata ?? {};
        const trackId = metadata['mpris:trackid']?.deepUnpack?.() ?? null;
        // Chrome reports INT64_MAX for livestreams; treat as unknown length
        const rawLength = Number(metadata['mpris:length']?.deepUnpack?.());
        const length = rawLength < Number.MAX_SAFE_INTEGER ? rawLength : 0;
        // Firefox emits a transient Metadata without mpris:length on seek
        if (length === 0 && trackId === this._trackId)
            return;
        this._length = length;
        this._trackId = trackId;
        this.visible = this._length > 0;
        this._durationLabel.text = formatTime(this._length);
        // VLC doesn't cache CanSeek
        this._forwardProperty('CanSeek', canSeek => {
            this._canSeek = Boolean(canSeek);
            this._slider.reactive = this._canSeek;
            this._seekBackButton.reactive = this._canSeek;
            this._seekForwardButton.reactive = this._canSeek;
        });
        this._resync();
    }

    // SetPosition isn't in the shell's XML
    _seek(fraction) {
        if (this._length <= 0)
            return;
        this._setPosition(fraction * this._length);
    }

    _seekRelative(seconds) {
        if (!this._canSeek || this._length <= 0)
            return;
        if (this._trackId)
            this._setPosition(this._currentPosition() + seconds * 1000000);
        else
            this._seekBy(seconds * 1000000);
    }

    _setPosition(position) {
        if (!this._canSeek || this._length <= 0)
            return;
        const target = Math.min(Math.max(position, 0), this._length);
        // Some players (e.g. GNOME Podcasts) don't expose mpris:trackid,
        // which SetPosition requires. Fall back to the relative Seek method.
        if (!this._trackId) {
            this._seekBy(target - this._currentPosition());
            return;
        }
        const targetMicros = Math.floor(target);
        this._proxy.get_connection().call(
            this._busName, MPRIS_PATH, PLAYER_IFACE, 'SetPosition',
            new GLib.Variant('(ox)', [this._trackId, targetMicros]),
            null, Gio.DBusCallFlags.NONE, -1, null, null);
        this._basePosition = targetMicros;
        this._baseAt = GLib.get_monotonic_time();
        this._renderPosition();
    }

    _seekBy(offset) {
        if (!this._canSeek || this._length <= 0)
            return;
        const current = this._currentPosition();
        const target = Math.min(Math.max(current + offset, 0), this._length);
        const delta = Math.round(target - current);
        if (delta !== 0) {
            this._proxy.get_connection().call(
                this._busName, MPRIS_PATH, PLAYER_IFACE, 'Seek',
                new GLib.Variant('(x)', [delta]),
                null, Gio.DBusCallFlags.NONE, -1, null, null);
        }
        this._basePosition = Math.floor(target);
        this._baseAt = GLib.get_monotonic_time();
        this._renderPosition();
    }

    _currentPosition() {
        const elapsed = this._proxy.PlaybackStatus === 'Playing'
            ? GLib.get_monotonic_time() - this._baseAt
            : 0;
        return this._basePosition + elapsed;
    }

    _renderPosition() {
        if (this._dragging || this._length <= 0)
            return;
        const position = this._currentPosition();
        this._positionLabel.text = formatTime(position);
        this._slider.value = Math.min(Math.max(position / this._length, 0), 1);
    }

    // Position isn't in PropertiesChanged: pull it from DBus and snapshot
    _resync() {
        if (this._length <= 0)
            return;
        this._forwardProperty('Position', position => {
            this._basePosition = position;
            this._baseAt = GLib.get_monotonic_time();
            this._renderPosition();
        });
    }

    _forwardProperty(property, onValue) {
        this._proxy.get_connection().call(
            this._busName, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [PLAYER_IFACE, property]),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, null,
            (connection, result) => {
                let value;
                try {
                    value = connection.call_finish(result).recursiveUnpack()[0];
                } catch {
                    return;
                }
                onValue(value);
            });
    }
}

GObject.registerClass(SeekBar);
