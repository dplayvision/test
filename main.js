import { PaddleOCR } from "@paddleocr/paddleocr-js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut, setPersistence, browserLocalPersistence } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, collection, doc, getDocs, setDoc, deleteDoc, serverTimestamp, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

(() => {
"use strict";

const DB_NAME = "scanChassisDB", DB_VERSION = 4, STORE = "fiches", WELDER_STORE = "welderSessions", WELDER_LEAVE_STORE = "welderLeaveDays";
const OPS = ["Empilage","Double empilage","Retour","Double retour","Soudage / Nettoyage ouvrants","Soudage / Nettoyage dormants"];
const DOOR_TYPES = ["Porte", "Porte SA", "Double porte", "Double porte SA"];
const DOOR_OPTIONS = ["Crémone Genuis", "Ferme-porte", "Gâche filante", "Gâche électrique", "Contacteur d'alarme"];
const DOOR_PROBLEMS = ["Forage charnière dormant", "Forage charnière ouvrant"];
const OCR_PLACEHOLDER = "Le texte reconnu apparaîtra ici.";

// Même projet Firebase que Mes paiements. La clé apiKey est une configuration web publique.
const firebaseConfig = {
  apiKey: "AIzaSyD8FfX9uljCWJi1fg3hE5poocXOCAH-H9A",
  authDomain: "mes-paiements-jeremy.firebaseapp.com",
  projectId: "mes-paiements-jeremy",
  storageBucket: "mes-paiements-jeremy.firebasestorage.app",
  messagingSenderId: "1085958529684",
  appId: "1:108595852968:web:99e5514798cf0b8f098a81"
};
const firebaseApp = initializeApp(firebaseConfig, "scan-chassis-sync");
const auth = getAuth(firebaseApp);
const cloudDB = getFirestore(firebaseApp);
let cloudUser = null;
let unsubscribeCloud = null;
let cloudStartedUid = null;
let automaticSyncTimer = null;
let automaticSyncRunning = false;
const CLOUD_APP_ID = "scan-chassis";
function cloudStatus(id, message, error = false) {
  const el = document.getElementById(id);
  if (el) { el.textContent = message; el.style.color = error ? "#b91c1c" : "#15803d"; }
}
function cloudRecordsRef() {
  if (!cloudUser) throw new Error("Connecte-toi d’abord avec Google.");
  return collection(cloudDB, "users", cloudUser.uid, "apps", CLOUD_APP_ID, "records");
}
function dataUrlToBlob(dataUrl) {
  const parts = dataUrl.split(","), mime = (parts[0].match(/:(.*?);/) || [,"image/jpeg"])[1];
  const raw = atob(parts[1]); const bytes = new Uint8Array(raw.length);
  for (let i=0;i<raw.length;i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], {type:mime});
}
async function compressPhotoForCloud(dataUrl) {
  if (!dataUrl || !dataUrl.startsWith("data:image/")) return null;
  const img = new Image(); img.src = dataUrl;
  await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=()=>reject(new Error("Photo illisible"));});
  const maxSide = 1100, scale = Math.min(1, maxSide / Math.max(img.naturalWidth,img.naturalHeight));
  const canvas = document.createElement("canvas"); canvas.width=Math.max(1,Math.round(img.naturalWidth*scale)); canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
  const ctx=canvas.getContext("2d"); ctx.drawImage(img,0,0,canvas.width,canvas.height);
  let quality=.68, result=canvas.toDataURL("image/jpeg",quality);
  while (result.length > 650000 && quality > .35) { quality-=.08; result=canvas.toDataURL("image/jpeg",quality); }
  if (result.length > 700000) throw new Error("Photo trop volumineuse pour Firestore même après compression. Exporte la sauvegarde JSON pour garder cette photo.");
  return result;
}
function localRecordId(record) {
  if (record.cloudId) return record.cloudId;
  return "r_" + (crypto.randomUUID ? crypto.randomUUID() : Date.now()+"_"+Math.random().toString(36).slice(2));
}
async function cloudSyncAllUnlocked() {
  if (!cloudUser) throw new Error("Connecte-toi avec Google avant de synchroniser.");
  const statusEl = "cloudSyncStatus";
  cloudStatus(statusEl, "Synchronisation en cours…");
  const ref = cloudRecordsRef();
  const local = await allRecords();
  const remoteSnap = await getDocs(ref);
  const remoteById = new Map(remoteSnap.docs.map(d => [d.id, d.data()]));
  let sent = 0, received = 0, updated = 0, deleted = 0, skipped = 0;

  // 1) Traiter d'abord les suppressions venues du cloud : ne jamais les renvoyer comme fiches actives.
  for (const rec of local) {
    if (!rec.cloudId) continue;
    const remote = remoteById.get(rec.cloudId);
    if (remote?.deleted && Number(remote.updatedAtMs || 0) >= Number(rec.updatedAt || rec.createdAt || 0)) {
      await deleteRecord(rec.id);
      deleted++;
    }
  }

  // 2) Envoyer les fiches locales. Si le cloud est plus récent, garder sa version et la fusionner plus bas.
  const currentLocal = await allRecords();
  for (const rec of currentLocal) {
    const cloudId = localRecordId(rec);
    const remote = remoteById.get(cloudId);
    if (remote?.deleted) continue;
    const localTime = Number(rec.updatedAt || rec.createdAt || 0);
    const remoteTime = Number(remote?.updatedAtMs || 0);
    if (remote && remoteTime > localTime) continue;

    let photo = null;
    let photoFailed = false;
    try {
      photo = await compressPhotoForCloud(rec.photo);
    } catch (e) {
      photoFailed = true;
      skipped++;
      cloudStatus(statusEl, `Photo conservée dans le téléphone pour commande ${rec.orderNo} : ${e.message}`, true);
    }
    // Une erreur de compression ou une fiche sans photo ne doit jamais effacer une photo cloud existante.
    if (!photo && remote?.photo) photo = remote.photo;
    if (photoFailed && !remote?.photo && rec.photo) {
      // Les autres champs peuvent être synchronisés, mais la photo locale reste intacte.
    }
    const payload = {
      cloudId,
      clientName: String(rec.clientName || ""),
      orderNo: String(rec.orderNo || ""),
      frameNo: String(rec.frameNo || ""),
      jobType: rec.jobType === "door" ? "door" : "frame",
      doorType: String(rec.doorType || ""),
      doorOptions: Array.isArray(rec.doorOptions) ? rec.doorOptions : [],
      doorProblems: Array.isArray(rec.doorProblems) ? rec.doorProblems : [],
      operations: Array.isArray(rec.operations) ? rec.operations : [],
      horizontalTraverses: Number(rec.horizontalTraverses || 0) || null,
      deductionLateralType: rec.deductionLateralType || null,
      notes: String(rec.notes || ""),
      ocrText: String(rec.ocrText || ""),
      photo: photo || null,
      photoType: photo ? (photoFailed ? (remote?.photoType || "image/jpeg") : "image/jpeg") : (rec.photoType || "image/jpeg"),
      createdAt: Number(rec.createdAt || remote?.createdAt || Date.now()),
      updatedAtMs: Math.max(localTime, remoteTime),
      syncedAt: serverTimestamp(),
      deleted: false
    };
    // IMPORTANT : enregistrer l'identifiant cloud localement AVANT de créer
    // le document Firestore. Sinon onSnapshot peut recevoir le nouveau document
    // avant que cloudId soit associé à la fiche locale et créer un doublon.
    if (!rec.cloudId) {
      rec.cloudId = cloudId;
      await saveRecord(rec);
    }

    await setDoc(doc(ref, cloudId), payload);
    remoteById.set(cloudId, payload);
    sent++;
  }

  // 3) Fusionner les fiches cloud : créer celles qui manquent et mettre à jour celles qui sont plus récentes.
  const refreshed = await allRecords();
  const localByCloudId = new Map(refreshed.filter(r => r.cloudId).map(r => [r.cloudId, r]));
  for (const [cloudId, data] of remoteById) {
    const existing = localByCloudId.get(cloudId);
    if (data.deleted) {
      if (existing && Number(data.updatedAtMs || 0) >= Number(existing.updatedAt || existing.createdAt || 0)) {
        await deleteRecord(existing.id);
        deleted++;
      }
      continue;
    }
    const remoteTime = Number(data.updatedAtMs || 0);
    const localTime = Number(existing?.updatedAt || existing?.createdAt || 0);
    if (existing && localTime >= remoteTime) continue;
    const record = {
      ...(existing || {}),
      ...(existing?.id ? { id: existing.id } : {}),
      cloudId,
      clientName: String(data.clientName || ""),
      orderNo: String(data.orderNo || ""),
      frameNo: String(data.frameNo || ""),
      jobType: data.jobType === "door" ? "door" : "frame",
      doorType: String(data.doorType || ""),
      doorOptions: Array.isArray(data.doorOptions) ? data.doorOptions : [],
      doorProblems: Array.isArray(data.doorProblems) ? data.doorProblems : [],
      operations: Array.isArray(data.operations) ? data.operations : [],
      horizontalTraverses: Number(data.horizontalTraverses || 0) || null,
      deductionLateralType: data.deductionLateralType || null,
      notes: String(data.notes || ""),
      ocrText: String(data.ocrText || ""),
      // Ne pas remplacer une photo locale par une valeur vide provenant du cloud.
      photo: data.photo || existing?.photo || null,
      photoType: data.photo ? (data.photoType || "image/jpeg") : (existing?.photoType || data.photoType || "image/jpeg"),
      createdAt: Number(data.createdAt || existing?.createdAt || Date.now()),
      updatedAt: remoteTime || Date.now()
    };
    if (!record.orderNo || !record.frameNo) continue;
    await saveRecord(record);
    if (existing) updated++; else received++;
  }

  await refreshRecords();
  cloudStatus(statusEl,
    `Synchronisation terminée : ${sent} envoyée(s), ${received} récupérée(s), ${updated} mise(s) à jour, ${deleted} suppression(s) répercutée(s).${skipped ? ` ${skipped} photo(s) non compressée(s) : elles restent sur le téléphone.` : ""}`,
    skipped > 0
  );
}


// Verrou global dans cette instance : évite que la connexion Google,
// le bouton manuel et la synchronisation automatique traitent les mêmes
// fiches en parallèle et leur attribuent plusieurs cloudId.
let cloudSyncPromise = null;
async function cloudSyncAll() {
  if (cloudSyncPromise) return cloudSyncPromise;
  cloudSyncPromise = cloudSyncAllUnlocked();
  try {
    return await cloudSyncPromise;
  } finally {
    cloudSyncPromise = null;
  }
}

// Synchronisation automatique après une modification locale.
function scheduleAutomaticSync() {
  if (!cloudUser) return;
  clearTimeout(automaticSyncTimer);
  automaticSyncTimer = setTimeout(async () => {
    if (!cloudUser || automaticSyncRunning) return;
    automaticSyncRunning = true;
    try {
      await cloudSyncAll();
    } catch (error) {
      cloudStatus("cloudSyncStatus", "Synchronisation automatique impossible : " + (error.message || error), true);
    } finally {
      automaticSyncRunning = false;
    }
  }, 900);
}

// Écoute en temps réel les changements faits depuis l'autre téléphone.
async function startCloudServices(user) {
  if (!user || !db) return;
  if (cloudStartedUid === user.uid) return;

  if (unsubscribeCloud) {
    unsubscribeCloud();
    unsubscribeCloud = null;
  }
  cloudStartedUid = user.uid;

  try {
    await cloudSyncAll();
    if (!cloudUser || cloudUser.uid !== user.uid) return;

    unsubscribeCloud = onSnapshot(cloudRecordsRef(), async snapshot => {
      let changed = false;
      try {
        for (const change of snapshot.docChanges()) {
          if (change.type === "removed") continue;
          const data = change.doc.data();
          const cloudId = change.doc.id;
          const localRecords = await allRecords();
          const existing = localRecords.find(record => record.cloudId === cloudId);
          const localTime = Number(existing?.updatedAt || existing?.createdAt || 0);
          const remoteTime = Number(data.updatedAtMs || 0);

          if (data.deleted) {
            if (existing && remoteTime >= localTime) {
              await deleteRecord(existing.id);
              changed = true;
            }
            continue;
          }

          if (existing && localTime >= remoteTime) continue;
          if (!data.orderNo || !data.frameNo) continue;

          const record = {
            ...(existing || {}),
            ...(existing?.id ? { id: existing.id } : {}),
            cloudId,
            clientName: String(data.clientName || ""),
            orderNo: String(data.orderNo || ""),
            frameNo: String(data.frameNo || ""),
            jobType: data.jobType === "door" ? "door" : "frame",
            doorType: String(data.doorType || ""),
            doorOptions: Array.isArray(data.doorOptions) ? data.doorOptions : [],
            doorProblems: Array.isArray(data.doorProblems) ? data.doorProblems : [],
            operations: Array.isArray(data.operations) ? data.operations : [],
            horizontalTraverses: Number(data.horizontalTraverses || 0) || null,
            deductionLateralType: data.deductionLateralType || null,
            notes: String(data.notes || ""),
            ocrText: String(data.ocrText || ""),
            photo: data.photo || existing?.photo || null,
            photoType: data.photo ? (data.photoType || "image/jpeg") : (existing?.photoType || data.photoType || "image/jpeg"),
            createdAt: Number(data.createdAt || existing?.createdAt || Date.now()),
            updatedAt: remoteTime || Date.now()
          };
          await saveRecord(record);
          changed = true;
        }
        if (changed) await refreshRecords();
        cloudStatus("cloudSyncStatus", "Synchronisation automatique active : les changements des deux téléphones sont suivis.");
      } catch (error) {
        cloudStatus("cloudSyncStatus", "Erreur de réception cloud : " + (error.message || error), true);
      }
    }, error => {
      cloudStatus("cloudSyncStatus", "Écoute cloud interrompue : " + (error.message || error), true);
    });
  } catch (error) {
    cloudStartedUid = null;
    cloudStatus("cloudSyncStatus", "Démarrage de la synchronisation impossible : " + (error.message || error), true);
  }
}

let db = null, ocrInstance = null, currentPhoto = null, currentPhotoType = "image/jpeg", currentOCRText = "";
let copiedOcrLines = [];
let isSavingRecord = false;
let previewUrl = null, liveStream = null, isReading = false, editingId = null, ocrEditOpen = false, photoRotation = 0;
let cropImage = null, cropRect = null, cropDrag = null, cropScale = 1, originalLabelPhoto = null, originalLabelPhotoType = "image/jpeg";
let cropDragMode = null, cropResizeHandle = null, cropDragStart = null, cropRectStart = null;

const $ = id => document.getElementById(id);
const status = (id, message, error = false) => {
  const el = $(id);
  if (el) { el.textContent = message; el.style.color = error ? "#b91c1c" : "#15803d"; }
};
function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) {
        const store = database.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
        store.createIndex("orderNo", "orderNo", { unique: false });
        store.createIndex("frameNo", "frameNo", { unique: false });
      }
      if (!database.objectStoreNames.contains(WELDER_STORE)) {
        database.createObjectStore(WELDER_STORE, { keyPath: "id", autoIncrement: true });
      }
      if (!database.objectStoreNames.contains(WELDER_LEAVE_STORE)) {
        database.createObjectStore(WELDER_LEAVE_STORE, { keyPath: "id", autoIncrement: true });
      }
    };
    request.onsuccess = () => { db = request.result; resolve(db); };
    request.onerror = () => reject(request.error);
  });
}
function allRecords() {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result.sort((a,b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)));
    req.onerror = () => reject(req.error);
  });
}
function saveRecord(record) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readwrite").objectStore(STORE)[record.id ? "put" : "add"](record);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function getRecord(id) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function deleteRecord(id) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readwrite").objectStore(STORE).delete(id);
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });
}

// Suivi des passages à la soudeuse : stockage local séparé des fiches châssis.
function allWelderSessions() {
  return new Promise((resolve, reject) => {
    const req = db.transaction(WELDER_STORE, "readonly").objectStore(WELDER_STORE).getAll();
    req.onsuccess = () => resolve(req.result.sort((a, b) => b.startedAt - a.startedAt));
    req.onerror = () => reject(req.error);
  });
}
function saveWelderSession(session) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(WELDER_STORE, "readwrite").objectStore(WELDER_STORE)[session.id ? "put" : "add"](session);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function allWelderLeaveDays() {
  return new Promise((resolve, reject) => {
    const req = db.transaction(WELDER_LEAVE_STORE, "readonly").objectStore(WELDER_LEAVE_STORE).getAll();
    req.onsuccess = () => resolve(req.result.sort((a, b) => b.date.localeCompare(a.date)));
    req.onerror = () => reject(req.error);
  });
}
function saveWelderLeaveDay(item) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(WELDER_LEAVE_STORE, "readwrite").objectStore(WELDER_LEAVE_STORE)[item.id ? "put" : "add"](item);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function deleteWelderLeaveDay(id) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(WELDER_LEAVE_STORE, "readwrite").objectStore(WELDER_LEAVE_STORE).delete(id);
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });
}
function getOps() {
  return [...document.querySelectorAll('#operations input[type="checkbox"]:checked')].map(el => el.value);
}
function getDoorChecks(id) {
  return [...document.querySelectorAll(`#${id} input[type="checkbox"]:checked`)].map(el => el.value);
}
function setDoorChecks(id, values) {
  const selected = Array.isArray(values) ? values : [];
  document.querySelectorAll(`#${id} input[type="checkbox"]`).forEach(el => { el.checked = selected.includes(el.value); });
}
function setJobType(type) {
  const isDoor = type === "door";
  $("jobTypeFrameBtn").setAttribute("aria-pressed", String(!isDoor));
  $("jobTypeDoorBtn").setAttribute("aria-pressed", String(isDoor));
  $("frameOperationsPanel").hidden = isDoor;
  $("doorOperationsPanel").hidden = !isDoor;
  $("jobTypeFrameBtn").dataset.active = String(!isDoor);
  $("jobTypeDoorBtn").dataset.active = String(isDoor);
}
function getDoorType() {
  return document.querySelector('input[name="doorType"]:checked')?.value || "";
}
function setDoorType(value) {
  document.querySelectorAll('input[name="doorType"]').forEach(el => { el.checked = el.value === value; });
}
function updateOperationOptionsVisibility() {
  const horizontal = $("horizontalTraverseCheck")?.checked;
  const deduction = $("deductionLateralCheck")?.checked;
  $("horizontalTraverseOptions").hidden = !horizontal;
  $("deductionLateralOptions").hidden = !deduction;
}
function getOperationLabels(record) {
  const labels = (record.operations || []).filter(op => op !== "Traverse horizontale" && op !== "Déduction fixe latéral");
  if (record.operations?.includes("Traverse horizontale")) {
    const count = Number(record.horizontalTraverses || 1);
    labels.push(`Traverse horizontale (${count} ${count > 1 ? "traverses" : "traverse"})`);
  }
  if (record.operations?.includes("Déduction fixe latéral")) {
    labels.push(`Déduction fixe latéral - ${record.deductionLateralType || "Joint bas"}`);
  }
  return labels;
}
function setOps(values, record = {}) {
  document.querySelectorAll('#operations input[type="checkbox"]').forEach(el => el.checked = values.includes(el.value));
  if ($("horizontalTraverseCount")) $("horizontalTraverseCount").value = String(record.horizontalTraverses || 1);
  if ($("deductionLateralType")) $("deductionLateralType").value = record.deductionLateralType || "Joint bas";
  updateOperationOptionsVisibility();
}
function dataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("Lecture du fichier impossible."));
    reader.readAsDataURL(file);
  });
}
function setPhoto(data, type = "image/jpeg") {
  currentPhoto = data;
  currentPhotoType = type || "image/jpeg";
  photoRotation = 0;
  $("preview").style.setProperty("--preview-rotation", "0deg");
  if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
  if (data) {
    $("preview").src = data;
    $("preview").style.display = "block";
  } else {
    $("preview").removeAttribute("src");
    $("preview").style.display = "none";
  }
}
function setOcrText(text) {
  currentOCRText = String(text || "");
  copiedOcrLines = [];
  renderCopiedOcrLines();
  renderOcrLines(currentOCRText);
}
function renderOcrLines(text) {
  const container = $("ocrResult");
  if (!container) return;
  container.replaceChildren();
  const lines = String(text || "").split(/\\r?\\n/);
  const meaningfulLines = lines.filter(line => line.trim());
  if (!meaningfulLines.length) {
    container.textContent = text ? String(text) : OCR_PLACEHOLDER;
    return;
  }
  const list = document.createElement("div");
  list.className = "ocr-line-list";
  meaningfulLines.forEach((line, index) => {
    const row = document.createElement("div");
    row.className = "ocr-line";
    const value = document.createElement("div");
    value.className = "ocr-line-text";
    value.textContent = line;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "ocr-line-copy";
    copy.textContent = "📋";
    copy.title = "Copier cette ligne";
    copy.setAttribute("aria-label", "Copier la ligne " + (index + 1));
    copy.addEventListener("click", async () => {
      const copied = await copyOcrValue(line);
      if (!copied) {
        status("scanStatus", "Impossible de copier cette ligne sur cet appareil.", true);
        return;
      }
      copiedOcrLines.push(line);
      renderCopiedOcrLines();
      status("scanStatus", "Ligne copiée et ajoutée à la liste en bas.");
    });
    row.append(value, copy);
    list.appendChild(row);
  });
  container.appendChild(list);
}
async function copyOcrValue(value) {
  const text = String(value ?? "");
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  const helper = document.createElement("textarea");
  helper.value = text;
  helper.setAttribute("readonly", "");
  helper.style.position = "fixed";
  helper.style.opacity = "0";
  helper.style.pointerEvents = "none";
  document.body.appendChild(helper);
  helper.select();
  helper.setSelectionRange(0, helper.value.length);
  let success = false;
  try { success = document.execCommand("copy"); } catch {}
  helper.remove();
  return success;
}
function renderCopiedOcrLines() {
  const list = $("ocrCopiedList");
  const empty = $("ocrCopiedEmpty");
  const count = $("ocrCopiedCount");
  const copyAll = $("copyCollectedOcrBtn");
  const clear = $("clearCollectedOcrBtn");
  if (!list || !empty || !count || !copyAll || !clear) return;
  list.replaceChildren();
  count.textContent = String(copiedOcrLines.length);
  empty.hidden = copiedOcrLines.length > 0;
  copyAll.disabled = copiedOcrLines.length === 0;
  clear.disabled = copiedOcrLines.length === 0;
  copiedOcrLines.forEach((line, index) => {
    const row = document.createElement("div");
    row.className = "ocr-copied-item";
    const value = document.createElement("span");
    value.textContent = line;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "neutral";
    remove.textContent = "✕";
    remove.title = "Retirer cette ligne de la liste";
    remove.setAttribute("aria-label", "Retirer la ligne copiée " + (index + 1));
    remove.addEventListener("click", () => {
      copiedOcrLines.splice(index, 1);
      renderCopiedOcrLines();
    });
    row.append(value, remove);
    list.appendChild(row);
  });
}
function closeOcrEditor() {
  ocrEditOpen = false;
  $("ocrEditor").style.display = "none";
  $("ocrResult").style.display = "block";
  $("editOcrBtn").style.display = "";
  $("saveOcrEditBtn").style.display = "none";
  $("cancelOcrEditBtn").style.display = "none";
}
function resetForm() {
  editingId = null; setPhoto(null); originalLabelPhoto = null; originalLabelPhotoType = "image/jpeg"; currentOCRText = "";
  $("cameraInput").value = "";
  $("clientName").value = ""; $("orderNo").value = ""; $("frameNo").value = ""; $("notes").value = "";
  setOps([]); $("horizontalTraverseCount").value = "1"; $("deductionLateralType").value = "Joint bas";
  setJobType("frame"); setDoorType(""); setDoorChecks("doorOptions", []); setDoorChecks("doorProblems", []);
  $("saveBtn").textContent = "💾 Enregistrer la fiche";
  setOcrText(""); $("ocrEditor").value = ""; closeOcrEditor();
  status("formStatus", ""); status("scanStatus", "");
}
function loadForm(record) {
  editingId = record.id; setPhoto(record.photo || null, record.photoType || "image/jpeg"); originalLabelPhoto = record.photo || null; originalLabelPhotoType = record.photoType || "image/jpeg";
  $("clientName").value = record.clientName || ""; $("orderNo").value = record.orderNo || "";
  $("frameNo").value = record.frameNo || ""; $("notes").value = record.notes || "";
  setOcrText(record.ocrText || "");
  $("ocrEditor").value = ""; closeOcrEditor();
  setOps(record.operations || [], record);
  setJobType(record.jobType === "door" ? "door" : "frame");
  setDoorType(record.doorType || ""); setDoorChecks("doorOptions", record.doorOptions || []); setDoorChecks("doorProblems", record.doorProblems || []);
  $("cameraInput").value = "";
  $("saveBtn").textContent = "💾 Mettre à jour la fiche";
  status("formStatus", "Fiche chargée. Les modifications seront enregistrées sur cette fiche.");
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
}
/* HISTORIQUE COMPACT : ligne unique, noir foncé et gras. */
function renderRecord(record) {
  const article = document.createElement("article");
  article.className = "record record-compact";
  const timestamp = record.updatedAt || record.createdAt;
  const date = timestamp ? new Date(timestamp).toLocaleDateString("fr-BE", { day: "2-digit", month: "2-digit", year: "2-digit" }) : "—";
  const operationLabels = record.jobType === "door"
    ? [record.doorType, ...(record.doorOptions || []), ...(record.doorProblems || [])].filter(Boolean)
    : getOperationLabels(record);
  const ops = operationLabels.map(op => `<span class="badge">${escapeHTML(op)}</span>`).join(" ");
  const opsText = operationLabels.join(", ") || "—";
  const notes = String(record.notes || "").trim();
  const summaryLine = `${date} • ${record.orderNo || "—"} • ${record.frameNo || "—"} • ${opsText}`;
  article.innerHTML = `
    <details class="record-details">
      <summary class="record-summary">
        <div class="record-summary-main"><div class="record-one-line">${escapeHTML(summaryLine)}</div></div>
        <span class="record-chevron" aria-hidden="true">⌄</span>
      </summary>
      <div class="record-full">
        <p>Commande : <strong>${escapeHTML(record.orderNo || "—")}</strong></p>
        <p>Client : <strong>${escapeHTML(record.clientName || "—")}</strong></p>
        <p>Châssis / code-barres : <strong>${escapeHTML(record.frameNo || "—")}</strong></p>
        <p>Date et heure : ${escapeHTML(timestamp ? new Date(timestamp).toLocaleString("fr-BE") : "—")}</p>
        <div class="field"><strong>Opérations :</strong><div>${ops || "Aucune opération cochée"}</div></div>
        <div class="field"><strong>Remarque :</strong><div style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHTML(notes || "—")}</div></div>
        ${record.ocrText ? `<div class="field"><strong>Texte brut reconnu :</strong><div style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHTML(record.ocrText)}</div></div>` : ""}
        ${record.photo ? `<img alt="Photo originale de l’étiquette" src="${record.photo}">` : "<p>Pas de photo enregistrée</p>"}
        <div class="actions"><button type="button" class="secondary edit">✏️ Modifier</button><button type="button" class="danger delete">🗑️ Supprimer</button></div>
      </div>
    </details>`;
  article.querySelector(".edit").addEventListener("click", () => loadForm(record));
  article.querySelector(".delete").addEventListener("click", async () => {
    if (!confirm(`Supprimer la fiche commande ${record.orderNo}, châssis ${record.frameNo} ?`)) return;
    try {
      // Conserver la suppression synchronisée avec Google, sans modifier le fonctionnement cloud.
      if (cloudUser && record.cloudId) {
        await setDoc(doc(cloudRecordsRef(), record.cloudId), { cloudId:record.cloudId, deleted:true, updatedAtMs:Date.now(), syncedAt:serverTimestamp() }, { merge:true });
      }
      await deleteRecord(record.id); await refreshRecords(); if (editingId === record.id) resetForm();
    } catch (e) { alert("Impossible de supprimer la fiche : " + e.message); }
  });
  return article;
}
async function refreshRecords() {
  const container = $("records");
  try {
    const records = await allRecords();
    const query = $("searchBox").value.trim().toLocaleLowerCase("fr");

    // La recherche filtre les fiches, sans modifier ni fusionner les données.
    const filtered = records.filter(record =>
      [
        record.clientName,
        record.orderNo,
        record.frameNo,
        record.ocrText,
        record.jobType,
        record.doorType,
        ...(record.doorOptions || []),
        ...(record.doorProblems || []),
        ...(record.operations || [])
      ].some(value =>
        String(value || "").toLocaleLowerCase("fr").includes(query)
      )
    );

    container.replaceChildren();

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = records.length
        ? "Aucun résultat pour cette recherche."
        : "Aucune fiche enregistrée pour le moment.";
      container.appendChild(empty);
      return;
    }

    // Un groupe correspond à une même commande ET à un même numéro de châssis.
    // Le client, la photo et les opérations ne servent pas à créer les groupes.
    const groups = new Map();

    for (const record of filtered) {
      const orderKey = String(record.orderNo || "").trim().toLocaleUpperCase("fr");
      const frameKey = String(record.frameNo || "").trim().toLocaleUpperCase("fr");
      const groupKey = `${orderKey}\u001f${frameKey}`;

      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(record);
    }

    // Chaque fiche reste indépendante à l'intérieur de son groupe :
    // sa photo, ses opérations, ses remarques et ses boutons restent propres.
    for (const groupRecords of groups.values()) {
      const first = groupRecords[0];
      const group = document.createElement("section");
      group.className = "record-group";
      group.style.cssText =
        "margin-bottom:14px;border:1px solid #cbd5e1;border-radius:12px;overflow:hidden;background:#fff;";

      const groupDetails = document.createElement("details");
      groupDetails.className = "record-group-details";

      const summary = document.createElement("summary");
      summary.className = "record-group-summary";
      summary.style.cssText =
        "padding:14px;background:#e8efff;color:#172033;font-weight:800;cursor:pointer;";

      const heading = document.createElement("div");
      heading.textContent =
        `Commande ${first.orderNo || "—"} • Châssis ${first.frameNo || "—"}`;

      // Afficher aussi les dates directement dans l'en-tête du groupe.
      // Si plusieurs fiches du groupe ont des dates différentes, elles sont toutes indiquées.
      const dates = [...new Set(groupRecords.map(record => {
        const timestamp = record.updatedAt || record.createdAt;
        return timestamp
          ? new Date(timestamp).toLocaleDateString("fr-BE", {
              day: "2-digit", month: "2-digit", year: "numeric"
            })
          : "Date inconnue";
      }))];

      const dateLine = document.createElement("div");
      dateLine.textContent = `Date${dates.length > 1 ? "s" : ""} : ${dates.join(" • ")}`;
      dateLine.style.cssText =
        "font-size:13px;font-weight:700;color:#334155;margin-top:6px;";

      const count = document.createElement("div");
      count.textContent =
        `${groupRecords.length} fiche${groupRecords.length > 1 ? "s" : ""} dans ce groupe`;
      count.style.cssText =
        "font-size:12px;font-weight:600;color:#475569;margin-top:4px;";

      summary.append(heading, dateLine, count);
      groupDetails.appendChild(summary);

      const groupContent = document.createElement("div");
      groupContent.className = "record-group-content";
      groupContent.style.cssText = "padding:8px;";

      for (const record of groupRecords) {
        groupContent.appendChild(renderRecord(record));
      }

      groupDetails.appendChild(groupContent);
      group.appendChild(groupDetails);
      container.appendChild(group);
    }
  } catch (e) {
    container.textContent = "Erreur de lecture : " + e.message;
  }
}
function stopCamera() {
  if (liveStream) liveStream.getTracks().forEach(track => track.stop());
  liveStream = null;
  const video = $("liveVideo");
  if (video) { video.pause(); video.srcObject = null; video.style.display = "none"; }
  $("captureBtn").disabled = true; $("stopScanBtn").disabled = true;
}
function cleanText(value) { return String(value || "").replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trim(); }
function unique(values) { return [...new Set(values.filter(Boolean))]; }
function predictionToText(prediction) {
  const parts = [];
  const seen = new Set();
  function collect(value, key = "") {
    if (value == null) return;
    if (typeof value === "string") {
      const text = cleanText(value);
      if (text && /text|transcription|content|rec_text/i.test(key)) parts.push(text);
      return;
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(item => collect(item, key));
      return;
    }
    for (const k of ["text", "rec_text", "rec_texts", "texts", "transcription", "content"]) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        const v = value[k];
        if (typeof v === "string") { if (cleanText(v)) parts.push(cleanText(v)); }
        else collect(v, k);
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (["text", "rec_text", "rec_texts", "texts", "transcription", "content"].includes(k)) continue;
      if (v && typeof v === "object") collect(v, k);
    }
  }
  collect(prediction);
  return unique(parts.map(cleanText)).join("\n");
}
// Prépare une copie plus légère pour l’OCR sans modifier la photo originale sauvegardée.
function makeOCRBlob(dataUrl, maxSide = 1500, quality = 0.82, rotationDegrees = 0) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      try {
        const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
        const sourceWidth = Math.max(1, Math.round(image.naturalWidth * scale));
        const sourceHeight = Math.max(1, Math.round(image.naturalHeight * scale));
        const normalizedRotation = ((rotationDegrees % 360) + 360) % 360;
        const sideways = normalizedRotation === 90 || normalizedRotation === 270;
        const canvas = document.createElement("canvas");
        canvas.width = sideways ? sourceHeight : sourceWidth;
        canvas.height = sideways ? sourceWidth : sourceHeight;
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("Impossible de préparer l’image pour l’OCR.");
        context.translate(canvas.width / 2, canvas.height / 2);
        context.rotate(normalizedRotation * Math.PI / 180);
        context.drawImage(image, -sourceWidth / 2, -sourceHeight / 2, sourceWidth, sourceHeight);
        canvas.toBlob(blob => {
          if (blob) resolve(blob);
          else reject(new Error("Impossible de réduire la photo pour l’OCR."));
        }, "image/jpeg", quality);
      } catch (error) { reject(error); }
    };
    image.onerror = () => reject(new Error("La photo ne peut pas être décodée par le navigateur."));
    image.src = dataUrl;
  });
}

// Extraction des champs depuis le texte OCR.
function extractFields(raw) {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map(cleanText)
    .filter(Boolean);
  const upperLines = lines.map(line => line.toUpperCase());
  const all = upperLines.join(" ");
  let order = "";
  for (const line of upperLines) {
    const match = line.replace(/\s+/g, "").match(/\d{2}CR\d{4,8}/);
    if (match) { order = match[0]; break; }
  }
  let client = "";
  const clientLine = lines.find(line =>
    /\b\d{4,6}\b/.test(line) &&
    /[A-Za-zÀ-ÿ]/.test(line) &&
    !/\d{2}\s*CR\s*\d{4,8}/i.test(line) &&
    !/815[BSE]?\d{5,}/i.test(line) &&
    !/CHASSIS|GAS1|CAS1|ACS1|WAKO/i.test(line)
  );
  if (clientLine) {
    client = clientLine
      .replace(/[·•|]/g, " ")
      .replace(/\b\d{4,6}\b.*$/, "")
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  const compactClient = client.toUpperCase().replace(/[^A-ZÀ-Ÿ]/g, "");
  if (compactClient === "DEBUGNOUXS" || compactClient === "DEBOUGNOUXS" ||
      /DEB.*UGN.*UX.*S/.test(client.toUpperCase())) {
    client = "DEBOUGNOUX S";
  }
  if (!client) {
    const candidate = lines.find(line =>
      /[A-Za-zÀ-ÿ]{4,}/.test(line) &&
      !/\d{2}\s*CR\s*\d{4,8}/i.test(line) &&
      !/CHASSIS|GAS1|CAS1|ACS1|WAKO|815[BSE]?\d{5,}/i.test(line) &&
      !/^\[?LI[- ]?\d+\]?$/i.test(line) &&
      !/^\/?\d{3,}\W*$/.test(line)
    );
    if (candidate) client = candidate.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  }
  let chassis = "";
  const gasMatch = all.match(/\b(GA|CA)S1\s*[-_ ]*\s*(\d{3})\b/i);
  if (gasMatch) chassis = "GAS1 " + gasMatch[2];
  if (!chassis) {
    for (const line of upperLines) {
      const normalizedLine = line.replace(/[–—]/g, "-");
      const match = normalizedLine.match(/\bACS1\s*-\s*S\s*(P\s*)?\d{3,6}\b/i);
      if (match) {
        const suffix = match[0].match(/(P\s*)?\d{3,6}$/i);
        const numberPart = suffix ? suffix[0].replace(/\s+/g, "") : "";
        chassis = "ACS1-S " + numberPart;
        break;
      }
    }
  }
  return { lines, order, client, chassis };
}
function applyExtractedFields(raw) {
  const fields = extractFields(raw);
  if (fields.order) $("orderNo").value = fields.order;
  if (fields.client) $("clientName").value = fields.client;
  if (fields.chassis) $("frameNo").value = fields.chassis;
  console.log("Champs extraits de l'étiquette WAKO :", fields);
}

// Recadrage : prépare une copie tournée ; la photo originale reste intacte.
function makeRotatedCropSource(dataUrl, degrees) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      try {
        const rotation = ((degrees % 360) + 360) % 360;
        const sideways = rotation === 90 || rotation === 270;
        const canvas = document.createElement("canvas");
        canvas.width = sideways ? image.naturalHeight : image.naturalWidth;
        canvas.height = sideways ? image.naturalWidth : image.naturalHeight;
        const ctx = canvas.getContext("2d");
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(rotation * Math.PI / 180);
        ctx.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2);
        resolve(canvas.toDataURL("image/jpeg", .94));
      } catch (error) { reject(error); }
    };
    image.onerror = () => reject(new Error("Impossible de tourner la photo pour le recadrage."));
    image.src = dataUrl;
  });
}
function openCropper() {
  if (!currentPhoto) {
    status("scanStatus", "Choisis ou capture d’abord une photo.", true);
    return;
  }
  if (!originalLabelPhoto) { originalLabelPhoto = currentPhoto; originalLabelPhotoType = currentPhotoType; }
  const modal = $("cropModal"), canvas = $("cropCanvas"), ctx = canvas.getContext("2d");
  status("scanStatus", photoRotation ? "Préparation de la photo tournée pour le cadrage…" : "Ouverture du cadrage…");
  makeRotatedCropSource(currentPhoto, photoRotation).then(rotatedSource => {
    cropImage = new Image();
    cropImage.onload = () => {
      const maxW = Math.min(window.innerWidth - 36, 720);
      const maxH = Math.min(window.innerHeight * 0.52, 520);
      cropScale = Math.min(maxW / cropImage.naturalWidth, maxH / cropImage.naturalHeight, 1);
      canvas.width = Math.max(1, Math.round(cropImage.naturalWidth * cropScale));
      canvas.height = Math.max(1, Math.round(cropImage.naturalHeight * cropScale));
      ctx.drawImage(cropImage, 0, 0, canvas.width, canvas.height);
      cropRect = null;
      drawCropOverlay();
      modal.style.display = "flex";
      status("scanStatus", "La photo garde son orientation. Trace le cadre ou utilise le cadrage automatique.");
    };
    cropImage.onerror = () => status("scanStatus", "Impossible d’ouvrir cette photo pour le recadrage.", true);
    cropImage.src = rotatedSource;
  }).catch(error => status("scanStatus", error.message, true));
}
function autoDetectLabel() {
  if (!cropImage) return;
  const sample = document.createElement("canvas"), maxSide = 240;
  const scale = Math.min(1, maxSide / Math.max(cropImage.naturalWidth, cropImage.naturalHeight));
  sample.width = Math.max(1, Math.round(cropImage.naturalWidth * scale));
  sample.height = Math.max(1, Math.round(cropImage.naturalHeight * scale));
  const sctx = sample.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(cropImage, 0, 0, sample.width, sample.height);
  const data = sctx.getImageData(0, 0, sample.width, sample.height).data;
  const w = sample.width, h = sample.height, seen = new Uint8Array(w*h);
  let best = null, bestScore = 0;
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    const start=y*w+x, p=start*4;
    if (seen[start]) continue;
    const r=data[p], g=data[p+1], b=data[p+2];
    if (!(r>205 && g>205 && b>200 && Math.max(r,g,b)-Math.min(r,g,b)<45)) { seen[start]=1; continue; }
    const stack=[start]; seen[start]=1; let minX=x,maxX=x,minY=y,maxY=y,count=0;
    while(stack.length) {
      const idx=stack.pop(), px=idx%w, py=Math.floor(idx/w); count++;
      if(px<minX)minX=px;if(px>maxX)maxX=px;if(py<minY)minY=py;if(py>maxY)maxY=py;
      const neighbors=[idx-1,idx+1,idx-w,idx+w];
      for(const ni of neighbors){
        if(ni<0||ni>=w*h||seen[ni])continue;
        const nx=ni%w, ny=Math.floor(ni/w); if(Math.abs(nx-px)+Math.abs(ny-py)!==1)continue;
        const q=ni*4, rr=data[q],gg=data[q+1],bb=data[q+2]; seen[ni]=1;
        if(rr>205&&gg>205&&bb>200&&Math.max(rr,gg,bb)-Math.min(rr,gg,bb)<45) stack.push(ni);
      }
    }
    const bw=maxX-minX+1,bh=maxY-minY+1,area=bw*bh, fraction=area/(w*h), aspect=bw/bh;
    if(fraction<0.012||fraction>0.72||count<area*0.45)continue;
    const rectangularity=count/area;
    const score=count * rectangularity * (aspect>0.08&&aspect<8 ? 1 : 0.25);
    if(score>bestScore){bestScore=score;best={x:minX,y:minY,w:bw,h:bh};}
  }
  if(best){
    const sx=$("cropCanvas").width/w, sy=$("cropCanvas").height/h;
    const padX=Math.max(3,best.w*0.035), padY=Math.max(3,best.h*0.035);
    const x=Math.max(0,best.x-padX), y=Math.max(0,best.y-padY);
    const right=Math.min(w,best.x+best.w+padX), bottom=Math.min(h,best.y+best.h+padY);
    cropRect={x:x*sx,y:y*sy,w:(right-x)*sx,h:(bottom-y)*sy};
    drawCropOverlay();
    status("scanStatus","Cadrage automatique proposé. Vérifie les bords et ajuste au doigt si nécessaire.");
  } else {
    cropRect={x:$("cropCanvas").width*0.12,y:$("cropCanvas").height*0.12,w:$("cropCanvas").width*0.76,h:$("cropCanvas").height*0.76};
    drawCropOverlay();
    status("scanStatus","Je n’ai pas isolé les bords avec certitude. Un cadre de départ est proposé : ajuste-le au doigt.",true);
  }
}
function adjustCropZoom(factor) {
  const canvas=$("cropCanvas");
  if(!cropRect) cropRect={x:canvas.width*.12,y:canvas.height*.12,w:canvas.width*.76,h:canvas.height*.76};
  const cx=cropRect.x+cropRect.w/2, cy=cropRect.y+cropRect.h/2;
  const nw=Math.max(24,Math.min(canvas.width,cropRect.w*factor));
  const nh=Math.max(24,Math.min(canvas.height,cropRect.h*factor));
  cropRect={x:Math.max(0,Math.min(canvas.width-nw,cx-nw/2)),y:Math.max(0,Math.min(canvas.height-nh,cy-nh/2)),w:nw,h:nh};
  drawCropOverlay();
}
function drawCropOverlay() {
  if (!cropImage) return;
  const canvas = $("cropCanvas"), ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(cropImage, 0, 0, canvas.width, canvas.height);
  if (!cropRect) return;
  ctx.save();
  ctx.fillStyle = "rgba(10,20,40,.45)";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.clearRect(cropRect.x, cropRect.y, cropRect.w, cropRect.h);
  ctx.drawImage(cropImage, 0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "rgba(37,99,235,.10)";
  ctx.fillRect(cropRect.x, cropRect.y, cropRect.w, cropRect.h);
  ctx.strokeStyle = "#2563eb"; ctx.lineWidth = 3; ctx.setLineDash([8, 4]);
  ctx.strokeRect(cropRect.x, cropRect.y, cropRect.w, cropRect.h); ctx.setLineDash([]);
  const r = 8;
  const corners = [[cropRect.x,cropRect.y],[cropRect.x+cropRect.w,cropRect.y],[cropRect.x,cropRect.y+cropRect.h],[cropRect.x+cropRect.w,cropRect.y+cropRect.h]];
  ctx.fillStyle = "#fff"; ctx.strokeStyle = "#2563eb"; ctx.lineWidth = 2;
  for (const [x,y] of corners) { ctx.beginPath(); ctx.rect(x-r,y-r,r*2,r*2); ctx.fill(); ctx.stroke(); }
  ctx.restore();
}
function cropPointerPosition(event) {
  const canvas = $("cropCanvas"), bounds = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(canvas.width, (event.clientX - bounds.left) * canvas.width / bounds.width)),
    y: Math.max(0, Math.min(canvas.height, (event.clientY - bounds.top) * canvas.height / bounds.height))
  };
}
function cropHitTest(p) {
  if (!cropRect) return { mode: "draw", handle: null };
  const hit = 22;
  const corners = [
    { name: "nw", x: cropRect.x, y: cropRect.y },
    { name: "ne", x: cropRect.x + cropRect.w, y: cropRect.y },
    { name: "sw", x: cropRect.x, y: cropRect.y + cropRect.h },
    { name: "se", x: cropRect.x + cropRect.w, y: cropRect.y + cropRect.h }
  ];
  for (const c of corners) if (Math.abs(p.x-c.x)<=hit && Math.abs(p.y-c.y)<=hit) return {mode:"resize",handle:c.name};
  if (p.x>=cropRect.x && p.x<=cropRect.x+cropRect.w && p.y>=cropRect.y && p.y<=cropRect.y+cropRect.h) return {mode:"move",handle:null};
  return {mode:"draw",handle:null};
}
function startCropDrag(event) {
  event.preventDefault();
  const p = cropPointerPosition(event), hit = cropHitTest(p);
  cropDragMode = hit.mode; cropResizeHandle = hit.handle;
  cropDragStart = {x:p.x,y:p.y}; cropRectStart = cropRect ? {...cropRect} : null;
  if (cropDragMode === "draw") cropRect = {x:p.x,y:p.y,w:0,h:0};
  cropDrag = {x:p.x,y:p.y};
  $("cropCanvas").setPointerCapture?.(event.pointerId);
  drawCropOverlay();
}
function moveCropDrag(event) {
  if (!cropDrag) return;
  event.preventDefault();
  const p = cropPointerPosition(event), dx=p.x-cropDragStart.x, dy=p.y-cropDragStart.y;
  if (cropDragMode === "draw") {
    cropRect={x:Math.min(cropDragStart.x,p.x),y:Math.min(cropDragStart.y,p.y),w:Math.abs(dx),h:Math.abs(dy)};
  } else if (cropDragMode === "move" && cropRectStart) {
    const w=cropRectStart.w,h=cropRectStart.h,canvas=$("cropCanvas");
    cropRect={x:Math.max(0,Math.min(canvas.width-w,cropRectStart.x+dx)),y:Math.max(0,Math.min(canvas.height-h,cropRectStart.y+dy)),w,h};
  } else if (cropDragMode === "resize" && cropRectStart) {
    const c=cropRectStart, min=12, canvas=$("cropCanvas");
    let left=c.x, right=c.x+c.w, top=c.y, bottom=c.y+c.h;
    if(cropResizeHandle.includes("w")) left=Math.max(0,Math.min(right-min,c.x+dx));
    if(cropResizeHandle.includes("e")) right=Math.min(canvas.width,Math.max(left+min,c.x+c.w+dx));
    if(cropResizeHandle.includes("n")) top=Math.max(0,Math.min(bottom-min,c.y+dy));
    if(cropResizeHandle.includes("s")) bottom=Math.min(canvas.height,Math.max(top+min,c.y+c.h+dy));
    cropRect={x:left,y:top,w:right-left,h:bottom-top};
  }
  drawCropOverlay();
}
function endCropDrag() { cropDrag=null; cropDragMode=null; cropResizeHandle=null; cropDragStart=null; cropRectStart=null; }
function closeCropper() {
  $("cropModal").style.display = "none";
  cropImage = null; cropRect = null; cropDrag = null;
}
function applyCrop() {
  if (!cropImage || !cropRect || cropRect.w < 12 || cropRect.h < 12) {
    status("scanStatus", "Trace d’abord un cadre suffisamment grand autour de l’étiquette.", true);
    return;
  }
  const scaleX = cropImage.naturalWidth / $("cropCanvas").width;
  const scaleY = cropImage.naturalHeight / $("cropCanvas").height;
  const x = Math.round(cropRect.x * scaleX), y = Math.round(cropRect.y * scaleY);
  const w = Math.round(cropRect.w * scaleX), h = Math.round(cropRect.h * scaleY);
  const out = document.createElement("canvas"); out.width = w; out.height = h;
  out.getContext("2d").drawImage(cropImage, x, y, w, h, 0, 0, w, h);
  const cropped = out.toDataURL("image/jpeg", .94);
  // Le recadrage est désormais l'image réelle utilisée et enregistrée.
  setPhoto(cropped, "image/jpeg");
  originalLabelPhoto = cropped;
  originalLabelPhotoType = "image/jpeg";
  closeCropper();
  setOcrText("Photo recadrée. Appuie sur « Lire le texte de la photo ».");
  status("scanStatus", "Recadrage appliqué et intégré à la photo enregistrée.");
}
function beginOcrEdit() {
  if (isReading) return;
  const visibleText = String(currentOCRText || "").trim();
  $("ocrEditor").value = visibleText === OCR_PLACEHOLDER ? "" : visibleText;
  ocrEditOpen = true;
  $("ocrResult").style.display = "none"; $("ocrEditor").style.display = "block";
  $("editOcrBtn").style.display = "none"; $("saveOcrEditBtn").style.display = ""; $("cancelOcrEditBtn").style.display = "";
  $("ocrEditor").focus();
}
function saveOcrEdit() {
  if (!ocrEditOpen) return;
  const corrected = $("ocrEditor").value.trim();
  setOcrText(corrected); closeOcrEditor();
  if (corrected) applyExtractedFields(corrected);
  status("scanStatus", "Texte brut corrigé. Les corrections seront enregistrées avec la fiche.");
}
function cancelOcrEdit() { $("ocrEditor").value = ""; closeOcrEditor(); }

async function runOCR() {
  if (isReading) return;
  if (!currentPhoto) { status("scanStatus", "Choisis d’abord une photo de l’étiquette.", true); return; }
  const savedPhoto = currentPhoto, savedPhotoType = currentPhotoType;
  isReading = true; $("readLabelBtn").disabled = true;
  try {
    $("preview").src = savedPhoto; $("preview").style.display = "block";
    status("scanStatus", "Chargement du moteur OCR…");
    if (!ocrInstance) {
      ocrInstance = await PaddleOCR.create({
        lang: "en", ocrVersion: "PP-OCRv5",
        ortOptions: { backend: "wasm", wasmPaths: "https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/" }
      });
    }
    status("scanStatus", "Préparation d’une copie légère de la photo…");
    setOcrText("Préparation de la photo pour l’analyse… l’original est conservé.");
    const blob = await makeOCRBlob(savedPhoto, 1500, 0.82, photoRotation);
    status("scanStatus", "Analyse OCR en cours sur la copie allégée…");
    setOcrText("Analyse en cours… la photo originale est conservée.");
    const results = await ocrInstance.predict(blob);
    console.log("Résultat brut PaddleOCR :", results);
    const ocrLines = (Array.isArray(results) ? results : [results])
      .flatMap(result => (result?.items || []).map(item => cleanText(item?.text || "")))
      .filter(Boolean);
    const filteredLines = [];
    for (let i = 0; i < ocrLines.length; i++) {
      const token = ocrLines[i].toUpperCase().replace(/[^A-Z]/g, "");
      if (token === "WAKO") continue;
      if (token === "W" && ocrLines.slice(i, i + 4).map(line => line.toUpperCase().replace(/[^A-Z]/g, "")).join("") === "WAKO") {
        i += 3; continue;
      }
      filteredLines.push(ocrLines[i]);
    }
    const raw = filteredLines.join("\n");
    setOcrText(raw || "Aucun texte détecté. Essaie une photo plus nette, prise de face et bien éclairée.");
    if (raw) applyExtractedFields(raw);
    status("scanStatus", raw ? "Lecture terminée. Vérifie les champs avant d’enregistrer." : "Aucun texte récupéré. Tu peux réessayer.", !raw);
  } catch (e) {
    console.error("Erreur PaddleOCR", e);
    const errorMessage = e?.message || String(e);
    setOcrText("Erreur pendant la lecture : " + errorMessage);
    status("scanStatus", "Erreur OCR : " + errorMessage, true);
  } finally {
    currentPhoto = savedPhoto; currentPhotoType = savedPhotoType;
    if (savedPhoto) { $("preview").setAttribute("src", savedPhoto); $("preview").style.display = "block"; }
    isReading = false; $("readLabelBtn").disabled = false;
  }
}

$("editOcrBtn").addEventListener("click", beginOcrEdit);
$("saveOcrEditBtn").addEventListener("click", saveOcrEdit);
$("cancelOcrEditBtn").addEventListener("click", cancelOcrEdit);

// Correctif sélection photo : fonctionne avec le label for="cameraInput" existant dans le HTML.
// Un bouton #choosePhotoBtn facultatif est également pris en charge si tu l'as ajouté.
const photoInput = $("cameraInput");
const choosePhotoBtn = $("choosePhotoBtn");
if (choosePhotoBtn) {
  choosePhotoBtn.addEventListener("click", () => photoInput.click());
}
photoInput.addEventListener("change", async (e) => {
  const input = e.target;
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    if (!file.type.startsWith("image/")) {
      throw new Error("Le fichier sélectionné n'est pas une image.");
    }
    status("scanStatus", "Chargement de la photo…");
    const data = await dataURL(file);
    await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = resolve;
      img.onerror = () => reject(new Error("Impossible d'ouvrir cette image sur le téléphone."));
      img.src = data;
    });
    setPhoto(data, file.type || "image/jpeg");
    originalLabelPhoto = data;
    originalLabelPhotoType = file.type || "image/jpeg";
    $("clientName").value = ""; $("orderNo").value = ""; $("frameNo").value = "";
    closeOcrEditor();
    setOcrText("Photo chargée. Appuie sur « Lire le texte de la photo ».");
    status("scanStatus", "Photo chargée avec succès. Tu peux la cadrer ou lancer la lecture OCR.");
  } catch (err) {
    console.error("Erreur de chargement de la photo :", err);
    status("scanStatus", "Impossible de charger la photo : " + (err.message || err), true);
  } finally {
    // Permet de sélectionner à nouveau la même photo sur iOS.
    input.value = "";
  }
});

$("clearPhotoBtn").addEventListener("click", () => {
  setPhoto(null); originalLabelPhoto = null; originalLabelPhotoType = "image/jpeg";
  $("cameraInput").value = ""; setOcrText(""); closeOcrEditor();
  status("scanStatus", "Photo retirée de la fiche en cours.");
});
async function rotatePreview(degrees) {
  if (!currentPhoto) { status("scanStatus", "Choisis ou capture d’abord une photo.", true); return; }
  try {
    // Rotation réellement dessinée dans une nouvelle image, pas seulement en CSS.
    // Ainsi l'orientation reste correcte après enregistrement et rechargement.
    status("scanStatus", "Rotation de la photo en cours…");
    const rotatedPhoto = await makeRotatedCropSource(currentPhoto, degrees);
    setPhoto(rotatedPhoto, "image/jpeg");
    originalLabelPhoto = rotatedPhoto;
    originalLabelPhotoType = "image/jpeg";
    photoRotation = 0;
    status("scanStatus", "Rotation intégrée à la photo. Elle restera dans ce sens après l’enregistrement.");
  } catch (error) {
    console.error("Erreur de rotation de la photo :", error);
    status("scanStatus", "Impossible de tourner la photo : " + (error.message || error), true);
  }
}
$("rotateLeftBtn").addEventListener("click", () => rotatePreview(-90));
$("rotateRightBtn").addEventListener("click", () => rotatePreview(90));
$("cropBtn").addEventListener("click", openCropper);
$("cropCancelBtn").addEventListener("click", closeCropper);
$("cropApplyBtn").addEventListener("click", applyCrop);
$("cropCanvas").addEventListener("pointerdown", startCropDrag);
$("cropCanvas").addEventListener("pointermove", moveCropDrag);
$("cropCanvas").addEventListener("pointerup", endCropDrag);
$("cropCanvas").addEventListener("pointercancel", endCropDrag);
if ($("autoCropBtn")) $("autoCropBtn").addEventListener("click", autoDetectLabel);
if ($("zoomInBtn")) $("zoomInBtn").addEventListener("click", () => adjustCropZoom(0.88));
if ($("zoomOutBtn")) $("zoomOutBtn").addEventListener("click", () => adjustCropZoom(1.12));
$("readLabelBtn").addEventListener("click", runOCR);
$("copyOcrBtn").addEventListener("click", async () => {
  const text = (ocrEditOpen ? $("ocrEditor").value : currentOCRText).trim();
  if (!text || text === OCR_PLACEHOLDER) { status("scanStatus", "Aucun texte à copier.", true); return; }
  const copied = await copyOcrValue(text);
  status("scanStatus", copied ? "Texte brut copié. Tu peux le coller où tu veux." : "Impossible de copier le texte brut.", !copied);
});
if ($("copyCollectedOcrBtn")) $("copyCollectedOcrBtn").addEventListener("click", async () => {
  if (!copiedOcrLines.length) return;
  const copied = await copyOcrValue(copiedOcrLines.join("\\n"));
  status("scanStatus", copied ? "Toutes les lignes de la liste ont été copiées." : "Impossible de copier la liste.", !copied);
});
if ($("clearCollectedOcrBtn")) $("clearCollectedOcrBtn").addEventListener("click", () => {
  copiedOcrLines = [];
  renderCopiedOcrLines();
  status("scanStatus", "La liste des lignes copiées a été vidée.");
});
$("barcodeBtn").addEventListener("click", async () => {
  if (!currentPhoto) { status("scanStatus", "Choisis d’abord une photo.", true); return; }
  try {
    const mod = await import("https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm");
    const reader = new mod.BrowserMultiFormatReader();
    const result = await reader.decodeFromImageUrl(currentPhoto);
    $("frameNo").value = result.getText();
    status("scanStatus", "Code-barres lu : " + result.getText() + ". Vérifie-le avant d’enregistrer.");
  } catch (e) { status("scanStatus", "Code-barres non détecté sur cette photo. Tu peux utiliser la lecture du texte.", true); }
});
$("startScanBtn").addEventListener("click", async () => {
  stopCamera();
  try {
    liveStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    $("liveVideo").srcObject = liveStream; $("liveVideo").style.display = "block"; await $("liveVideo").play();
    $("captureBtn").disabled = false; $("stopScanBtn").disabled = false;
    status("scanStatus", "Caméra ouverte. Capture l’étiquette pour la lire.");
  } catch (e) {
    stopCamera();
    status("scanStatus", "Impossible d’ouvrir la caméra. Vérifie l’autorisation et utilise le site en HTTPS.", true);
  }
});
$("captureBtn").addEventListener("click", async () => {
  const video = $("liveVideo");
  if (!video.videoWidth) { status("scanStatus", "Attends que l’image de la caméra apparaisse.", true); return; }
  const canvas = document.createElement("canvas"); canvas.width = video.videoWidth; canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  setPhoto(canvas.toDataURL("image/jpeg", .92), "image/jpeg");
  originalLabelPhoto = currentPhoto; originalLabelPhotoType = currentPhotoType; stopCamera();
  setOcrText("Photo capturée. Appuie sur « Lire le texte de la photo ».");
  status("scanStatus", "Photo capturée. Appuie sur « Lire le texte de la photo » pour lancer l’analyse.");
});
$("stopScanBtn").addEventListener("click", () => { stopCamera(); status("scanStatus", "Caméra fermée."); });
$("saveBtn").addEventListener("click", async () => {
  // Verrou immédiat : empêche un double appui de créer deux fiches identiques.
  if (isSavingRecord) return;
  isSavingRecord = true;
  $("saveBtn").disabled = true;

  if (ocrEditOpen) saveOcrEdit();
  const orderNo = $("orderNo").value.trim(), frameNo = $("frameNo").value.trim();
  if (!orderNo) { status("formStatus", "Le numéro de commande est obligatoire.", true); $("orderNo").focus(); isSavingRecord = false; $("saveBtn").disabled = false; return; }
  if (!frameNo) { status("formStatus", "Le numéro du châssis est obligatoire.", true); $("frameNo").focus(); isSavingRecord = false; $("saveBtn").disabled = false; return; }
  if (!$("doorOperationsPanel").hidden && !getDoorType()) { status("formStatus", "Choisis le type de porte.", true); document.querySelector('input[name="doorType"]')?.focus(); isSavingRecord = false; $("saveBtn").disabled = false; return; }
  const now = Date.now();
  try {
    const displayedRaw = $("ocrResult").textContent.trim();
    const isInstruction = displayedRaw === OCR_PLACEHOLDER
      || displayedRaw.startsWith("Photo chargée.")
      || displayedRaw.startsWith("Photo capturée.")
      || displayedRaw.startsWith("Photo recadrée.")
      || displayedRaw.startsWith("Préparation de la photo")
      || displayedRaw.startsWith("Analyse en cours")
      || displayedRaw.startsWith("Erreur pendant la lecture :")
      || displayedRaw.startsWith("Aucun texte détecté.");
    const ocrText = isInstruction ? "" : displayedRaw;
    const record = {
      clientName: $("clientName").value.trim(), orderNo, frameNo,
      jobType: $("doorOperationsPanel").hidden ? "frame" : "door",
      doorType: $("doorOperationsPanel").hidden ? "" : getDoorType(),
      doorOptions: $("doorOperationsPanel").hidden ? [] : getDoorChecks("doorOptions"),
      doorProblems: $("doorOperationsPanel").hidden ? [] : getDoorChecks("doorProblems"),
      operations: $("doorOperationsPanel").hidden ? getOps() : [],
      horizontalTraverses: $("horizontalTraverseCheck").checked ? Number($("horizontalTraverseCount").value || 1) : null,
      deductionLateralType: $("deductionLateralCheck").checked ? $("deductionLateralType").value : null,
      notes: $("notes").value.trim(), ocrText,
      photo: currentPhoto || originalLabelPhoto,
      photoType: currentPhoto ? currentPhotoType : (originalLabelPhotoType || currentPhotoType),
      updatedAt: now
    };
    if (editingId) {
      record.id = editingId;
      const old = await getRecord(editingId);
      record.createdAt = old?.createdAt || now;
      if (old?.cloudId) record.cloudId = old.cloudId;
    } else record.createdAt = now;
    await saveRecord(record);
    await refreshRecords();
    scheduleAutomaticSync();

    // Après l'enregistrement, vider le formulaire pour préparer une nouvelle fiche.
    // La fiche enregistrée reste dans l'historique et dans la synchronisation cloud.
    resetForm();
    status("formStatus", "Fiche enregistrée avec succès. Tu peux encoder une nouvelle fiche.");
  } catch (e) {
    status("formStatus", "Erreur d’enregistrement : " + e.message, true);
  } finally {
    isSavingRecord = false;
    $("saveBtn").disabled = false;
  }
});
$("horizontalTraverseCheck").addEventListener("change", updateOperationOptionsVisibility);
$("deductionLateralCheck").addEventListener("change", updateOperationOptionsVisibility);
updateOperationOptionsVisibility();
$("jobTypeFrameBtn").addEventListener("click", () => setJobType("frame"));
$("jobTypeDoorBtn").addEventListener("click", () => setJobType("door"));
setJobType("frame");
$("resetBtn").addEventListener("click", () => { if (confirm("Effacer le formulaire et préparer une nouvelle fiche ?")) resetForm(); });
$("searchBox").addEventListener("input", refreshRecords);
$("exportBtn").addEventListener("click", async () => {
  try {
    const records = await allRecords();
    const welderSessions = await allWelderSessions();
    const welderLeaveDays = await allWelderLeaveDays();
    const blob = new Blob([JSON.stringify({ app: "Scan Châssis", version: 3, exportedAt: new Date().toISOString(), records, welderSessions, welderLeaveDays })], { type: "application/json" });
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = `scan-chassis-sauvegarde-${new Date().toISOString().slice(0,10)}.json`;
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    status("backupStatus", `${records.length} fiche(s) exportée(s), photos et textes bruts inclus.`);
  } catch (e) { status("backupStatus", "Échec de l’export : " + e.message, true); }
});
$("importInput").addEventListener("change", async e => {
  const file = e.target.files?.[0]; if (!file) return;
  if (!confirm("Importer cette sauvegarde ? Les fiches existantes seront conservées.")) { e.target.value = ""; return; }
  try {
    const parsed = JSON.parse(await file.text());
    if (!Array.isArray(parsed.records)) throw new Error("Format de sauvegarde invalide.");
    let added = 0, skipped = 0;
    for (const item of parsed.records) {
      if (!item?.orderNo || !item?.frameNo) { skipped++; continue; }
      const existing = await allRecords();
      // Un identifiant cloud identique signifie qu'il s'agit de la même fiche.
      // Ne jamais dédupliquer sur commande + châssis : plusieurs fiches
      // indépendantes peuvent légitimement partager ces deux numéros.
      if (item.cloudId && existing.some(r => r.cloudId === item.cloudId)) { skipped++; continue; }
      await saveRecord({
        ...(item.cloudId ? { cloudId: String(item.cloudId) } : {}),
        clientName: String(item.clientName || ""), orderNo: String(item.orderNo), frameNo: String(item.frameNo),
        jobType: item.jobType === "door" ? "door" : "frame",
        doorType: DOOR_TYPES.includes(item.doorType) ? item.doorType : "",
        doorOptions: DOOR_OPTIONS.filter(op => (item.doorOptions || []).includes(op)),
        doorProblems: DOOR_PROBLEMS.filter(op => (item.doorProblems || []).includes(op)),
        operations: [...OPS, "Traverse horizontale", "Déduction fixe latéral"].filter(op => (item.operations || []).includes(op)),
        horizontalTraverses: Number(item.horizontalTraverses || 0) || null,
        deductionLateralType: item.deductionLateralType || null,
        notes: String(item.notes || ""),
        ocrText: String(item.ocrText || ""), photo: item.photo || null, photoType: item.photoType || "image/jpeg",
        createdAt: Number(item.createdAt) || Date.now(), updatedAt: Number(item.updatedAt) || Date.now()
      });
      added++;
    }
    let leaveDaysAdded = 0;
    if (Array.isArray(parsed.welderLeaveDays)) {
      const existingLeaveDays = await allWelderLeaveDays();
      const knownDates = new Set(existingLeaveDays.map(item => item.date));
      for (const item of parsed.welderLeaveDays) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date || "") || knownDates.has(item.date)) continue;
        await saveWelderLeaveDay({ date: item.date, note: String(item.note || "") });
        knownDates.add(item.date); leaveDaysAdded++;
      }
    }
    let sessionsAdded = 0;
    if (Array.isArray(parsed.welderSessions)) {
      const existingSessions = await allWelderSessions();
      const knownSessionIds = new Set(existingSessions.map(session => String(session.backupId || session.id)));
      for (const session of parsed.welderSessions) {
        const backupId = String(session.backupId || session.id || "");
        if (!Number(session.startedAt) || (backupId && knownSessionIds.has(backupId))) continue;
        await saveWelderSession({
          startedAt: Number(session.startedAt),
          endedAt: session.endedAt ? Number(session.endedAt) : null,
          backupId: backupId || undefined
        });
        if (backupId) knownSessionIds.add(backupId);
        sessionsAdded++;
      }
    }
    await refreshRecords();
    await refreshWelderView();
    scheduleAutomaticSync();
    status("backupStatus", `Import terminé : ${added} fiche(s) ajoutée(s), ${skipped} ignorée(s), ${sessionsAdded} passage(s) soudeuse et ${leaveDaysAdded} jour(s) de congé importé(s).`);
  } catch (err) { status("backupStatus", "Import impossible : " + err.message, true); }
  finally { e.target.value = ""; }
});

let currentSummaryRows = [];
function dateInputValue(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}
function getRecordDate(record) {
  // La période correspond à la date de création de la fiche, pas à sa dernière modification.
  return Number(record.createdAt || record.updatedAt || 0);
}
function summaryKey(row) {
  return [row.clientName, row.orderNo, row.frameNo, row.operation, row.notes]
    .map(value => String(value || '').trim().toLocaleLowerCase('fr'))
    .join('\u001f');
}
function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+@\-\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
function renderSummary(rows) {
  const target = $('summaryResults');
  if (!target) return;
  target.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Aucune opération enregistrée pour cette période.';
    target.appendChild(empty);
    return;
  }
  const wrap = document.createElement('div');
  wrap.style.overflowX = 'auto';
  const table = document.createElement('table');
  table.style.cssText = 'width:100%;border-collapse:collapse;margin-top:12px;font-size:13px;min-width:720px';
  const headers = ['Date fiche', 'Client', 'N° commande', 'N° châssis', 'Opération', 'Remarque'];
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  headers.forEach(label => {
    const th = document.createElement('th'); th.textContent = label;
    th.style.cssText = 'text-align:left;padding:10px 8px;background:#e8efff;border-bottom:1px solid #cbd5e1;white-space:nowrap';
    headRow.appendChild(th);
  });
  thead.appendChild(headRow); table.appendChild(thead);
  const tbody = document.createElement('tbody');
  rows.forEach((row, index) => {
    const tr = document.createElement('tr');
    if (index % 2) tr.style.background = '#f8fafc';
    [row.date, row.clientName || '—', row.orderNo, row.frameNo, row.operation || '—', row.notes || '—'].forEach(value => {
      const td = document.createElement('td'); td.textContent = value;
      td.style.cssText = 'padding:9px 8px;border-bottom:1px solid #e2e8f0;vertical-align:top;white-space:pre-wrap;overflow-wrap:anywhere';
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody); wrap.appendChild(table); target.appendChild(wrap);
}
async function generateSummary() {
  const startInput = $('summaryStart'), endInput = $('summaryEnd');
  const exportBtn = $('exportSummaryBtn');
  const imageBtn = $('saveSummaryImageBtn');
  if (!startInput || !endInput || !exportBtn || !imageBtn) {
    status('summaryStatus', 'La section de synthèse est absente du index.html.', true); return;
  }
  const startValue = startInput.value;
  const endValue = endInput.value;
  if (!startValue || !endValue) {
    currentSummaryRows = []; exportBtn.disabled = true; imageBtn.disabled = true;
    status('summaryStatus', 'Choisis une date de début et une date de fin.', true); return;
  }
  if (startValue > endValue) {
    currentSummaryRows = []; exportBtn.disabled = true; imageBtn.disabled = true;
    status('summaryStatus', 'La date de début doit être antérieure ou égale à la date de fin.', true); return;
  }
  try {
    const start = new Date(startValue + 'T00:00:00').getTime();
    const end = new Date(endValue + 'T23:59:59.999').getTime();
    const records = await allRecords();
    const seen = new Set();
    const rows = [];
    for (const record of records) {
      const timestamp = getRecordDate(record);
      if (!timestamp || timestamp < start || timestamp > end) continue;
      const date = new Date(timestamp).toLocaleDateString('fr-BE');
      const labels = record.jobType === "door"
        ? [record.doorType, ...(record.doorOptions || []), ...(record.doorProblems || [])].filter(Boolean)
        : getOperationLabels(record);
      const operations = labels.length ? labels : [''];
      for (const operation of operations) {
        const row = { date, timestamp, clientName: String(record.clientName || ''), orderNo: String(record.orderNo || ''), frameNo: String(record.frameNo || ''), operation: String(operation || ''), notes: String(record.notes || '') };
        const key = summaryKey(row);
        if (seen.has(key)) continue;
        seen.add(key); rows.push(row);
      }
    }
    rows.sort((a, b) => a.timestamp - b.timestamp || a.orderNo.localeCompare(b.orderNo, 'fr') || a.operation.localeCompare(b.operation, 'fr'));
    currentSummaryRows = rows;
    renderSummary(rows);
    exportBtn.disabled = rows.length === 0;
    imageBtn.disabled = rows.length === 0;
    status('summaryStatus', `${rows.length} ligne(s) affichée(s), doublons identiques ignorés. Période : ${startValue} au ${endValue}.`);
  } catch (error) {
    currentSummaryRows = []; exportBtn.disabled = true; imageBtn.disabled = true;
    status('summaryStatus', 'Impossible de générer la synthèse : ' + (error.message || error), true);
  }
}
if ($('generateSummaryBtn')) $('generateSummaryBtn').addEventListener('click', generateSummary);
if ($('exportSummaryBtn')) $('exportSummaryBtn').addEventListener('click', () => {
  if (!currentSummaryRows.length) return;
  const headers = ['Date fiche', 'Client', 'N° commande', 'N° châssis', 'Opération', 'Remarque'];
  const lines = [headers, ...currentSummaryRows.map(row => [row.date, row.clientName, row.orderNo, row.frameNo, row.operation, row.notes])];
  const csv = '\ufeff' + lines.map(line => line.map(csvCell).join(';')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob); const a = document.createElement('a');
  a.href = url; a.download = `synthese-scan-chassis-${$('summaryStart').value}-${$('summaryEnd').value}.csv`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  status('summaryStatus', `${currentSummaryRows.length} ligne(s) exportée(s) en CSV compatible Excel.`);
});

// Création de l'image PNG de la synthèse.
function buildSummaryCanvas() {
  if (!currentSummaryRows.length) throw new Error('Génère d’abord le tableau.');
  const headers = ['Date fiche', 'Client', 'N° commande', 'N° châssis', 'Opération', 'Remarque'];
  const rows = currentSummaryRows.map(r => [r.date, r.clientName || '—', r.orderNo || '—', r.frameNo || '—', r.operation || '—', r.notes || '—']);
  const canvas = document.createElement('canvas');
  const scale = 2, pad = 28, rowH = 42, headH = 48;
  const widths = [120, 190, 145, 130, 270, 190];
  const totalW = widths.reduce((a,b)=>a+b,0);
  canvas.width = (totalW + pad*2) * scale;
  canvas.height = (pad*2 + headH + rows.length*rowH + 60) * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0,0,canvas.width/scale,canvas.height/scale);
  ctx.fillStyle = '#172033'; ctx.font = 'bold 24px Arial'; ctx.fillText('Synthèse Scan Châssis', pad, pad+24);
  ctx.font = '14px Arial'; ctx.fillStyle = '#65718a';
  ctx.fillText(`Période : ${$('summaryStart').value} au ${$('summaryEnd').value} — ${rows.length} ligne(s)`, pad, pad+46);
  let y=pad+60, x=pad;
  ctx.fillStyle='#e8efff'; ctx.fillRect(pad,y,totalW,headH); ctx.font='bold 13px Arial'; ctx.fillStyle='#172033';
  headers.forEach((h,i)=>{ctx.fillText(h,x+8,y+28);x+=widths[i];}); y+=headH;
  ctx.font='12px Arial';
  rows.forEach((row,ri)=>{
    x=pad;
    if(ri%2){ctx.fillStyle='#f5f7fb';ctx.fillRect(pad,y,totalW,rowH);}
    ctx.fillStyle='#172033';
    row.forEach((v,i)=>{
      let value=String(v); const max=Math.floor((widths[i]-14)/6.5);
      if(value.length>max)value=value.slice(0,max-1)+'…';
      ctx.fillText(value,x+8,y+25); x+=widths[i];
    });
    ctx.strokeStyle='#dfe6f0';ctx.beginPath();ctx.moveTo(pad,y+rowH);ctx.lineTo(pad+totalW,y+rowH);ctx.stroke();y+=rowH;
  });
  return canvas;
}
if ($('saveSummaryImageBtn')) {
  $('saveSummaryImageBtn').addEventListener('click', () => {
    try {
      const canvas = buildSummaryCanvas();
      canvas.toBlob(blob => {
        if (!blob) {
          status('summaryStatus', 'Impossible de créer l’image PNG.', true);
          return;
        }

        const url = URL.createObjectURL(blob);
        const opened = window.open(url, '_blank');

        if (opened) {
          status(
            'summaryStatus',
            'Image ouverte. Fais un appui long sur l’image, puis choisis Enregistrer dans Photos ou Enregistrer dans Fichiers.'
          );
          setTimeout(() => URL.revokeObjectURL(url), 120000);
        } else {
          const link = document.createElement('a');
          link.href = url;
          link.download = `synthese-scan-chassis-${$('summaryStart')?.value || 'periode'}-${$('summaryEnd')?.value || ''}.png`;
          link.textContent = 'Ouvrir / enregistrer la synthèse PNG';
          link.style.display = 'block';
          link.style.marginTop = '12px';
          link.style.fontWeight = 'bold';

          const target = $('summaryStatus');
          target.appendChild(document.createElement('br'));
          target.appendChild(link);
          status(
            'summaryStatus',
            'Le nouvel onglet a été bloqué. Utilise le lien ci-dessous pour ouvrir l’image.',
            true
          );
          setTimeout(() => URL.revokeObjectURL(url), 120000);
        }
      }, 'image/png');
    } catch (error) {
      status('summaryStatus', 'Erreur image : ' + (error.message || String(error)), true);
    }
  });
}

// Connexion et synchronisation Google
const loginBtn = document.getElementById("googleLoginBtn");
const logoutBtn = document.getElementById("googleLogoutBtn");
const syncBtn = document.getElementById("cloudSyncBtn");

if (loginBtn) loginBtn.addEventListener("click", async () => {
  const provider = new GoogleAuthProvider();
  try {
    await setPersistence(auth, browserLocalPersistence);
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (["auth/popup-blocked", "auth/popup-closed-by-user", "auth/cancelled-popup-request"].includes(e.code)) {
      try {
        await setPersistence(auth, browserLocalPersistence);
        await signInWithRedirect(auth, provider);
      } catch (err) {
        cloudStatus("cloudUserStatus", "Connexion impossible : " + err.message, true);
      }
    } else {
      cloudStatus("cloudUserStatus", "Connexion impossible : " + e.message, true);
    }
  }
});

if (logoutBtn) logoutBtn.addEventListener("click", async () => {
  try {
    if (unsubscribeCloud) unsubscribeCloud();
    unsubscribeCloud = null;
    cloudStartedUid = null;
    await signOut(auth);
  } catch (e) {
    cloudStatus("cloudUserStatus", e.message, true);
  }
});

if (syncBtn) syncBtn.addEventListener("click", async () => {
  syncBtn.disabled = true;
  try {
    await cloudSyncAll();
  } catch (e) {
    cloudStatus("cloudSyncStatus", "Échec de synchronisation : " + e.message, true);
  } finally {
    syncBtn.disabled = !cloudUser;
  }
});

getRedirectResult(auth).catch(e =>
  cloudStatus("cloudUserStatus", "Connexion Google : " + e.message, true)
);

onAuthStateChanged(auth, user => {
  cloudUser = user;
  if (loginBtn) loginBtn.hidden = !!user;
  if (logoutBtn) logoutBtn.hidden = !user;
  if (syncBtn) syncBtn.disabled = !user;

  if (user) {
    cloudStatus("cloudUserStatus", `Connecté : ${user.email || user.displayName || "compte Google"}`);
    if (db) startCloudServices(user);
  } else {
    if (unsubscribeCloud) unsubscribeCloud();
    unsubscribeCloud = null;
    cloudStartedUid = null;
    clearTimeout(automaticSyncTimer);
    cloudStatus("cloudUserStatus", "Non connecté à Google");
    cloudStatus("cloudSyncStatus", "Connecte-toi pour synchroniser les fiches entre tes téléphones.");
  }
});


// ==================== SUIVI SOUDEUSE ====================
function formatWelderTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString("fr-BE", { hour: "2-digit", minute: "2-digit" });
}
function formatWelderDate(timestamp) {
  return new Date(timestamp).toLocaleDateString("fr-BE", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
}
function localDateKey(timestamp) {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
}
function durationLabel(milliseconds) {
  const minutes = Math.max(0, Math.floor(milliseconds / 60000));
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2,"0")}`;
}
// Calcule la durée selon les minutes réellement affichées dans le tableau.
// Exemple : 20:56 à 20:58 = 2 minutes, même si les secondes exactes
// donnent une durée réelle légèrement inférieure à 2 minutes.
function welderSessionDurationMs(session, now = Date.now()) {
  const end = session.endedAt || now;
  const startMinute = Math.floor(Number(session.startedAt) / 60000);
  const endMinute = Math.floor(Number(end) / 60000);
  return Math.max(0, endMinute - startMinute) * 60000;
}
function escapeWelderText(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function toWelderDateTimeLocal(timestamp) {
  const d = new Date(timestamp);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromWelderDateTimeLocal(value) {
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}
function readWelderSchedule() {
  const preset = $("welderSchedulePreset")?.value || "06:00|14:00";
  let start, end;
  if (preset === "custom") {
    start = $("welderWorkStart")?.value || "08:00";
    end = $("welderWorkEnd")?.value || "16:00";
  } else {
    [start, end] = preset.split("|");
  }
  const toMinutes = value => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  };
  const startMinutes = toMinutes(start), endMinutes = toMinutes(end);
  if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
    throw new Error("Vérifie ton horaire : l’heure de fin doit être après l’heure de début.");
  }
  return { preset, start, end, startMinutes, endMinutes };
}
function welderScheduleTimestamp(dateKey, minutes) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day, Math.floor(minutes / 60), minutes % 60, 0, 0).getTime();
}
function buildWelderTimeRows(sessions, fromMs, toMs, schedule) {
  const byDay = new Map();
  for (const session of sessions) {
    const day = localDateKey(session.startedAt);
    // Garder l'heure réellement encodée, même si elle précède le début théorique du poste.
    const start = Number(session.startedAt);
    const end = Number(session.endedAt || Date.now());
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ start, end });
  }
  const rows = [];
  for (const [day, periods] of [...byDay.entries()].sort((a,b) => a[0].localeCompare(b[0]))) {
    const scheduledStart = welderScheduleTimestamp(day, schedule.startMinutes);
    const scheduledEnd = welderScheduleTimestamp(day, schedule.endMinutes);
    const clipped = periods.sort((a,b) => a.start - b.start);
    // Étendre la plage affichée si un passage réel commence avant ou finit après l'horaire choisi.
    const dayStart = Math.min(scheduledStart, clipped[0].start);
    const dayEnd = Math.max(scheduledEnd, ...clipped.map(period => period.end));
    let cursor = dayStart;
    for (const period of clipped) {
      const start = Math.max(cursor, period.start);
      const end = Math.max(start, period.end);
      if (start > cursor) rows.push({ day, start: cursor, end: start, type: "off" });
      if (end > start) rows.push({ day, start, end, type: "on" });
      cursor = Math.max(cursor, end);
    }
    if (cursor < dayEnd) rows.push({ day, start: cursor, end: dayEnd, type: "off" });
  }
  return rows.filter(row => row.end >= fromMs && row.start <= toMs);
}
async function refreshWelderView() {
  const target = $("welderSummary");
  if (!target || !db) return;
  const sessions = await allWelderSessions();
  const leaveDays = await allWelderLeaveDays();
  const active = sessions.find(session => !session.endedAt);
  const arriveBtn = $("welderArriveBtn"), leaveBtn = $("welderLeaveBtn");
  if (arriveBtn) arriveBtn.disabled = !!active;
  if (leaveBtn) leaveBtn.disabled = !active;
  const currentStatus = $("welderCurrentStatus");
  if (currentStatus) {
    currentStatus.textContent = active
      ? `À la soudeuse depuis ${formatWelderDate(active.startedAt)} à ${formatWelderTime(active.startedAt)}.`
      : "Aucun passage en cours.";
  }

  const from = $("welderStartDate")?.value || "";
  const to = $("welderEndDate")?.value || "";
  const search = ($("welderSearch")?.value || "").trim().toLocaleLowerCase("fr");
  const fromMs = from ? new Date(from + "T00:00:00").getTime() : 0;
  const toMs = to ? new Date(to + "T23:59:59.999").getTime() : Infinity;
  const filtered = sessions.filter(session => {
    const end = session.endedAt || Date.now();
    const dateText = formatWelderDate(session.startedAt).toLocaleLowerCase("fr");
    const text = `${dateText} ${formatWelderTime(session.startedAt)} ${session.endedAt ? formatWelderTime(session.endedAt) : "en cours"}`.toLocaleLowerCase("fr");
    return session.startedAt >= fromMs && session.startedAt <= toMs && (!search || text.includes(search));
  });

  // Répartition de la journée selon l'horaire hebdomadaire :
  // rouge = hors soudage ; vert = temps réellement passé à la soudeuse.
  let schedule;
  let timeRows = [];
  let timeTable = "";
  try {
    schedule = readWelderSchedule();
    timeRows = buildWelderTimeRows(filtered, fromMs, toMs, schedule);
    const tableRows = timeRows.map(row => {
      const isOn = row.type === "on";
      const minutes = Math.max(0, Math.floor((row.end - row.start) / 60000));
      return `<tr class="${isOn ? "welder-on" : "welder-off"}">
        <td>${escapeWelderText(new Date(row.day + "T12:00:00").toLocaleDateString("fr-BE"))}</td>
        <td>${formatWelderTime(row.start)}</td>
        <td>${formatWelderTime(row.end)}</td>
        <td class="welder-kind">${isOn ? "Soudage" : "Hors soudage"}</td>
        <td><strong>${durationLabel(minutes * 60000)}</strong></td>
      </tr>`;
    }).join("");
    timeTable = `
      <h3 style="margin:16px 0 6px">Répartition du temps</h3>
      <p class="hint" style="margin:0 0 6px">Horaire : ${schedule.start}–${schedule.end} • 🔴 Hors soudage • 🟢 Soudage</p>
      <div style="overflow-x:auto"><table class="welder-time-table">
        <thead><tr><th>Date</th><th>De</th><th>À</th><th>Type</th><th>Durée</th></tr></thead>
        <tbody>${tableRows || '<tr><td colspan="5" style="padding:8px">Aucune période à afficher.</td></tr>'}</tbody>
      </table></div>`;
  } catch (error) {
    timeTable = `<div class="field" style="color:#b91c1c">${escapeWelderText(error.message)}</div>`;
  }
  const filteredLeaveDays = leaveDays.filter(item => item.date >= (from || "0000-00-00") && item.date <= (to || "9999-12-31"));
  const leaveTable = `
    <h3 style="margin:16px 0 8px">Jours en congé</h3>
    <div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr style="background:#fff1d6"><th style="padding:9px;text-align:left">Date</th><th style="padding:9px;text-align:left">Type</th><th style="padding:9px;text-align:left">Action</th></tr></thead>
      <tbody>${filteredLeaveDays.length ? filteredLeaveDays.map(item => `<tr><td style="padding:9px">${escapeWelderText(new Date(item.date + "T12:00:00").toLocaleDateString("fr-BE"))}</td><td style="padding:9px">${item.type === "morning" ? "Demi-journée (matin)" : item.type === "afternoon" ? "Demi-journée (après-midi)" : "Journée complète"}</td><td style="padding:9px"><button type="button" class="danger welder-leave-delete" data-id="${item.id}" style="padding:6px 9px;min-height:30px;font-size:12px">Supprimer</button></td></tr>`).join("") : '<tr><td colspan="3" style="padding:9px">Aucun jour de congé sur cette période.</td></tr>'}</tbody>
    </table></div>`;

  if (!filtered.length) {
    target.innerHTML = '<div class="empty">Aucun passage trouvé pour cette période.</div>' + timeTable + leaveTable;
    target.querySelectorAll('.welder-leave-delete').forEach(button => button.addEventListener('click', async () => { if (confirm('Supprimer ce jour de congé ?')) { await deleteWelderLeaveDay(Number(button.dataset.id)); await refreshWelderView(); } }));
    return;
  }

  const totals = new Map();
  for (const session of filtered) {
    const key = localDateKey(session.startedAt);
    const duration = welderSessionDurationMs(session);
    totals.set(key, (totals.get(key) || 0) + duration);
  }
  const totalMs = filtered.reduce((sum, session) => sum + welderSessionDurationMs(session), 0);

  const rows = filtered.map(session => {
    const duration = welderSessionDurationMs(session);
    return `<tr>
      <td>${escapeWelderText(formatWelderDate(session.startedAt))}</td>
      <td>${formatWelderTime(session.startedAt)}</td>
      <td>${session.endedAt ? formatWelderTime(session.endedAt) : '<strong style="color:#15803d">En cours</strong>'}</td>
      <td><strong>${durationLabel(duration)}</strong></td>
      <td style="white-space:nowrap">
        <button type="button" class="secondary welder-edit" data-id="${session.id}" style="padding:7px 9px;min-height:34px;font-size:12px">✏️ Modifier</button>
        <button type="button" class="danger welder-delete" data-id="${session.id}" style="padding:7px 9px;min-height:34px;font-size:12px">🗑️ Supprimer</button>
      </td>
    </tr>`;
  }).join("");

  const dailyRows = [...totals.entries()].sort((a,b) => b[0].localeCompare(a[0])).map(([date, ms]) => {
    const d = new Date(date + "T12:00:00").toLocaleDateString("fr-BE");
    return `<tr><td>${d}</td><td><strong>${durationLabel(ms)}</strong></td></tr>`;
  }).join("");

  target.innerHTML = `
    <div class="field"><strong>Total sur la période :</strong> ${durationLabel(totalMs)} • ${filtered.length} passage(s)</div>
    <h3 style="margin:16px 0 8px">Détail des passages</h3>
    <div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr style="background:#e8efff"><th style="padding:9px;text-align:left">Date</th><th style="padding:9px;text-align:left">Arrivée</th><th style="padding:9px;text-align:left">Départ</th><th style="padding:9px;text-align:left">Durée</th><th style="padding:9px;text-align:left">Actions</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${timeTable}
    ${leaveTable}
    <h3 style="margin:16px 0 8px">Synthèse par jour</h3>
    <div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr style="background:#e8efff"><th style="padding:9px;text-align:left">Jour</th><th style="padding:9px;text-align:left">Temps total</th></tr></thead>
      <tbody>${dailyRows}</tbody>
    </table></div>`;

  target.querySelectorAll('.welder-leave-delete').forEach(button => button.addEventListener('click', async () => {
    if (!confirm('Supprimer ce jour de congé ?')) return;
    await deleteWelderLeaveDay(Number(button.dataset.id));
    await refreshWelderView();
  }));
  target.querySelectorAll(".welder-edit").forEach(button => {
    button.addEventListener("click", async () => {
      const id = Number(button.dataset.id);
      const session = (await allWelderSessions()).find(item => item.id === id);
      if (!session) return;
      const startValue = prompt("Modifier la date et l’heure d’arrivée (AAAA-MM-JJTHH:MM) :", toWelderDateTimeLocal(session.startedAt));
      if (startValue === null) return;
      const newStart = fromWelderDateTimeLocal(startValue);
      if (newStart === null) {
        alert("Date ou heure d’arrivée invalide.");
        return;
      }

      let newEnd = null;
      if (session.endedAt) {
        const endValue = prompt("Modifier la date et l’heure de départ (AAAA-MM-JJTHH:MM) :", toWelderDateTimeLocal(session.endedAt));
        if (endValue === null) return;
        newEnd = fromWelderDateTimeLocal(endValue);
        if (newEnd === null || newEnd <= newStart) {
          alert("Le départ doit être valide et après l’arrivée.");
          return;
        }
      }

      // Un passage en cours reste sans heure de départ.
      session.startedAt = newStart;
      session.endedAt = newEnd;
      await saveWelderSession(session);
      await refreshWelderView();
      status("welderStatus", "Passage modifié avec succès.");
    });
  });

  target.querySelectorAll(".welder-delete").forEach(button => {
    button.addEventListener("click", async () => {
      const id = Number(button.dataset.id);
      if (!confirm("Supprimer définitivement ce passage à la soudeuse ?")) return;
      try {
        await new Promise((resolve, reject) => {
          const req = db.transaction(WELDER_STORE, "readwrite").objectStore(WELDER_STORE).delete(id);
          req.onsuccess = resolve;
          req.onerror = () => reject(req.error);
        });
        await refreshWelderView();
        status("welderStatus", "Passage supprimé.");
      } catch (error) {
        status("welderStatus", "Impossible de supprimer le passage : " + error.message, true);
      }
    });
  });
}

// Export de la synthèse soudeuse en image PNG, selon la période sélectionnée.
function buildWelderSummaryCanvas(sessions, leaveDays, from, to) {
  const now = Date.now();
  const fromMs = from ? new Date(from + "T00:00:00").getTime() : 0;
  const toMs = to ? new Date(to + "T23:59:59.999").getTime() : Infinity;
  const filtered = sessions
    .filter(session => session.startedAt >= fromMs && session.startedAt <= toMs)
    .sort((a, b) => a.startedAt - b.startedAt);
  const filteredLeaveDays = leaveDays.filter(item => item.date >= (from || "0000-00-00") && item.date <= (to || "9999-12-31"));
  const daily = new Map();
  const chronological = [...filtered].sort((a, b) => a.startedAt - b.startedAt);
  const absences = [];
  for (let i = 0; i < chronological.length - 1; i++) {
    const previous = chronological[i];
    const next = chronological[i + 1];
    if (!previous.endedAt) continue;
    if (localDateKey(previous.endedAt) !== localDateKey(next.startedAt)) continue;
    if (next.startedAt <= previous.endedAt) continue;
    absences.push({ date: formatWelderDate(previous.endedAt), departure: formatWelderTime(previous.endedAt), back: formatWelderTime(next.startedAt) });
  }
  let totalMs = 0;
  for (const session of filtered) {
    const duration = welderSessionDurationMs(session, now);
    totalMs += duration;
    const key = localDateKey(session.startedAt);
    daily.set(key, (daily.get(key) || 0) + duration);
  }

  const pad = 34, rowH = 38, titleH = 112, dailyH = 42;
  const width = 900;
  let schedule = { start: "06:00", end: "14:00" };
  let timeRows = [];
  try {
    schedule = readWelderSchedule();
    timeRows = buildWelderTimeRows(filtered, fromMs, toMs, schedule);

    // Ajouter aussi la dernière période hors soudeuse jusqu’à la fin de l’horaire.
    // Elle n’a pas de session suivante pour être détectée par la boucle précédente.
    const lastSessionByDay = new Map();
    for (const session of chronological) {
      const dayKey = localDateKey(session.startedAt);
      lastSessionByDay.set(dayKey, session);
    }
    for (const [dayKey, lastSession] of lastSessionByDay) {
      if (!lastSession.endedAt) continue;
      const shiftEnd = new Date(`${dayKey}T${schedule.end}:00`).getTime();
      if (Number.isFinite(shiftEnd) && lastSession.endedAt < shiftEnd) {
        absences.push({
          date: formatWelderDate(lastSession.endedAt),
          departure: formatWelderTime(lastSession.endedAt),
          back: schedule.end
        });
      }
    }
  } catch (error) {
    console.warn("Horaire de soudage non disponible pour l’export :", error);
  }
  const absenceBlockH = 62 + Math.max(1, absences.length) * rowH;
  const timeBlockH = 100 + Math.max(1, timeRows.length) * rowH;
  const leaveBlockH = 72 + Math.max(1, filteredLeaveDays.length) * rowH;
  const height = Math.max(500, titleH + 72 + filtered.length * rowH + absenceBlockH + timeBlockH + leaveBlockH + 64 + daily.size * dailyH + 70);
  const canvas = document.createElement("canvas");
  canvas.width = width * 2;
  canvas.height = height * 2;
  const ctx = canvas.getContext("2d");
  ctx.scale(2, 2);
  ctx.fillStyle = "#f3f6fb";
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = "#173b82";
  ctx.fillRect(0, 0, width, 92);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 27px Arial";
  ctx.fillText("SUIVI DU TEMPS À LA SOUDEUSE", pad, 39);
  ctx.font = "15px Arial";
  ctx.fillText(`${from || "Début"}  →  ${to || "Aujourd’hui"}`, pad, 67);

  let y = 125;
  ctx.fillStyle = "#172033";
  ctx.font = "bold 20px Arial";
  ctx.fillText(`Temps total : ${durationLabel(totalMs)}`, pad, y);
  ctx.font = "15px Arial";
  ctx.fillText(`${filtered.length} passage(s) enregistré(s)`, pad + 390, y);
  y += 28;

  const columns = [
    { label: "DATE", x: pad, w: 220 },
    { label: "ARRIVÉE", x: 250, w: 120 },
    { label: "DÉPART", x: 390, w: 120 },
    { label: "DURÉE", x: 540, w: 150 }
  ];
  ctx.fillStyle = "#e8efff";
  ctx.fillRect(pad, y, width - pad * 2, 34);
  ctx.font = "bold 13px Arial";
  ctx.fillStyle = "#172033";
  columns.forEach(c => ctx.fillText(c.label, c.x, y + 22));
  y += 34;

  ctx.font = "14px Arial";
  filtered.forEach((session, index) => {
    if (index % 2 === 1) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(pad, y, width - pad * 2, rowH);
    }
    const duration = welderSessionDurationMs(session, now);
    const values = [
      formatWelderDate(session.startedAt),
      formatWelderTime(session.startedAt),
      session.endedAt ? formatWelderTime(session.endedAt) : "En cours",
      durationLabel(duration)
    ];
    ctx.fillStyle = "#172033";
    values.forEach((value, i) => {
      let text = String(value);
      const max = i === 0 ? 30 : 18;
      if (text.length > max) text = text.slice(0, max - 1) + "…";
      ctx.fillText(text, columns[i].x, y + 24);
    });
    ctx.strokeStyle = "#dfe6f0";
    ctx.beginPath(); ctx.moveTo(pad, y + rowH); ctx.lineTo(width - pad, y + rowH); ctx.stroke();
    y += rowH;
  });

  y += 24;
  ctx.font = "bold 19px Arial";
  ctx.fillStyle = "#172033";
  ctx.fillText("PAS À LA SOUDEUSE", pad, y);
  y += 14;
  const absenceCols = [
    { label: "DATE", x: pad },
    { label: "DÉPART DE LA SOUDEUSE", x: 300 },
    { label: "RETOUR À LA SOUDEUSE", x: 570 }
  ];
  ctx.fillStyle = "#e8efff";
  ctx.fillRect(pad, y, width - pad * 2, 32);
  ctx.font = "bold 12px Arial";
  ctx.fillStyle = "#172033";
  absenceCols.forEach(c => ctx.fillText(c.label, c.x, y + 21));
  y += 32;
  ctx.font = "14px Arial";
  if (absences.length) {
    absences.forEach((absence, index) => {
      if (index % 2 === 1) { ctx.fillStyle = "#ffffff"; ctx.fillRect(pad, y, width - pad * 2, rowH); }
      ctx.fillStyle = "#172033";
      ctx.fillText(absence.date, absenceCols[0].x, y + 24);
      ctx.fillText(absence.departure, absenceCols[1].x, y + 24);
      ctx.fillText(absence.back, absenceCols[2].x, y + 24);
      y += rowH;
    });
  } else {
    ctx.fillStyle = "#65718a";
    ctx.fillText("Aucune période hors soudeuse enregistrée sur cette période.", pad, y + 24);
    y += rowH;
  }

  // Répartition du temps : mêmes couleurs que le tableau affiché dans l’application.
  y += 24;
  ctx.font = "bold 19px Arial";
  ctx.fillStyle = "#172033";
  ctx.fillText("RÉPARTITION DU TEMPS", pad, y);
  y += 23;
  ctx.font = "14px Arial";
  ctx.fillStyle = "#65718a";
  ctx.fillText(`Horaire : ${schedule.start}–${schedule.end}  •  🔴 Hors soudage  •  🟢 Soudage`, pad, y);
  y += 12;
  const timeCols = [
    { label: "DATE", x: pad },
    { label: "DE", x: 225 },
    { label: "À", x: 330 },
    { label: "TYPE", x: 440 },
    { label: "DURÉE", x: 700 }
  ];
  ctx.fillStyle = "#e8efff";
  ctx.fillRect(pad, y, width - pad * 2, 32);
  ctx.font = "bold 13px Arial";
  ctx.fillStyle = "#172033";
  timeCols.forEach(c => ctx.fillText(c.label, c.x, y + 21));
  y += 32;
  if (timeRows.length) {
    timeRows.forEach(row => {
      const isOn = row.type === "on";
      ctx.fillStyle = isOn ? "#dcfce7" : "#fee2e2";
      ctx.fillRect(pad, y, width - pad * 2, rowH);
      ctx.fillStyle = isOn ? "#166534" : "#991b1b";
      ctx.font = "14px Arial";
      const minutes = Math.max(0, Math.floor((row.end - row.start) / 60000));
      const values = [
        new Date(row.day + "T12:00:00").toLocaleDateString("fr-BE"),
        formatWelderTime(row.start),
        formatWelderTime(row.end),
        isOn ? "Soudage" : "Hors soudage",
        durationLabel(minutes * 60000)
      ];
      values.forEach((value, i) => ctx.fillText(String(value), timeCols[i].x, y + 24));
      ctx.strokeStyle = "#e2e8f0";
      ctx.beginPath(); ctx.moveTo(pad, y + rowH); ctx.lineTo(width - pad, y + rowH); ctx.stroke();
      y += rowH;
    });
  } else {
    ctx.fillStyle = "#65718a";
    ctx.font = "14px Arial";
    ctx.fillText("Aucune période à afficher.", pad, y + 24);
    y += rowH;
  }

  y += 24;
  ctx.font = "bold 19px Arial";
  ctx.fillStyle = "#172033";
  ctx.fillText("JOURS EN CONGÉ", pad, y);
  y += 16;
  ctx.fillStyle = "#fff1d6"; ctx.fillRect(pad, y, width - pad * 2, 32);
  ctx.font = "bold 13px Arial"; ctx.fillStyle = "#172033"; ctx.fillText("DATE", pad, y + 21); ctx.fillText("TYPE", pad + 260, y + 21);
  y += 32; ctx.font = "14px Arial";
  if (filteredLeaveDays.length) {
    filteredLeaveDays.forEach((item, index) => {
      if (index % 2 === 1) { ctx.fillStyle = "#ffffff"; ctx.fillRect(pad, y, width - pad * 2, rowH); }
      ctx.fillStyle = "#172033"; ctx.fillText(new Date(item.date + "T12:00:00").toLocaleDateString("fr-BE"), pad, y + 24); ctx.fillText(item.type === "morning" ? "Demi-journée (matin)" : item.type === "afternoon" ? "Demi-journée (après-midi)" : "Journée complète", pad + 260, y + 24); y += rowH;
    });
  } else { ctx.fillStyle = "#65718a"; ctx.fillText("Aucun jour de congé enregistré sur cette période.", pad, y + 24); y += rowH; }

  y += 24;
  ctx.font = "bold 19px Arial";
  ctx.fillStyle = "#172033";
  ctx.fillText("SYNTHÈSE PAR JOUR", pad, y);
  y += 18;
  for (const [date, ms] of [...daily.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    y += 30;
    ctx.font = "15px Arial";
    ctx.fillStyle = "#172033";
    ctx.fillText(new Date(date + "T12:00:00").toLocaleDateString("fr-BE"), pad, y);
    ctx.font = "bold 15px Arial";
    ctx.fillText(durationLabel(ms), pad + 250, y);
    ctx.strokeStyle = "#dfe6f0";
    ctx.beginPath(); ctx.moveTo(pad, y + 10); ctx.lineTo(width - pad, y + 10); ctx.stroke();
  }

  if (!filtered.length) {
    ctx.font = "16px Arial";
    ctx.fillStyle = "#65718a";
    ctx.fillText("Aucun passage enregistré sur cette période.", pad, y + 30);
  }
  ctx.font = "12px Arial";
  ctx.fillStyle = "#65718a";
  ctx.fillText("Synthèse générée depuis l’application Scan Châssis", pad, height - 18);
  return canvas;
}

if ($("welderSaveImageBtn")) {
  $("welderSaveImageBtn").addEventListener("click", async () => {
    try {
      const sessions = await allWelderSessions();
      const leaveDays = await allWelderLeaveDays();
      const from = $("welderStartDate")?.value || "";
      const to = $("welderEndDate")?.value || "";
      const canvas = buildWelderSummaryCanvas(sessions, leaveDays, from, to);
      canvas.toBlob(blob => {
        if (!blob) {
          status("welderStatus", "Impossible de créer l’image PNG.", true);
          return;
        }
        const url = URL.createObjectURL(blob);
        const opened = window.open(url, "_blank");
        if (opened) {
          status("welderStatus", "Image ouverte. Sur iPhone, fais un appui long sur l’image puis choisis « Enregistrer dans Photos ».");
          setTimeout(() => URL.revokeObjectURL(url), 120000);
        } else {
          const link = document.createElement("a");
          link.href = url;
          link.download = `synthese-soudeuse-${from || "periode"}-${to || ""}.png`;
          link.textContent = "Ouvrir / enregistrer la synthèse PNG";
          link.style.display = "block";
          link.style.marginTop = "10px";
          $("welderStatus").appendChild(link);
          status("welderStatus", "Ouvre le lien ci-dessous pour afficher l’image, puis enregistre-la dans Photos.");
          setTimeout(() => URL.revokeObjectURL(url), 120000);
        }
      }, "image/png");
    } catch (error) {
      status("welderStatus", "Erreur lors de la création de l’image : " + (error.message || error), true);
    }
  });
}

if ($("welderAddLeaveBtn")) $("welderAddLeaveBtn").addEventListener("click", async () => {
  const date = $("welderLeaveDate")?.value;
  const type = $("welderLeaveType")?.value || "full";
  if (!date) { status("welderStatus", "Choisis d’abord une date de congé.", true); return; }
  try {
    const existing = await allWelderLeaveDays();
    if (existing.some(item => item.date === date)) { status("welderStatus", "Cette date est déjà enregistrée comme congé. Supprime l’entrée existante avant de la modifier.", true); return; }
    await saveWelderLeaveDay({ date, type });
    await refreshWelderView();
    status("welderStatus", type === "full" ? "Journée complète enregistrée." : type === "morning" ? "Demi-journée du matin enregistrée." : "Demi-journée de l’après-midi enregistrée.");
  } catch (error) { status("welderStatus", "Impossible d’ajouter le congé : " + (error?.message || error), true); }
});

if ($("welderArriveBtn")) $("welderArriveBtn").addEventListener("click", async () => {
  try {
    const sessions = await allWelderSessions();
    if (sessions.some(session => !session.endedAt)) {
      status("welderStatus", "Un passage est déjà en cours. Enregistre d’abord le départ.", true);
      return;
    }
    await saveWelderSession({ startedAt: Date.now(), endedAt: null });
    await refreshWelderView();
    status("welderStatus", "Arrivée à la soudeuse enregistrée automatiquement.");
  } catch (error) {
    status("welderStatus", "Impossible d’enregistrer l’arrivée : " + error.message, true);
  }
});
if ($("welderLeaveBtn")) $("welderLeaveBtn").addEventListener("click", async () => {
  try {
    const sessions = await allWelderSessions();
    const active = sessions.find(session => !session.endedAt);
    if (!active) {
      status("welderStatus", "Aucun passage à clôturer.", true);
      return;
    }
    active.endedAt = Date.now();
    await saveWelderSession(active);
    await refreshWelderView();
    status("welderStatus", `Départ enregistré. Durée : ${durationLabel(welderSessionDurationMs(active))}.`);
  } catch (error) {
    status("welderStatus", "Impossible d’enregistrer le départ : " + error.message, true);
  }
});
// Horaire hebdomadaire conservé sur cet appareil, avec compatibilité des anciens réglages.
function updateWelderCustomScheduleVisibility() {
  const custom = $("welderSchedulePreset")?.value === "custom";
  if ($("welderCustomSchedule")) $("welderCustomSchedule").hidden = !custom;
}
function saveWelderSchedule() {
  try {
    const schedule = readWelderSchedule();
    localStorage.setItem("scanChassisWelderSchedule", JSON.stringify({ preset: schedule.preset, start: schedule.start, end: schedule.end }));
    updateWelderCustomScheduleVisibility();
    refreshWelderView();
    status("welderStatus", "Horaire hebdomadaire enregistré sur cet appareil.");
  } catch (error) {
    status("welderStatus", error.message, true);
  }
}
try {
  const savedSchedule = JSON.parse(localStorage.getItem("scanChassisWelderSchedule") || "null");
  if (savedSchedule) {
    const preset = savedSchedule.preset || (savedSchedule.start === "06:00" && savedSchedule.end === "14:00" ? "06:00|14:00" : savedSchedule.start === "08:00" && savedSchedule.end === "16:00" ? "08:00|16:00" : "custom");
    if ($("welderSchedulePreset")) $("welderSchedulePreset").value = preset;
    if ($("welderWorkStart") && savedSchedule.start) $("welderWorkStart").value = savedSchedule.start;
    if ($("welderWorkEnd") && savedSchedule.end) $("welderWorkEnd").value = savedSchedule.end;
  }
} catch {}
updateWelderCustomScheduleVisibility();
if ($("welderSchedulePreset")) $("welderSchedulePreset").addEventListener("change", () => {
  updateWelderCustomScheduleVisibility();
  saveWelderSchedule();
});
["welderWorkStart", "welderWorkEnd"].forEach(id => {
  if ($(id)) $(id).addEventListener("change", saveWelderSchedule);
});
if ($("welderFilterBtn")) $("welderFilterBtn").addEventListener("click", refreshWelderView);
if ($("welderSearch")) $("welderSearch").addEventListener("input", refreshWelderView);
if ($("welderTodayBtn")) $("welderTodayBtn").addEventListener("click", () => {
  const todayValue = dateInputValue(new Date());
  $("welderStartDate").value = todayValue;
  $("welderEndDate").value = todayValue;
  $("welderSearch").value = "";
  refreshWelderView();
});

const today = dateInputValue(new Date());
if ($("welderStartDate")) $("welderStartDate").value = today;
if ($("welderEndDate")) $("welderEndDate").value = today;
if ($('summaryStart')) $('summaryStart').value = today;
if ($('summaryEnd')) $('summaryEnd').value = today;

(async () => {
  try {
    await openDB();
    await refreshRecords();
    await refreshWelderView();
    if (cloudUser) await startCloudServices(cloudUser);
  } catch (e) {
    status("formStatus", "Impossible d’ouvrir la base locale : " + e.message, true);
  }
})();
})();