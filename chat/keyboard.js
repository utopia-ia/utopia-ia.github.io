// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The page and the on-screen keyboard (touch screens only). iOS does not shrink the page for the keyboard: it scrolls
// the whole window up to show the box, and when the keyboard goes it does not always scroll it back, above all in the
// installed app, so the writing bar stayed halfway up the screen (the owner, 2026-11-30). So:
//  - while the keyboard is up, the app is exactly as tall as what the keyboard leaves visible (--app-h on #app, read
//    by chat.css), so the box sits on the keyboard and the header stays in sight;
//  - the window itself never scrolls in this app (body overflow hidden; the conversation scrolls inside .scroller),
//    so any scroll of it is the keyboard's leftover, and is undone, with the keyboard up and after it goes;
//  - #app carries data-keyboard while the keyboard is up, so chat.css can make room in what is left: with the install
//    plate and the whole greeting in it, an empty chat piled them on top of each other and on the box (the owner, 2026-12-07).

const TYPING = 'textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=button]):not([type=submit]), [contenteditable=""], [contenteditable="true"]';
const MIN_KEYBOARD = 120; // px: a smaller drop in the visible height is the browser's own bars, not a keyboard

export function fitToKeyboard(app, win = window) {
  const vv = win.visualViewport;
  if (!app || !vv || !win.matchMedia('(hover: none) and (pointer: coarse)').matches) return;
  let full = win.innerHeight;
  const typing = () => !!win.document.activeElement?.matches?.(TYPING);
  const sync = () => {
    const up = typing() && vv.height < full - MIN_KEYBOARD;
    app.toggleAttribute('data-keyboard', up);
    if (up) app.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
    else {
      app.style.removeProperty('--app-h');
      if (!typing()) full = win.innerHeight; // a rotation changes the full height; only read it with no keyboard
    }
    if (win.scrollY || vv.offsetTop) win.scrollTo(0, 0);
  };
  // focusout runs before the focus has moved on, and the keyboard animates: read the state once it has settled.
  const later = () => win.setTimeout(sync, 80);
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  win.addEventListener('orientationchange', later);
  win.document.addEventListener('focusin', later);
  win.document.addEventListener('focusout', later);
}
