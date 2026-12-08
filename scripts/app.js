// scripts/app.js
// Entry point. Orchestrates screen routing and shared state.

import {
  createCustomerFolder,
  uploadPhoto,
  getCustomerHistory,
  getHomeOverview,
} from "./apiClient.js?v=78";
import {
  SALESPEOPLE,
  getCurrentSalesperson,
  setCurrentSalesperson,
  clearCurrentSalesperson,
  isSignedIn,
} from "./currentUser.js?v=78";
import { renderSigninPicker, renderSigninGoogle, attachSigninHandlers } from "./screens/signin.js?v=78";
import { isSignedIn as isAuthSignedIn } from "./auth/session.js?v=78";
import { needsBiometricUnlock, showLockScreenAndUnlock } from "./auth/lockScreen.js?v=78";
import { renderHome, attachHomeHandlers } from "./screens/home.js?v=78";
import { renderCustomer, attachCustomerHandlers } from "./screens/customer.js?v=78";
import { renderCamera, attachCameraHandlers } from "./screens/camera.js?v=78";
import { renderReview, attachReviewHandlers } from "./screens/review.js?v=78";
import { renderUpload, attachUploadHandlers } from "./screens/upload.js?v=78";
import { renderDone, attachDoneHandlers } from "./screens/done.js?v=78";
import { attachQuickMenuHandlers } from "./screens/quickMenu.js?v=78";
import { renderDashboard, attachDashboardHandlers } from "./screens/dashboard.js?v=78";
import { renderDevPanel, attachDevPanelHandlers } from "./screens/devPanel.js?v=78";
import { renderViewAs, attachViewAsHandlers } from "./screens/viewAs.js?v=78";
import { attachAnnouncementHandlers } from "./announcements.js?v=78";
import { loadRegistry } from "./roles.js?v=78";
import {
  renderSettings,
  attachSettingsHandlers,
  applySettingsOnBoot,
} from "./screens/settings.js?v=78";
import "./errorReporter.js?v=78"; // side-effect: installs global window error handlers
import { checkBackendVersion } from "./versionCheck.js?v=78";
import { processQueue, count as queueCount } from "./offlineQueue.js?v=78";
import { getOrFetch, invalidateAll as invalidateDataCache } from "./dataCache.js?v=78";
// Note: getHomeOverview and getCurrentSalesperson are imported above via
// other import statements; do not re-import here or we get duplicate-
// identifier syntax errors and the whole module fails to load (blank screen).

// Apply saved accent + behavior settings before any screen renders so the
// initial paint uses the user's chosen accent color (no flash of default blue).
applySettingsOnBoot();

// ───────────────────────────────────────────────────────────
// Shared session state
// Lives only in memory; cleared on full page reload.
// Persists across screen transitions within a single "scan session."
// ───────────────────────────────────────────────────────────
export const session = {
  // Customer info populated on screen 3, used by 4/5/6/7
  customerName: null,
  isNewCustomer: false,
  folderId: null, // populated lazily after first upload attempt

  // Photos populated by camera (or stub) on screen 4
  // Each entry: { id, dataUrl, filename, status: 'pending'|'active'|'success'|'failed' }
  photos: [],

  reset() {
    this.customerName = null;
    this.isNewCustomer = false;
    this.folderId = null;
    this.photos = [];
  },
};

// Debug helpers — gated behind localStorage.ds.debug flag so they don't
// clutter the global namespace in production. To enable on a phone:
//   1. Open Safari, visit https://dealerscan.live
//   2. Use the share menu → Add to Home Screen (or just stay in Safari)
//   3. In Safari's URL bar enter: javascript:localStorage.setItem('ds.debug','1');location.reload()
//   4. Reload the PWA, then connect Mac Safari → Develop → [iPhone] → console
if (localStorage.getItem("ds.debug") === "1") {
  window.DS = {
    api: { createCustomerFolder, uploadPhoto, getCustomerHistory },
    user: { SALESPEOPLE, getCurrentSalesperson, setCurrentSalesperson, clearCurrentSalesperson, isSignedIn },
    session,
    go: (screen) => showScreen(screen),
  };
  console.log("[DealerScan PWA] booted. Signed in as:", getCurrentSalesperson() || "(none)");
}

// Clear any cached responses from the previous session at boot. Specifically
// guards against stale error states (e.g. yesterday's permission errors got
// cached as empty data). One-time cost, no perf impact.
invalidateDataCache();

// Parallel prefetch — kick off all the slow API calls AT ONCE rather
// than letting each screen wait for its own. By the time the user lands
// on home or opens the dev panel, the data is already in the cache.
//
// Apps Script has a ~1.5s cold-start floor per request, so running 3
// requests in parallel saves ~3s of total wait time vs sequential.
setTimeout(() => {
  const sp = getCurrentSalesperson();
  // All three fire simultaneously; we don't await them. Each populates
  // its own cache so screens can paint instantly when navigated to.
  if (sp) {
    getOrFetch(`homeOverview:${sp}`, () => getHomeOverview(sp))
      .catch((err) => console.warn("[app] home prefetch failed:", err));
  }
  loadRegistry().catch((err) => console.warn("[app] loadRegistry failed:", err));
  checkBackendVersion();
}, 100);

// Process the offline queue on boot (delayed so it doesn't compete with
// first-paint) and again whenever the network comes back online. The
// queue is a no-op when empty so this is cheap.
async function drainQueue() {
  try {
    const c = await queueCount();
    if (c === 0) return;
    console.log(`[app] draining offline queue: ${c} items`);

    // While draining, update the status strip label to show progress.
    // The label format is "Syncing N of M" where N is the in-flight item.
    let processed = 0;
    const total = c;
    const result = await processQueue((progress) => {
      // onProgress fires for each item's stages: starting, uploading, done.
      // We only update the label on "starting" so the count is the
      // index of the item currently in flight. (Scans added mid-pass are
      // picked up by the same pass, so total can grow.)
      if (progress.stage === "starting") {
        processed++;
        const label = document.getElementById("status-label");
        if (label) label.textContent = `Syncing ${processed} of ${Math.max(total, processed)}`;
      }
    });
    if (result.skipped) return; // another pass is running and will handle it

    console.log("[app] queue drain result:", result);

    // If we successfully uploaded any, refresh the home overview so the
    // counts and timeline reflect what just synced.
    if (result.uploaded > 0) {
      const { renderHome } = await import("./screens/home.js?v=78");
      if (typeof renderHome === "function") renderHome();
      // Also show a toast so user sees the drain success
      const { showToast } = await import("./swipeActions.js?v=78");
      if (typeof showToast === "function") {
        const word = result.uploaded === 1 ? "scan" : "scans";
        showToast(`Synced ${result.uploaded} ${word}`);
      }
    }
  } catch (err) {
    console.warn("[app] queue drain failed:", err);
  }
}
// Initial drain after boot settle
setTimeout(drainQueue, 2500);
// Drain on reconnect — fires when offline -> online
window.addEventListener("online", () => {
  console.log("[app] back online — draining queue");
  drainQueue();
});
// Drain right after a scan is saved (fired by the upload screen).
window.addEventListener("dealerscan:drain", () => drainQueue());
// Drain when the app comes back to the foreground. iOS suspends the PWA
// when you switch apps or lock the phone, which interrupts uploads; this
// resumes them as soon as the app is open again.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") drainQueue();
});

// ───────────────────────────────────────────────────────────
// Legacy bridge: sync the old localStorage.ds.salesperson key from
// the auth session's verified name. Lets existing code that uses
// getCurrentSalesperson() keep working alongside the new auth system.
// ───────────────────────────────────────────────────────────
function syncLegacyFromAuth() {
  try {
    // Read the auth session's name directly from storage. Persistent mode
    // mirrors to localStorage; otherwise sessionStorage has it. We try
    // localStorage first to match the read order in session.js.
    const name =
      localStorage.getItem("ds.auth.name") ||
      sessionStorage.getItem("ds.auth.name") ||
      "";

    if (name && name.trim()) {
      const existing = localStorage.getItem("ds.salesperson");
      if (existing !== name) {
        localStorage.setItem("ds.salesperson", name);
        console.log("[legacy-sync] salesperson updated from auth:", existing, "->", name);
      }
    } else {
      console.warn("[legacy-sync] no auth name found in storage");
    }
  } catch (err) {
    console.warn("[legacy-sync] failed:", err);
  }
}

// ───────────────────────────────────────────────────────────
// Screen routing
// ───────────────────────────────────────────────────────────
const SCREEN_RENDERERS = {
  signin:   renderSigninGoogle,  // GIS button (was renderSigninPicker)
  home:     renderHome,
  customer: renderCustomer,
  camera:   renderCamera,
  review:   renderReview,
  upload:   renderUpload,
  done:     renderDone,
  dashboard: renderDashboard,
  "dev-panel": renderDevPanel,
  viewas:   renderViewAs,
  settings: renderSettings,
};

export function showScreen(id) {
  // If we're navigating AWAY from the camera, ensure its stream is stopped.
  // The camera module owns its own lifecycle but the universal router is the
  // only place that catches every exit path (back button, programmatic, etc).
  const camWasOpen = !document.querySelector('[data-screen="camera"]').hidden;
  if (camWasOpen && id !== "camera") {
    // Dynamic import to avoid a circular dep if camera ever imports app.js.
    // Keep the ?v= token identical to the static import above so the browser
    // resolves both to the SAME module instance (shared _stream/_session state).
    import("./screens/camera.js?v=78").then((mod) => {
      if (typeof mod._teardown === "function") mod._teardown();
    }).catch(() => {});
  }

  document.querySelectorAll("[data-screen]").forEach((el) => {
    el.hidden = el.dataset.screen !== id;
  });
  // Re-render the screen we're entering so it reflects current state.
  const renderer = SCREEN_RENDERERS[id];
  if (renderer) renderer();
  // Scroll back to top whenever we change screens.
  window.scrollTo(0, 0);
}

// ───────────────────────────────────────────────────────────
// Universal back-button wiring
// Any <button data-back="screenId"> sends us to that screen.
// ───────────────────────────────────────────────────────────
function attachBackButtons() {
  document.querySelectorAll("[data-back]").forEach((btn) => {
    btn.addEventListener("click", () => showScreen(btn.dataset.back));
  });
}

// ───────────────────────────────────────────────────────────
// DEV: visible Sign out button on the home screen.
// TODO: remove before public launch (see DEV-AFFORDANCES.md)
// ───────────────────────────────────────────────────────────
function attachSignoutButton() {
  const btn = document.getElementById("signout-btn");
  if (!btn) return;
  btn.addEventListener("click", () => {
    clearCurrentSalesperson();
    session.reset();
    location.reload();
  });
}

// ───────────────────────────────────────────────────────────
// Boot
// ───────────────────────────────────────────────────────────
window.addEventListener("DOMContentLoaded", () => {
  // One-time wiring (event listeners that don't change between renders)
  attachSigninHandlers(showScreen);
  attachHomeHandlers(showScreen, session);
  attachSettingsHandlers(showScreen, session);
  attachQuickMenuHandlers(showScreen, session);
  attachDashboardHandlers(showScreen, session);
  attachDevPanelHandlers(showScreen, session);
  attachViewAsHandlers(showScreen);
  attachAnnouncementHandlers();
  attachCustomerHandlers(showScreen, session);
  attachCameraHandlers(showScreen, session);
  attachReviewHandlers(showScreen, session);
  attachUploadHandlers(showScreen, session);
  attachDoneHandlers(showScreen, session);
  attachBackButtons();
  attachSignoutButton();

  // Route to initial screen
  // CRITICAL: sync the legacy localStorage salesperson key from the auth
  // session before any screen renders. Without this, after a Face ID
  // unlock the home screen reads whatever stale value was in
  // localStorage.ds.salesperson (often a previous test user) and looks
  // THAT up in the registry — leading to wrong role + wrong data.
  //
  // The signin path does this implicitly via setCurrentSalesperson()
  // inside handleCredential. The biometric-unlock path skips that
  // because no fresh sign-in happens; just session reveal.
  if (isAuthSignedIn()) {
    syncLegacyFromAuth();
  }

  // Boot routing with biometric gate.
  //
  // Three cases:
  //   A) We have a persistent session AND biometric is enrolled -> lock screen
  //      until user authenticates. On success: home. On fail: signin.
  //   B) We have a session but no biometric required -> straight to home
  //   C) No session -> sign-in screen
  //
  // Case A is the most common for daily use on a remembered iPad.
  if (needsBiometricUnlock()) {
    // Resolves only on a successful unlock (automatic or Unlock button).
    // A failed attempt keeps the lock screen up; "Use a different account"
    // reloads into sign-in.
    showLockScreenAndUnlock().then(() => {
      syncLegacyFromAuth();
      showScreen("home");
    });
  } else {
    showScreen(isAuthSignedIn() ? "home" : "signin");
  }
});
