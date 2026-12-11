// ============================================================
// DealerScan / Scan Docs — Apps Script
// Last updated: 2026-12-11 — piece-by-piece photo uploads (backend 1.18)
//
// CHANGES IN 1.18 (weak-signal uploads; only the dev account uses it yet):
//   1. NEW POST action `uploadChunk`. A phone on a weak signal sends a photo
//      as ~96 KB pieces instead of one big request that times out and starts
//      over. Pieces are held in CacheService (6 h) until all have arrived,
//      the whole photo is checked against the SHA-256 the phone sent, and
//      only then saved. Any order and repeats are fine; a photo is saved
//      complete or not at all.
//   2. uploadPhoto's save step moved into savePhoto_() so both paths share
//      the exact same naming, duplicate check and ScanLog update. uploadPhoto
//      behaves exactly as in 1.17.
//
// CHANGES IN 1.17:
//   1. relayGet reads the session from ?session= instead of ?sid=. Apps Script
//      reserves the query parameter name "sid", so requests using it never
//      reached the script. relayPut is unchanged (session is in the POST body).
//
// CHANGES IN 1.16 (license scan test):
//   1. NEW endpoints `relayPut` (POST) and `relayGet` (GET). A tiny mailbox
//      that passes license-scan TEST results from the phone test page
//      (dealerscan.live/scan-test.html) to the desktop test extension.
//      The phone ENCRYPTS everything before sending; the key lives only in
//      the QR code, so this script never sees readable data. Messages are
//      held in CacheService for 10 minutes max and deleted when read.
//      Nothing is written to Drive, Sheets, or logs. Nothing else changed.
//
// CHANGES IN 1.15 (upload speed / offline-queue fix):
//   1. REMOVED Google Vision document detection from uploadPhoto. Every
//      photo was making a Vision API round trip before it returned. Files
//      are now named "Doc N.jpg". The VISION_API_KEY script property is no
//      longer read and can be deleted.
//   2. uploadPhoto accepts an optional `uploadId`. A retry with the same id
//      returns OK without saving a second copy (stops queue duplicates).
//   3. Naming + file creation run under a script lock so two photos
//      uploading at once can't both become "Doc 3".
//   4. ScanLog photo count + "Complete" status are updated in ONE write,
//      finding the row with a search instead of reading the whole sheet
//      twice. A failure here no longer fails the upload — the photo is
//      already safe in Drive, and returning ERROR made the PWA re-upload it.
//   Fully compatible with older PWA builds (uploadId is optional).
//
// CHANGES IN 1.14 REVISION (from the version Brandon found in the editor):
//   1. NEW endpoint `hideCustomer`   — remove a customer from a salesperson's
//      history sheet row. Does NOT touch Drive folders. Used by PWA's
//      swipe-to-remove gesture on the recent-customers list.
//   2. NEW endpoint `unhideCustomer` — re-add a customer to the front of
//      a salesperson's history row. Used by the swipe undo toast.
//   3. FIX createCustomerFolder: saveToHistory now runs on EVERY scan, not
//      just `isNew === "true"`. Salespeople expect their most-recent
//      customer to float to the top of the list — that didn't happen
//      before because returning customers (isNew=false) were skipped.
//      saveToHistory already de-dupes and bumps-to-front, so it's safe
//      to call unconditionally.
//
// EARLIER CHANGES (from old → 2026-04-30):
//   1. VISION_API_KEY moved to PropertiesService (no longer hardcoded)
//   2. Q-A: getDashConfig HTTP path now wraps return in json()
//   3. Q-B: logScanComplete no-op col-8 write removed
//   4. Q-C: archiveDailyFolders renamed to archiveAllFoldersDangerous
//
// ARCHITECTURE NOTE: This file does NOT yet implement the service-account
// proxy (Phase 4B). Drive operations still happen via direct sharing to
// salesperson Gmail accounts as in v3.9.
// ============================================================

// ────────── CONSTANTS ──────────
const PARENT_FOLDER_ID  = "1YOL2kFo4PG5UCDcjGH5Z62ak5mN4Jtuk";   // DealerScan Customers
const ARCHIVE_FOLDER_ID = "18XJxzHYfslcacGv8_drPU67GGTzDS3Xq";   // DealerScan Archive
const SYSTEM_FOLDER_ID  = "1Zb8LUDFD_MA5yD_T3d34kBgCigJj6a7B";   // DealerScan Data
const HISTORY_SHEET_ID  = "1TYpQ_P1j1ShEwPpmFVjMxPiZ84uZ5eSitTUSfR3Tmrs";  // Customer History & Logs

const HISTORY_SHEET_NAME = "CustomerHistory";
const MAX_HISTORY = 5;
const CONFIG_FILE_NAME = "_DealerScan_Config.json";
const LOG_FILE_NAME    = "_DealerScan_Log.json";
const EVENTS_FILE_NAME = "_DealerScan_Events.json";

function getHistorySpreadsheet() {
  return SpreadsheetApp.openById(HISTORY_SHEET_ID);
}

// ────────── WEB APP ENTRY POINTS ──────────
function doGet(e) {
  var action = e.parameter.action;
  if (!action) {
    return ContentService.createTextOutput(
      "DealerScan Backend\n\n" +
      "This is an API endpoint, not a webpage.\n" +
      "Use ?action=getVersion, ?action=getConfig, ?action=getOverview, etc.\n"
    );
  }
  if (action === "createFolder")    return createCustomerFolder(e);
  if (action === "uploadPhoto")     return uploadPhoto(e);
  if (action === "getHistory")      return getHistory(e);
  if (action === "getHomeOverview") return getHomeOverview(e);  // ← NEW (PWA home screen)
  if (action === "getTeamOverview") return getTeamOverview(e); // ← NEW (manager dashboard)
  if (action === "listAnnouncements") return listAnnouncements(e);
  if (action === "verifyToken") return verifyToken(e);
  if (action === "createAnnouncement") return createAnnouncement(e);
  if (action === "deleteAnnouncement") return deleteAnnouncement(e);
  if (action === "getRegistry")     return getRegistry(e);      // ← user registry read
  if (action === "updateUser")      return updateUser(e);       // ← add/edit user (dev only)
  if (action === "deleteUser")      return deleteUser(e);       // ← deactivate user (dev only)
  if (action === "hideCustomer")    return hideCustomer(e);     // ← NEW (PWA swipe-to-remove)
  if (action === "unhideCustomer")  return unhideCustomer(e);   // ← NEW (PWA swipe undo)
  if (action === "getVersion")      return getVersion(e);
  if (action === "relayGet")        return relayGet(e);        // ← 1.16 license scan test
  if (action === "getConfig")       return getDashConfigHttp(e);
  if (action === "saveConfig")      return saveDashConfig(e);
  if (action === "getFolders")      return getDashFolders(e);
  if (action === "listFolderFiles") return listFolderFiles(e);   // ← NEW (dev panel Drive browser)
  if (action === "getFileMeta")     return getFileMeta(e);       // ← NEW (file metadata)
  if (action === "readFileContent") return readFileContent(e);   // ← NEW (view text/json/image)
  if (action === "trashFile")       return trashFile(e);         // ← NEW (recoverable delete)
  if (action === "emptyDriveTrash") return emptyDriveTrash(e);   // ← NEW (PERMANENT — client gates with type-to-confirm)
  if (action === "listSystemFiles") return listSystemFiles(e);   // ← NEW (system JSON file editor)
  if (action === "readSystemFile")  return readSystemFile(e);    // ← NEW
  if (action === "getScanLog")      return getDashScanLog(e);
  if (action === "getEventLog")     return getDashEventLog(e);
  if (action === "getOverview")     return getDashOverview(e);
  if (action === "archiveFolder")   return archiveSingleFolder(e);
  if (action === "archiveAll")      return archiveAllOld(e);
  if (action === "logUpload")       return json(logUpload(JSON.parse(e.parameter.payload || "{}")));
  if (action === "logEvent")        return json(logDealerScanEvent(JSON.parse(e.parameter.payload || "{}")));
  if (action === "getEvents")       return getDealerScanEvents(e);
  if (action === "getStats")        return getDealerScanStats(e);
  // ── Phase 4B proxy endpoints (auth-gated) ──
  if (action === "authPing")          return authPing(e);
  if (action === "proxyListFolders")  return proxyListFolders(e);
  if (action === "proxyListFiles")    return proxyListFiles(e);
  if (action === "proxyReadFile")     return proxyReadFile(e);
  if (action === "proxyGetFile")      return proxyGetFile(e);
  if (action === "proxyFindFolder")   return proxyFindFolder(e);
  if (action === "proxyReadJsonFile") return proxyReadJsonFile(e);
  return ContentService.createTextOutput("Unknown action");
}

function doPost(e) {
  var action = e.parameter.action;
  var data = {};
  try {
    if (e.parameter.payload) { data = JSON.parse(e.parameter.payload); }
    else if (e.postData && e.postData.contents) {
      data = JSON.parse(e.postData.contents);
      if (!action && data.action) action = data.action;
    }
  } catch(err) {}
  if (action === "uploadPhoto") return uploadPhoto(e);
  if (action === "uploadChunk") return uploadChunk(e);   // ← 1.18 piece-by-piece uploads
  if (action === "relayPut")    return relayPut(data);   // ← 1.16 license scan test
  if (action === "logUpload")   return json(logUpload(data));
  if (action === "saveConfig")  return saveDashConfigPost(e);
  if (action === "writeSystemFile") return writeSystemFile(e);  // ← system JSON file editor
  if (action === "updateUser")  return updateUser(e);  // ← dev panel write
  if (action === "deleteUser")  return deleteUser(e);  // ← dev panel write
  if (action === "createAnnouncement") return createAnnouncement(e);
  if (action === "deleteAnnouncement") return deleteAnnouncement(e);
  return ContentService.createTextOutput("Unknown action");
}

// ────────── CONFIG ──────────
function getDashConfigHttp(e) {
  try { return json(getDashConfig()); }
  catch(err) { return jsonError(err); }
}

function getDashConfig() {
  var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
  var files = folder.getFilesByName(CONFIG_FILE_NAME);
  var config = { enabled: true, message: "", managers: [], itUsers: [], users: {} };
  if (files.hasNext()) {
    config = JSON.parse(files.next().getBlob().getDataAsString());
  }
  if (!config.managers) config.managers = [];
  if (!config.itUsers)  config.itUsers  = [];
  if (!config.users)    config.users    = {};
  var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
  var folders = pf.getFolders();
  while (folders.hasNext()) {
    var name = folders.next().getName();
    if (name.indexOf("_") === 0) continue;
    var parts = name.split("--");
    if (parts.length >= 2) {
      var sp = parts[1].trim();
      if (sp && !config.users[sp]) config.users[sp] = { enabled: true };
    }
  }
  return config;
}

function saveDashConfig(e) {
  try {
    var config = JSON.parse(decodeURIComponent(e.parameter.config || "{}"));
    writeConfigToSystem(config);
    return json({ success: true });
  } catch(err) { return jsonError(err); }
}

function saveDashConfigPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    writeConfigToSystem(data.config);
    return json({ success: true });
  } catch(err) { return jsonError(err); }
}

function writeConfigToSystem(config) {
  var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
  var files = folder.getFilesByName(CONFIG_FILE_NAME);
  var content = JSON.stringify(config);
  if (files.hasNext()) { files.next().setContent(content); }
  else { folder.createFile(CONFIG_FILE_NAME, content, "application/json"); }
}

// ────────── DASHBOARD READ-ONLY ENDPOINTS ──────────
function getDashFolders(e) {
  try {
    var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
    var folders = pf.getFolders();
    var result = [];
    while (folders.hasNext()) {
      var f = folders.next();
      var name = f.getName();
      if (name.indexOf("_") === 0) continue;
      var fi = f.getFiles(), fc = 0;
      while (fi.hasNext()) { fi.next(); fc++; }
      result.push({ id: f.getId(), name: name, created: f.getDateCreated().toISOString(), fileCount: fc });
    }
    result.sort(function(a, b) { return new Date(b.created) - new Date(a.created); });
    return json({ folders: result });
  } catch(err) { return jsonError(err); }
}

function getDashScanLog(e) {
  try {
    var ss = getHistorySpreadsheet();
    var sheet = ss.getSheetByName("ScanLog");
    if (!sheet) return json({ entries: [] });
    var data = sheet.getDataRange().getValues();
    var entries = data.map(function(row) {
      return {
        salesperson: row[0] || "", customer: row[1] || "", folderId: row[2] || "",
        timestamp: row[3] ? new Date(row[3]).toISOString() : "",
        date: row[4] || "", timeStart: row[5] || "", timeEnd: row[6] || "",
        photoCount: row[7] || 0, duration: row[8] || "", status: row[9] || row[8] || ""
      };
    }).filter(function(r) { return r.salesperson; });
    return json({ entries: entries.reverse() });
  } catch(err) { return jsonError(err); }
}

function getDashEventLog(e) {
  try {
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var files = folder.getFilesByName(EVENTS_FILE_NAME);
    if (!files.hasNext()) return json({ events: [] });
    var log = JSON.parse(files.next().getBlob().getDataAsString());
    return json({ events: (log.events || []).reverse().slice(0, 200) });
  } catch(err) { return jsonError(err); }
}

function getDashOverview(e) {
  try {
    var today = new Date().toDateString();
    var ss = getHistorySpreadsheet();
    var sheet = ss.getSheetByName("ScanLog");
    var scansToday = 0, activeSP = {}, recentScans = [];
    if (sheet) {
      sheet.getDataRange().getValues().forEach(function(row) {
        if (!row[0]) return;
        if (typeof row[3] !== 'number') return;
        var ts = new Date(row[3]);
        if (ts.toDateString() === today) { scansToday++; activeSP[row[0]] = true; }
        recentScans.push({
          salesperson: row[0], customer: row[1],
          status: row[9] || row[8] || "",
          timestamp: ts.toISOString()
        });
      });
    }
    var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
    var fi = pf.getFolders(), folderCount = 0, foldersToday = 0;
    while (fi.hasNext()) {
      var f = fi.next();
      if (f.getName().indexOf("_") === 0) continue;
      folderCount++;
      if (f.getDateCreated().toDateString() === today) foldersToday++;
    }
    var sysfolder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var recentErrors = [], uploadsToday = 0;
    var evFiles = sysfolder.getFilesByName(EVENTS_FILE_NAME);
    if (evFiles.hasNext()) {
      var evLog = JSON.parse(evFiles.next().getBlob().getDataAsString());
      recentErrors = (evLog.events || []).filter(function(ev) {
        return ["uploadFailed", "injectFailed", "authFailed"].indexOf(ev.type) > -1;
      }).reverse().slice(0, 5);
    }
    var logFiles = sysfolder.getFilesByName(LOG_FILE_NAME);
    if (logFiles.hasNext()) {
      var log = JSON.parse(logFiles.next().getBlob().getDataAsString());
      (log.entries || []).forEach(function(entry) {
        if (new Date(entry.timestamp).toDateString() === today) uploadsToday++;
      });
    }
    return json({
      scansToday: scansToday, uploadsToday: uploadsToday,
      activeSalespeopleToday: Object.keys(activeSP).length,
      foldersInDrive: folderCount, foldersCreatedToday: foldersToday,
      recentErrors: recentErrors, recentScans: recentScans.reverse().slice(0, 10)
    });
  } catch(err) { return jsonError(err); }
}

function archiveSingleFolder(e) {
  try {
    var folderId = e.parameter.folderId;
    if (!folderId) return json({ success: false, error: "No folderId" });
    var f = DriveApp.getFolderById(folderId);
    var af = DriveApp.getFolderById(ARCHIVE_FOLDER_ID);
    var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
    af.addFolder(f); pf.removeFolder(f);
    return json({ success: true });
  } catch(err) { return jsonError(err); }
}

function archiveAllOld(e) {
  try { archiveFoldersOlderThanOneDay(); return json({ success: true }); }
  catch(err) { return jsonError(err); }
}

// ────────── DEV PANEL: DRIVE BROWSER (added 2026-05-30) ──────────
// Read + recoverable-mutate operations on customer folders/files, surfaced
// in the PWA dev panel. Permanent deletion (emptyDriveTrash) is included but
// the CLIENT gates it behind type-to-confirm; trashFile is recoverable
// (Drive trash holds 30 days). No sharing/permission mutation here by design.

// List the files inside one folder, with metadata. Read-only.
function listFolderFiles(e) {
  try {
    var folderId = e.parameter.folderId;
    if (!folderId) return json({ success: false, error: "No folderId" });
    var folder = DriveApp.getFolderById(folderId);
    var it = folder.getFiles();
    var files = [];
    while (it.hasNext()) {
      var f = it.next();
      files.push({
        id: f.getId(),
        name: f.getName(),
        mimeType: f.getMimeType(),
        size: f.getSize(),
        created: f.getDateCreated().toISOString(),
        updated: f.getLastUpdated().toISOString(),
        trashed: f.isTrashed()
      });
    }
    files.sort(function(a, b) { return new Date(b.created) - new Date(a.created); });
    return json({ success: true, folderId: folderId, folderName: folder.getName(), files: files });
  } catch(err) { return jsonError(err); }
}

// Metadata for a single file (no content). Read-only.
function getFileMeta(e) {
  try {
    var fileId = e.parameter.fileId;
    if (!fileId) return json({ success: false, error: "No fileId" });
    var f = DriveApp.getFileById(fileId);
    return json({
      success: true,
      id: f.getId(),
      name: f.getName(),
      mimeType: f.getMimeType(),
      size: f.getSize(),
      created: f.getDateCreated().toISOString(),
      updated: f.getLastUpdated().toISOString(),
      trashed: f.isTrashed(),
      owner: (f.getOwner() && f.getOwner().getEmail()) || ""
    });
  } catch(err) { return jsonError(err); }
}

// Return file content for viewable types. Text/JSON returned as a string;
// images returned base64 with a flag so the client can render them. Caps
// size to avoid returning huge blobs to a phone. Read-only.
function readFileContent(e) {
  try {
    var fileId = e.parameter.fileId;
    if (!fileId) return json({ success: false, error: "No fileId" });
    var f = DriveApp.getFileById(fileId);
    var mime = f.getMimeType();
    var size = f.getSize();
    var MAX = 5 * 1024 * 1024; // 5MB ceiling
    if (size > MAX) {
      return json({ success: false, error: "File too large to preview (" + size + " bytes)", mimeType: mime, size: size });
    }
    var blob = f.getBlob();
    var isImage = mime.indexOf("image/") === 0;
    var isText = mime.indexOf("text/") === 0 ||
                 mime === "application/json" ||
                 mime === "application/javascript";
    if (isImage) {
      return json({ success: true, kind: "image", mimeType: mime, size: size,
        base64: Utilities.base64Encode(blob.getBytes()) });
    }
    if (isText) {
      return json({ success: true, kind: "text", mimeType: mime, size: size,
        content: blob.getDataAsString() });
    }
    return json({ success: true, kind: "unsupported", mimeType: mime, size: size,
      note: "Preview not supported for this type; metadata only." });
  } catch(err) { return jsonError(err); }
}

// Recoverable delete: send a file to Drive trash (recoverable ~30 days).
function trashFile(e) {
  try {
    var fileId = e.parameter.fileId;
    if (!fileId) return json({ success: false, error: "No fileId" });
    var f = DriveApp.getFileById(fileId);
    var name = f.getName();
    f.setTrashed(true);
    return json({ success: true, id: fileId, name: name, trashed: true });
  } catch(err) { return jsonError(err); }
}

// PERMANENT delete: empty the script's Drive trash. Irreversible. The PWA
// client gates this behind a type-to-confirm dialog; the backend requires
// an explicit confirm=EMPTY parameter as a second guard so a stray call
// can't trigger it.
function emptyDriveTrash(e) {
  try {
    if (e.parameter.confirm !== "EMPTY") {
      return json({ success: false, error: "Missing confirm=EMPTY guard" });
    }
    DriveApp.emptyTrash();
    return json({ success: true, emptied: true });
  } catch(err) { return jsonError(err); }
}

// ────────── DEV PANEL: SYSTEM JSON FILE EDITOR (added 2026-05-30) ──────────
// Generic view/edit of the JSON config files in the system folder. SAVE is
// allowed only for files in SYSTEM_EDITABLE_FILES — the operational logs
// (Log, Events) are view-only because the running app writes to them and a
// form-save would race/clobber real data.
var SYSTEM_EDITABLE_FILES = [CONFIG_FILE_NAME, "_DealerScan_Users.json"];

function isEditableSystemFile_(name) {
  return SYSTEM_EDITABLE_FILES.indexOf(name) > -1;
}

// List the JSON files in the system folder with size + editability flag.
function listSystemFiles(e) {
  try {
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var it = folder.getFiles();
    var files = [];
    while (it.hasNext()) {
      var f = it.next();
      var name = f.getName();
      if (name.slice(-5).toLowerCase() !== ".json") continue;
      files.push({
        name: name,
        size: f.getSize(),
        updated: f.getLastUpdated().toISOString(),
        editable: isEditableSystemFile_(name)
      });
    }
    files.sort(function(a, b) { return a.name.localeCompare(b.name); });
    return json({ success: true, files: files });
  } catch(err) { return jsonError(err); }
}

// Read one system JSON file by name. Returns parsed content + editability.
function readSystemFile(e) {
  try {
    var name = e.parameter.name;
    if (!name) return json({ success: false, error: "No file name" });
    if (name.slice(-5).toLowerCase() !== ".json") {
      return json({ success: false, error: "Not a JSON file" });
    }
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var files = folder.getFilesByName(name);
    if (!files.hasNext()) return json({ success: false, error: "File not found: " + name });
    var raw = files.next().getBlob().getDataAsString();
    var parsed;
    try { parsed = JSON.parse(raw); }
    catch (pe) { return json({ success: false, error: "File is not valid JSON", raw: raw.slice(0, 2000) }); }
    return json({ success: true, name: name, json: parsed, editable: isEditableSystemFile_(name) });
  } catch(err) { return jsonError(err); }
}

// Write one system JSON file by name. POST body: { name, content }.
// Rejects non-editable files and invalid JSON before touching anything.
function writeSystemFile(e) {
  try {
    var data = {};
    if (e.postData && e.postData.contents) data = JSON.parse(e.postData.contents);
    var name = data.name;
    if (!name) return json({ success: false, error: "No file name" });
    if (!isEditableSystemFile_(name)) {
      return json({ success: false, error: "This file is view-only (operational log)." });
    }
    // content must be a JSON-serializable object/array, not a raw string blob
    if (typeof data.content === "undefined") {
      return json({ success: false, error: "No content" });
    }
    var serialized = JSON.stringify(data.content);
    // Round-trip parse as a final integrity guard before writing.
    JSON.parse(serialized);
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var files = folder.getFilesByName(name);
    if (files.hasNext()) { files.next().setContent(serialized); }
    else { folder.createFile(name, serialized, "application/json"); }
    return json({ success: true, name: name });
  } catch(err) { return jsonError(err); }
}

// ────────── JSON HELPERS ──────────
function json(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
function jsonError(err) {
  return ContentService.createTextOutput(JSON.stringify({ error: err.toString() })).setMimeType(ContentService.MimeType.JSON);
}

// ────────── CUSTOMER FOLDER + VISION DETECTION ──────────
function createCustomerFolder(e) {
  var customerName = decodeURIComponent(e.parameter.customerName || "").trim();
  var salesName = decodeURIComponent(e.parameter.salesName || "").trim();
  var today = new Date();
  var dateStamp = (today.getMonth() + 1) + "-" + today.getDate() + "-" + today.getFullYear();
  var folderName = customerName + " -- " + salesName + " -- " + dateStamp;
  var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
  var existing = pf.getFoldersByName(folderName);
  var folder = existing.hasNext() ? existing.next() : pf.createFolder(folderName);
  // FIX (2026-05-26): saveToHistory now runs on EVERY scan, not just isNew=true.
  // Returning customers (isNew=false from PWA) should still bump to the top of
  // history. saveToHistory already de-dupes and bumps-to-front, so unconditional
  // call is safe.
  saveToHistory(customerName, salesName);
  logScanStart(customerName, salesName, folder.getId());
  return ContentService.createTextOutput(folder.getId());
}

// ────────── PHOTO UPLOAD (1.15) ──────────
// Saves one photo into a customer folder as "Doc N.jpg".
//
// POST body (JSON, sent as text/plain):
//   { folderId, photoData, uploadId?, retry? }
//   - photoData: base64 JPEG, with or without a data: prefix
//   - uploadId:  unique id per photo, made by the PWA. Optional.
//   - retry:     true when this is a re-send from the offline queue.
//
// Duplicate protection: the PWA re-sends a photo whenever it didn't hear
// back (phone locked, app backgrounded, timeout), even if the first send
// actually landed. With an uploadId we remember what's been saved:
//   - CacheService for 6 hours (instant check), and
//   - the Drive file's description ("dealerscan-upload:<id>"), checked only
//     on retries, for queue drains that happen days later.
//
// Returns plain text "OK" on success (including "already saved"), or
// "ERROR: ..." if the photo was NOT saved and should be retried.
var UPLOAD_ID_CACHE_SEC = 21600;               // 6h, CacheService maximum
var UPLOAD_ID_DESC_PREFIX = "dealerscan-upload:";

function uploadPhoto(e) {
  try {
    var folderId = "", photoData = "", uploadId = "", isRetry = false;
    if (e.postData && e.postData.contents) {
      var p = JSON.parse(e.postData.contents);
      folderId = p.folderId || p.folderid || "";
      photoData = p.photodata || p.photoData || "";
      uploadId = cleanUploadId_(p.uploadId);
      isRetry = p.retry === true || p.retry === "true";
    }
    if (!folderId) return ContentService.createTextOutput("ERROR: no folderId");
    if (!photoData) return ContentService.createTextOutput("ERROR: no photoData");
    if (photoData.indexOf(",") > -1) photoData = photoData.split(",")[1];
    return ContentService.createTextOutput(savePhoto_(folderId, photoData, uploadId, isRetry));
  } catch(err) { return ContentService.createTextOutput("ERROR: " + err.toString()); }
}

function cleanUploadId_(v) {
  return String(v || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
}

// Save one photo (base64, no data: prefix) as the next "Doc N.jpg" in the
// folder. Returns "OK" (also when this uploadId was already saved); throws
// if it was NOT saved, so callers answer "ERROR: ..." and the phone retries.
function savePhoto_(folderId, photoData, uploadId, isRetry) {
  var cache = CacheService.getScriptCache();
  var cacheKey = uploadId ? "up_" + uploadId : null;
  if (cacheKey && cache.get(cacheKey)) return "OK";

  // Heavy work (decode + folder lookup) happens BEFORE taking the lock.
  var decoded = Utilities.base64Decode(photoData);
  var folder = DriveApp.getFolderById(folderId);

  // Lock covers only "pick a name + create the file" so two photos
  // landing at the same moment can't both become "Doc 3".
  var lock = LockService.getScriptLock();
  lock.waitLock(30000); // throws after 30s -> ERROR -> PWA retries later
  try {
    if (cacheKey && cache.get(cacheKey)) return "OK";

    var count = 0, taken = {}, files = folder.getFiles();
    while (files.hasNext()) {
      var f = files.next();
      count++;
      taken[f.getName()] = true;
      if (isRetry && uploadId && f.getDescription() === UPLOAD_ID_DESC_PREFIX + uploadId) {
        cache.put(cacheKey, f.getId(), UPLOAD_ID_CACHE_SEC);
        return "OK"; // already saved earlier
      }
    }
    var n = count + 1;
    while (taken["Doc " + n + ".jpg"]) n++;
    var file = folder.createFile(Utilities.newBlob(decoded, "image/jpeg", "Doc " + n + ".jpg"));
    if (uploadId) {
      try { file.setDescription(UPLOAD_ID_DESC_PREFIX + uploadId); } catch (descErr) {}
      cache.put(cacheKey, file.getId(), UPLOAD_ID_CACHE_SEC);
    }
  } finally {
    lock.releaseLock();
  }

  // The photo is safe in Drive at this point. Logging problems must NOT
  // turn into ERROR, or the PWA would upload the same photo again.
  try { recordPhotoUploaded_(folderId); }
  catch (logErr) { console.warn("ScanLog update failed for " + folderId + ": " + logErr); }
  return "OK";
}

// ────────── PIECE-BY-PIECE UPLOAD (1.18) ──────────
// POST body (JSON, text/plain):
//   { folderId, uploadId, total, sha, index, data, retry }
//   - data:  one piece of the photo's base64 (no data: prefix), <= 96 KB
//   - sha:   SHA-256 (hex) of the WHOLE base64 string, made by the phone
//   - index: 0..total-1 for a piece; -1 = "check" (send nothing, just ask
//            what's missing / finish if everything is here)
// Replies (plain text):
//   "OK"              whole photo checked and saved (or saved earlier)
//   "PART n/total"    piece stored, n pieces are here so far
//   "MISSING 2,5"     (check only) these pieces aren't here; send them again
//   "ERROR: ..."      not saved; the phone retries
var CHUNK_CACHE_SEC = 21600;     // 6h, CacheService maximum
var CHUNK_MAX_CHARS = 98304;     // 96 KB; CacheService values max out at 100 KB
var CHUNK_MAX_PIECES = 200;

function uploadChunk(e) {
  try {
    var p = JSON.parse((e.postData && e.postData.contents) || "{}");
    var folderId = String(p.folderId || "");
    var uploadId = cleanUploadId_(p.uploadId);
    var total = Number(p.total), index = Number(p.index);
    var sha = String(p.sha || "").toLowerCase();
    var isRetry = p.retry === true || p.retry === "true";
    if (!folderId) return ContentService.createTextOutput("ERROR: no folderId");
    if (!uploadId) return ContentService.createTextOutput("ERROR: no uploadId");
    if (!(total >= 1 && total <= CHUNK_MAX_PIECES) || Math.floor(total) !== total)
      return ContentService.createTextOutput("ERROR: bad total");
    if (!/^[0-9a-f]{64}$/.test(sha)) return ContentService.createTextOutput("ERROR: bad sha");
    if (!(index >= -1 && index < total) || Math.floor(index) !== index)
      return ContentService.createTextOutput("ERROR: bad index");

    var cache = CacheService.getScriptCache();
    if (cache.get("up_" + uploadId)) return ContentService.createTextOutput("OK");

    var prefix = "ch_" + uploadId + "_" + sha.slice(0, 12) + "_" + total + "_";
    if (index >= 0) {
      var data = String(p.data || "");
      if (!data) return ContentService.createTextOutput("ERROR: no data");
      if (data.length > CHUNK_MAX_CHARS) return ContentService.createTextOutput("ERROR: piece too big");
      cache.put(prefix + index, data, CHUNK_CACHE_SEC);
    }

    var keys = [];
    for (var i = 0; i < total; i++) keys.push(prefix + i);
    var got = cache.getAll(keys);
    var missing = [];
    for (var j = 0; j < total; j++) if (!got[keys[j]]) missing.push(j);
    if (missing.length) {
      return ContentService.createTextOutput(
        index >= 0 ? "PART " + (total - missing.length) + "/" + total : "MISSING " + missing.join(","));
    }

    var whole = "";
    for (var k = 0; k < total; k++) whole += got[keys[k]];
    if (sha256Hex_(whole) !== sha) {
      cache.removeAll(keys); // bad copy; the phone sends all pieces again
      return ContentService.createTextOutput("ERROR: checksum mismatch");
    }
    var result = savePhoto_(folderId, whole, uploadId, true);
    cache.removeAll(keys);
    return ContentService.createTextOutput(result);
  } catch(err) { return ContentService.createTextOutput("ERROR: " + err.toString()); }
}

function sha256Hex_(str) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8);
  var out = "";
  for (var i = 0; i < bytes.length; i++) {
    var b = (bytes[i] + 256) % 256;
    out += (b < 16 ? "0" : "") + b.toString(16);
  }
  return out;
}

// ────────── HISTORY SHEET HELPERS ──────────
function saveToHistory(customerName, salesName) {
  customerName = customerName.trim();
  salesName = salesName.trim().replace(/[^\x20-\x7E]/g, "");
  var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName(HISTORY_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(HISTORY_SHEET_NAME);
  var data = sheet.getDataRange().getValues(), salesRow = -1;
  for (var i = 0; i < data.length; i++) {
    if (data[i][0].toString().trim() === salesName) { salesRow = i; break; }
  }
  var customers = salesRow >= 0 ? data[salesRow].slice(1).filter(function(n) { return n !== ""; }) : [];
  customers = customers.filter(function(n) { return n !== customerName; });
  customers.unshift(customerName);
  if (customers.length > MAX_HISTORY) customers = customers.slice(0, MAX_HISTORY);
  if (salesRow >= 0) {
    for (var col = 1; col <= MAX_HISTORY; col++) {
      sheet.getRange(salesRow + 1, col + 1).setValue(customers[col - 1] || "");
    }
  } else {
    var nr = [salesName];
    for (var idx = 0; idx < MAX_HISTORY; idx++) nr.push(customers[idx] || "");
    sheet.appendRow(nr);
  }
}

function getHistory(e) {
  var salesName = decodeURIComponent(e.parameter.salesName || "").trim().replace(/[^\x20-\x7E]/g, "");
  var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName(HISTORY_SHEET_NAME);
  if (!sheet) return ContentService.createTextOutput("New Customer");
  var data = sheet.getDataRange().getValues();
  for (var i = 0; i < data.length; i++) {
    if (data[i][0].toString().trim() === salesName) {
      var c = data[i].slice(1).filter(function(n) { return n !== ""; });
      c.unshift("New Customer");
      return ContentService.createTextOutput(c.join("\n"));
    }
  }
  return ContentService.createTextOutput("New Customer");
}

// ────────── PWA: home screen overview (single round-trip) ──────────
// Returns everything the PWA's home screen needs in one call:
//   { today, week, total, timeline: [{ customer, timestamp, photoCount }, ...] }
// Reads ScanLog once, computes today/week/total counts and timeline entries
// (today's scans only, newest first) in a single pass.
//
// Why a dedicated endpoint instead of 3 separate calls:
//   1. One round-trip is faster on mobile (especially on weak LTE).
//   2. ScanLog can have thousands of rows; reading it once is cheaper than 3x.
//   3. Lets us trim the response to only what the home screen renders.
function getHomeOverview(e) {
  try {
    var salesName = decodeURIComponent(e.parameter.salesName || "").trim().replace(/[^\x20-\x7E]/g, "");
    var emptyResponse = {
      today: 0, week: 0, total: 0, timeline: [],
      dailyCounts: [0,0,0,0,0,0,0],
      weekTotalPhotos: 0,
      peakHour: null,
      topCustomers: []
    };
    if (!salesName) return json(emptyResponse);

    var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName("ScanLog");
    if (!sheet) return json(emptyResponse);
    var data = sheet.getDataRange().getValues();

    // Compute day boundaries server-side in script timezone
    var now = new Date();
    var startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var startOfWeek = startOfDay - 6 * 86400000; // last 7 days inclusive of today

    var today = 0, week = 0, total = 0;
    var weekTotalPhotos = 0;
    var todayScans = []; // for timeline
    // dailyCounts[0] = 6 days ago, [6] = today. Filled by relative-day index.
    var dailyCounts = [0,0,0,0,0,0,0];
    var hourBuckets = [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]; // 24 hours, week-wide
    var customerPhotoTotals = {}; // customer -> sum of photoCount over the week

    for (var i = 0; i < data.length; i++) {
      var row = data[i];
      var sp = (row[0] || "").toString().trim();
      if (sp !== salesName) continue;
      if (typeof row[3] !== "number") continue; // skip header / malformed

      total++;
      var ts = row[3];
      var photoCount = row[7] || 0;

      if (ts >= startOfWeek) {
        week++;
        weekTotalPhotos += photoCount;
        // Which day-of-week bucket (0-6)?
        var dayIndex = Math.floor((ts - startOfWeek) / 86400000);
        if (dayIndex >= 0 && dayIndex < 7) dailyCounts[dayIndex]++;
        // Hour bucket for peak-hour calc
        var hour = new Date(ts).getHours();
        if (hour >= 0 && hour < 24) hourBuckets[hour]++;
        // Customer photo totals
        var cust = row[1] || "";
        if (cust) customerPhotoTotals[cust] = (customerPhotoTotals[cust] || 0) + photoCount;
      }
      if (ts >= startOfDay) {
        today++;
        todayScans.push({
          customer: row[1] || "",
          timestamp: ts,
          folderId: row[2] || "",
          photoCount: photoCount,
        });
      }
    }

    // Timeline: dedup todays scans by customer (newest first), then filter
    // to ONLY customers present in CustomerHistory. This is the key fix —
    // ScanLog is the permanent event log, but CustomerHistory is the curated
    // active list. Manual deletes from CustomerHistory should hide the row
    // from the home timeline even if their ScanLog entries persist.
    //
    // Data sources by purpose:
    //   - Home timeline : ScanLog ENRICH-FILTERED by CustomerHistory
    //   - Counters      : ScanLog raw (every event counts)
    //   - Picker        : CustomerHistory only
    //   - Dashboard team: ScanLog raw (cross-team activity)
    var byCustomer = {};
    todayScans.forEach(function(s) {
      if (!byCustomer[s.customer] || s.timestamp > byCustomer[s.customer].timestamp) {
        byCustomer[s.customer] = s;
      }
    });

    // Read CustomerHistory for this salesperson — names only.
    // Track BOTH the active customer set AND whether a row exists for this
    // salesperson, so we can distinguish "new user with no row" (show all)
    // from "user cleared their history" (show nothing).
    var historySheet = ss.getSheetByName(HISTORY_SHEET_NAME);
    var activeCustomers = {};
    var spRowExists = false;
    if (historySheet) {
      var hdata = historySheet.getDataRange().getValues();
      for (var hi = 0; hi < hdata.length; hi++) {
        if (hdata[hi][0] && hdata[hi][0].toString().trim() === salesName) {
          spRowExists = true;
          for (var hc = 1; hc < hdata[hi].length; hc++) {
            var nm = (hdata[hi][hc] || "").toString().trim();
            if (nm) activeCustomers[nm.toLowerCase()] = true;
          }
          break;
        }
      }
    }

    var timeline = Object.keys(byCustomer).map(function(k) { return byCustomer[k]; });
    // If salesperson has a row in CustomerHistory (even empty), filter to
    // those names only. An empty row → empty timeline. If they have no row
    // at all (brand new user), fall through and show all of today's scans.
    if (spRowExists) {
      timeline = timeline.filter(function(s) {
        return activeCustomers[(s.customer || "").toLowerCase()] === true;
      });
    }
    timeline.sort(function(a, b) { return b.timestamp - a.timestamp; });
    timeline = timeline.slice(0, 8).map(function(s) {
      return {
        customer: s.customer,
        timestamp: new Date(s.timestamp).toISOString(),
        folderId: s.folderId,
        photoCount: s.photoCount,
      };
    });

    // Peak hour: which 0-23 bucket has the most scans this week
    var peakHour = null, peakCount = 0;
    for (var h = 0; h < 24; h++) {
      if (hourBuckets[h] > peakCount) { peakCount = hourBuckets[h]; peakHour = h; }
    }

    // Top customers this week by photo count, top 3
    var topCustomers = Object.keys(customerPhotoTotals)
      .map(function(k) { return { customer: k, photoCount: customerPhotoTotals[k] }; })
      .sort(function(a, b) { return b.photoCount - a.photoCount; })
      .slice(0, 3);

    return json({
      today: today,
      week: week,
      total: total,
      timeline: timeline,
      dailyCounts: dailyCounts,
      weekTotalPhotos: weekTotalPhotos,
      peakHour: peakHour,
      topCustomers: topCustomers,
    });
  } catch (err) {
    return jsonError(err);
  }
}

// ────────── NEW: hide/unhide customer from history ──────────
// Used by the PWA's swipe-to-remove gesture. Does NOT touch Drive folders —
// only edits the salesperson's recent-customers row in the CustomerHistory
// sheet. The Drive folder, its files, and the ScanLog row all stay intact.
//
// Idempotent: hiding a customer that isn't in the row is a no-op success.
// Idempotent: unhiding a customer that's already at the top is a no-op success.
function hideCustomer(e) {
  try {
    var salesName = decodeURIComponent(e.parameter.salesName || "").trim().replace(/[^\x20-\x7E]/g, "");
    var customerName = decodeURIComponent(e.parameter.customerName || "").trim();
    if (!salesName || !customerName) {
      return ContentService.createTextOutput("ERROR: missing salesName or customerName");
    }
    var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName(HISTORY_SHEET_NAME);
    if (!sheet) return ContentService.createTextOutput("OK"); // nothing to hide
    var data = sheet.getDataRange().getValues();
    for (var i = 0; i < data.length; i++) {
      if (data[i][0].toString().trim() === salesName) {
        var customers = data[i].slice(1).filter(function(n) { return n !== ""; });
        var filtered = customers.filter(function(n) { return n !== customerName; });
        // Rewrite the row with the customer removed (pad empties out to MAX_HISTORY)
        for (var col = 1; col <= MAX_HISTORY; col++) {
          sheet.getRange(i + 1, col + 1).setValue(filtered[col - 1] || "");
        }
        return ContentService.createTextOutput("OK");
      }
    }
    return ContentService.createTextOutput("OK"); // salesperson row didn't exist
  } catch(err) { return ContentService.createTextOutput("ERROR: " + err.toString()); }
}

// Re-add a customer to the front of a salesperson's history row.
// Reuses saveToHistory which already de-dupes and bumps-to-front.
function unhideCustomer(e) {
  try {
    var salesName = decodeURIComponent(e.parameter.salesName || "").trim().replace(/[^\x20-\x7E]/g, "");
    var customerName = decodeURIComponent(e.parameter.customerName || "").trim();
    if (!salesName || !customerName) {
      return ContentService.createTextOutput("ERROR: missing salesName or customerName");
    }
    saveToHistory(customerName, salesName);
    return ContentService.createTextOutput("OK");
  } catch(err) { return ContentService.createTextOutput("ERROR: " + err.toString()); }
}

function logScanStart(customerName, salesName, folderId) {
  var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName("ScanLog");
  if (!sheet) return;
  var now = new Date();
  sheet.appendRow([
    salesName, customerName, folderId, now.getTime(),
    (now.getMonth() + 1) + "-" + now.getDate() + "-" + now.getFullYear(),
    now.toLocaleTimeString(), "", "", "In Progress"
  ]);
}

// Bump the photo count on the newest ScanLog row for this folder and mark
// it Complete — one search + one read + one write, instead of reading the
// whole sheet twice. Short lock so two photos finishing together can't
// both read "1" and both write "2".
function recordPhotoUploaded_(folderId) {
  var sheet = getHistorySpreadsheet().getSheetByName("ScanLog");
  if (!sheet) return;
  var lastRow = sheet.getLastRow();
  if (lastRow < 1) return;
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var matches = sheet.getRange(1, 3, lastRow, 1)
      .createTextFinder(folderId).matchEntireCell(true).findAll();
    if (!matches.length) return;
    var row = matches[matches.length - 1].getRow();
    var vals = sheet.getRange(row, 4, 1, 5).getValues()[0]; // cols D..H
    var startedAt = typeof vals[0] === "number" ? vals[0] : new Date().getTime();
    var photoCount = (Number(vals[4]) || 0) + 1;
    var sec = Math.max(0, Math.floor((new Date().getTime() - startedAt) / 1000));
    sheet.getRange(row, 7, 1, 4).setValues([[
      new Date().toLocaleTimeString(),                    // G Time End
      photoCount,                                         // H Photo Count
      Math.floor(sec / 60) + "m " + (sec % 60) + "s",     // I Duration
      "Complete"                                          // J Status
    ]]);
  } finally {
    lock.releaseLock();
  }
}

// ────────── EVENT LOG ──────────
function logDealerScanEvent(data) {
  try {
    var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName("DealerScan Events");
    if (!sheet) {
      sheet = ss.insertSheet("DealerScan Events");
      sheet.appendRow(["Timestamp", "Type", "Salesperson", "Customer", "Folder", "Error", "Details"]);
      sheet.setFrozenRows(1);
      sheet.getRange("1:1").setFontWeight("bold");
      [140, 120, 100, 140, 200, 200, 200].forEach(function(w, i) { sheet.setColumnWidth(i + 1, w); });
    }
    sheet.appendRow([
      new Date(), data.type || "unknown", data.salesperson || "", data.customer || "",
      data.folderName || "", data.error || "", JSON.stringify(data)
    ]);
    var rc = sheet.getLastRow();
    if (rc > 1001) sheet.deleteRows(2, rc - 1001);
    return { success: true };
  } catch(err) { return { success: false, error: err.toString() }; }
}

function getDealerScanEvents(e) {
  try {
    var limit = parseInt(e.parameter.limit || "50"), type = e.parameter.type || "";
    var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName("DealerScan Events");
    if (!sheet) return json({ events: [] });
    var data = sheet.getDataRange().getValues();
    if (data.length <= 1) return json({ events: [] });
    var events = data.slice(1).reverse()
      .filter(function(r) { return !type || r[1] === type; })
      .slice(0, limit)
      .map(function(r) {
        return {
          timestamp: r[0] ? new Date(r[0]).toISOString() : "",
          type: r[1], salesperson: r[2], customer: r[3],
          folderName: r[4], error: r[5]
        };
      });
    return json({ events: events });
  } catch(err) { return jsonError(err); }
}

function getDealerScanStats(e) {
  try {
    var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName("DealerScan Events");
    if (!sheet) return json({});
    var data = sheet.getDataRange().getValues();
    if (data.length <= 1) return json({});
    var rows = data.slice(1), today = new Date().toDateString();
    var stats = { totalEvents: rows.length, byType: {}, bySalesperson: {}, todayCount: 0, errorCount: 0, lastEvent: null };
    rows.forEach(function(r) {
      var t = r[1] || "unknown", sp = r[2] || "Unknown", ts = r[0] ? new Date(r[0]) : null;
      stats.byType[t] = (stats.byType[t] || 0) + 1;
      stats.bySalesperson[sp] = (stats.bySalesperson[sp] || 0) + 1;
      if (ts && ts.toDateString() === today) stats.todayCount++;
      if (["uploadFailed", "injectFailed", "authFailed"].indexOf(t) > -1) stats.errorCount++;
    });
    var last = rows[rows.length - 1];
    if (last) stats.lastEvent = {
      type: last[1], salesperson: last[2],
      timestamp: last[0] ? new Date(last[0]).toISOString() : ""
    };
    return json(stats);
  } catch(err) { return jsonError(err); }
}

function getVersion(e) { return ContentService.createTextOutput("1.18"); }

// ────────── LICENSE SCAN TEST RELAY (1.16) ──────────
// A short-lived mailbox between the phone test page and the desktop test
// extension. Payloads are AES-GCM ciphertext made on the phone; the key is
// only in the QR code (URL #fragment), never sent here. Each message lives
// at most RELAY_TTL_SEC and is deleted as soon as the desktop reads it.
var RELAY_TTL_SEC = 600;
var RELAY_SID_RE = /^[A-Za-z0-9_-]{16,64}$/;
var RELAY_B64_RE = /^[A-Za-z0-9_-]+$/;

function relayPut(data) {
  try {
    var sid = String((data && data.sid) || "");
    var n = parseInt(data && data.n, 10);
    var iv = String((data && data.iv) || "");
    var ct = String((data && data.ct) || "");
    if (!RELAY_SID_RE.test(sid)) return json({ ok: false, error: "bad_sid" });
    if (!(n >= 1 && n <= 50)) return json({ ok: false, error: "bad_n" });
    if (!RELAY_B64_RE.test(iv) || iv.length > 64) return json({ ok: false, error: "bad_iv" });
    if (!RELAY_B64_RE.test(ct) || ct.length > 90000) return json({ ok: false, error: "bad_ct" });
    CacheService.getScriptCache().put("relay_" + sid + "_" + n, JSON.stringify({ iv: iv, ct: ct }), RELAY_TTL_SEC);
    return json({ ok: true });
  } catch (err) { return json({ ok: false, error: "relay_put_failed" }); }
}

function relayGet(e) {
  try {
    var sid = String((e.parameter && e.parameter.session) || ""); // NOT "sid": reserved by Apps Script
    var n = parseInt(e.parameter && e.parameter.n, 10);
    if (!RELAY_SID_RE.test(sid) || !(n >= 1 && n <= 50)) return json({ ok: false, error: "bad_request" });
    var cache = CacheService.getScriptCache();
    var key = "relay_" + sid + "_" + n;
    var raw = cache.get(key);
    if (!raw) return json({ ok: true, found: false });
    cache.remove(key);
    var msg = JSON.parse(raw);
    return json({ ok: true, found: true, iv: msg.iv, ct: msg.ct });
  } catch (err) { return json({ ok: false, error: "relay_get_failed" }); }
}

// ────────── UPLOAD LOG ──────────
function logUpload(data) {
  var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
  var files = folder.getFilesByName(LOG_FILE_NAME);
  var log = { entries: [] }, file = null;
  if (files.hasNext()) { file = files.next(); log = JSON.parse(file.getBlob().getDataAsString()); }
  log.entries = log.entries || [];
  log.entries.push({
    id: data.id || new Date().getTime().toString(36),
    timestamp: data.timestamp || new Date().toISOString(),
    salesperson: data.salesperson || "Unknown",
    customer: data.customer || "",
    folderName: data.folderName || "",
    folderId: data.folderId || "",
    fileCount: data.fileCount || 0
  });
  if (log.entries.length > 200) log.entries = log.entries.slice(-200);
  var content = JSON.stringify(log);
  if (file) { file.setContent(content); }
  else { folder.createFile(LOG_FILE_NAME, content, "application/json"); }
  return { success: true };
}

// ────────── ARCHIVE / CLEANUP ──────────
function archiveAllFoldersDangerous() {
  var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
  var af = DriveApp.getFolderById(ARCHIVE_FOLDER_ID);
  var folders = pf.getFolders();
  while (folders.hasNext()) {
    var f = folders.next();
    if (!f.getFiles().hasNext()) { f.setTrashed(true); }
    else { af.addFolder(f); pf.removeFolder(f); }
  }
}

function purgeOldArchives() {
  var af = DriveApp.getFolderById(ARCHIVE_FOLDER_ID);
  var folders = af.getFolders();
  var cut = new Date(); cut.setDate(cut.getDate() - 30);
  while (folders.hasNext()) {
    var f = folders.next();
    if (f.getDateCreated() < cut) f.setTrashed(true);
  }
  DriveApp.emptyTrash();
}

function archiveFoldersOlderThanOneDay() {
  var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
  var af = DriveApp.getFolderById(ARCHIVE_FOLDER_ID);
  var cut = new Date(); cut.setDate(cut.getDate() - 1); cut.setHours(0, 0, 0, 0);
  var folders = pf.getFolders(), archived = 0, skipped = 0;
  while (folders.hasNext()) {
    var f = folders.next(), name = f.getName();
    if (name.indexOf("_") === 0) continue;
    if (f.getDateCreated() < cut) {
      if (f.getFiles().hasNext()) { af.addFolder(f); pf.removeFolder(f); Logger.log("Archived: " + name); }
      else { f.setTrashed(true); Logger.log("Trashed: " + name); }
      archived++;
    } else { skipped++; }
  }
  Logger.log("Done — archived:" + archived + ", skipped:" + skipped);
}

function setupArchiveTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "archiveFoldersOlderThanOneDay") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("archiveFoldersOlderThanOneDay").timeBased().everyDays(1).atHour(0).create();
  Logger.log("Archive trigger set");
}

function runArchiveNow() { archiveFoldersOlderThanOneDay(); }

// ────────── DASHBOARD SHEET BUILDER ──────────
function setupDashboard() {
  var ss = getHistorySpreadsheet();
  var ex = ss.getSheetByName("📊 Dashboard"); if (ex) ss.deleteSheet(ex);
  var dash = ss.insertSheet("📊 Dashboard"), scan = ss.getSheetByName("ScanLog");
  function hdr(r, l, bg) {
    r.setValue(l).setFontWeight("bold").setFontSize(11)
     .setBackground(bg || "#1a3a6b").setFontColor("#ffffff").setHorizontalAlignment("center");
  }
  function sub(r, l) {
    r.setValue(l).setFontWeight("bold").setFontSize(10)
     .setBackground("#e8edf5").setFontColor("#1a3a6b");
  }
  var data = scan ? scan.getDataRange().getValues() : [], today = new Date(); today.setHours(0, 0, 0, 0);
  var todayRows = [], allRows = [], spMap = {}, hourMap = {}, durSecs = [];
  data.forEach(function(row) {
    var sp = row[0] || "Unknown", ts = row[3] ? new Date(row[3]) : null;
    var dm = String(row[8]).match(/(\d+)m\s*(\d+)s/);
    if (dm) durSecs.push(parseInt(dm[1]) * 60 + parseInt(dm[2]));
    allRows.push(row); spMap[sp] = (spMap[sp] || 0) + 1;
    if (ts) {
      var rd = new Date(ts); rd.setHours(0, 0, 0, 0);
      if (rd.getTime() === today.getTime()) todayRows.push(row);
      hourMap[ts.getHours()] = (hourMap[ts.getHours()] || 0) + 1;
    }
  });
  var avgSec = durSecs.length > 0 ? Math.round(durSecs.reduce(function(a, b) { return a + b; }, 0) / durSecs.length) : 0;
  var avgStr = Math.floor(avgSec / 60) + "m " + (avgSec % 60) + "s";
  var ph = 0, pc = 0;
  Object.keys(hourMap).forEach(function(h) { if (hourMap[h] > pc) { pc = hourMap[h]; ph = parseInt(h); } });
  var ps = ph === 0 ? "12am" : ph < 12 ? ph + "am" : ph === 12 ? "12pm" : (ph - 12) + "pm";
  [160, 120, 120, 120, 40, 160, 120].forEach(function(w, i) { dash.setColumnWidth(i + 1, w); });

  dash.getRange("A1:D1").merge(); hdr(dash.getRange("A1"), "📊 DealerScan — ScanLog Dashboard", "#112f63");
  dash.getRange("A1").setFontSize(14).setHorizontalAlignment("left");
  dash.getRange("E1:G1").merge().setValue("Updated: " + new Date().toLocaleString())
      .setFontSize(9).setFontColor("#888888").setHorizontalAlignment("right");
  dash.getRange("A2:G2").merge().setValue("").setBackground("#e8edf5");
  dash.getRange("A3:D3").merge(); hdr(dash.getRange("A3"), "TODAY'S SUMMARY", "#1a5296");
  sub(dash.getRange("A4"), "Metric"); sub(dash.getRange("B4"), "Value");
  [
    ["Scans Today", todayRows.length],
    ["Active Salespeople", (function() { var s = {}; todayRows.forEach(function(r) { s[r[0]] = 1; }); return Object.keys(s).length; })()],
    ["Avg Scan Duration", avgStr],
    ["Peak Hour", ps + " (" + pc + " scans)"],
    ["Total All Time", allRows.length]
  ].forEach(function(r, i) {
    dash.getRange(5 + i, 1).setValue(r[0]).setFontSize(10);
    dash.getRange(5 + i, 2).setValue(r[1]).setFontSize(10).setFontWeight("bold").setFontColor("#1a5296");
  });
  dash.getRange("F3:G3").merge(); hdr(dash.getRange("F3"), "BY SALESPERSON", "#1a5296");
  sub(dash.getRange("F4"), "Name"); sub(dash.getRange("G4"), "Total Scans");
  Object.entries(spMap).sort(function(a, b) { return b[1] - a[1]; })
    .forEach(function(e, i) {
      dash.getRange(5 + i, 6).setValue(e[0]).setFontSize(10);
      dash.getRange(5 + i, 7).setValue(e[1]).setFontSize(10).setFontWeight("bold").setFontColor("#1a5296");
    });
  var hs = 11; dash.getRange("A" + hs + ":D" + hs).merge();
  hdr(dash.getRange("A" + hs), "HOURLY BREAKDOWN (ALL TIME)", "#1a5296");
  sub(dash.getRange("A" + (hs + 1)), "Hour");
  sub(dash.getRange("B" + (hs + 1)), "Scans");
  sub(dash.getRange("C" + (hs + 1)), "Bar");

  var mx = Math.max.apply(null, Object.values(hourMap).concat([1]));
  for (var h = 7; h <= 19; h++) {
    var cnt = hourMap[h] || 0;
    var lbl = h < 12 ? h + "am" : h === 12 ? "12pm" : (h - 12) + "pm";
    var hr = hs + 2 + (h - 7);
    dash.getRange(hr, 1).setValue(lbl).setFontSize(10);
    dash.getRange(hr, 2).setValue(cnt).setFontSize(10).setFontWeight("bold");
    dash.getRange(hr, 3).setValue("█".repeat(cnt > 0 ? Math.round((cnt / mx) * 20) : 0))
        .setFontColor(cnt === pc && cnt > 0 ? "#e94560" : "#1a7a4a").setFontSize(9);
  }
  var rs = hs + 16; dash.getRange("A" + rs + ":G" + rs).merge();
  hdr(dash.getRange("A" + rs), "RECENT 10 SCANS", "#1a5296");
  ["Salesperson", "Customer", "Folder ID", "Date", "Time", "Duration", "Status"]
    .forEach(function(h, i) { sub(dash.getRange(rs + 1, i + 1), h); });
  data.slice(-10).reverse().forEach(function(row, i) {
    var r = rs + 2 + i;
    [row[0], row[1], row[2], row[4], row[5], row[8], row[9] || row[8]]
      .forEach(function(v, j) {
        var cell = dash.getRange(r, j + 1).setValue(v).setFontSize(9);
        if (j === 6) cell.setFontColor(String(v).includes("Complete") ? "#1a7a4a" : "#e94560");
      });
  });
  dash.setFrozenRows(1); ss.setActiveSheet(dash); ss.moveActiveSheet(1);
  SpreadsheetApp.flush();
  Logger.log("Dashboard built");
}

function setupDashboardTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "setupDashboard") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("setupDashboard").timeBased().everyHours(1).create();
  Logger.log("Dashboard trigger set");
}

function testScanLog() { logScanStart("Test Customer", "Brandon", "testfolderid123"); }

// ────────── google.script.run WRAPPERS (used by HTML Dashboard) ──────────
function getDashOverviewData() {
  try {
    var today = new Date().toDateString();
    var ss = getHistorySpreadsheet();
    var sheet = ss.getSheetByName("ScanLog");
    var scansToday = 0, activeSP = {}, recentScans = [];
    if (sheet) {
      sheet.getDataRange().getValues().forEach(function(row) {
        if (!row[0]) return;
        if (typeof row[3] !== 'number') return;
        var ts = new Date(row[3]);
        if (ts.toDateString() === today) { scansToday++; activeSP[row[0]] = true; }
        recentScans.push({
          salesperson: row[0], customer: row[1],
          status: row[9] || row[8] || "",
          timestamp: ts.toISOString()
        });
      });
    }
    var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
    var fi = pf.getFolders(), folderCount = 0, foldersToday = 0;
    while (fi.hasNext()) {
      var f = fi.next();
      if (f.getName().indexOf("_") === 0) continue;
      folderCount++;
      if (f.getDateCreated().toDateString() === today) foldersToday++;
    }
    var sysfolder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var recentErrors = [], uploadsToday = 0;
    var evFiles = sysfolder.getFilesByName(EVENTS_FILE_NAME);
    if (evFiles.hasNext()) {
      var evLog = JSON.parse(evFiles.next().getBlob().getDataAsString());
      recentErrors = (evLog.events || []).filter(function(ev) {
        return ["uploadFailed", "injectFailed", "authFailed"].indexOf(ev.type) > -1;
      }).reverse().slice(0, 5);
    }
    var logFiles = sysfolder.getFilesByName(LOG_FILE_NAME);
    if (logFiles.hasNext()) {
      var log = JSON.parse(logFiles.next().getBlob().getDataAsString());
      (log.entries || []).forEach(function(e) {
        if (new Date(e.timestamp).toDateString() === today) uploadsToday++;
      });
    }
    return {
      scansToday: scansToday, uploadsToday: uploadsToday,
      activeSalespeopleToday: Object.keys(activeSP).length,
      foldersInDrive: folderCount, foldersCreatedToday: foldersToday,
      recentErrors: recentErrors, recentScans: recentScans.reverse().slice(0, 10)
    };
  } catch(err) {
    return {
      error: err.toString(),
      scansToday: 0, uploadsToday: 0, activeSalespeopleToday: 0,
      foldersInDrive: 0, foldersCreatedToday: 0,
      recentErrors: [], recentScans: []
    };
  }
}

function getDashFoldersData() {
  try {
    var pf = DriveApp.getFolderById(PARENT_FOLDER_ID), folders = pf.getFolders(), result = [];
    while (folders.hasNext()) {
      var f = folders.next(), name = f.getName();
      if (name.indexOf("_") === 0) continue;
      var fi = f.getFiles(), fc = 0;
      while (fi.hasNext()) { fi.next(); fc++; }
      result.push({ id: f.getId(), name: name, created: f.getDateCreated().toISOString(), fileCount: fc });
    }
    result.sort(function(a, b) { return new Date(b.created) - new Date(a.created); });
    return { folders: result };
  } catch(err) { return { folders: [], error: err.toString() }; }
}

function getDashScanLogData() {
  try {
    var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName("ScanLog");
    if (!sheet) return { entries: [] };
    var entries = sheet.getDataRange().getValues().map(function(row) {
      return {
        salesperson: row[0] || "", customer: row[1] || "", folderId: row[2] || "",
        timestamp: row[3] ? new Date(row[3]).toISOString() : "",
        date: row[4] || "", timeStart: row[5] || "", timeEnd: row[6] || "",
        photoCount: row[7] || 0, duration: row[8] || "", status: row[9] || row[8] || ""
      };
    }).filter(function(r) { return r.salesperson; });
    return { entries: entries.reverse() };
  } catch(err) { return { entries: [], error: err.toString() }; }
}

function getDashEventLogData() {
  try {
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID), files = folder.getFilesByName(EVENTS_FILE_NAME);
    if (!files.hasNext()) return { events: [] };
    var log = JSON.parse(files.next().getBlob().getDataAsString());
    return { events: (log.events || []).reverse().slice(0, 200) };
  } catch(err) { return { events: [], error: err.toString() }; }
}

function archiveAllOldFolders() {
  try { archiveFoldersOlderThanOneDay(); return { success: true }; }
  catch(err) { return { success: false, error: err.toString() }; }
}

function saveDashConfigFromClient(configJson) {
  try {
    var config = JSON.parse(configJson);
    writeConfigToSystem(config);
    return { success: true };
  } catch(err) { return { success: false, error: err.toString() }; }
}

function archiveSingleFolderById(folderId) {
  try {
    var f = DriveApp.getFolderById(folderId);
    var af = DriveApp.getFolderById(ARCHIVE_FOLDER_ID);
    var pf = DriveApp.getFolderById(PARENT_FOLDER_ID);
    af.addFolder(f); pf.removeFolder(f);
    return { success: true };
  } catch(err) { return { success: false, error: err.toString() }; }
}

// ────────── USER REGISTRY ──────────
function getDashUsers() {
  try {
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var files = folder.getFilesByName("_DealerScan_Users.json");
    if (!files.hasNext()) return {};
    return JSON.parse(files.next().getBlob().getDataAsString());
  } catch(err) { return {}; }
}

function removeUserFromRegistry(email) {
  try {
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    var files = folder.getFilesByName("_DealerScan_Users.json");
    if (!files.hasNext()) return { success: false, error: "No users file" };
    var file = files.next();
    var users = JSON.parse(file.getBlob().getDataAsString());
    delete users[email];
    file.setContent(JSON.stringify(users));
    return { success: true };
  } catch(err) { return { success: false, error: err.toString() }; }
}

function getDashConfigWithUsers() {
  var config = getDashConfig();
  var users = getDashUsers();
  Object.entries(users).forEach(function(entry) {
    var email = entry[0], user = entry[1];
    var name = user.name || email;
    if (!config.users[name]) config.users[name] = { enabled: true, email: email, lastSeen: user.lastSeen };
    else { config.users[name].email = email; config.users[name].lastSeen = user.lastSeen; }
  });
  config.registeredUsers = users;
  return config;
}

// ────────── END OF FILE ──────────


// ────────── PWA: User registry (added 2026-05-27) ──────────
// Reads / writes _DealerScan_Users.json in SYSTEM_FOLDER_ID. The registry
// defines who can sign in, what role they have, and what they can see.
//
// Roles + permissions are defined in the JSON itself (not hardcoded here)
// so we can edit them without code changes. See backend/_DealerScan_Users.sample.json
// in the PWA repo for the canonical shape.
//
// Security note: ALL of these endpoints will require role=dev verification
// once Google Sign-In ships. Today they're permissive but we expect to
// gate them behind verifyToken once auth is in.

var USERS_FILE_NAME = "_DealerScan_Users.json";

function _getUsersFile() {
  var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
  var files = folder.getFilesByName(USERS_FILE_NAME);
  return files.hasNext() ? files.next() : null;
}

var REGISTRY_CACHE_KEY = "ds_registry_v1";
var REGISTRY_CACHE_TTL_SEC = 300; // 5 min

function _readRegistry() {
  // Server-side cache via CacheService — eliminates the Drive file read on
  // every getRegistry call. TTL of 5 min means edits via updateUser are
  // visible within at most 5 min, but updateUser invalidates the cache
  // explicitly so changes are reflected immediately.
  var cache = CacheService.getScriptCache();
  var hit = cache.get(REGISTRY_CACHE_KEY);
  if (hit) {
    try { return JSON.parse(hit); } catch (e) { /* fall through to file read */ }
  }

  var file = _getUsersFile();
  if (!file) {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      roles: {
        dev:     { label: "Dev",         permissions: ["scan","viewOwnData","viewAllData","manageUsers","viewSystemEvents","managerActions"] },
        manager: { label: "Manager",     permissions: ["scan","viewOwnData","viewAllData","managerActions"] },
        sales:   { label: "Salesperson", permissions: ["scan","viewOwnData"] }
      },
      users: []
    };
  }
  try {
    var registry = JSON.parse(file.getBlob().getDataAsString());
    cache.put(REGISTRY_CACHE_KEY, JSON.stringify(registry), REGISTRY_CACHE_TTL_SEC);
    return registry;
  } catch (err) {
    return { version: 1, users: [], roles: {}, error: String(err) };
  }
}

function _writeRegistry(registry) {
  registry.updatedAt = new Date().toISOString();
  var json = JSON.stringify(registry, null, 2);
  var file = _getUsersFile();
  if (file) {
    file.setContent(json);
  } else {
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    folder.createFile(USERS_FILE_NAME, json, "application/json");
  }
  // Update cache with the new content so subsequent reads return fresh data
  // without re-hitting Drive. Also invalidate stale cached version.
  try {
    var cache = CacheService.getScriptCache();
    cache.put(REGISTRY_CACHE_KEY, JSON.stringify(registry), REGISTRY_CACHE_TTL_SEC);
  } catch (e) { /* cache update is best-effort */ }
  return registry;
}

function getRegistry(e) {
  try {
    return json(_readRegistry());
  } catch (err) {
    return jsonError(err);
  }
}

// Add or update a user. POST body should be { email, name, role, active }.
// Match key is email (case-insensitive).
function updateUser(e) {
  try {
    var payload = JSON.parse(e.parameter.payload || e.postData?.contents || "{}");
    if (!payload.email) return jsonError(new Error("email required"));

    var registry = _readRegistry();
    var email = payload.email.toLowerCase().trim();
    var idx = (registry.users || []).findIndex(function(u) {
      return (u.email || "").toLowerCase().trim() === email;
    });

    var record = {
      email: payload.email.trim(),
      name: (payload.name || "").trim(),
      role: payload.role || "sales",
      active: payload.active !== false  // default true
    };

    if (idx >= 0) {
      // Merge with existing (preserves any extra fields we might add later)
      registry.users[idx] = Object.assign({}, registry.users[idx], record);
    } else {
      if (!registry.users) registry.users = [];
      registry.users.push(record);
    }

    _writeRegistry(registry);
    return json({ ok: true, user: record });
  } catch (err) {
    return jsonError(err);
  }
}

// Soft-delete: sets active=false rather than removing. Preserves audit trail.
// Pass { email, hard: true } to fully remove (rarely needed).
function deleteUser(e) {
  try {
    var payload = JSON.parse(e.parameter.payload || e.postData?.contents || "{}");
    if (!payload.email) return jsonError(new Error("email required"));

    var registry = _readRegistry();
    var email = payload.email.toLowerCase().trim();

    if (payload.hard === true) {
      registry.users = (registry.users || []).filter(function(u) {
        return (u.email || "").toLowerCase().trim() !== email;
      });
    } else {
      var idx = (registry.users || []).findIndex(function(u) {
        return (u.email || "").toLowerCase().trim() === email;
      });
      if (idx >= 0) registry.users[idx].active = false;
    }

    _writeRegistry(registry);
    return json({ ok: true });
  } catch (err) {
    return jsonError(err);
  }
}

// ────────── Team overview (manager + dev) ──────────
// Aggregates ScanLog across ALL salespeople. Powers the manager/dev
// dashboard "Team" section. Returns:
//   - todayBySalesperson: [{ name, scans, lastScanAt }]
//   - recentScans: last 20 across team with salesperson stamps
//   - inactiveToday: list of registry users with 0 scans today
//   - teamTotalToday / teamTotalWeek
//   - searchableCustomers: dedupe of all customer names with their
//     salesperson + scan count (for cross-team search)
//
// Caller is expected to be role manager or dev. Endpoint does not
// enforce that today — once Sign-In + verifyToken ship we will gate it.
function getTeamOverview(e) {
  try {
    var ss = getHistorySpreadsheet(), sheet = ss.getSheetByName("ScanLog");
    if (!sheet) return json({ todayBySalesperson: [], recentScans: [], inactiveToday: [], teamTotalToday: 0, teamTotalWeek: 0, searchableCustomers: [] });

    // Read CustomerHistory into a per-salesperson active-customer map.
    // The team timeline filters by this map so manual sheet deletes
    // hide the row visually (same as getHomeOverview does for personal).
    // Searchable customers stays unfiltered — the deep "data bank" the
    // user mentioned for finding any customer ever scanned.
    var historySheet = ss.getSheetByName(HISTORY_SHEET_NAME);
    var activeBySp = {};       // salesperson name -> { customerLower: true }
    var spHasRow = {};         // salesperson name -> row EXISTS (even if empty)
    if (historySheet) {
      var hd = historySheet.getDataRange().getValues();
      for (var hi = 0; hi < hd.length; hi++) {
        var spName = (hd[hi][0] || "").toString().trim();
        if (!spName) continue;
        activeBySp[spName] = {};
        spHasRow[spName] = true;  // row exists for this salesperson
        for (var hc = 1; hc < hd[hi].length; hc++) {
          var nm = (hd[hi][hc] || "").toString().trim();
          if (nm) {
            activeBySp[spName][nm.toLowerCase()] = true;
          }
        }
      }
    }
    // Helper: is this scan visible for this salesperson's curated view?
    //
    // Case 1: salesperson has NO row in CustomerHistory sheet at all
    //         -> brand new user. Show everything from ScanLog so they
    //            don't see an empty timeline before their first save.
    //
    // Case 2: salesperson HAS a row but it's empty (all customer columns blank)
    //         -> they intentionally cleared their history. Show NOTHING for them.
    //
    // Case 3: salesperson has a row with N customers
    //         -> only show scans whose customer is in the row.
    function isVisibleForSp(sp, customer) {
      if (!spHasRow[sp]) return true;  // Case 1 — new user
      return activeBySp[sp] && activeBySp[sp][(customer || "").toLowerCase()] === true;
      // Note: when activeBySp[sp] is empty (Case 2), the lookup returns
      // undefined, so this returns false → row hidden. Correct.
    }

    var data = sheet.getDataRange().getValues();
    var now = new Date();
    var startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var startOfWeek = startOfDay - 6 * 86400000;

    var bySp = {};              // name -> { scans, lastScanAt, photoCount }
    var bySpWeek = {};          // name -> week scan count
    var customerIndex = {};     // customer -> { salesperson, scans, photoCount, lastSeenAt }
    var allScans = [];          // for recentScans sort

    for (var i = 0; i < data.length; i++) {
      var row = data[i];
      var sp = (row[0] || "").toString().trim();
      var customer = (row[1] || "").toString().trim();
      var ts = row[3];
      var photoCount = row[7] || 0;
      if (!sp || typeof ts !== "number") continue;

      // Today bucket — filtered by each salesperson's CustomerHistory.
      // Scans whose customer was deleted from history are excluded from
      // both the per-salesperson counts AND the team timeline.
      if (ts >= startOfDay && isVisibleForSp(sp, customer)) {
        if (!bySp[sp]) bySp[sp] = { scans: 0, lastScanAt: 0, photoCount: 0 };
        bySp[sp].scans++;
        bySp[sp].photoCount += photoCount;
        if (ts > bySp[sp].lastScanAt) bySp[sp].lastScanAt = ts;

        allScans.push({
          salesperson: sp,
          customer: customer,
          folderId: row[2] || "",
          timestamp: ts,
          photoCount: photoCount,
        });
      }

      // Week bucket (for team totals)
      if (ts >= startOfWeek) {
        bySpWeek[sp] = (bySpWeek[sp] || 0) + 1;
      }

      // Customer index (all time — for searching)
      if (customer) {
        if (!customerIndex[customer]) {
          customerIndex[customer] = { salesperson: sp, scans: 0, photoCount: 0, lastSeenAt: 0 };
        }
        customerIndex[customer].scans++;
        customerIndex[customer].photoCount += photoCount;
        if (ts > customerIndex[customer].lastSeenAt) {
          customerIndex[customer].lastSeenAt = ts;
          customerIndex[customer].salesperson = sp;
        }
      }
    }

    // Per-salesperson rollup
    var todayBySalesperson = Object.keys(bySp).map(function(name) {
      return {
        name: name,
        scans: bySp[name].scans,
        photoCount: bySp[name].photoCount,
        lastScanAt: new Date(bySp[name].lastScanAt).toISOString(),
      };
    });
    todayBySalesperson.sort(function(a, b) { return b.scans - a.scans; });

    // Team totals
    var teamTotalToday = 0;
    Object.keys(bySp).forEach(function(k) { teamTotalToday += bySp[k].scans; });
    var teamTotalWeek = 0;
    Object.keys(bySpWeek).forEach(function(k) { teamTotalWeek += bySpWeek[k]; });

    // Recent scans across team (last 20, newest first)
    allScans.sort(function(a, b) { return b.timestamp - a.timestamp; });
    var recentScans = allScans.slice(0, 20).map(function(s) {
      return {
        salesperson: s.salesperson,
        customer: s.customer,
        folderId: s.folderId,
        timestamp: new Date(s.timestamp).toISOString(),
        photoCount: s.photoCount,
      };
    });

    // Inactive today — registry users who haven't scanned. We read the
    // registry to know who's expected to be active. Anyone in the registry
    // with active=true and no scans today is "inactive."
    var inactiveToday = [];
    try {
      var reg = _readRegistry();
      (reg.users || []).forEach(function(u) {
        if (u.active === false) return;
        if (!bySp[u.name]) {
          inactiveToday.push({ name: u.name, role: u.role });
        }
      });
    } catch (regErr) {
      // If registry unavailable, just skip the inactive calc — non-fatal.
    }

    // Searchable customer index — array form so the client can search/filter
    var searchableCustomers = Object.keys(customerIndex).map(function(name) {
      return {
        name: name,
        salesperson: customerIndex[name].salesperson,
        scans: customerIndex[name].scans,
        photoCount: customerIndex[name].photoCount,
        lastSeenAt: new Date(customerIndex[name].lastSeenAt).toISOString(),
      };
    });
    searchableCustomers.sort(function(a, b) {
      return new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime();
    });

    return json({
      todayBySalesperson: todayBySalesperson,
      recentScans: recentScans,
      inactiveToday: inactiveToday,
      teamTotalToday: teamTotalToday,
      teamTotalWeek: teamTotalWeek,
      searchableCustomers: searchableCustomers,
    });
  } catch (err) {
    return jsonError(err);
  }
}


// ────────── PWA: Announcements (added 2026-05-27) ──────────
// Manager / dev users can broadcast a short banner message to either:
//   - everyone (audience.type === "all")
//   - a specific list of users (audience.type === "users", audience.emails)
//
// Announcements expire (default 24h) and are stored in a single JSON file
// in SYSTEM_FOLDER. Each call to listAnnouncements filters by salesperson
// name + email so users only see ones targeted at them or "all".
//
// File: _DealerScan_Announcements.json
// Shape: { items: [{ id, createdBy, createdByName, createdAt, body, audience, expiresAt }] }

var ANN_FILE_NAME = "_DealerScan_Announcements.json";
var ANN_DEFAULT_TTL_HOURS = 24;

function _getAnnFile() {
  var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
  var files = folder.getFilesByName(ANN_FILE_NAME);
  return files.hasNext() ? files.next() : null;
}

function _readAnn() {
  var file = _getAnnFile();
  if (!file) return { items: [] };
  try {
    var data = JSON.parse(file.getBlob().getDataAsString());
    if (!data.items) data.items = [];
    return data;
  } catch (err) {
    return { items: [], error: String(err) };
  }
}

function _writeAnn(data) {
  data.updatedAt = new Date().toISOString();
  var json = JSON.stringify(data, null, 2);
  var file = _getAnnFile();
  if (file) {
    file.setContent(json);
  } else {
    var folder = DriveApp.getFolderById(SYSTEM_FOLDER_ID);
    folder.createFile(ANN_FILE_NAME, json, "application/json");
  }
  return data;
}

// GET ?action=listAnnouncements&salesName=Brandon&email=brandonbusler@gmail.com
// Returns the announcements visible to the caller, expired ones already
// filtered out. Auto-prunes the file of expired items every read so it
// doesnt grow forever.
function listAnnouncements(e) {
  try {
    var salesName = decodeURIComponent(e.parameter.salesName || "").trim();
    var email = decodeURIComponent(e.parameter.email || "").trim().toLowerCase();
    var data = _readAnn();
    var now = Date.now();

    // Prune expired
    var fresh = (data.items || []).filter(function(a) {
      return !a.expiresAt || a.expiresAt > now;
    });
    if (fresh.length !== (data.items || []).length) {
      data.items = fresh;
      _writeAnn(data);
    }

    // Filter to ones visible to this caller
    var visible = fresh.filter(function(a) {
      if (!a.audience || a.audience.type === "all") return true;
      if (a.audience.type === "users") {
        var emails = (a.audience.emails || []).map(function(s){return (s||"").toLowerCase().trim();});
        var names  = (a.audience.names  || []).map(function(s){return (s||"").trim().toLowerCase();});
        if (email && emails.indexOf(email) >= 0) return true;
        if (salesName && names.indexOf(salesName.toLowerCase()) >= 0) return true;
        return false;
      }
      return false;
    });

    // Newest first
    visible.sort(function(a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    return json({ items: visible });
  } catch (err) {
    return jsonError(err);
  }
}

// POST ?action=createAnnouncement
// Body: { body, audience: { type, emails?, names? }, ttlHours?, createdBy, createdByName }
function createAnnouncement(e) {
  try {
    var payload = JSON.parse(e.parameter.payload || (e.postData && e.postData.contents) || "{}");
    if (!payload.body || !payload.body.trim()) return jsonError(new Error("body required"));

    var ttlHours = payload.ttlHours || ANN_DEFAULT_TTL_HOURS;
    var record = {
      id: "ann_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
      createdBy: payload.createdBy || "",
      createdByName: payload.createdByName || "",
      createdAt: Date.now(),
      body: payload.body.trim(),
      audience: payload.audience || { type: "all" },
      expiresAt: Date.now() + ttlHours * 3600 * 1000,
    };

    var data = _readAnn();
    if (!data.items) data.items = [];
    data.items.unshift(record);
    _writeAnn(data);
    return json({ ok: true, announcement: record });
  } catch (err) {
    return jsonError(err);
  }
}

// POST ?action=deleteAnnouncement  body: { id }
function deleteAnnouncement(e) {
  try {
    var payload = JSON.parse(e.parameter.payload || (e.postData && e.postData.contents) || "{}");
    if (!payload.id) return jsonError(new Error("id required"));
    var data = _readAnn();
    data.items = (data.items || []).filter(function(a) { return a.id !== payload.id; });
    _writeAnn(data);
    return json({ ok: true });
  } catch (err) {
    return jsonError(err);
  }
}


// ────────── Sign-In: token verification (added 2026-05-27) ──────────
// PWA passes a Google ID token (JWT from Google Identity Services) via
// ?token= query param OR Authorization: Bearer header. We validate it
// against Googles tokeninfo endpoint, then look up the email in the
// registry. If active + present, return the users profile so the PWA
// can paint the UI immediately without a second registry call.
//
// CACHE: validated tokens are cached for 5 min in CacheService keyed
// by token hash. This avoids hitting Googles tokeninfo on every API
// call (which would add ~300ms per request).
//
// USAGE FROM PWA (tomorrow):
//   GET ?action=verifyToken&token=eyJhbGc...
//   -> { ok: true, email, name, role, picture? }
//   or
//   -> { ok: false, error: "invalid_token" | "not_in_registry" | "inactive" }
//
// TOMORROW: also gate the OTHER protected actions by requiring a valid
// token in the same way. _requireAuth(e) helper below does this — but
// we are NOT wiring it into existing endpoints yet, since that would
// break the live app immediately. Wire it in as part of the Sign-In
// frontend ship.

var TOKEN_CACHE_TTL_SEC = 300; // 5 min
var PERSISTENT_SESSION_DAYS = 30; // "Save login" horizon

function verifyToken(e) {
  try {
    var token = (e.parameter.token || "").trim();
    // Did the client opt into "Save login" / persistent mode? When true,
    // we issue a long session horizon instead of the JWT's 1-hour expiry,
    // so the remembered session (and its Face ID quick-unlock) survives
    // past the underlying Google token's natural lifetime.
    var persistent = (e.parameter.persistent === "1" || e.parameter.persistent === "true");
    if (!token && e.headers) {
      // Try Authorization header (only available if Apps Script exposes it,
      // which it does NOT by default; this is for future compatibility)
      var auth = e.headers["Authorization"] || e.headers["authorization"] || "";
      if (auth.indexOf("Bearer ") === 0) token = auth.slice(7).trim();
    }
    if (!token) return json({ ok: false, error: "no_token" });

    // Check cache first — keyed by a short hash of the token so we dont
    // store full JWTs in cache (they can be ~1KB each)
    var cache = CacheService.getScriptCache();
    var cacheKey = "tok_" + Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_1, token
    ).map(function(b){return ((b<0?b+256:b)<16?"0":"")+(b<0?b+256:b).toString(16);}).join("").slice(0, 16);
    // Suffix with persistence mode so a token verified non-persistently
    // can't serve a cached long-session result to a persistent caller
    // (or vice versa).
    cacheKey = cacheKey + (persistent ? "_p" : "_s");
    var hit = cache.get(cacheKey);
    if (hit) {
      try { return json(JSON.parse(hit)); } catch (e2) { /* fall through */ }
    }

    // Validate with Google. tokeninfo returns 200 + JSON if token valid.
    var url = "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(token);
    var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) {
      return json({ ok: false, error: "invalid_token", googleStatus: resp.getResponseCode() });
    }
    var info = JSON.parse(resp.getContentText());
    var email = (info.email || "").toLowerCase().trim();
    if (!email) return json({ ok: false, error: "no_email_in_token" });
    if (info.email_verified !== true && info.email_verified !== "true") {
      return json({ ok: false, error: "email_not_verified" });
    }

    // Look up in registry
    var registry = _readRegistry();
    var user = (registry.users || []).find(function(u) {
      return (u.email || "").toLowerCase().trim() === email;
    });
    if (!user) return json({ ok: false, error: "not_in_registry", email: email });
    if (user.active === false) return json({ ok: false, error: "inactive", email: email });

    var jwtExpiresAt = info.exp ? parseInt(info.exp, 10) * 1000 : null;
    // tokenExpiresAt = when the underlying Google JWT goes stale (~1hr).
    // sessionExpiresAt = how long THIS app keeps the user signed in. For
    // persistent ("Save login") sign-ins that's a 30-day horizon; otherwise
    // it tracks the JWT. The client uses sessionExpiresAt for isSignedIn().
    var sessionExpiresAt = persistent
      ? Date.now() + PERSISTENT_SESSION_DAYS * 24 * 3600 * 1000
      : jwtExpiresAt;

    var result = {
      ok: true,
      email: user.email,
      name: user.name,
      role: user.role || "sales",
      picture: info.picture || null,
      tokenExpiresAt: jwtExpiresAt,
      sessionExpiresAt: sessionExpiresAt,
      persistent: persistent,
    };

    // Cache the success result so subsequent calls in 5 min skip tokeninfo
    try {
      cache.put(cacheKey, JSON.stringify(result), TOKEN_CACHE_TTL_SEC);
    } catch (e3) { /* cache is best-effort */ }

    return json(result);
  } catch (err) {
    return jsonError(err);
  }
}

// Helper: extract validated user from request. Returns the registry
// user record on success, throws on failure. NOT WIRED IN YET. Tomorrow
// well wrap protected endpoints (uploadPhoto, createCustomerFolder,
// updateUser, etc) with this check.
//
// Example future usage:
//   function uploadPhoto(e) {
//     var user = _requireAuth(e);  // throws 401 if not signed in
//     // ... existing logic, with user.email available
//   }
function _requireAuth(e) {
  var resp = verifyToken(e);
  // verifyToken returns a ContentService TextOutput; we need the raw object
  // For internal use, parse the response back. Cleaner: refactor verifyToken
  // to a _validateToken internal that returns the object, with verifyToken
  // as a thin HTTP wrapper. Doing that tomorrow.
  var content = resp.getContent();
  var data = JSON.parse(content);
  if (!data.ok) {
    throw new Error("auth_failed: " + (data.error || "unknown"));
  }
  return data;
}
