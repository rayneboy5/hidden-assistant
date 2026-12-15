'use strict';
const { app, clipboard } = require('electron');
const { uIOhook, UiohookKey } = require('uiohook-napi');
const p = (...a) => console.log(a.join(' '));

app.whenReady().then(() => {
  uIOhook.on('mousedown', (e) => p('DOWN', e.x, e.y, 'clicks=' + e.clicks, 'btn=' + e.button));
  uIOhook.on('mouseup', (e) => p('UP', e.x, e.y, 'clicks=' + e.clicks, 'btn=' + e.button));
  uIOhook.start();
  p('hook started');
  setTimeout(() => {
    p('before:', JSON.stringify(clipboard.readText().slice(0, 30)));
    p('tapping...');
    uIOhook.keyTap(UiohookKey.C, [UiohookKey.Ctrl]);
    p('tapped');
    setTimeout(() => {
      p('after:', JSON.stringify(clipboard.readText().slice(0, 80)));
      uIOhook.stop();
      app.exit(0);
    }, 400);
  }, 4000);
});
