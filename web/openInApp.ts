// "Open in the Veil app": a Veil link (group invite, personal invite, sign-up
// invite, safety number, add-a-device) opened in a browser on an Android phone.
//
// Each team runs Veil at its own address, so the app cannot claim these links
// the way apps claim their own website (verified App Links need the address
// built into the app). Instead this page offers a button that hands the link
// to the app: veilapp://open?url=<this link>, through Chrome's intent: URL so
// that a phone without the app downloads the APK instead of getting an error.
// The app opens it on its server, or asks before switching to this one
// (app/android MainActivity, app/www/launcher.js).
import { inApp } from "./app.js";

export const APP_PACKAGE = "chat.veil.app";
export const APP_DOWNLOAD = "https://github.com/AtlanticSalmon-fx/veil/releases/latest/download/veil.apk";

/** Taken when the page loads, before the link's # is cleared (session.ts). */
const opened = location.href;
const isLink = /^#(?:.*&)?(g|u|join|verify|link)=/.test(location.hash);

/** Show the button: an Android browser (not the app) opened a Veil link. */
export const offerApp = !inApp && isLink && /\bAndroid\b/.test(navigator.userAgent);

export function appIntentUrl(link = opened): string {
  return `intent://open?url=${encodeURIComponent(link)}#Intent;scheme=veilapp;package=${APP_PACKAGE};S.browser_fallback_url=${encodeURIComponent(APP_DOWNLOAD)};end`;
}
