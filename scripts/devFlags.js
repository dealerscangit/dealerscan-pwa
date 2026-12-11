// scripts/devFlags.js
// One switch for features that only the dev account gets until Brandon has
// verified them on his own phone. Everyone else keeps the shipped behavior.
//
// The role comes from the signed-in Google account (saved at sign-in from
// the backend's verifyToken), not from "View as", so viewing as a
// salesperson still tests the dev path.
//
// To roll a feature out to everyone later, make its check return true (or
// delete the check) — see DEV-AFFORDANCES.md, "Dev-only features".
import { getRole } from "./auth/session.js?v=79";

export function devFeaturesOn() {
  try {
    if (localStorage.getItem("ds.devfeatures") === "0") return false; // dev can switch them off to compare
    return getRole() === "dev";
  } catch {
    return false;
  }
}
