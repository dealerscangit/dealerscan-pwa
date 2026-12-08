// scripts/auth/lockScreen.js
// On boot, if we have a persistent session AND a biometric credential,
// gate the app behind a Face ID prompt. Successful unlock → reveal app.
// Failed unlock → clear session + show sign-in.

import {
  isPersistentMode, isSignedIn, clearSession, getName,
} from "./session.js?v=78";
import {
  isBiometricSupported, hasBiometricEnrolled, verifyBiometric, biometricLabel,
} from "./biometric.js?v=78";

/**
 * Returns true if the app should show the lock screen (biometric prompt)
 * before rendering normal content.
 */
export function needsBiometricUnlock() {
  return (
    isSignedIn() &&
    isPersistentMode() &&
    isBiometricSupported() &&
    hasBiometricEnrolled()
  );
}

/**
 * Show the lock screen overlay and wait for the user to unlock. Resolves
 * true once ANY attempt succeeds: the automatic one on open or one started
 * by the Unlock button. It never resolves false: a failed attempt keeps the
 * lock screen up, and "Use a different account" reloads the page.
 *
 * Only one Face ID request runs at a time. Tapping Unlock cancels a request
 * that is still waiting (iOS often leaves the automatic one hanging) before
 * starting a fresh one. Before this, a successful tap removed the lock
 * screen without routing to any screen, which left a blank blue page.
 */
let _resolveUnlock = null;
let _pending = null; // AbortController of the request in flight

export function showLockScreenAndUnlock() {
  paintLockScreen();
  return new Promise((resolve) => {
    _resolveUnlock = resolve;
    // Small delay so the lock screen paints before the Face ID sheet opens.
    setTimeout(() => attemptUnlock(), 100);
  });
}

async function attemptUnlock() {
  if (_pending) _pending.abort();
  const controller = new AbortController();
  _pending = controller;

  const sub = document.getElementById("ds-lock-sub");
  if (sub) {
    sub.textContent = "Tap below to unlock with " + biometricLabel();
    sub.style.color = "";
  }

  const ok = await verifyBiometric({ signal: controller.signal });
  if (controller.signal.aborted) return; // replaced by a newer attempt
  _pending = null;

  if (ok) {
    hideLockScreen();
    const resolve = _resolveUnlock;
    _resolveUnlock = null;
    if (resolve) resolve(true);
  } else {
    paintLockFailure();
  }
}

// ──────────────────────────────────────────────────────────────────
// Lock screen UI
// ──────────────────────────────────────────────────────────────────

function paintLockScreen() {
  let overlay = document.getElementById("ds-lock-screen");
  if (overlay) {
    overlay.hidden = false;
    return;
  }
  overlay = document.createElement("div");
  overlay.id = "ds-lock-screen";
  overlay.className = "ds-lock-screen";
  overlay.innerHTML = `
    <div class="ds-lock-content">
      <div class="ds-lock-avatar">${escapeHtml((getName() || "?").charAt(0).toUpperCase())}</div>
      <h1 class="ds-lock-title">Welcome back, ${escapeHtml((getName() || "").split(" ")[0])}</h1>
      <p class="ds-lock-sub" id="ds-lock-sub">Tap below to unlock with ${escapeHtml(biometricLabel())}</p>
      <button class="ds-lock-button" id="ds-lock-button" type="button">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        Unlock
      </button>
      <button class="ds-lock-signout" id="ds-lock-signout" type="button">Use a different account</button>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById("ds-lock-button").onclick = () => attemptUnlock();
  document.getElementById("ds-lock-signout").onclick = () => {
    clearSession();
    window.location.reload();
  };
}

function paintLockFailure() {
  const sub = document.getElementById("ds-lock-sub");
  if (sub) {
    sub.textContent = "Authentication failed. Tap Unlock to try again.";
    sub.style.color = "#fda4af";
  }
}

function hideLockScreen() {
  const overlay = document.getElementById("ds-lock-screen");
  if (overlay) {
    overlay.classList.add("ds-lock-screen--exiting");
    setTimeout(() => overlay.remove(), 250);
  }
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
