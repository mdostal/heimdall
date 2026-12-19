// Site motion, from the dostal-tools motion kit: the colour scheme spreads from the theme button, on the home
// page and on every docs page. The effect has a still end state and does not run under
// prefers-reduced-motion or <html data-motion="reduce">. Without this script the pages still follow the saved
// choice or the OS setting (the head script sets data-scheme before first paint), and the home page's own
// button still switches the scheme.
import { themeWipe } from './motion-kit.js';

const KEY = 'heimdall-scheme';
const root = document.documentElement;
const isDark = () => root.getAttribute('data-scheme') === 'dark';

// The home page's script owns its button; it calls this to make the change.
window.heimdallThemeWipe = (apply, event) => themeWipe(apply, { from: event });

// Docs pages (Jekyll, cayman) have no button of their own: add one to the page header.
const header = document.querySelector('.page-header');
if (header && !document.getElementById('scheme-toggle')) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'hd-scheme';
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  const label = () => btn.setAttribute('aria-label', isDark() ? 'Switch to light theme' : 'Switch to dark theme');
  label();
  btn.addEventListener('click', (event) => {
    const next = isDark() ? 'light' : 'dark';
    // apply changes the scheme synchronously: the wipe snapshots before and after it.
    themeWipe(() => root.setAttribute('data-scheme', next), { from: event });
    try { localStorage.setItem(KEY, next); } catch {}
    label();
  });
  header.append(btn);
}
