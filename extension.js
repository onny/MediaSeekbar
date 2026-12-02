import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {SeekBarManager} from './seekBar.js';

export default class MediaSeekbar extends Extension {
    enable() {
        this._dateManager = null;
        this._dateView = null;
        this._quickManager = null;
        this._quickView = null;
        this._lockManager = null;
        this._lockView = null;

        // The date menu, the quick settings menu and the lock screen each
        // have their own message view.
        this._signals = [];
        if (Main.screenShield) {
            this._signals.push(
                [Main.screenShield, Main.screenShield.connect('locked-changed',
                    () => this._syncViews())],
                [Main.screenShield, Main.screenShield.connect('active-changed',
                    () => this._syncViews())]);
        }
        if (Main.sessionMode) {
            this._signals.push(
                [Main.sessionMode, Main.sessionMode.connect('updated',
                    () => this._syncViews())]);
        }

        const dateMenu = Main.panel.statusArea.dateMenu;
        if (dateMenu?.menu) {
            this._signals.push(
                [dateMenu.menu, dateMenu.menu.connect('open-state-changed',
                    () => this._syncViews())]);
        }

        const quickMenu = Main.panel.statusArea.quickSettings?.menu;
        if (quickMenu) {
            this._signals.push(
                [quickMenu, quickMenu.connect('open-state-changed',
                    () => this._syncViews())]);
        }

        this._syncViews();
    }

    disable() {
        for (const [object, id] of this._signals)
            object.disconnect(id);
        this._signals = [];

        this._dateManager?.destroy();
        this._quickManager?.destroy();
        this._lockManager?.destroy();
        this._dateManager = this._quickManager = this._lockManager = null;
        this._dateView = this._quickView = this._lockView = null;
    }

    _syncViews() {
        this._syncManager('_dateManager', '_dateView',
            Main.panel.statusArea.dateMenu?._messageList?._messageView);
        this._syncManager('_quickManager', '_quickView',
            Main.panel.statusArea.quickSettings?.menu?._messageList?._messageView);
        this._syncManager('_lockManager', '_lockView',
            Main.screenShield?._dialog?._notificationsBox?._messageView);
    }

    _syncManager(managerName, viewName, view) {
        if (view === this[viewName])
            return;

        this[managerName]?.destroy();
        this[managerName] = null;
        this[viewName] = view;

        if (view)
            this[managerName] = new SeekBarManager(view);
    }
}
